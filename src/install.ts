// Installs the hooks of agents that have no plugin route we can use: Cursor (its own hooks.json)
// and Grok Build's terminal agent (a hook file of its own). Both run one stable copy of this
// bundle, since `npx` runs it from a cache that does not last.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { configDir } from './config.ts'
import { HOOK_TIMEOUT_MS } from './hooks/cursor.ts'

/** The copy of the bundle the Cursor and grok hooks run. */
export const bundlePath = (): string => join(configDir(), 'agntz-scan.mjs')

export const cursorHome = (): string => join(homedir(), '.cursor')
export const grokHome = (): string => process.env.GROK_HOME || join(homedir(), '.grok')
export const cursorHooksPath = (): string => join(cursorHome(), 'hooks.json')
export const grokHooksPath = (): string => join(grokHome(), 'hooks', 'agntz-scan.json')

/**
 * The events of our Cursor hooks file. Those that gate a read, a command or a prompt fail closed:
 * without `failClosed`, Cursor lets the call through when the hook crashes, times out or prints
 * nothing. `sessionStart` only tells the user something.
 */
const GATE_TIMEOUT = HOOK_TIMEOUT_MS / 1000 // the hook's own deadline keeps its margin inside it
const CURSOR_EVENTS: { event: string; matcher?: string; timeout: number; failClosed?: true }[] = [
  { event: 'sessionStart', timeout: 20 },
  { event: 'preToolUse', matcher: '^(Read|Grep)$', timeout: GATE_TIMEOUT, failClosed: true },
  { event: 'beforeShellExecution', timeout: GATE_TIMEOUT, failClosed: true },
  { event: 'beforeReadFile', timeout: GATE_TIMEOUT, failClosed: true },
  { event: 'beforeSubmitPrompt', timeout: GATE_TIMEOUT, failClosed: true },
]

/** The steps a Cursor hooks file may name (docs.grok.com/build/agents-window/hooks.md, 2026-12-30). */
const CURSOR_STEPS = new Set([
  'sessionStart',
  'sessionEnd',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'subagentStart',
  'subagentStop',
  'beforeShellExecution',
  'afterShellExecution',
  'beforeMCPExecution',
  'afterMCPExecution',
  'beforeReadFile',
  'afterFileEdit',
  'beforeSubmitPrompt',
  'preCompact',
  'stop',
  'afterAgentResponse',
  'afterAgentThought',
  'beforeTabFileRead',
  'afterTabFileEdit',
  'workspaceOpen',
])

