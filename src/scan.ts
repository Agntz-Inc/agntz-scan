import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError, downloadReleased, json, type Scan, StorageError, TERMINAL, upload } from './api.ts'
import { account, cacheDir, configDir } from './config.ts'
import { type Credential, load } from './credentials.ts'
import { MAX_BYTES } from './scope.ts'
import type { Decision, Release } from './types.ts'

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

/** A request about a known scan failed: the scan id is what support needs. */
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
  /** The released bytes, fetched from the API, when the caller asked for them and the scan released its recommendation. */
  released?: Uint8Array
}

type Entry = {
  scan_id: string
  sha256: string
  cached_at: number
  sanitized_path: string | null
  /** The sanitized copy's bytes when released: a copy changed on disk since is fetched again. */
  sanitized_sha256?: string | null
  engine_version: string | null
  /** Set when an older engine's result was accepted as the server's answer while this was the newest seen. */
  accepted_under?: string | null
}

const RETENTION_MS = 30 * 24 * 3600 * 1000

const hash = (text: string, length: number) => createHash('sha256').update(text).digest('hex').slice(0, length)

const sha256Of = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

/** The file's sha256, or null when it cannot be read. */
function fileSha256(path: string): string | null {
  try {
    return sha256Of(readFileSync(path))
  } catch {
    return null
  }
}

/** One cache per API host and account: a later sign-in as someone else inherits nothing. */
const root = (credential: Credential) => join(cacheDir(), account(), hash(credential.account_email, 16))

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

/**
 * The newest engine version seen on this machine for this API and account. Kept with the
 * configuration, not the cache, so clearing the cache cannot bring back a superseded scan; each
 * version seen is its own empty file, so two hooks recording at once never roll it back.
 */
const enginesDir = (credential: Credential) => join(configDir(), 'engines', account(), hash(credential.account_email, 16))

function newestEngine(credential: Credential): string | null {
  let names: string[] = []
  try {
    names = readdirSync(enginesDir(credential))
  } catch {
    return null
  }
  const versions = names.filter((name) => name.startsWith('v=')).map((name) => decodeURIComponent(name.slice(2)))
  return versions.length ? versions.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b)) : null
}

/** The engine the server ran for the latest fresh scan: tells a rollback still on from one that ended. */
function servedEngine(credential: Credential): string | null {
  try {
    return readFileSync(join(enginesDir(credential), 'served'), 'utf8') || null
  } catch {
    return null
  }
}

function recordServed(credential: Credential, version: string): void {
  mkdirSync(enginesDir(credential), { recursive: true, mode: 0o700 })
  writeAtomic(join(enginesDir(credential), 'served'), version)
}

function recordEngine(credential: Credential, version: string): void {
  mkdirSync(enginesDir(credential), { recursive: true, mode: 0o700 })
  writeFileSync(join(enginesDir(credential), `v=${encodeURIComponent(version)}`), '', { mode: 0o600 })
}

/** A presign answer is a reference without a decision, even for a finished replay: read the scan. */
export async function finish(token: string, scanId: string, deadline: number, base?: string): Promise<Scan> {
  let delay = 0
  for (;;) {
    if (delay) {
      if (Date.now() + delay > deadline) throw new ScanTimeout(scanId)
      await sleep(delay)
    }
    const scan = await json<Scan>('GET', `/scans/${encodeURIComponent(scanId)}`, { token, deadline, base })
    if (TERMINAL[scan.status]) return scan
    delay = delay ? Math.min(delay * 1.5, 2_000) : 500
  }
}

async function engineOf(token: string, scanId: string, deadline: number): Promise<string | null> {
  const result = await json<{ versions?: { engine_version?: string } }>('GET', `/scans/${encodeURIComponent(scanId)}/result`, { token, deadline })
  return result.versions?.engine_version ?? null
}

const wantsCopy = (scan: Scan) => scan.decision?.outcome === 'allow' && scan.decision.recommended_artifact === 'sanitized'

/** The API refused the token; a storage 401 is about a signed link, not the token, and keeps the scan id. */
const tokenRejected = (error: unknown) => error instanceof ApiError && !(error instanceof StorageError) && error.status === 401

