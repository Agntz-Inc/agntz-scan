import { setTimeout as sleep } from 'node:timers/promises'
import { apiBase, VERSION } from './config.ts'
import type { Decision, Release } from './types.ts'

/** A non-2xx answer from the scan API, with the lane's error envelope. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId: string | undefined

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message)
    this.status = status
    this.code = code
    this.requestId = requestId
  }
}

/** The storage the API signs uploads and downloads for refused the request (a 4xx). */
export class StorageError extends ApiError {}

/** The API could not be reached, or kept failing, after every retry. */
export class UnreachableError extends Error {}

/** The caller's deadline passed before the request, or reading its answer, finished. */
export class DeadlineExceeded extends UnreachableError {}

export type Upload = { method: string; url: string; fields: Record<string, string>; expires_at?: string }

export type Scan = {
  id: string
  status: string
  filename?: string | null
  sha256?: string | null
  /** When the scan finished: a release downloads for 24 h from then. */
  finished_at?: string | null
  decision?: Decision | null
  release?: Release | null
  error?: { code?: string; message?: string } | null
  upload?: Upload | null
}

export const TERMINAL: Record<string, true> = { succeeded: true, failed: true, canceled: true, expired: true }

type Options = {
  token?: string
  json?: unknown
  body?: Uint8Array
  headers?: Record<string, string>
  /** Requests are retried on network errors, 429 and 5xx; set 1 for a single attempt. */
  attempts?: number
  /** Epoch ms after which no request is started and no retry waited for. */
  deadline?: number
  /** The API to call instead of the configured one (a library caller's `apiUrl`). */
  base?: string
}

/** A request's abort signal, and whether it is the deadline (not the request's own cap) that ends it. */
type Timer = { signal: AbortSignal; byDeadline: boolean }

/**
 * How long a request may take: its own cap, or what is left before the deadline. Without a deadline
 * only the cap ends it, and a request the cap ends is retried.
 */
export function requestTimer(cap: number, deadline: number | undefined): Timer {
  const left = deadline === undefined ? cap : deadline - Date.now()
  if (left <= 0) throw new DeadlineExceeded('ran out of time before the scan API answered')
  return { signal: AbortSignal.timeout(Math.min(cap, left)), byDeadline: deadline !== undefined && left <= cap }
}

/** Waits before a retry, or reports false when the deadline would pass first. */
async function backoff(ms: number, deadline: number | undefined): Promise<boolean> {
  if (deadline !== undefined && Date.now() + ms >= deadline) return false
  await sleep(ms)
  return true
}

/** One API request, with the timer that also bounds reading its body. */
async function request(method: string, path: string, options: Options): Promise<{ response: Response; timer: Timer }> {
  const headers: Record<string, string> = { 'User-Agent': `agntz-scan/${VERSION}`, ...options.headers }
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  let body: string | Uint8Array | undefined
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.json)
  } else if (options.body) {
    body = options.body
  }
  const attempts = options.attempts ?? 3
  const base = apiBase(options.base)
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timer = requestTimer(20_000, options.deadline)
    let response: Response
    try {
      response = await fetch(base + path, { method, headers, body, redirect: 'manual', signal: timer.signal })
    } catch (error) {
      if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded(`ran out of time waiting for ${base}`)
      lastError = error
      if (attempt < attempts && !(await backoff(500 * 2 ** (attempt - 1), options.deadline))) break
      continue
    }
    if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
      const retryAfter = Number(response.headers.get('retry-after'))
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** (attempt - 1)
      // A wait the deadline cannot cover ends here, with the server's own answer.
      if (options.deadline !== undefined && Date.now() + wait >= options.deadline) throw await apiError(response, timer)
      await response.body?.cancel()
      await sleep(wait)
      continue
    }
    if (response.status >= 400) throw await apiError(response, timer)
    return { response, timer }
  }
  throw new UnreachableError(`${base} could not be reached: ${describe(lastError)}`)
}

export async function call(method: string, path: string, options: Options = {}): Promise<Response> {
  return (await request(method, path, options)).response
}

/**
 * The error an error answer carries, read under the request's timer like any other body: a stall
 * past the deadline is DeadlineExceeded and a body that is not JSON is `invalid_response`, both
 * thrown; a body cut off midway still yields the status.
 */
