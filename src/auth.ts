import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  /** The detached `login --resume` polling for this code, when a hook started one. */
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

/** Clears the waiting sign-in, but only if it is still the one that `deviceCode` started. */
function clearPending(deviceCode: string): void {
  const current = pending()
  if (!current || current.device_code === deviceCode) rmSync(pendingPath(), { force: true })
}

function writePending(value: Pending): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const temp = `${pendingPath()}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 })
  renameSync(temp, pendingPath())
}

export async function start(client: string): Promise<Pending> {
  const started = await json<Start>('POST', '/cli-auth', { json: { client, device: hostname() } })
  const { expires_in, ...rest } = started
  const value: Pending = { ...rest, expires_at: Date.now() + expires_in * 1000 }
  writePending(value)
  return value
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
      clearPending(value.device_code)
      throw error
    }
    // The token exists now and is handed out once: storing it must not fall back into polling.
    const credential: Credential = {
      token: token.access_token,
      token_id: token.token_id,
      token_name: token.token_name,
      account_email: token.account_email,
      expires_at: token.expires_at,
    }
    clearPending(value.device_code)
    try {
      save(credential)
    } catch (error) {
      throw new StoreFailed(`approved, but the token could not be stored: ${error instanceof Error ? error.message : String(error)}`)
    }
    return credential
  }
  clearPending(value.device_code)
  throw new ApiError(400, 'expired_token', 'the code expired before it was approved')
}

/** Runs `body` while holding an exclusive lock file; a lock older than 30 s is taken over. */
async function exclusive<T>(body: () => Promise<T>): Promise<T> {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      closeSync(openSync(lockPath(), 'wx', 0o600))
      break
    } catch {
      try {
        if (Date.now() - statSync(lockPath()).mtimeMs > 30_000) rmSync(lockPath(), { force: true })
      } catch {
        // released meanwhile
      }
      if (Date.now() > deadline) throw new Error('another agntz-scan process is starting a sign-in')
      await sleep(100)
    }
  }
  try {
    return await body()
  } finally {
    rmSync(lockPath(), { force: true })
  }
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
 * For hooks, which must answer at once: reuse a sign-in already waiting, or start one, open the
 * browser and leave a detached `login --resume` polling for the Approve. Hooks running at the same
 * time share one code.
 */
export function ensureSignInStarted(client: string): Promise<Pending> {
  return exclusive(async () => {
    const value = pending()
    if (value && alive(value.poller_pid)) return value
    if (value) return spawnPoller(value)
    const started = await start(client)
    openBrowser(started.verification_uri_complete)
    return spawnPoller(started)
  })
}
