import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError, type Decision, downloadReleased, json, type Release, type Scan, TERMINAL, upload } from './api.ts'
import { account, cacheDir, scanDeadlineMs } from './config.ts'
import { MAX_BYTES } from './scope.ts'

/** The scan finished without a decision we can act on (`failed`, `canceled`, no decision). */
export class ScanFailed extends Error {
  readonly scanId: string
  readonly code: string

  constructor(scanId: string, code: string) {
    super(`scan ${scanId} ended ${code}`)
    this.scanId = scanId
    this.code = code
  }
}

/** The scan did not finish before the hook's deadline. */
export class ScanTimeout extends Error {
  readonly scanId: string

  constructor(scanId: string) {
    super(`scan ${scanId} did not finish in time`)
    this.scanId = scanId
  }
}

export class TooLarge extends Error {}

export type Verdict = {
  scanId: string
  decision: Decision
  release: Release | null
  /** The released sanitized copy on disk, when the decision recommends it. */
  sanitizedPath: string | null
  cached: boolean
}

type Entry = {
  scan_id: string
  decision: Decision
  release: Release | null
  engine_version: string | null
  cached_at: number
  sanitized_name: string | null
}

const RETENTION_MS = 30 * 24 * 3600 * 1000

const root = () => join(cacheDir(), account())
const entryPath = (sha: string) => join(root(), 'scans', `${sha}.json`)
const enginePath = () => join(root(), 'engine.json')

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 })
  renameSync(temp, path)
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

/**
 * A cached decision stands while the engine that made it is the newest one this machine has
 * seen (D-8): results are comparable only when the versions match.
 */
function cached(sha: string): Entry | null {
  const entry = readJson<Entry>(entryPath(sha))
  if (!entry || Date.now() - entry.cached_at > RETENTION_MS) return null
  const engine = readJson<{ engine_version: string | null }>(enginePath())
  if (engine && entry.engine_version !== engine.engine_version) return null
  return entry
}

function sanitizedPath(sha: string, name: string): string {
  return join(root(), 'released', sha, name)
}

async function fetchSanitized(token: string, sha: string, scan: { id: string; filename?: string | null }, release: Release | null): Promise<string> {
  const name = basename(release?.artifact?.filename || scan.filename || `${sha}.bin`)
  const path = sanitizedPath(sha, name)
  if (existsSync(path)) return path
  const data = await downloadReleased(token, scan.id)
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(path, data, { mode: 0o600 })
  return path
}

async function submit(token: string, path: string, contentType: string, data: Uint8Array, sha: string, key: string): Promise<Scan> {
  const scan = await json<Scan>('POST', '/scans/presign', {
    token,
    headers: { 'Idempotency-Key': key },
    json: { filename: basename(path), content_type: contentType, size_bytes: data.byteLength, sha256: sha },
  })
  if (scan.status === 'awaiting_upload' && scan.upload) await upload(scan.upload, data, basename(path), contentType)
  return scan
}

async function finish(token: string, scan: Scan, deadline: number): Promise<Scan> {
  let current = scan
  let delay = 500
  while (!TERMINAL[current.status]) {
    if (Date.now() + delay > deadline) throw new ScanTimeout(current.id)
    await sleep(delay)
    delay = Math.min(delay * 1.5, 2_000)
    current = await json<Scan>('GET', `/scans/${encodeURIComponent(current.id)}`, { token })
  }
  return current
}

/**
 * Scans the file at `path` (or answers from the local cache) and, when the decision is to use the
 * sanitized copy, downloads that copy. Throws ApiError (401 and the like), UnreachableError,
 * ScanFailed, ScanTimeout or TooLarge; callers deny the read on every one of them.
 */
export async function scanFile(token: string, path: string, contentType: string): Promise<Verdict> {
  const data = readFileSync(path)
  if (data.byteLength > MAX_BYTES) throw new TooLarge(`${basename(path)} is over the 25 MiB the scanner accepts`)
  const sha = createHash('sha256').update(data).digest('hex')

  const hit = cached(sha)
  if (hit && hit.decision.recommended_artifact !== 'sanitized') {
    return { scanId: hit.scan_id, decision: hit.decision, release: hit.release, sanitizedPath: null, cached: true }
  }
  if (hit && hit.sanitized_name && existsSync(sanitizedPath(sha, hit.sanitized_name))) {
    return { scanId: hit.scan_id, decision: hit.decision, release: hit.release, sanitizedPath: sanitizedPath(sha, hit.sanitized_name), cached: true }
  }

  const deadline = Date.now() + scanDeadlineMs()
  // The same file on the same token replays its scan: no second upload, no second charge.
  // A replayed scan past retention, or whose released copy is gone (kept 24 h), is scanned anew.
  let key = `agntz-scan-${sha}`
  let scan: Scan
  let sanitized: string | null = null
  for (let attempt = 1; ; attempt++) {
    scan = await submit(token, path, contentType, data, sha, key)
    // A replay that is already expired or failed is an old scan: this read gets a fresh one.
    if (attempt === 1 && (scan.status === 'expired' || scan.status === 'failed' || scan.status === 'canceled')) {
      key = `agntz-scan-${sha}-${Date.now()}`
      continue
    }
    scan = await finish(token, scan, deadline)
    if (scan.status !== 'succeeded' || !scan.decision) {
      throw new ScanFailed(scan.id, scan.error?.code ?? (scan.status === 'succeeded' ? 'no_decision' : scan.status))
    }
    if (scan.decision.outcome !== 'allow' || scan.decision.recommended_artifact !== 'sanitized') break
    try {
      sanitized = await fetchSanitized(token, sha, scan, scan.release ?? null)
      break
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'file_expired' && attempt === 1)) throw error
      key = `agntz-scan-${sha}-${Date.now()}`
    }
  }
  const decision = scan.decision as Decision // the loop leaves only with a decision
  const release = scan.release ?? null

  let engineVersion: string | null = null
  try {
    const result = await json<{ versions?: { engine_version?: string } }>('GET', `/scans/${encodeURIComponent(scan.id)}/result`, { token })
    engineVersion = result.versions?.engine_version ?? null
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw error
  }
  if (engineVersion) writeJson(enginePath(), { engine_version: engineVersion })
  writeJson(entryPath(sha), {
    scan_id: scan.id,
    decision,
    release,
    engine_version: engineVersion,
    cached_at: Date.now(),
    sanitized_name: sanitized ? basename(sanitized) : null,
  } satisfies Entry)

  return { scanId: scan.id, decision, release, sanitizedPath: sanitized, cached: false }
}