async function apiError(response: Response, timer: Timer): Promise<ApiError> {
  const requestId = response.headers.get('x-request-id') ?? undefined
  type Envelope = { error?: { code?: string; message?: string; request_id?: string } } | null
  let body: Envelope
  try {
    body = await readBody(response, timer, async (r) => (await r.json()) as Envelope, `the scan API's HTTP ${response.status} answer`)
  } catch (error) {
    if (error instanceof DeadlineExceeded || error instanceof ApiError) throw error
    return new ApiError(response.status, 'http_error', `HTTP ${response.status}`, requestId)
  }
  const error = body?.error
  return new ApiError(response.status, error?.code ?? 'http_error', error?.message ?? response.statusText, error?.request_id ?? requestId)
}

export function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message
  }
  return String(error)
}

/** Reads a body under the request's timer: a stall past the deadline, a broken stream or bad JSON each get their own error. */
async function readBody<T>(response: Response, timer: Timer, read: (response: Response) => Promise<T>, what: string): Promise<T> {
  try {
    return await read(response)
  } catch (error) {
    if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded(`ran out of time reading ${what}`)
    if (error instanceof SyntaxError) {
      throw new ApiError(response.status, 'invalid_response', `${what} is not valid JSON`, response.headers.get('x-request-id') ?? undefined)
    }
    throw new UnreachableError(`${what} could not be read: ${describe(error)}`)
  }
}

export async function json<T>(method: string, path: string, options: Options = {}): Promise<T> {
  const { response, timer } = await request(method, path, options)
  return readBody(response, timer, async (r) => (await r.json()) as T, `the scan API's answer to ${method} ${path.split('?')[0]}`)
}

/** Posts the file to the presigned form: every field first, the file last (S3 POST policy). */
export async function upload(form: Upload, data: Uint8Array, filename: string, contentType: string, deadline?: number): Promise<void> {
  const body = new FormData()
  for (const [name, value] of Object.entries(form.fields)) body.append(name, value)
  body.append('file', new Blob([data], { type: contentType }), filename)
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    const timer = requestTimer(60_000, deadline)
    try {
      const response = await fetch(form.url, { method: 'POST', body, signal: timer.signal })
      await response.body?.cancel()
      if (response.ok) return
      // A refusal is an answer: retrying the same form cannot change it.
      if (response.status < 500) throw new StorageError(response.status, 'upload_rejected', `the upload was refused: HTTP ${response.status}`)
      lastError = new Error(`upload answered HTTP ${response.status}`)
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded('ran out of time uploading the file')
      lastError = error
    }
    if (attempt < 3 && !(await backoff(500 * 2 ** (attempt - 1), deadline))) break
  }
  throw new UnreachableError(`the file could not be uploaded: ${describe(lastError)}`)
}

/** Fetches a released file from the link `download` answers with, retrying what may pass. */
async function fetchStored(url: URL, deadline: number | undefined): Promise<Uint8Array> {
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    const timer = requestTimer(60_000, deadline)
    try {
      const response = await fetch(url, { signal: timer.signal })
      if (response.ok) return new Uint8Array(await response.arrayBuffer())
      await response.body?.cancel()
      if (response.status < 500) throw new StorageError(response.status, 'download_rejected', `the released file could not be downloaded: HTTP ${response.status}`)
      lastError = new Error(`storage answered HTTP ${response.status}`)
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (timer.byDeadline && timer.signal.aborted) throw new DeadlineExceeded('ran out of time downloading the released file')
      lastError = error
    }
    if (attempt < 3 && !(await backoff(500 * 2 ** (attempt - 1), deadline))) break
  }
  throw new UnreachableError(`the released file could not be downloaded: ${describe(lastError)}`)
}

/** Downloads what the scan released, following the one-time link `download` answers with. */
export async function downloadReleased(token: string, scanId: string, deadline?: number, base?: string): Promise<Uint8Array> {
  const response = await call('GET', `/scans/${encodeURIComponent(scanId)}/download`, { token, deadline, base })
  const location = response.headers.get('location')
  await response.body?.cancel()
  if (response.status !== 302 || !location) throw new ApiError(response.status, 'unexpected_response', 'download did not redirect')
  return fetchStored(new URL(location, apiBase(base)), deadline)
}
