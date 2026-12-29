// The library entry point (`import { scanned } from 'agntz-scan'`), for teams that build their own
// agent: every file it is given is scanned, and only what the scan released comes back.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { ApiError, call, DeadlineExceeded, downloadReleased, json, type Scan, StorageError, UnreachableError, upload } from './api.ts'
import { apiBase } from './config.ts'
import { finish, ScanTimeout } from './scan.ts'
import { ACCEPTED, MAX_BYTES, typeForExtension } from './scope.ts'
import type { Decision, Release } from './types.ts'

export type { Decision, Release, ReleaseArtifact } from './types.ts'

export type ScanOptions = {
  /** An agntz API token with `scans:read` and `scans:write`. Default: `AGNTZ_API_TOKEN`. */
  token?: string
  /** The scan API base. Default: `AGNTZ_API_URL`, else `https://app.agntz.io/api/public/v1`. */
  apiUrl?: string
  /** The file's name as the scan sees it. Default: the path's base name, or `upload` for bytes. */
  filename?: string
  /** The type to scan the file as; one the API accepts. Default: from the name, else the first bytes. */
  contentType?: string
  /** How long the whole call may take, from reading the file to downloading what was released. Default 300000 (5 minutes). */
  timeoutMs?: number
}

/** What a scan released: the bytes a model may see, and what the scan said about them. */
export type Released = {
  data: Uint8Array
  scanId: string
  decision: Decision
  release: Release
  /** The released file's type: a cleaned copy can differ from the upload (an SVG comes back as PNG). */
  contentType: string
  /** The released file's name, with the copy's extension when it is a cleaned copy. */
  filename: string
}

/** What an `AgntzScanError` knows about the failure; every field is optional. */
export type ErrorDetails = {
  scanId?: string
  outcome?: Decision['outcome']
  reasons?: string[]
  requestId?: string
  /** The HTTP status of the answer that failed, when there was one. */
  status?: number
  cause?: unknown
}

const DEFAULT_TIMEOUT_MS = 300_000
const TOKEN_FIX = 'Create a token with scans:read and scans:write in the agntz app (Settings → API tokens) and set it in AGNTZ_API_TOKEN.'

/** Every error `scanned()` rejects with. `scanId`, `outcome` and `reasons` are set where known. */
export class AgntzScanError extends Error {
  override name = 'AgntzScanError'
  readonly code: string
  readonly scanId: string | undefined
  readonly outcome: Decision['outcome'] | undefined
  readonly reasons: string[]
  readonly requestId: string | undefined
  readonly status: number | undefined

  constructor(code: string, message: string, details: ErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.code = code
    this.scanId = details.scanId
    this.outcome = details.outcome
    this.reasons = details.reasons ?? []
    this.requestId = details.requestId
    this.status = details.status
  }
}

/** The input could not be read: a missing path, a directory, a file without read permission. */
export class InputError extends AgntzScanError {
  override name = 'InputError'
}

/** No token: neither `options.token` nor `AGNTZ_API_TOKEN` is set. */
export class MissingTokenError extends AgntzScanError {
  override name = 'MissingTokenError'
}

/** The scan finished and did not allow the file (`review`, `block`, `indeterminate`), or released nothing. */
export class NotAllowedError extends AgntzScanError {
  override name = 'NotAllowedError'
  readonly decision: Decision | null
  readonly release: Release | null

  constructor(code: string, message: string, details: ErrorDetails & { decision?: Decision | null; release?: Release | null } = {}) {
    super(code, message, details)
    this.decision = details.decision ?? null
    this.release = details.release ?? null
  }
}

/** The scan ended `failed`, `canceled` or `expired` without a decision to act on; `code` names the cause. */
export class ScanFailedError extends AgntzScanError {
  override name = 'ScanFailedError'
}

/** The call ran out of `timeoutMs` before the file was read, scanned and what was released downloaded. */
export class ScanTimeoutError extends AgntzScanError {
  override name = 'ScanTimeoutError'
}

/** The API, or the storage it signs uploads and downloads for, could not be reached after retries. */
export class UnreachableApiError extends AgntzScanError {
  override name = 'UnreachableApiError'
}

/** 401: the token is unknown, revoked or expired. */
export class UnauthorizedError extends AgntzScanError {
  override name = 'UnauthorizedError'
}

