import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError, type Decision, downloadReleased, json, type Release, type Scan, TERMINAL, upload } from './api.ts'
import { account, cacheDir } from './config.ts'
import type { Credential } from './credentials.ts'
import { MAX_BYTES } from './scope.ts'

/** The scan finished without a decision we can act on (`failed`, `canceled`). */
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

/** A request about a scan already submitted failed: the scan id is what support needs. */
export class ScanRequestFailed extends Error {
  readonly scanId: string

  constructor(scanId: string, cause: unknown) {
    super(`scan ${scanId}`, { cause })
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
  sanitized_path: string | null
}

const RETENTION_MS = 30 * 24 * 3600 * 1000

/** One cache per API host and account: a later sign-in as someone else inherits nothing. */
function root(credential: Credential): string {
  const who = createHash('sha256').update(credential.account_email).digest('hex').slice(0, 16)
  return join(cacheDir(), account(), who)
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, data, { mode: 0o600 })
  renameSync(temp, path)
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

/** Released copies and entries past retention are deleted, at most once a day. */
function prune(dir: string): void {
  const marker = join(dir, 'pruned')
  try {
    if (Date.now() - statSync(marker).mtimeMs < 24 * 3600 * 1000) return
  } catch {
    // never pruned
  }
  for (const sub of ['scans', 'released']) {
    let names: string[] = []
    try {
      names = readdirSync(join(dir, sub))
    } catch {
      continue
    }
    for (const name of names) {
      const path = join(dir, sub, name)
      try {
        if (Date.now() - statSync(path).mtimeMs > RETENTION_MS) rmSync(path, { recursive: true, force: true })
      } catch {
        // gone already
      }
    }
  }
  writeAtomic(marker, '')
}

async function finish(token: string, scan: Scan, deadline: number): Promise<Scan> {
  // A presign answer is a reference without a decision, even for a finished replay: read the scan.
  let current = scan
  let delay = 0
  do {
    if (delay) {
      if (Date.now() + delay > deadline) throw new ScanTimeout(current.id)
      await sleep(delay)
    }
    current = await json<Scan>('GET', `/scans/${encodeURIComponent(current.id)}`, { token, deadline })
    delay = delay ? Math.min(delay * 1.5, 2_000) : 500
  } while (!TERMINAL[current.status])
  return current
}

async function fetchSanitized(token: string, dir: string, scan: Scan, deadline: number): Promise<string> {
  // Bound to the scan that released it, so a later release never reuses an earlier copy.
  const name = basename(scan.release?.artifact?.filename || scan.filename || 'released')
  const path = join(dir, 'released', scan.id, name === '..' || name === '.' ? 'released' : name)
  if (existsSync(path)) return path
  writeAtomic(path, await downloadReleased(token, scan.id, deadline))
  return path
}

/**
 * Scans the file at `path` (or answers from the local cache, after checking with the API that the
 * token still works and the scan still exists) and, when the decision is to use the sanitized copy,
 * downloads it. Throws ApiError (401 and the like), UnreachableError, ScanFailed, ScanTimeout,
 * ScanRequestFailed or TooLarge; callers deny the read on every one of them.
 */
export async function scanFile(credential: Credential, path: string, contentType: string, deadline: number): Promise<Verdict> {
  const { token } = credential
  if (statSync(path).size > MAX_BYTES) throw new TooLarge(`${basename(path)} is over the 25 MiB the scanner accepts`)
  const data = readFileSync(path)
  if (data.byteLength > MAX_BYTES) throw new TooLarge(`${basename(path)} is over the 25 MiB the scanner accepts`)
  const sha = createHash('sha256').update(data).digest('hex')
  const dir = root(credential)
  const entryPath = join(dir, 'scans', `${sha}-${createHash('sha256').update(contentType).digest('hex').slice(0, 8)}.json`)
  const enginePath = join(dir, 'engine.json')
  const engine = readJson<{ engine_version: string | null }>(enginePath)?.engine_version ?? null

  // A cached decision stands while the engine that made it is the newest one seen here (D-8).
  const hit = readJson<Entry>(entryPath)
  if (hit && Date.now() - hit.cached_at < RETENTION_MS && (engine === null || hit.engine_version === engine)) {
    // One small authenticated request: a revoked token or an unreachable API still denies (D-2).
    const scan = await json<Scan>('GET', `/scans/${encodeURIComponent(hit.scan_id)}`, { token, deadline })
    if (scan.status === 'succeeded' && (!hit.sanitized_path || existsSync(hit.sanitized_path))) {
      return { scanId: hit.scan_id, decision: hit.decision, release: hit.release, sanitizedPath: hit.sanitized_path, cached: true }
    }
  }

  // The same file, type and engine on the same token replays its scan: no second upload, no
  // second charge. A newer engine, or an old replay that can no longer finish, gets a fresh key.
  const base = `agntz-scan-${sha}-${createHash('sha256').update(`${contentType}|${engine ?? ''}`).digest('hex').slice(0, 12)}`
  let key = base
  let scan: Scan | null = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ref = await json<Scan>('POST', '/scans/presign', {
      token,
      deadline,
      headers: { 'Idempotency-Key': key },
      json: { filename: basename(path), content_type: contentType, size_bytes: data.byteLength, sha256: sha },
    })
    try {
      if (ref.status === 'awaiting_upload' && ref.upload) await upload(ref.upload, data, basename(path), contentType, deadline)
      const stale =
        ref.status === 'expired' || ref.status === 'failed' || ref.status === 'canceled' || (ref.status === 'awaiting_upload' && !ref.upload)
      if (stale && attempt === 1) {
        key = `${base}-${Date.now()}`
        continue
      }
      scan = await finish(token, ref, deadline)
      if (scan.status !== 'succeeded' || !scan.decision) {
        throw new ScanFailed(scan.id, scan.error?.code ?? (scan.status === 'succeeded' ? 'no_decision' : scan.status))
      }
      if (scan.decision.outcome === 'allow' && scan.decision.recommended_artifact === 'sanitized') {
        try {
          const sanitized = await fetchSanitized(token, dir, scan, deadline)
          return await remember(token, dir, entryPath, enginePath, scan, sanitized, deadline)
        } catch (error) {
          // The copy is kept 24 h; a replay older than that is scanned anew.
          if (error instanceof ApiError && error.code === 'file_expired' && attempt === 1) {
            key = `${base}-${Date.now()}`
            continue
          }
          throw error
        }
      }
      return await remember(token, dir, entryPath, enginePath, scan, null, deadline)
    } catch (error) {
      if (error instanceof ScanFailed || error instanceof ScanTimeout || (error instanceof ApiError && error.status === 401)) throw error
      throw new ScanRequestFailed(ref.id, error)
    }
  }
  throw new ScanFailed(scan?.id ?? 'unknown', 'no_decision')
}

