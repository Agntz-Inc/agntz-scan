import { homedir } from 'node:os'
import { join } from 'node:path'

export const VERSION = '0.2.4'
export const PROD_API = 'https://app.agntz.io/api/public/v1'
export const MARKETPLACE = 'Agntz-Inc/agntz-scan'
export const SUPPORT = 'support@agntz.io'

/**
 * The public scan API this process talks to: `override` (a library caller's `apiUrl`), else
 * `AGNTZ_API_URL` (DEV or a test server), else PROD.
 */
export function apiBase(override?: string): string {
  return (override || process.env.AGNTZ_API_URL || PROD_API).replace(/\/+$/, '')
}

/** Credentials and pending sign-ins are kept per API host, so DEV and PROD never share a token. */
export function account(base = apiBase()): string {
  return new URL(base).host
}

function windowsDir(variable: string): string | undefined {
  return process.platform === 'win32' ? process.env[variable] : undefined
}

export function configDir(): string {
  if (process.env.AGNTZ_SCAN_HOME) return join(process.env.AGNTZ_SCAN_HOME, 'config')
  const base = windowsDir('APPDATA') ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  return join(base, 'agntz-scan')
}

export function cacheDir(): string {
  if (process.env.AGNTZ_SCAN_HOME) return join(process.env.AGNTZ_SCAN_HOME, 'cache')
  const base =
    windowsDir('LOCALAPPDATA') ??
    process.env.XDG_CACHE_HOME ??
    (process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : join(homedir(), '.cache'))
  return join(base, 'agntz-scan')
}

/** Seconds a hook waits for one scan before it gives up and denies the read. */
export function scanDeadlineMs(): number {
  const seconds = Number(process.env.AGNTZ_SCAN_TIMEOUT_SECONDS)
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 150) * 1000
}
