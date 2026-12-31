import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ApiError, describe, json } from './api.ts'
import { beginLogin, openBrowser, type Pending, pending, recordSignInError, runtime, StoreFailed, waitForApproval } from './auth.ts'
import { apiBase, MARKETPLACE, scanDeadlineMs, VERSION } from './config.ts'
import { load, remove, store } from './credentials.ts'
import { handle, handleCodex, type HookEvent } from './hooks/claude.ts'
import { handleInput as handleCopilot } from './hooks/copilot.ts'
import { handleInput as handleCursor } from './hooks/cursor.ts'
import { NotAllowedError, scanFile as scanReleased } from './index.ts'
import {
  bundleCurrent,
  bundleVersion,
  codexHandlerCount,
  codexHookStatus,
  type CodexStatus,
  codexHooksPath,
  codexInstalled,
  codexProblem,
  codexUnreadable,
  codexVersion,
  cursorHooksPath,
  cursorInstalled,
  cursorProblem,
  cursorUnreadable,
  grokHooksPath,
  grokInstalled,
  grokProblem,
  grokVersion,
  hasCursor,
  installCodex,
  installCursor,
  installGrok,
} from './install.ts'
import { serve } from './mcp.ts'
import { scanFile } from './scan.ts'
import { scope } from './scope.ts'

const HELP = `agntz-scan ${VERSION}: scan files with agntz before a coding agent reads them.

Usage:
  agntz-scan init             install into Claude Code, Copilot CLI, Cursor, grok and Codex,
                              sign in
  agntz-scan login            sign in by approving a code in the browser
  agntz-scan logout           forget this machine's token
  agntz-scan doctor           check the setup
  agntz-scan scan <file> [--out <path>]
                              scan one file, print the decision, write what was released
                              to <path>; exits 0 only when the scan allowed the file
  agntz-scan hook claude      Claude Code hook (reads the event on stdin)
  agntz-scan hook copilot <event>
                              GitHub Copilot hook for <event> (preToolUse,
                              userPromptTransformed, sessionStart)
  agntz-scan hook cursor <event>
                              Cursor hook for <event> (preToolUse, beforeShellExecution,
                              beforeReadFile, beforeSubmitPrompt, sessionStart)
  agntz-scan hook codex <event>
                              Codex hook for <event> (PreToolUse, SessionStart)
  agntz-scan mcp              MCP server on stdio

Environment:
  AGNTZ_API_TOKEN               API token for scan; when set, no sign-in is needed and
                                every file given to scan is scanned
  AGNTZ_API_URL                 scan API base (default ${apiBase()})
  AGNTZ_SCAN_CREDENTIAL_STORE   keychain | secret-service | file
  AGNTZ_SCAN_TIMEOUT_SECONDS    how long a hook waits for one scan (default 150)
`

const MIN_CLAUDE = [2, 1, 348]

async function login(args: string[]): Promise<number> {
  if (args.includes('--resume')) {
    // Started detached by a hook, which hands over its code on stdin: finish that sign-in, silently.
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Pending
    await waitForApproval(value).catch((error: unknown) => {
      // An expired or denied code needs no message: the next hook simply starts a new sign-in.
      if (error instanceof StoreFailed) recordSignInError(error.message)
    })
    return 0
  }
  const before = load()?.token_id
  const { pending: value, owner } = await beginLogin(process.env.AGNTZ_SCAN_CLIENT || 'Claude Code')
  console.log(`To connect this machine, approve code ${value.user_code} at:\n  ${value.verification_uri_complete}\n`)
  if (!args.includes('--no-browser')) openBrowser(value.verification_uri_complete)
  console.log('Waiting for the approval…')
  // A token stored since this login began is this sign-in's, whoever collected it.
  const fresh = () => {
    const current = load()
    return current && current.token_id !== before ? current : null
  }
  let credential = null
  if (owner) {
    try {
      credential = await waitForApproval(value)
    } catch (error) {
      credential = error instanceof ApiError && error.code === 'expired_token' ? fresh() : null
      if (!credential) throw error
    }
  } else {
    // Another process polls; this one watches for the token it stores, or for the sign-in to end.
    while (!(credential = fresh()) && Date.now() < value.expires_at && pending()?.device_code === value.device_code) await sleep(1_000)
    credential ??= fresh()
    if (!credential) throw new Error('the sign-in ended without a token (denied, expired or not stored). Run: agntz-scan login')
  }
  console.log(`Connected as ${credential.account_email} ("${credential.token_name}", expires ${credential.expires_at ?? 'never'}).`)
  return 0
}