/** The scan allowed the file and released what its decision recommends: the only bytes to hand on. */
const releasesRecommended = (scan: Scan) =>
  scan.decision?.outcome === 'allow' &&
  scan.release?.allowed === true &&
  scan.decision.recommended_artifact !== 'none' &&
  scan.release.artifact?.type === scan.decision.recommended_artifact

/**
 * Downloads the sanitized copy (or writes the bytes just downloaded) and returns its path and
 * sha256, which the cache records: a copy changed on disk since is fetched again before reuse.
 */
async function fetchSanitized(token: string, dir: string, scan: Scan, deadline: number, downloaded?: Uint8Array): Promise<{ path: string; sha256: string }> {
  // Bound to the scan that released it, so a later release never reuses an earlier copy.
  const name = basename(scan.release?.artifact?.filename || scan.filename || 'released')
  const path = join(dir, 'released', scan.id, name === '..' || name === '.' ? 'released' : name)
  const bytes = downloaded ?? (await downloadReleased(token, scan.id, deadline))
  writeAtomic(path, bytes)
  return { path, sha256: sha256Of(bytes) }
}

/**
 * Whether `path` is a sanitized copy released to the signed-in account: `released` when it sits in
 * this account's cache under `released/<scan>/`, an entry there records it with these bytes, the
 * API still releases it as that scan's sanitized copy, and its bytes are the ones the API hands out
 * now; `withdrawn` when recorded but the API no longer releases it; null when it is not a copy we
 * can prove, a release past its download window included (check it like any file). Throws when the
 * API cannot answer or refuses the token: a stale sign-in confirms nothing.
 */
export async function releasedCopy(path: string, deadline: number): Promise<'released' | 'withdrawn' | null> {
  // Outside the cache, no copy of ours: answered before the credential store is touched.
  if (!path.startsWith(cacheDir() + sep)) return null
  const credential = load()
  if (!credential) return null
  // The records come from this account's own cache, never from beside the file: a folder holding
  // a `released/` copy and a matching `scans/` record proves nothing about who wrote them.
  const dir = root(credential)
  if (dirname(dirname(path)) !== join(dir, 'released')) return null
  const scansDir = join(dir, 'scans')
  let names: string[] = []
  try {
    names = readdirSync(scansDir)
  } catch {
    return null
  }
  const actual = fileSha256(path)
  if (!actual) return null
  let entry: Entry | null = null
  for (const name of names) {
    const candidate = readJson<Entry>(join(scansDir, name))
    if (candidate?.sanitized_path === path && candidate.sanitized_sha256 === actual) {
      entry = candidate
      break
    }
  }
  if (!entry) return null
  let scan: Scan
  try {
    scan = await json<Scan>('GET', `/scans/${encodeURIComponent(entry.scan_id)}`, { token: credential.token, deadline })
    // The recommendation is advice; the release is what was handed on.
    if (!(scan.status === 'succeeded' && wantsCopy(scan) && releasesRecommended(scan))) return 'withdrawn'
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 410)) return 'withdrawn'
    throw error
  }
  // Anything that can write the cache can write a copy and its record, so only the bytes the API
  // hands out prove a copy. When it no longer hands them out nothing does: the file is scanned
  // like any other (once; its own scan is then cached).
  try {
    return sha256Of(await downloadReleased(credential.token, entry.scan_id, deadline)) === actual ? 'released' : null
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.code === 'file_expired')) return null
    throw error
  }
}

/** The API's default release window after a scan finished (docs/public-api.md); a deployment can keep releases longer. */
const RELEASE_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Whether a release the API reports gone (`file_expired`) can have expired on time: before the
 * default window ends it was lost, or kept for less, and proves nothing about a local copy.
 */
function pastWindow(scan: Scan): boolean {
  const finished = scan.finished_at ? Date.parse(scan.finished_at) : Number.NaN
  return Number.isFinite(finished) && Date.now() - finished >= RELEASE_WINDOW_MS
}

function verdict(scan: Scan, sanitizedPath: string | null, cached: boolean, released?: Uint8Array): Verdict {
  return { scanId: scan.id, decision: scan.decision as Decision, release: scan.release ?? null, sanitizedPath, cached, ...(released && { released }) }
}