/** 403: the token lacks a scope this call needs. */
export class ForbiddenError extends AgntzScanError {
  override name = 'ForbiddenError'
}

/** 429: the token is over its per-minute request limit. */
export class RateLimitedError extends AgntzScanError {
  override name = 'RateLimitedError'
}

/** The file is over the 25 MiB the scanner accepts. */
export class TooLargeError extends AgntzScanError {
  override name = 'TooLargeError'
}

/** The file is not of a type agntz scans; refused before anything is uploaded. */
export class UnsupportedTypeError extends AgntzScanError {
  override name = 'UnsupportedTypeError'
}

/** Any other error answer from the API or its storage; `code` and `status` are theirs. */
export class ApiRequestError extends AgntzScanError {
  override name = 'ApiRequestError'
  declare readonly status: number

  constructor(code: string, message: string, details: ErrorDetails & { status: number }) {
    super(code, message, details)
  }
}

const tooLarge = (filename: string, requestId?: string) =>
  new TooLargeError('payload_too_large', `${filename} is over the 25 MiB agntz scans; it was not scanned.`, { requestId, status: requestId ? 413 : undefined })

const unsupported = (filename: string, what: string, requestId?: string) =>
  new UnsupportedTypeError(
    'unsupported_media_type',
    `${filename}: ${what}; agntz scans PDF, PNG, JPEG, GIF, WebP, SVG, archives and text, and refuses anything else.`,
    { requestId },
  )

const timedOut = (scanId: string | undefined, cause?: unknown) =>
  new ScanTimeoutError('timeout', `agntz ${scanId ? `scan ${scanId}` : 'scan'} did not finish in time; raise options.timeoutMs or try again.`, { scanId, cause })

function notAllowed(scan: Scan, why?: string): NotAllowedError {
  const decision = scan.decision ?? null
  const reasons = decision?.reasons ?? []
  const outcome = decision?.outcome
  return new NotAllowedError(
    outcome === 'allow' ? 'not_released' : (outcome ?? 'no_decision'),
    `agntz did not allow ${scan.filename ?? 'the file'} (scan ${scan.id}: ${why ?? `${outcome}, ${reasons.length ? reasons.join(', ') : 'no reasons given'}`}). Do not give it to the model.`,
    { scanId: scan.id, outcome, reasons, decision, release: scan.release ?? null },
  )
}

function scanFailed(scan: Scan): ScanFailedError {
  const code = scan.status === 'failed' ? (scan.error?.code ?? 'internal_error') : scan.status === 'succeeded' ? 'no_decision' : scan.status
  return new ScanFailedError(code, `agntz scan ${scan.id} ${scan.status === 'canceled' ? 'was canceled' : `failed: ${code}`}; nothing was concluded about the file.`, {
    scanId: scan.id,
    outcome: scan.decision?.outcome ?? 'indeterminate',
    reasons: scan.decision?.reasons ?? [],
  })
}

const startsWith = (data: Uint8Array, bytes: number[], at = 0) => bytes.every((byte, i) => data[at + i] === byte)
const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))

/** The type the first bytes show, or null when they show none the scanner accepts. */
function sniff(data: Uint8Array): string | null {
  if (startsWith(data, ascii('%PDF-'))) return 'application/pdf'
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(data, ascii('GIF87a')) || startsWith(data, ascii('GIF89a'))) return 'image/gif'
  if (startsWith(data, ascii('RIFF')) && startsWith(data, ascii('WEBP'), 8)) return 'image/webp'
  const archive =
    startsWith(data, ascii('PK\x03\x04')) ||
    startsWith(data, ascii('PK\x05\x06')) ||
    startsWith(data, [0x1f, 0x8b]) ||
    startsWith(data, ascii('BZh')) ||
    startsWith(data, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) ||
    startsWith(data, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) ||
    startsWith(data, ascii('Rar!\x1a\x07')) ||
    startsWith(data, ascii('ustar'), 257)
  // An archive declares no type: the engine opens it by its bytes.
  if (archive) return 'application/octet-stream'
  if (data.includes(0)) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return null
  }
  const svg = /^\uFEFF?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:(?:<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^[>]*(?:\[[\s\S]*?\])?\s*>)\s*)*<svg[\s>/]/i
  return svg.test(text.slice(0, 64 * 1024)) ? 'image/svg+xml' : 'text/plain'
}