async function remember(
  token: string,
  dir: string,
  entryPath: string,
  enginePath: string,
  scan: Scan,
  sanitized: string | null,
  deadline: number,
): Promise<Verdict> {
  const decision = scan.decision as Decision // checked by the caller
  let engineVersion: string | null = null
  try {
    const result = await json<{ versions?: { engine_version?: string } }>('GET', `/scans/${encodeURIComponent(scan.id)}/result`, { token, deadline })
    engineVersion = result.versions?.engine_version ?? null
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw error
  }
  // Only a newer-or-equal engine moves the marker: a replayed old scan must not roll it back.
  const known = readJson<{ engine_version: string | null }>(enginePath)?.engine_version ?? null
  if (engineVersion && (!known || compareVersions(engineVersion, known) > 0)) writeAtomic(enginePath, JSON.stringify({ engine_version: engineVersion }))
  writeAtomic(
    entryPath,
    JSON.stringify({
      scan_id: scan.id,
      decision,
      release: scan.release ?? null,
      engine_version: engineVersion,
      cached_at: Date.now(),
      sanitized_path: sanitized,
    } satisfies Entry),
  )
  prune(dir)
  return { scanId: scan.id, decision, release: scan.release ?? null, sanitizedPath: sanitized, cached: false }
}

/** Orders `media-scan/1.10.0` after `media-scan/1.9.2`. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (v.match(/\d+/g) ?? []).map(Number)
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return d
  }
  return 0
}
