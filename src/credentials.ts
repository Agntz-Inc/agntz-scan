import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { account, configDir } from './config.ts'

/** What the terminal sign-in hands back, kept per API host. */
export type Credential = {
  token: string
  token_id: string
  token_name: string
  account_email: string
  expires_at: string | null
}

export type Store = 'keychain' | 'secret-service' | 'file'

const SERVICE = 'agntz-scan'

function run(command: string, args: string[], input?: string) {
  return spawnSync(command, args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000 })
}

/**
 * Where tokens are kept: the macOS Keychain, the Secret Service on Linux (`secret-tool`),
 * else a file only this user can read. `AGNTZ_SCAN_CREDENTIAL_STORE=file` forces the file.
 */
export function store(): Store {
  const forced = process.env.AGNTZ_SCAN_CREDENTIAL_STORE
  if (forced === 'file' || forced === 'keychain' || forced === 'secret-service') return forced
  if (process.platform === 'darwin') return 'keychain'
  // secret-tool has no --version; a search exits 0 when the service answers (with or without
  // matches) and 1 when it cannot reach a keyring.
  if (process.platform === 'linux' && process.env.DBUS_SESSION_BUS_ADDRESS) {
    const probe = run('secret-tool', ['search', 'service', SERVICE, 'account', '__probe__'])
    if (!probe.error && probe.status === 0) return 'secret-service'
  }
  return 'file'
}

const filePath = () => join(configDir(), 'credentials.json')

function readFile(): Record<string, Credential> {
  try {
    return JSON.parse(readFileSync(filePath(), 'utf8')) as Record<string, Credential>
  } catch {
    return {}
  }
}

function writeFile(all: Record<string, Credential>): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const temp = `${filePath()}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(all, null, 2), { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, filePath())
}

function parse(secret: string | undefined): Credential | null {
  if (!secret) return null
  try {
    return JSON.parse(Buffer.from(secret.trim(), 'base64').toString('utf8')) as Credential
  } catch {
    return null
  }
}

export function load(host = account()): Credential | null {
  switch (store()) {
    case 'keychain': {
      const result = run('security', ['find-generic-password', '-s', SERVICE, '-a', host, '-w'])
      return result.status === 0 ? parse(result.stdout) : null
    }
    case 'secret-service': {
      const result = run('secret-tool', ['lookup', 'service', SERVICE, 'account', host])
      return result.status === 0 ? parse(result.stdout) : null
    }
    case 'file':
      return readFile()[host] ?? null
  }
}

export function save(credential: Credential, host = account()): void {
  // Base64 keeps the secret to one shell-safe word, and stdin keeps it out of the process list.
  const secret = Buffer.from(JSON.stringify(credential)).toString('base64')
  switch (store()) {
    case 'keychain': {
      const result = run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${host} -l "agntz scan token (${host})" -w ${secret}\n`)
      if (result.status !== 0) throw new Error(`the token could not be saved in the Keychain: ${result.stderr.trim()}`)
      return
    }
    case 'secret-service': {
      const result = run('secret-tool', ['store', `--label=agntz scan token (${host})`, 'service', SERVICE, 'account', host], secret)
      if (result.status !== 0) throw new Error(`the token could not be saved with secret-tool: ${result.stderr.trim()}`)
      return
    }
    case 'file':
      writeFile({ ...readFile(), [host]: credential })
  }
}

export function remove(host = account()): void {
  switch (store()) {
    case 'keychain':
      run('security', ['delete-generic-password', '-s', SERVICE, '-a', host])
      return
    case 'secret-service':
      run('secret-tool', ['clear', 'service', SERVICE, 'account', host])
      return
    case 'file': {
      const all = readFile()
      delete all[host]
      writeFile(all)
    }
  }
}
