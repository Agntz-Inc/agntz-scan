// The library entry point (`import { scanned } from 'agntz-scan'`), for teams that build their own
// agent: every file it is given is scanned, and only what the scan released comes back.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { ApiError, type Decision, downloadReleased, json, type Release, type Scan, UnreachableError, upload } from './api.ts'
import { apiBase } from './config.ts'
import { finish, ScanTimeout } from './scan.ts'
import { ACCEPTED, MAX_BYTES, typeForExtension } from './scope.ts'

export type { Decision, Release } from './api.ts'

export type ScanOptions = {
  /** An agntz API token with `scans:read` and `scans:write`. Default: `AGNTZ_API_TOKEN`. */
  token?: string
  /** The scan API base. Default: `AGNTZ_API_URL`, else `https://app.agntz.io/api/public/v1`. */
  apiUrl?: string
  /** The file's name as the scan sees it. Default: the path's base name. Needed for bytes without `contentType`. */
  filename?: string
  /** The type to scan the file as; one the API accepts. Default: from the name, else the first bytes. */
  contentType?: string
  /** How long the whole call may take, upload, scan and download included. Default 300000 (5 minutes). */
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

const DEFAULT_TIMEOUT_MS = 300_000
const TOKEN_FIX = 'Create a token with scans:read and scans:write in the agntz app (Settings → API tokens) and set it in AGNTZ_API_TOKEN.'

/** Every error `scanned()` rejects with. `scanId`, `outcome` and `reasons` are set where known. */
export class AgntzScanError extends Error {
  readonly code: string
  readonly scanId: string | undefined
  readonly outcome: Decision['outcome'] | undefined
  readonly reasons: string[]
  readonly requestId: string | undefined

  constructor(
    code: string,
    message: string,
    details: { scanId?: string; outcome?: Decision['outcome']; reasons?: string[]; requestId?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = new.target.name
    this.code = code
    this.scanId = details.scanId
    this.outcome = details.outcome
    this.reasons = details.reasons ?? []
    this.requestId = details.requestId
  }
}

/** No token: neither `options.token` nor `AGNTZ_API_TOKEN` is set. */
export class MissingTokenError extends AgntzScanError {
  constructor() {
    super('missing_token', `No agntz API token: set AGNTZ_API_TOKEN (or pass options.token). ${TOKEN_FIX}`)
  }
}

/** The scan finished and did not allow the file (`review`, `block`, `indeterminate`), or released nothing. */
export class NotAllowedError extends AgntzScanError {
  readonly decision: Decision | null
  readonly release: Release | null

  constructor(scan: Scan, why?: string) {
    const decision = scan.decision ?? null
    const reasons = decision?.reasons ?? []
    const outcome = decision?.outcome
    super(
      outcome === 'allow' ? 'not_released' : (outcome ?? 'no_decision'),
      `agntz did not allow ${scan.filename ?? 'the file'} (scan ${scan.id}: ${why ?? `${outcome}, ${reasons.length ? reasons.join(', ') : 'no reasons given'}`}). Do not give it to the model.`,
      { scanId: scan.id, outcome, reasons },
    )
    this.decision = decision
    this.release = scan.release ?? null
  }
}

/** The scan ended `failed`, `canceled` or `expired` without a decision to act on; `code` names the cause. */
export class ScanFailedError extends AgntzScanError {
  constructor(scan: Scan) {
    const code = scan.status === 'failed' ? (scan.error?.code ?? 'internal_error') : scan.status === 'succeeded' ? 'no_decision' : scan.status
    super(code, `agntz scan ${scan.id} ${scan.status === 'canceled' ? 'was canceled' : `failed: ${code}`}; nothing was concluded about the file.`, {
      scanId: scan.id,
      outcome: scan.decision?.outcome ?? 'indeterminate',
      reasons: scan.decision?.reasons ?? [],
    })
  }
}

/** The call ran out of `timeoutMs` before the scan finished and its file was downloaded. */
export class ScanTimeoutError extends AgntzScanError {
  constructor(scanId: string | undefined, cause?: unknown) {
    super('timeout', `agntz ${scanId ? `scan ${scanId}` : 'scan'} did not finish in time; raise options.timeoutMs or try again.`, { scanId, cause })
  }
}

/** The API, or the storage it signs uploads and downloads for, could not be reached after retries. */
export class UnreachableApiError extends AgntzScanError {
  constructor(message: string, scanId: string | undefined, cause?: unknown) {
    super('unreachable', `${message}${scanId ? ` (scan ${scanId})` : ''}`, { scanId, cause })
  }
}

/** 401: the token is missing, unknown, revoked or expired. */
export class UnauthorizedError extends AgntzScanError {
  constructor(error: ApiError, scanId: string | undefined) {
    super(error.code, `agntz rejected the token (revoked, expired or unknown). ${TOKEN_FIX}`, { scanId, requestId: error.requestId, cause: error })
  }
}

/** 403: the token lacks a scope this call needs. */
export class ForbiddenError extends AgntzScanError {
  constructor(error: ApiError, scanId: string | undefined) {
    super(error.code, `the agntz token is not allowed to do this (${error.message}). ${TOKEN_FIX}`, { scanId, requestId: error.requestId, cause: error })
  }
}

/** 429: the token is over its per-minute request limit. */
export class RateLimitedError extends AgntzScanError {
  constructor(error: ApiError, scanId: string | undefined) {
    super(error.code, "the agntz token is over its per-minute request limit: retry in a minute, or spread the calls out (GET /me shows the limit).", {
      scanId,
      requestId: error.requestId,
      cause: error,
    })
  }
}

/** The file is over the 25 MiB the scanner accepts. */
export class TooLargeError extends AgntzScanError {
  constructor(filename: string, requestId?: string) {
    super('payload_too_large', `${filename} is over the 25 MiB agntz scans; it was not scanned.`, { requestId })
  }
}

/** The file is not of a type agntz scans; refused before anything is uploaded. */
export class UnsupportedTypeError extends AgntzScanError {
  constructor(filename: string, what: string, requestId?: string) {
    super('unsupported_media_type', `${filename}: ${what}; agntz scans PDF, PNG, JPEG, GIF, WebP, SVG, archives and text, and refuses anything else.`, { requestId })
  }
}

/** Any other error answer from the API; `code` and `status` are the API's. */
export class ApiRequestError extends AgntzScanError {
  readonly status: number

  constructor(error: ApiError, scanId: string | undefined) {
    super(error.code, `the agntz API answered HTTP ${error.status} ${error.code}: ${error.message}${scanId ? ` (scan ${scanId})` : ''}`, {
      scanId,
      requestId: error.requestId,
      cause: error,
    })
    this.status = error.status
  }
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
    if (!ACCEPTED[type]) throw new UnsupportedTypeError(filename, `${contentType} is not a type the scan API accepts`)
    return type
  }
  const type = typeForExtension(extname(filename).toLowerCase()) ?? sniff(data)
  if (!type) throw new UnsupportedTypeError(filename, 'neither its name nor its first bytes show a type agntz scans')
  return type
}

function read(input: string | Uint8Array, options: ScanOptions): { data: Uint8Array; filename: string } {
  if (typeof input === 'string') {
    const filename = options.filename || basename(input)
    if (statSync(input).size > MAX_BYTES) throw new TooLargeError(filename)
    return { data: readFileSync(input), filename }
  }
  if (!(input instanceof Uint8Array)) throw new TypeError('scanned() takes a file path or a Uint8Array')
  if (!options.filename && !options.contentType) throw new TypeError('scanned() needs options.filename or options.contentType for a Uint8Array')
  return { data: input, filename: options.filename || 'upload' }
}

/** Maps what the shared scan code throws to the library's errors. */
function translate(error: unknown, scanId: string | undefined, filename: string, deadline: number): unknown {
  if (error instanceof AgntzScanError) return error
  if (error instanceof ScanTimeout) return new ScanTimeoutError(error.scanId, error)
  if (error instanceof UnreachableError) {
    return Date.now() >= deadline ? new ScanTimeoutError(scanId, error) : new UnreachableApiError(error.message, scanId, error)
  }
  if (error instanceof ApiError) {
    if (error.status === 401) return new UnauthorizedError(error, scanId)
    if (error.status === 403) return new ForbiddenError(error, scanId)
    if (error.status === 429) return new RateLimitedError(error, scanId)
    if (error.status === 413) return new TooLargeError(filename, error.requestId)
    if (error.status === 415) return new UnsupportedTypeError(filename, error.message, error.requestId)
    return new ApiRequestError(error, scanId)
  }
  return error
}

/**
 * Scans a file (a path, or its bytes) and resolves with what the scan released and its decision.
 * Rejects with an `AgntzScanError` unless the decision is `allow` and a file was released.
 */
export async function scanFile(input: string | Uint8Array, options: ScanOptions = {}): Promise<Released> {
  const token = options.token || process.env.AGNTZ_API_TOKEN
  if (!token) throw new MissingTokenError()
  const base = apiBase(options.apiUrl)
  const { data, filename } = read(input, options)
  if (data.byteLength > MAX_BYTES) throw new TooLargeError(filename)
  // Decided before anything is sent: a type the scanner does not read is never uploaded.
  const contentType = typeOf(data, filename, options.contentType)
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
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
    if (scan.status !== 'succeeded' || !scan.decision) throw new ScanFailedError(scan)
    if (scan.decision.outcome !== 'allow') throw new NotAllowedError(scan)
    const { decision, release } = scan
    const artifact = release?.allowed ? release.artifact : null
    if (!release || !artifact || decision.recommended_artifact === 'none' || artifact.type !== decision.recommended_artifact) {
      throw new NotAllowedError(scan, 'allowed, but nothing was released')
    }
    let released: Uint8Array
    try {
      released = await downloadReleased(token, scan.id, deadline, base)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'file_blocked') throw new NotAllowedError(scan, error.message)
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
    throw translate(error, scanId, filename, deadline)
  }
}

/**
 * Scans a file (a path, or its bytes with `filename` or `contentType`) and resolves with the bytes
 * the model may see: the released file, which is the cleaned copy when the scan rebuilt it. Rejects
 * with an `AgntzScanError` unless the scan's decision is `allow`; refuse the file then.
 */
export async function scanned(input: string | Uint8Array, options: ScanOptions = {}): Promise<Uint8Array> {
  return (await scanFile(input, options)).data
}