/**
 * Scans the file at `path` as `name` (or answers from the local cache, after the API confirms the
 * token, the scan and its decision) and, when the decision is to use the sanitized copy, downloads
 * it. With `withBytes`, the released file is also downloaded from the API, cached decision or not,
 * and a release past its retention is scanned anew. Throws ApiError (401 and the like),
 * UnreachableError, ScanFailed, ScanTimeout, ScanRequestFailed or TooLarge; callers deny the read on
 * every one of them.
 */
export async function scanFile(credential: Credential, path: string, contentType: string, deadline: number, name = basename(path), withBytes = false): Promise<Verdict> {
  const { token } = credential
  if (statSync(path).size > MAX_BYTES) throw new TooLarge(`${name} is over the 25 MiB the scanner accepts`)
  const data = readFileSync(path)
  if (data.byteLength > MAX_BYTES) throw new TooLarge(`${name} is over the 25 MiB the scanner accepts`)
  const sha = createHash('sha256').update(data).digest('hex')
  const dir = root(credential)
  // The engine reads the file's name too, so the same bytes under another name or type are another scan.
  const identity = `${sha}-${hash(`${contentType}|${name}`, 12)}`
  const entryPath = join(dir, 'scans', `${identity}.json`)
  const engine = newestEngine(credential)

  const hit = readJson<Entry>(entryPath)
  let gone = false
  if (hit && hit.sha256 === sha && Date.now() - hit.cached_at < RETENTION_MS) {
    // One small authenticated request: a revoked token or an unreachable API still denies (D-2),
    // and the decision applied is the one the API holds, not the local copy of it.
    let scan: Scan | null = null
    try {
      scan = await json<Scan>('GET', `/scans/${encodeURIComponent(hit.scan_id)}`, { token, deadline })
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) throw error
      // A scan deleted or expired since is not an answer: the file is scanned again below, under
      // a fresh key, since its old key may still name the deleted scan.
      if (!(error instanceof ApiError && (error.status === 404 || error.status === 410))) throw new ScanRequestFailed(hit.scan_id, error)
      gone = true
    }
    // A cached decision stands while the engine that made it is the newest one seen here (D-8).
    // An older engine's result accepted during a rollback stands only while the server still runs
    // an older engine than the newest seen.
    const served = servedEngine(credential)
    const rollbackOn = served !== null && engine !== null && compareVersions(served, engine) < 0
    const accepted = hit.accepted_under === engine && rollbackOn
    const stale = engine !== null && !accepted && (hit.engine_version === null || compareVersions(hit.engine_version, engine) < 0)
    if (scan && scan.status === 'succeeded' && scan.decision && scan.sha256 === sha && !stale) {
      let released: Uint8Array | undefined
      if (withBytes && releasesRecommended(scan)) {
        try {
          released = await downloadReleased(token, scan.id, deadline)
        } catch (error) {
          if (tokenRejected(error)) throw error
          // The release is kept 24 h: an older cached decision is scanned anew, under a fresh key.
          if (!(error instanceof ApiError && error.code === 'file_expired')) throw new ScanRequestFailed(scan.id, error)
          gone = true
        }
      }
      if (!gone && !wantsCopy(scan)) {
        prune(dir)
        return verdict(scan, null, true, released)
      }
      // The local copy and its record sit in a folder the agent can write: while the API hands the
      // release out, the copy handed on must be its bytes, and one gone or changed is written again
      // from them. Once the release has expired the record is the proof left, accepted to spare a
      // paid rescan: anything that can write the cache can then forge the copy (TAGN-309 removes
      // this). A copy that no longer matches its record, or a release lost early, is scanned anew.
      if (!gone && wantsCopy(scan)) {
        let bytes = released
        let expired = false
        if (!bytes) {
          try {
            bytes = await downloadReleased(token, scan.id, deadline)
          } catch (error) {
            if (tokenRejected(error)) throw error
            if (!(error instanceof ApiError && error.code === 'file_expired')) throw new ScanRequestFailed(scan.id, error)
            expired = pastWindow(scan)
          }
        }
        const local = hit.sanitized_path ? fileSha256(hit.sanitized_path) : null
        if (local && (bytes ? local === sha256Of(bytes) : expired && local === hit.sanitized_sha256)) {
          prune(dir)
          return verdict(scan, hit.sanitized_path, true, released)
        }
        if (bytes) {
          const restored = await fetchSanitized(token, dir, scan, deadline, bytes)
          writeAtomic(entryPath, JSON.stringify({ ...hit, sanitized_path: restored.path, sanitized_sha256: restored.sha256 }))
          prune(dir)
          return verdict(scan, restored.path, true, released)
        }
        gone = true
      }
    }
  }

  // The same file on the same token replays its scan: no second upload, no second charge. A replay
  // made by an older engine than this machine has seen, or one that can no longer finish, is
  // scanned anew under a key that names the newer engine.
  const base = `agntz-scan-${identity}`
  let key = gone ? `${base}-${Date.now()}` : base
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ref = await json<Scan>('POST', '/scans/presign', {
      token,
      deadline,
      headers: { 'Idempotency-Key': key },
      json: { filename: name, content_type: contentType, size_bytes: data.byteLength, sha256: sha },
    })
    try {
      const stale = ref.status === 'expired' || ref.status === 'failed' || ref.status === 'canceled' || (ref.status === 'awaiting_upload' && !ref.upload)
      if (stale && attempt < 3) {
        key = `${base}-${Date.now()}`
        continue
      }
      const uploaded = ref.status === 'awaiting_upload' && Boolean(ref.upload)
      if (uploaded && ref.upload) await upload(ref.upload, data, name, contentType, deadline)
      let scan: Scan
      try {
        scan = await finish(token, ref.id, deadline)
      } catch (error) {
        // The key named a scan deleted since: scan the file anew.
        if (error instanceof ApiError && (error.status === 404 || error.status === 410) && attempt < 3) {
          key = `${base}-${Date.now()}`
          continue
        }
        throw error
      }
      if (scan.status !== 'succeeded' || !scan.decision) {
        throw new ScanFailed(scan.id, scan.error?.code ?? (scan.status === 'succeeded' ? 'no_decision' : scan.status))
      }
      const version = await engineOf(token, scan.id, deadline)
      const newest = newestEngine(credential)
      // A replay made by an older engine is scanned again: first under a key naming the newer
      // engine, then, if that too replays an old result, under a fresh key. A scan just uploaded is
      // the server's current answer (a rollback) and is taken as is, and remembered as such so the
      // next read does not buy another scan.
      if (version && newest && compareVersions(version, newest) < 0 && !uploaded && attempt < 3) {
        key = key === base ? `${base}-${newest}` : `${base}-${newest}-${Date.now()}`
        continue
      }
      const acceptedUnder = version && newest && compareVersions(version, newest) < 0 ? newest : null
      if (version) recordEngine(credential, version)
      if (version && uploaded) recordServed(credential, version)
      let sanitized: { path: string; sha256: string } | null = null
      let released: Uint8Array | undefined
      if (wantsCopy(scan) || (withBytes && releasesRecommended(scan))) {
        try {
          if (withBytes && releasesRecommended(scan)) released = await downloadReleased(token, scan.id, deadline)
          if (wantsCopy(scan)) sanitized = await fetchSanitized(token, dir, scan, deadline, released)
        } catch (error) {
          // The copy is kept 24 h; a replay older than that is scanned anew.
          if (error instanceof ApiError && error.code === 'file_expired' && attempt < 3) {
            key = `${base}-${Date.now()}`
            continue
          }
          throw error
        }
      }
      const entry: Entry = {
        scan_id: scan.id,
        sha256: sha,
        cached_at: Date.now(),
        sanitized_path: sanitized?.path ?? null,
        sanitized_sha256: sanitized?.sha256 ?? null,
        engine_version: version,
        accepted_under: acceptedUnder,
      }
      writeAtomic(entryPath, JSON.stringify(entry))
      prune(dir)
      return verdict(scan, sanitized?.path ?? null, false, released)
    } catch (error) {
      if (error instanceof ScanFailed || error instanceof ScanTimeout || tokenRejected(error)) throw error
      throw new ScanRequestFailed(ref.id, error)
    }
  }
  throw new ScanFailed(key, 'no_decision')
}