function claudeVersion(): number[] | null {
  const result = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  const match = result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null
  return match ? match.slice(1, 4).map(Number) : null
}

/**
 * The newest Copilot CLI release on 2026-12-29, which the hooks are built and checked against:
 * older ones may not read the Agent Plugins layout (and would load the Claude hooks), and before
 * 1.0.57 a crashed preToolUse hook let the call through.
 */
const MIN_COPILOT = [1, 0, 129]

/**
 * The Codex our hooks were tested with (2026-12-31): its hooks honour `onFailure: block`, which
 * ours rely on to fail closed. Codex's hooks guide does not document the field.
 */
const MIN_CODEX = [0, 180, 0]

/**
 * Why Codex did not load ~/.codex/hooks.json, from what it reported, or null. A file it cannot
 * parse is reported only as a warning, with none of its hooks listed, and the file may read
 * differently here (JSON.parse keeps the last of two equal keys, Codex refuses them); other
 * warnings are advice.
 */
function codexLoadProblem(status: CodexStatus): string | null {
  if (status.errors[0]) return status.errors[0]
  const parse = status.warnings.find((warning) => /failed to parse/i.test(warning))
  if (parse) return parse
  if ((codexHandlerCount() ?? 0) > 0 && status.listed === 0) return status.warnings[0] ?? 'Codex lists none of its hooks'
  return null
}

