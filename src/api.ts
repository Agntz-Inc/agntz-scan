import { setTimeout as sleep } from 'node:timers/promises'
import { apiBase, VERSION } from './config.ts'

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

/** The API could not be reached, or kept failing, after every retry. */
export class UnreachableError extends Error {}

export type Upload = { method: string; url: string; fields: Record<string, string>; expires_at?: string }

export type Decision = {
  outcome: 'allow' | 'review' | 'block' | 'indeterminate'
  reasons: string[]
  recommended_artifact: 'sanitized' | 'original' | 'none'
}

export type Release = {
  allowed: boolean
  reason?: string | null
  message?: string | null
  artifact?: { type: 'original' | 'sanitized'; content_type?: string | null; filename?: string | null } | null
}

export type Scan = {
  id: string
  status: string
  filename?: string | null
  sha256?: string | null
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
}

export async function call(method: string, path: string, options: Options = {}): Promise<Response> {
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
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response: Response
    try {
      response = await fetch(apiBase() + path, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error) {
      lastError = error
      if (attempt < attempts) await sleep(500 * 2 ** (attempt - 1))
      continue
    }
    if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
      const retryAfter = Number(response.headers.get('retry-after'))
      await response.body?.cancel()
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : 500 * 2 ** (attempt - 1))
      continue
    }
    if (response.status >= 400) throw await apiError(response)
    return response
  }
  throw new UnreachableError(`${apiBase()} could not be reached: ${describe(lastError)}`)
}

async function apiError(response: Response): Promise<ApiError> {
  const requestId = response.headers.get('x-request-id') ?? undefined
  try {
    const { error } = (await response.json()) as { error?: { code?: string; message?: string; request_id?: string } }
    return new ApiError(response.status, error?.code ?? 'http_error', error?.message ?? response.statusText, error?.request_id ?? requestId)
  } catch {
    return new ApiError(response.status, 'http_error', `HTTP ${response.status}`, requestId)
  }
}

export function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message
  }
  return String(error)
}

export async function json<T>(method: string, path: string, options: Options = {}): Promise<T> {
  return (await (await call(method, path, options)).json()) as T
}

/** Posts the file to the presigned form: every field first, the file last (S3 POST policy). */
export async function upload(form: Upload, data: Uint8Array, filename: string, contentType: string): Promise<void> {
  const body = new FormData()
  for (const [name, value] of Object.entries(form.fields)) body.append(name, value)
  body.append('file', new Blob([data], { type: contentType }), filename)
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(form.url, { method: 'POST', body, signal: AbortSignal.timeout(60_000) })
      if (response.ok) return
      lastError = new Error(`upload answered HTTP ${response.status}`)
      if (response.status < 500) break
    } catch (error) {
      lastError = error
    }
    await sleep(500 * 2 ** (attempt - 1))
  }
  throw new UnreachableError(`the file could not be uploaded: ${describe(lastError)}`)
}

/** Downloads what the scan released, following the one-time link `download` answers with. */
export async function downloadReleased(token: string, scanId: string): Promise<Uint8Array> {
  const response = await call('GET', `/scans/${encodeURIComponent(scanId)}/download`, { token })
  const location = response.headers.get('location')
  await response.body?.cancel()
  if (response.status !== 302 || !location) throw new ApiError(response.status, 'unexpected_response', 'download did not redirect')
  const file = await fetch(new URL(location, apiBase()), { signal: AbortSignal.timeout(60_000) })
  if (!file.ok) throw new UnreachableError(`the released file could not be downloaded: HTTP ${file.status}`)
  return new Uint8Array(await file.arrayBuffer())
}
