import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError, call, json } from './api.ts'
import { account, configDir } from './config.ts'
import { type Credential, save } from './credentials.ts'

/** A sign-in waiting for the user to approve its code in the app (RFC 8628). */
export type Pending = {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  interval: number
  expires_at: number
  /** The process polling for this code: a foreground `login`, or the detached poller a hook started. */
  poller_pid?: number
}

type Start = Omit<Pending, 'expires_at' | 'poller_pid'> & { expires_in: number }

/** The bundle to re-run as the background poller; set by the CLI entry, unset in tests. */
export const runtime: { script: string | undefined } = { script: undefined }

/** The token was minted but could not be stored: the code is spent, so polling again cannot help. */
export class StoreFailed extends Error {}

const slug = () => account().replace(/[^A-Za-z0-9.-]/g, '_')
const pendingPath = () => join(configDir(), `pending-${slug()}.json`)
const lockPath = () => join(configDir(), `pending-${slug()}.lock`)
const errorPath = () => join(configDir(), `sign-in-error-${slug()}.txt`)

/** A background sign-in that failed leaves its reason for the next hook to show, once. */
export function recordSignInError(message: string): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  writeFileSync(errorPath(), message, { mode: 0o600 })
}

export function takeSignInError(): string | null {
  try {
    const message = readFileSync(errorPath(), 'utf8')
    rmSync(errorPath(), { force: true })
    return message
  } catch {
    return null
  }
}

export function pending(): Pending | null {
  try {
    const value = JSON.parse(readFileSync(pendingPath(), 'utf8')) as Pending
    return value.expires_at > Date.now() ? value : null
  } catch {
    return null
  }
}