/** The type to scan the file as: the caller's, else its extension's, else its bytes'. Throws for any other. */
function typeOf(data: Uint8Array, filename: string, contentType: string | undefined): string {
  if (contentType !== undefined) {
    const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!Object.hasOwn(ACCEPTED, type)) throw unsupported(filename, `${contentType} is not a type the scan API accepts`)
    return type
  }
  const type = typeForExtension(extname(filename).toLowerCase()) ?? sniff(data)
  if (!type) throw unsupported(filename, 'neither its name nor its first bytes show a type agntz scans')
  return type
}

const unreadable = (path: string, error: unknown) =>
  new InputError((error as NodeJS.ErrnoException).code ?? 'unreadable', `${path} could not be read: ${(error as Error).message}`, { cause: error })

/** The longest delay `setTimeout` honours; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * Reads a regular file into one buffer without blocking the event loop, under the deadline. Anything
 * else (a pipe, socket, device or directory) is refused before it is opened, so no read can be left
 * pending past the call.
 */
async function readPath(path: string, filename: string, deadline: number): Promise<Uint8Array> {
  const notAFile = () => new InputError('not_a_file', `${path} is not a regular file (a pipe, socket or device); pass its bytes instead`)
  let abandoned = false
  // Everything from the first file-system call on runs under the deadline: a stat on a stalled
  // mount must not outlast timeoutMs either.
  const reading = (async () => {
    const info = await stat(path).catch((error: unknown) => {
      throw unreadable(path, error)
    })
    if (info.isDirectory()) throw new InputError('EISDIR', `${path} is a directory, not a file`)
    if (!info.isFile()) throw notAFile()
    if (info.size > MAX_BYTES) throw tooLarge(filename)
    if (abandoned) throw timedOut(undefined)
    // Non-blocking, so a path swapped for a pipe since the stat cannot hold the open.
    const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch((error: unknown) => {
      throw unreadable(path, error)
    })
    try {
      const opened = await handle.stat()
      if (!opened.isFile()) throw notAFile()
      if (opened.size > MAX_BYTES) throw tooLarge(filename)
      const read = (buffer: Uint8Array, offset: number, position: number) =>
        handle.read(buffer, offset, buffer.length - offset, position).catch((error: unknown) => {
          throw unreadable(path, error)
        })
      const data = new Uint8Array(opened.size)
      let total = 0
      while (total < data.length && !abandoned) {
        const { bytesRead } = await read(data, total, total)
        if (!bytesRead) break
        total += bytesRead
      }
      // One byte past what the stat promised means the file grew while it was read.
      if (!abandoned && (await read(new Uint8Array(1), 0, total)).bytesRead) throw new InputError('changed', `${path} grew while it was being read`)
      return data.subarray(0, total)
    } finally {
      await handle.close().catch(() => {})
    }
  })()
  // Abandoned at the deadline; its own failure later must not surface as an unhandled rejection.
  reading.catch(() => {})
  const left = deadline - Date.now()
  if (left > MAX_TIMER_MS) return reading
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timedOut(undefined)), Math.max(0, left))
  })
  try {
    return await Promise.race([reading, expired])
  } finally {
    abandoned = true
    clearTimeout(timer)
  }
}

/** Maps what the shared scan code throws to the library's errors. */
function translate(error: unknown, scanId: string | undefined, filename: string): unknown {
  if (error instanceof AgntzScanError) return error
  if (error instanceof ScanTimeout) return timedOut(error.scanId, error)
  if (error instanceof DeadlineExceeded) return timedOut(scanId, error)
  if (error instanceof UnreachableError) return new UnreachableApiError('unreachable', `${error.message}${scanId ? ` (scan ${scanId})` : ''}`, { scanId, cause: error })
  if (error instanceof StorageError) {
    return new ApiRequestError(error.code, `${error.message}${scanId ? ` (scan ${scanId})` : ''}`, { scanId, status: error.status, cause: error })
  }
  if (error instanceof ApiError) {
    const details = { scanId, requestId: error.requestId, status: error.status, cause: error }
    if (error.status === 401) return new UnauthorizedError(error.code, `agntz rejected the token (revoked, expired or unknown). ${TOKEN_FIX}`, details)
    if (error.status === 403) return new ForbiddenError(error.code, `the agntz token is not allowed to do this (${error.message}). ${TOKEN_FIX}`, details)
    if (error.status === 429) {
      return new RateLimitedError(error.code, 'the agntz token is over its per-minute request limit: retry in a minute, or spread the calls out (GET /me shows the limit).', details)
    }
    if (error.status === 413) return tooLarge(filename, error.requestId)
    if (error.status === 415) return unsupported(filename, error.message, error.requestId)
    return new ApiRequestError(error.code, `the agntz API answered HTTP ${error.status} ${error.code}: ${error.message}${scanId ? ` (scan ${scanId})` : ''}`, details)
  }
  return error
}