/** What marks an entry of a Cursor hooks file as ours, whichever copy of the bundle it runs. */
const OURS = /agntz-scan\.mjs['"]? hook cursor /

type CursorEntry = { command: string; matcher?: string; timeout?: number; failClosed?: boolean }
type CursorFile = { version: number; hooks: Record<string, CursorEntry[]> }

/**
 * `path` as one literal word in the shell Cursor runs a hook command in: zsh, bash or sh on macOS
 * and Linux, PowerShell on Windows. Single quotes keep `$`, backticks and spaces literal in all of
 * them; a path holding a single quote, or one PowerShell reads as one (‘ ’ ‚ ‛), is refused rather
 * than escaped two ways.
 */
function shellWord(path: string): string {
  if (/['\u2018-\u201B]/.test(path)) throw new Error(`cannot name ${path} in a hook command: it contains a single quote`)
  return `'${path}'`
}

/** Our Cursor hooks for a bundle at `script` (an absolute path, or `./dist/…` in the plugin folder). */
export function cursorHooks(script: string): CursorFile {
  const hooks: Record<string, CursorEntry[]> = {}
  for (const { event, ...rest } of CURSOR_EVENTS) hooks[event] = [{ command: `node ${shellWord(script)} hook cursor ${event}`, ...rest }]
  return { version: 1, hooks }
}

/** Our grok hook file: the Claude plugin's hooks, which grok runs in its Claude format. */
export function grokHooks(script: string): Record<string, unknown> {
  const handler = (timeout: number, failClosed: boolean) => ({ type: 'command', command: 'node', args: [script, 'hook', 'claude'], timeout, ...(failClosed && { failClosed }) })
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Read|Bash|Grep', hooks: [handler(180, true)] }],
      UserPromptSubmit: [{ hooks: [handler(180, true)] }],
      SessionStart: [{ hooks: [handler(20, false)] }],
    },
  }
}

/**
 * Why Cursor would refuse this hooks file, or would not run our entries in it, or null. Cursor
 * loads none of a file it refuses, so `failClosed` would never apply. Checked: the top level holds
 * only `version` (a positive integer) and `hooks`; each step is one Cursor knows; each entry is a
 * command or prompt hook with Cursor's field types; no matcher group (a `hooks` list, Claude's
 * shape), which Cursor does not run and which makes it refuse the file beside its own entries.
 */
export function cursorFileProblem(file: unknown): string | null {
  if (!file || typeof file !== 'object' || Array.isArray(file)) return 'it is not a JSON object'
  const { version, hooks, ...rest } = file as Record<string, unknown>
  const extra = Object.keys(rest)
  if (extra.length) return `it holds ${extra.join(', ')}, which a Cursor hooks file does not`
  if (version !== undefined && !(Number.isInteger(version) && (version as number) > 0)) return '"version" is not a positive integer'
  if (hooks === undefined) return null
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return '"hooks" is not an object'
  for (const [step, list] of Object.entries(hooks as Record<string, unknown>)) {
    if (!CURSOR_STEPS.has(step)) return `"${step}" is not a step Cursor knows`
    if (!Array.isArray(list)) return `"${step}" is not a list of hooks`
    for (const entry of list as unknown[]) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `an entry of "${step}" is not an object`
      const { type, command, prompt, matcher, timeout, failClosed, loop_limit: loopLimit, hooks: group } = entry as Record<string, unknown>
      if (group !== undefined) return `"${step}" holds a matcher group (a "hooks" list), which Cursor does not run`
      if (type !== undefined && type !== 'command' && type !== 'prompt') return `an entry of "${step}" has an unknown type`
      if (type === 'prompt' ? typeof prompt !== 'string' : typeof command !== 'string') return `an entry of "${step}" has no ${type === 'prompt' ? 'prompt' : 'command'}`
      if (matcher !== undefined && typeof matcher !== 'string') return `an entry of "${step}" has a matcher that is not text`
      if (timeout !== undefined && !(typeof timeout === 'number' && timeout > 0)) return `an entry of "${step}" has a timeout that is not a positive number`
      if (failClosed !== undefined && typeof failClosed !== 'boolean') return `an entry of "${step}" has a failClosed that is not true or false`
      if (loopLimit !== undefined && loopLimit !== null && !(Number.isInteger(loopLimit) && (loopLimit as number) > 0)) return `an entry of "${step}" has a loop_limit that is not a positive whole number`
    }
  }
  return null
}

/**
 * Writes `path` whole, keeping the permissions of the file it replaces. A link (a hooks file kept
 * in a dotfiles repository) stays a link: the file it points to is written.
 */
function writeAtomic(link: string, content: string): void {
  let path = link
  try {
    path = realpathSync(link)
  } catch {
    // a new file
  }
  mkdirSync(dirname(path), { recursive: true })
  let mode = 0o666 & ~process.umask()
  try {
    mode = statSync(path).mode & 0o777
  } catch {
    // a new file
  }
  // Created readable by the owner only, so the content is never more exposed than it ends up.
  const temp = `${path}.agntz-scan-${process.pid}`
  rmSync(temp, { force: true })
  writeFileSync(temp, content, { mode: 0o600, flag: 'wx' })
  chmodSync(temp, mode)
  renameSync(temp, path)
}

/** Copies the running bundle to the stable path the hooks run. */
function copyBundle(script: string): void {
  mkdirSync(configDir(), { recursive: true })
  const temp = `${bundlePath()}.${process.pid}`
  copyFileSync(script, temp)
  renameSync(temp, bundlePath())
}

/**
 * Merges our entries into ~/.cursor/hooks.json, replacing earlier ones of ours and keeping the
 * user's own. A file Cursor would refuse, or that is not a Cursor hooks file, is left alone and
 * reported: nothing in it would run.
 */