function writePending(value: Pending): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const temp = `${pendingPath()}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 })
  renameSync(temp, pendingPath())
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Runs `body` holding the sign-in lock. The lock file names its owner's process; it is stale only
 * when that process is gone, and a stale lock is taken over by renaming it away, which exactly one
 * waiter can do. A live owner's lock is never removed by anyone else. Every read-modify-write of
 * the pending sign-in goes through here.
 */
async function exclusive<T>(deadline: number, body: () => Promise<T> | T): Promise<T> {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const owner = `${process.pid}:${randomUUID()}`
  for (;;) {
    try {
      writeFileSync(lockPath(), owner, { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      // Only an existing lock means wait; anything else (an unwritable directory) is reported.
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      let holder = ''
      try {
        holder = readFileSync(lockPath(), 'utf8')
      } catch (readError) {
        if (readError instanceof Error && 'code' in readError && readError.code === 'ENOENT') continue // released meanwhile
        throw readError
      }
      // An empty lock is one being written, unless it has stayed empty (its writer died).
      let stale = holder ? !alive(Number(holder.split(':')[0])) : false
      if (!holder) {
        // A lock is written right after it is created; one still empty after 10 s lost its writer.
        try {
          stale = Date.now() - statSync(lockPath()).mtimeMs > 10_000
        } catch (statError) {
          if (statError instanceof Error && 'code' in statError && statError.code === 'ENOENT') continue
          throw statError
        }
      }
      if (stale) {
        const aside = `${lockPath()}.${randomUUID()}`
        try {
          renameSync(lockPath(), aside)
        } catch (renameError) {
          if (renameError instanceof Error && 'code' in renameError && renameError.code === 'ENOENT') continue // another waiter took it
          throw renameError
        }
        try {
          // Moved a fresh lock after all: put it back without replacing a newer one.
          if (readFileSync(aside, 'utf8') !== holder) linkSync(aside, lockPath())
        } catch {
          // a newer lock is in place
        }
        rmSync(aside, { force: true })
        continue
      }
      if (Date.now() + 100 > deadline) throw new Error('another agntz-scan process is starting a sign-in')
      await sleep(100)
    }
  }
  try {
    return await body()
  } finally {
    try {
      if (readFileSync(lockPath(), 'utf8') === owner) rmSync(lockPath(), { force: true })
    } catch {
      // already gone
    }
  }
}

/** Clears the waiting sign-in, but only if it is still the one that `deviceCode` started. */
function clearPending(deviceCode: string): Promise<void> {
  return exclusive(Date.now() + 15_000, () => {
    const current = pending()
    if (!current || current.device_code === deviceCode) rmSync(pendingPath(), { force: true })
  })
}

async function start(client: string, deadline: number): Promise<Pending> {
  const started = await json<Start>('POST', '/cli-auth', { json: { client, device: hostname() }, deadline })
  const { expires_in, ...rest } = started
  return { ...rest, expires_at: Date.now() + expires_in * 1000 }
}

export function openBrowser(url: string): void {
  if (process.env.AGNTZ_SCAN_NO_BROWSER) return
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
        : ['xdg-open', [url]]
  try {
    spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
  } catch {
    // No browser here (SSH, container): the code and link are shown instead.
  }
}

type TokenResponse = {
  access_token: string
  token_id: string
  token_name: string
  account_email: string
  expires_at: string | null
}

/** Polls until the code is approved, denied or expired; stores the token on approval. */
export async function waitForApproval(value: Pending): Promise<Credential> {
  let interval = value.interval
  while (Date.now() < value.expires_at) {
    await sleep(interval * 1000)
    let token: TokenResponse
    try {
      const response = await call('POST', '/cli-auth/token', { json: { device_code: value.device_code }, attempts: 1 })
      token = (await response.json()) as TokenResponse
    } catch (error) {
      if (!(error instanceof ApiError)) continue // a network blip: the code is still waiting
      if (error.code === 'authorization_pending') continue
      if (error.code === 'slow_down') {
        interval += 5
        continue
      }
      await clearPending(value.device_code).catch(() => {})
      throw error
    }
    // The token exists now and is handed out once: store it first, and never poll again.
    const credential: Credential = {
      token: token.access_token,
      token_id: token.token_id,
      token_name: token.token_name,
      account_email: token.account_email,
      expires_at: token.expires_at,
    }
    try {
      save(credential)
    } catch (error) {
      await clearPending(value.device_code).catch(() => {})
      throw new StoreFailed(`approved, but the token could not be stored: ${error instanceof Error ? error.message : String(error)}`)
    }
    await clearPending(value.device_code).catch(() => {})
    return credential
  }
  await clearPending(value.device_code).catch(() => {})
  throw new ApiError(400, 'expired_token', 'the code expired before it was approved')
}

/**
 * A foreground `agntz-scan login`. Reuses a code already waiting, so the browser shows one; when
 * another live process polls for it, `owner` is false and this process only watches for the token
 * that process stores. Otherwise this process polls, and hooks running meanwhile reuse its code.
 */
export async function beginLogin(client: string): Promise<{ pending: Pending; owner: boolean }> {
  return exclusive(Date.now() + 30_000, async () => {
    const existing = pending()
    if (existing && alive(existing.poller_pid) && existing.poller_pid !== process.pid) return { pending: existing, owner: false }
    const value = { ...(existing ?? (await start(client, Date.now() + 30_000))), poller_pid: process.pid }
    writePending(value)
    return { pending: value, owner: true }
  })
}

/** Starts the detached poller for `value`, handing it the device code on stdin, never in argv. */
function spawnPoller(value: Pending): Pending {
  if (!runtime.script) return value
  const poller = spawn(process.execPath, [runtime.script, 'login', '--resume'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: process.env })
  poller.stdin?.end(JSON.stringify(value))
  poller.unref()
  const owned = { ...value, poller_pid: poller.pid }
  writePending(owned)
  return owned
}

/**
 * For hooks, which must answer within `deadline`: reuse a sign-in already waiting, or start one,
 * open the browser and leave a detached `login --resume` polling for the Approve. Hooks and a
 * foreground login running at the same time share one code.
 */
export function ensureSignInStarted(client: string, deadline: number): Promise<Pending> {
  return exclusive(deadline, async () => {
    const value = pending()
    if (value && alive(value.poller_pid)) return value
    if (value) return spawnPoller(value)
    const started = await start(client, deadline)
    writePending(started)
    openBrowser(started.verification_uri_complete)
    return spawnPoller(started)
  })
}