/**
 * Scans a file (a path, or its bytes) and resolves with what the scan released and its decision.
 * Rejects with an `AgntzScanError` unless the decision is `allow` and a file was released.
 */
export async function scanFile(input: string | Uint8Array, options: ScanOptions = {}): Promise<Released> {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const token = options.token || process.env.AGNTZ_API_TOKEN
  if (!token) throw new MissingTokenError('missing_token', `No agntz API token: set AGNTZ_API_TOKEN (or pass options.token). ${TOKEN_FIX}`)
  const base = apiBase(options.apiUrl)
  let data: Uint8Array
  let filename: string
  if (typeof input === 'string') {
    filename = options.filename || basename(input)
    data = await readPath(input, filename, deadline)
  } else if (input instanceof Uint8Array) {
    filename = options.filename || 'upload'
    data = input
  } else {
    throw new InputError('invalid_input', 'scanned() takes a file path or a Uint8Array')
  }
  if (data.byteLength > MAX_BYTES) throw tooLarge(filename)
  // Decided before anything is sent: a type the scanner does not read is never uploaded.
  const contentType = typeOf(data, filename, options.contentType)
  let scanId: string | undefined
  try {
    // A fresh key per call: retries inside it are safe, and every call is its own scan.
    const ref = await json<Scan>('POST', '/scans/presign', {
      token,
      base,
      deadline,
      headers: { 'Idempotency-Key': `agntz-scan-${randomUUID()}` },
      json: { filename, content_type: contentType, size_bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') },
    })
    scanId = ref.id
    if (ref.status === 'awaiting_upload' && ref.upload) await upload(ref.upload, data, filename, contentType, deadline)
    const scan = await finish(token, ref.id, deadline, base)
    if (scan.status !== 'succeeded' || !scan.decision) throw scanFailed(scan)
    if (scan.decision.outcome !== 'allow') throw notAllowed(scan)
    const { decision, release } = scan
    const artifact = release?.allowed ? release.artifact : null
    if (!release || !artifact || decision.recommended_artifact === 'none' || artifact.type !== decision.recommended_artifact) {
      throw notAllowed(scan, 'allowed, but nothing was released')
    }
    let released: Uint8Array
    try {
      released = await downloadReleased(token, scan.id, deadline, base)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'file_blocked') throw notAllowed(scan, error.message)
      throw error
    }
    return {
      data: released,
      scanId: scan.id,
      decision,
      release,
      contentType: artifact.content_type || (artifact.type === 'original' ? contentType : 'application/octet-stream'),
      filename: artifact.filename || filename,
    }
  } catch (error) {
    const failure = translate(error, scanId, filename)
    // A scan given up on is asked to cancel, so it is not finished (and charged) for nobody. Best
    // effort and not waited for: the caller hears the timeout now, whatever the cancel answers.
    if (failure instanceof ScanTimeoutError && scanId) {
      void call('POST', `/scans/${encodeURIComponent(scanId)}/cancel`, { token, base, attempts: 1, deadline: Date.now() + 5_000 })
        .then((response) => response.body?.cancel())
        .catch(() => {})
    }
    throw failure
  }
}

/**
 * Scans a file (a path, or its bytes) and resolves with the bytes the model may see: the released
 * file, which is the cleaned copy when the scan rebuilt it. Rejects with an `AgntzScanError` unless
 * the scan's decision is `allow`; refuse the file then.
 */
export async function scanned(input: string | Uint8Array, options: ScanOptions = {}): Promise<Uint8Array> {
  return (await scanFile(input, options)).data
}
