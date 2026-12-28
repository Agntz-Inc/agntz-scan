import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

type Start = Omit<Pending, 'expires_at'> & { expires_in: number }

/** The bundle to re-run as the background poller; set by the CLI entry, unset in tests. */
export const runtime: { script: string | undefined } = { script: undefined }

const pendingPath = (host = account()) => join(configDir(), `pending-${host.replace(/[^A-Za-z0-9.-]/g, '_')}.json`)

export function pending(): Pending | null {
  try {
    const value = JSON.parse(readFileSync(pendingPath(), 'utf8')) as Pending
    return value.expires_at > Date.now() ? value : null
  } catch {
    return null
  }
}

export function clearPending(): void {
  rmSync(pendingPath(), { force: true })
}

function writePending(value: Pending): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  writeFileSync(pendingPath(), JSON.stringify(value), { mode: 0o600 })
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
    try {
      const response = await call('POST', '/cli-auth/token', { json: { device_code: value.device_code }, attempts: 1 })
      const token = (await response.json()) as TokenResponse
      const credential: Credential = {
        token: token.access_token,
        token_id: token.token_id,
        token_name: token.token_name,
        account_email: token.account_email,
        expires_at: token.expires_at,
      }
      save(credential)
      clearPending()
      return credential
    } catch (error) {
      if (!(error instanceof ApiError)) continue
      if (error.code === 'authorization_pending') continue
      if (error.code === 'slow_down') {
        interval += 5
        continue
      }
      clearPending()
      throw error
    }
  }
  clearPending()
  throw new ApiError(400, 'expired_token', 'the code expired before it was approved')
}

/**
 * For hooks, which must answer at once: reuse a sign-in already waiting, or start one,
 * open the browser and leave a detached `login --resume` polling for the Approve.
 */
export async function ensureSignInStarted(client: string): Promise<Pending> {
  let value = pending()
  if (value && alive(value.poller_pid)) return value
  if (!value) {
    value = await start(client)
    openBrowser(value.verification_uri_complete)
  }
  if (runtime.script) {
    const poller = spawn(process.execPath, [runtime.script, 'login', '--resume'], { detached: true, stdio: 'ignore', env: process.env })
    poller.unref()
    value = { ...value, poller_pid: poller.pid }
    writePending(value)
  }
  return value
}

export function signInMessage(value: Pending): string {
  return `Sign in to agntz to let Claude read this file: approve code ${value.user_code} at ${value.verification_uri_complete} (opened in your browser), then try again.`
}