export function installCursor(script: string): void {
  const path = cursorHooksPath()
  const ours = cursorHooks(bundlePath()).hooks
  let file: CursorFile = { version: 1, hooks: {} }
  if (existsSync(path)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      throw new Error(`${path} is not valid JSON; fix or move it, then run agntz-scan init again`)
    }
    const problem = cursorFileProblem(parsed)
    if (problem) throw new Error(`${path}: ${problem}. Cursor would not load it; fix or move it, then run agntz-scan init again`)
    const existing = parsed as Partial<CursorFile>
    file = { version: existing.version ?? 1, hooks: { ...(existing.hooks ?? {}) } }
  }
  copyBundle(script)
  for (const [event, list] of Object.entries(file.hooks)) file.hooks[event] = list.filter((entry) => !OURS.test(entry.command ?? ''))
  for (const [event, list] of Object.entries(ours)) file.hooks[event] = [...(file.hooks[event] ?? []), ...list]
  writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`)
}

export function installGrok(script: string): void {
  copyBundle(script)
  writeAtomic(grokHooksPath(), `${JSON.stringify(grokHooks(bundlePath()), null, 2)}\n`)
}

/** Whether Cursor is set up on this machine (its home folder exists). */
export const hasCursor = (): boolean => existsSync(cursorHome())

/** grok's version, or null when it is not on PATH. */
export function grokVersion(): string | null {
  const result = spawnSync('grok', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  return result.status === 0 ? (/(\d+\.\d+\.\d+)/.exec(result.stdout)?.[1] ?? null) : null
}

/** The version of the bundle copy the hooks run, or null when there is none or it does not run. */
export function bundleVersion(): string | null {
  if (!existsSync(bundlePath())) return null
  const result = spawnSync(process.execPath, [bundlePath(), '--version'], { encoding: 'utf8', timeout: 15_000 })
  return result.status === 0 ? result.stdout.trim() : null
}

const sha256 = (path: string): string | null => {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

/**
 * Whether the bundle copy the hooks run is the program running now, byte for byte: two builds can
 * print the same version (a copy from before an agent's handler was added).
 */
export function bundleCurrent(script: string | undefined): boolean {
  const copy = sha256(bundlePath())
  return copy !== null && script !== undefined && copy === sha256(script)
}

/** Whether our entries are in the Cursor hooks file at all. */
export function cursorInstalled(): boolean {
  try {
    const file = JSON.parse(readFileSync(cursorHooksPath(), 'utf8')) as Partial<CursorFile>
    return Object.values(file.hooks ?? {}).some((list) => Array.isArray(list) && list.some((entry) => OURS.test(entry?.command ?? '')))
  } catch {
    return false
  }
}

/** Why the Cursor hooks file that is there cannot be read as one, or null (none, or it reads). */
export function cursorUnreadable(): string | null {
  if (!existsSync(cursorHooksPath())) return null
  try {
    JSON.parse(readFileSync(cursorHooksPath(), 'utf8'))
    return null
  } catch {
    return `${cursorHooksPath()} is not valid JSON, so Cursor runs none of its hooks`
  }
}

/** Whether our grok hook file is there. */
export const grokInstalled = (): boolean => existsSync(grokHooksPath())

/** What keeps our Cursor hooks from running as installed, or null when nothing does. */
export function cursorProblem(): string | null {
  let file: unknown
  try {
    file = JSON.parse(readFileSync(cursorHooksPath(), 'utf8'))
  } catch {
    return `${cursorHooksPath()} is missing or not valid JSON`
  }
  // init may fill in a missing version; the file on disk must carry it.
  const problem = cursorFileProblem(file) ?? ((file as Partial<CursorFile>).version === undefined ? 'it has no "version"' : null)
  if (problem) return `Cursor would not load ${cursorHooksPath()}: ${problem}`
  const hooks = (file as Partial<CursorFile>).hooks ?? {}
  for (const [event, [entry]] of Object.entries(cursorHooks(bundlePath()).hooks)) {
    const found = (hooks[event] as (CursorEntry & { type?: string })[] | undefined)?.find((candidate) => candidate.command === entry?.command)
    const runs = found !== undefined && (found.type === undefined || found.type === 'command')
    if (!runs || found.failClosed !== entry?.failClosed || found.timeout !== entry?.timeout || found.matcher !== entry?.matcher) return `the ${event} hook is missing or changed`
  }
  return null
}

/** `value` as JSON with object keys sorted, so two files that hold the same compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** What is wrong with our grok hook file, or null when it holds what init wrote (in any layout). */
export function grokProblem(): string | null {
  let file: unknown
  try {
    file = JSON.parse(readFileSync(grokHooksPath(), 'utf8'))
  } catch {
    return `${grokHooksPath()} is missing or not valid JSON`
  }
  return canonical(file) === canonical(grokHooks(bundlePath())) ? null : `${grokHooksPath()} was changed`
}