/** Copilot CLI's version, or null when it is not on PATH. */
function copilotVersion(): number[] | null {
  const result = spawnSync('copilot', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  const match = result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null
  return match ? match.slice(1, 4).map(Number) : null
}

function atLeast(version: number[], minimum: number[]): boolean {
  for (let i = 0; i < minimum.length; i++) {
    const a = version[i] ?? 0
    const b = minimum[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

async function doctor(): Promise<number> {
  let ok = true
  const line = (good: boolean, text: string) => {
    if (!good) ok = false
    console.log(`${good ? 'ok  ' : 'FAIL'}  ${text}`)
  }
  const [major] = process.versions.node.split('.').map(Number)
  line((major ?? 0) >= 20, `Node ${process.versions.node} (20 or later)`)
  line(true, `scan API ${apiBase()}`)
  line(true, `token store: ${store()}`)
  const credential = load()
  if (!credential) {
    line(false, 'not signed in: run agntz-scan login')
  } else {
    try {
      const me = await json<{ token_name: string; scopes: string[] }>('GET', '/me', { token: credential.token })
      line(true, `signed in as ${credential.account_email} with "${me.token_name}" (${me.scopes.join(', ')}), expires ${credential.expires_at ?? 'never'}`)
    } catch (error) {
      line(false, `the token is not accepted: ${describe(error)}. Run agntz-scan login`)
    }
  }
  const version = claudeVersion()
  if (version) {
    line(atLeast(version, MIN_CLAUDE), `Claude Code ${version.join('.')} (${MIN_CLAUDE.join('.')} or later)`)
  } else {
    console.log('--    Claude Code not found on PATH')
  }
  const copilot = copilotVersion()
  if (copilot) {
    line(atLeast(copilot, MIN_COPILOT), `Copilot CLI ${copilot.join('.')} (${MIN_COPILOT.join('.')} or later)`)
  } else {
    console.log('--    Copilot CLI not found on PATH')
  }
  // The Cursor and grok hooks run the bundle copy init made: it must be there and be this program.
  const current = bundleCurrent(runtime.script)
  const copy = () => `bundle ${bundleVersion() ?? 'missing'}${current ? '' : `, not the one running now (${VERSION}): run agntz-scan init`}`
  if (cursorInstalled()) {
    const problem = cursorProblem()
    line(!problem && current, `Cursor hooks in ${cursorHooksPath()} (${problem ? `${problem}: run agntz-scan init` : copy()})`)
  } else {
    const unreadable = cursorUnreadable()
    if (unreadable) line(false, `Cursor hooks: ${unreadable}; fix or move it, then run agntz-scan init`)
    else console.log(hasCursor() ? '--    Cursor found; its hooks are not installed (agntz-scan init installs them)' : '--    Cursor not found')
  }
  const grok = grokVersion()
  if (grokInstalled()) {
    const problem = grokProblem()
    line(!problem && current, `grok hooks in ${grokHooksPath()} (${problem ? `${problem}: run agntz-scan init` : copy()})`)
  } else {
    console.log(grok ? `--    grok ${grok} found; its hooks are not installed (agntz-scan init installs them)` : '--    grok not found on PATH')
  }
  const codex = codexVersion()
  if (codex) line(atLeast(codex, MIN_CODEX), `Codex ${codex.join('.')} (${MIN_CODEX.join('.')} or later)`)
  if (codexInstalled()) {
    const problem = codexProblem()
    line(!problem && current, `Codex hooks in ${codexHooksPath()} (${problem ? `${problem}: run agntz-scan init` : copy()})`)
    // Codex skips a hook nobody has trusted, and loads none of a file it cannot read: ask Codex.
    const status = codex ? await codexHookStatus() : null
    if (!status) {
      line(false, 'Codex could not be asked whether it runs them (codex app-server, hooks/list): open Codex and check /hooks')
    } else {
      const problem = codexLoadProblem(status)
      if (problem) line(false, `Codex could not load its hooks: ${problem}`)
      for (const warning of status.warnings) if (warning !== problem) console.log(`--    Codex: ${warning}`)
      const off = Object.entries(status.trust).filter(([, trust]) => trust !== 'trusted' && trust !== 'managed')
      line(
        off.length === 0,
        off.length === 0
          ? 'Codex runs them (enabled and trusted)'
          : `Codex skips them until you turn them on and trust them: open Codex and review them in /hooks (${off.map(([event, trust]) => `${event} ${trust}`).join(', ')})`,
      )
    }
  } else {
    const unreadable = codexUnreadable()
    if (unreadable) line(false, `Codex loads none of its hooks: ${unreadable}; fix or move it, then run agntz-scan init`)
    else console.log(codex ? `--    Codex found; its hooks are not installed (agntz-scan init installs them)` : '--    Codex not found on PATH')
  }
  return ok ? 0 : 1
}

/**
 * Installs into every supported agent found here, then signs in once for all of them. An agent
 * that is too old or whose install fails is reported and skipped; the others still get it.
 */
async function init(): Promise<number> {
  const claude = claudeVersion()
  const copilot = copilotVersion()
  const cursor = hasCursor()
  const grok = grokVersion()
  const codex = codexVersion()
  if (!claude && !copilot && !cursor && !grok && !codex) {
    console.error('No supported coding agent found: Claude Code, Copilot CLI, Cursor, grok or Codex. Install one first, then run agntz-scan init again.')
    return 1
  }
  let installed = 0
  let failed = 0
  let claudeInstalled = false
  const clients: string[] = []
  if (claude && !atLeast(claude, MIN_CLAUDE)) {
    console.error(`Claude Code ${claude.join('.')} is older than ${MIN_CLAUDE.join('.')}: skipped. Run claude update, then agntz-scan init again.`)
    failed++
  } else if (claude) {
    const install = spawnSync('claude', ['plugin', 'install', 'agntz-scan', '--marketplace', MARKETPLACE], { stdio: 'inherit' })
    claudeInstalled = install.status === 0
    claudeInstalled ? installed++ : failed++
    if (claudeInstalled) clients.push('Claude Code')
  }
  if (copilot && !atLeast(copilot, MIN_COPILOT)) {
    console.error(`Copilot CLI ${copilot.join('.')} is older than ${MIN_COPILOT.join('.')}: skipped. Update it, then agntz-scan init again.`)
    failed++
  } else if (copilot) {
    // Adding a marketplace that is already there fails; the install below says whether it is usable.
    spawnSync('copilot', ['plugin', 'marketplace', 'add', MARKETPLACE], { stdio: 'inherit' })
    const install = spawnSync('copilot', ['plugin', 'install', 'agntz-scan@agntz'], { stdio: 'inherit' })
    install.status === 0 ? installed++ : failed++
    if (install.status === 0) clients.push('GitHub Copilot')
  }
  if (codex && !atLeast(codex, MIN_CODEX)) {
    console.error(`Codex ${codex.join('.')} is older than ${MIN_CODEX.join('.')}: skipped. Run codex update, then agntz-scan init again.`)
    failed++
  }
  // Codex judges its own file: one it cannot load now, or cannot be asked about, is left alone.
  const codexOk = Boolean(codex && atLeast(codex, MIN_CODEX))
  let codexRefusal: string | null = null
  if (codexOk && existsSync(codexHooksPath())) {
    const status = await codexHookStatus()
    const problem = status ? codexLoadProblem(status) : null
    if (!status) codexRefusal = `Codex could not be asked whether it loads ${codexHooksPath()} (codex app-server); left as it is`
    else if (problem) codexRefusal = `Codex cannot load ${codexHooksPath()}: ${problem}; fix or move it`
  }
  const codexInstall = (script: string) => {
    if (codexRefusal) throw new Error(`${codexRefusal}, then run agntz-scan init again`)
    installCodex(script)
  }
  // Cursor, grok and Codex get a hooks file that runs a stable copy of this bundle.
  const script = runtime.script
  for (const [found, name, install, path, note] of [
    [cursor, 'Cursor', installCursor, cursorHooksPath(), ''],
    [Boolean(grok), 'Grok Build', installGrok, grokHooksPath(), ''],
    [codexOk, 'Codex', codexInstall, codexHooksPath(), '. Open Codex and trust them in /hooks: until then Codex skips them'],
  ] as const) {
    if (!found) continue
    try {
      if (!script) throw new Error('cannot tell where this program is')
      install(script)
      console.log(`${name}: hooks installed in ${path}${note}`)
      clients.push(name)
      installed++
    } catch (error) {
      console.error(`${name}: not installed: ${describe(error)}`)
      failed++
    }
  }
  if (!installed) return 1
  if (!load()) {
    // The token is named after the first agent it serves.
    if (!process.env.AGNTZ_SCAN_CLIENT && clients[0]) process.env.AGNTZ_SCAN_CLIENT = clients[0]
    await login([])
  }
  const health = await doctor()
  return failed ? 1 : health
}

async function hook(agent: string | undefined, name: string | undefined): Promise<number> {
  if (agent !== 'claude' && !((agent === 'copilot' || agent === 'cursor' || agent === 'codex') && name)) {
    console.error(`usage: agntz-scan hook claude | agntz-scan hook codex <event> | agntz-scan hook copilot <event> | agntz-scan hook cursor <event>`)
    return 2
  }
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const input = Buffer.concat(chunks).toString('utf8')
  if (agent === 'cursor') {
    // Cursor treats exit 2 as a denial whatever it makes of the output. `grok`, running these
    // entries, gives the model the stderr line of a hook that exits 2, so the reason goes there too.
    const answer = await handleCursor(name, input)
    process.stdout.write(JSON.stringify(answer.output))
    if (answer.exit === 2) process.stderr.write(`${String(answer.output.agent_message)}\n`)
    return answer.exit
  }
  if (agent === 'codex') {
    // Codex blocks a call when the gating hook exits 2 (its reason on stderr) or fails at all.
    let output: Record<string, unknown> | null
    try {
      output = await handleCodex(name as string, JSON.parse(input))
    } catch (error) {
      process.stderr.write(`${error instanceof SyntaxError ? 'agntz could not read this hook event' : describe(error)}\n`)
      return 2
    }
    if (output) process.stdout.write(JSON.stringify(output))
    return 0
  }
  // Input that is not JSON throws: the hook fails, which Claude Code treats as a denial
  // (`onFailure: block`).
  const output = agent === 'claude' ? await handle(JSON.parse(input) as HookEvent) : await handleCopilot(name as string, input)
  if (output) process.stdout.write(JSON.stringify(output))
  // Copilot denies a preToolUse that exits 2 whatever it makes of the output, so a denial holds
  // even if a Copilot release fails to parse it.
  return agent === 'copilot' && output?.permissionDecision === 'deny' ? 2 : 0
}

/** `scan` with `AGNTZ_API_TOKEN`: the library's rules, so every file is scanned and nothing cached. */
async function scanWithToken(path: string, out: string | undefined): Promise<number> {
  try {
    const released = await scanReleased(path, { timeoutMs: scanDeadlineMs() })
    if (out) writeFileSync(out, released.data)
    const { scanId, decision, release, contentType, filename } = released
    console.log(JSON.stringify({ scanId, decision, release, contentType, filename, out: out ? resolve(out) : null }, null, 2))
    return 0
  } catch (error) {
    if (!(error instanceof NotAllowedError)) throw error
    console.log(JSON.stringify({ scanId: error.scanId, decision: error.decision, release: error.release }, null, 2))
    return 1
  }
}

async function scan(args: string[]): Promise<number> {
  const at = args.indexOf('--out')
  const out = at === -1 ? undefined : args[at + 1]
  const rest = at === -1 ? args : args.filter((_, i) => i !== at && i !== at + 1)
  const file = rest[0]
  if (!file || rest.length > 1 || (at !== -1 && !out)) {
    console.error('usage: agntz-scan scan <file> [--out <path>]')
    return 2
  }
  if (process.env.AGNTZ_API_TOKEN) return scanWithToken(resolve(file), out)
  const credential = load()
  if (!credential) {
    console.error('Not signed in: run agntz-scan login, or set AGNTZ_API_TOKEN')
    return 1
  }
  const path = resolve(file)
  // An explicit request scans any listed type, tracked project text included.
  const found = scope(path, '/nonexistent-project')
  if (!found || 'problem' in found) {
    console.error(`${path}: ${found ? found.problem : 'not a file type agntz scans'}`)
    return 2
  }
  // With --out, the released bytes come from the API on every run, under the scan's own deadline:
  // never the file on disk, which may have changed since, nor a cached copy.
  const { released, ...verdict } = await scanFile(credential, found.path, found.type, Date.now() + scanDeadlineMs(), undefined, Boolean(out))
  console.log(JSON.stringify(verdict, null, 2))
  const artifact = verdict.release?.allowed ? verdict.release.artifact?.type : undefined
  if (verdict.decision.outcome !== 'allow' || !artifact || artifact !== verdict.decision.recommended_artifact) return 1
  if (artifact === 'sanitized' && !verdict.sanitizedPath) return 1
  if (out) {
    if (!released) return 1
    writeFileSync(out, released)
  }
  return 0
}

async function main(argv: string[]): Promise<number> {
  runtime.script = process.argv[1]
  const [command, ...args] = argv
  switch (command) {
    case 'init':
      return init()
    case 'login':
      return login(args)
    case 'logout':
      remove()
      console.log('Signed out. The token stays valid until it expires or is revoked in the app.')
      return 0
    case 'doctor':
      return doctor()
    case 'scan':
      return scan(args)
    case 'hook':
      return hook(args[0], args[1])
    case 'mcp':
      await serve()
      return 0
    case '--version':
    case '-v':
      console.log(VERSION)
      return 0
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP)
      return 0
    default:
      console.error(`unknown command ${command}\n\n${HELP}`)
      return 2
  }
}

// An error outside the command's own promise (a stray rejection, a throw in a callback) would end
// the process with code 1, which Cursor and Copilot take as a hook failure that lets the call
// through. Exit 2, which both read as a denial, as for an error the command throws.
const fail = (error: unknown) => {
  console.error(`agntz-scan: ${describe(error)}`)
  process.exit(2)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    // Exit 2: Claude Code treats it as a block on PreToolUse and UserPromptSubmit, so a crash never
    // lets a read through (and onFailure "block" covers a hook that cannot start at all).
    console.error(`agntz-scan: ${describe(error)}`)
    process.exitCode = 2
  },
)
