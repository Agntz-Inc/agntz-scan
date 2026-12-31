// Installs the hooks of agents that have no plugin route we can use: Cursor (its own hooks.json),
// Grok Build's terminal agent (a hook file of its own) and Codex (~/.codex/hooks.json: a plugin's
// hooks need a new review after every update and do not run until then). All run one stable copy
// of this bundle, since `npx` runs it from a cache that does not last.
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

export const codexHome = (): string => process.env.CODEX_HOME || join(homedir(), '.codex')
export const codexHooksPath = (): string => join(codexHome(), 'hooks.json')

type CodexHandler = Record<string, unknown>
type CodexGroup = { matcher?: string; hooks?: CodexHandler[] } & Record<string, unknown>
type CodexFile = { description?: string; hooks: Record<string, CodexGroup[]> }

/**
 * Our Codex hooks: shell commands and image views are gated and fail closed (`onFailure: block`:
 * without it Codex runs the call when the hook crashes or times out, observed with 0.180.0); the
 * session hook only passes on a sign-in code. Codex runs `command` through a shell and ignores an
 * `args` list, so the bundle's path is quoted into it; each command names the event it is for.
 */
export function codexHooks(script: string): { hooks: { PreToolUse: CodexGroup[]; SessionStart: CodexGroup[] } } {
  const command = (event: string) => `node ${shellWord(script)} hook codex ${event}`
  return {
    hooks: {
      PreToolUse: [{ matcher: '^(Bash|view_image)$', hooks: [{ type: 'command', command: command('PreToolUse'), timeout: GATE_TIMEOUT, onFailure: 'block' }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: command('SessionStart'), timeout: 20 }] }],
    },
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0

// codex-rs reads an optional field (`Option`) given as null as absent, but refuses null for a field
// that only has a default (`hooks`, `async`, `includeWorkspaceRoots`, `input`).
const given = (value: unknown): boolean => value !== undefined && value !== null

/** An MCP hook's input value Codex accepts: representable as TOML, so no null anywhere. */
const representable = (value: unknown): boolean =>
  value !== null && (Array.isArray(value) ? value.every(representable) : isObject(value) ? Object.values(value).every(representable) : true)

/** Why Codex would not load one handler, or null (codex-protocol `HookHandlerConfig`, 0.180.0). */
function codexHandlerProblem(handler: unknown): string | null {
  if (!isObject(handler)) return 'a handler is not an object'
  const { type } = handler
  if (type === 'prompt' || type === 'agent') return null
  if (type !== 'command' && type !== 'mcp_tool') return `a handler has type ${JSON.stringify(type)}, which Codex does not know`
  if (type === 'command' && typeof handler.command !== 'string') return 'a command handler has no string `command`'
  if (type === 'mcp_tool' && (typeof handler.server !== 'string' || typeof handler.tool !== 'string')) return 'an mcp_tool handler has no string `server` and `tool`'
  if (type === 'mcp_tool' && handler.input !== undefined && !(isObject(handler.input) && representable(handler.input))) {
    return 'an mcp_tool handler has an `input` that is not an object without nulls'
  }
  if (given(handler.timeout) && !isCount(handler.timeout)) return 'a handler has a `timeout` that is not a whole number of seconds'
  if (given(handler.onFailure) && handler.onFailure !== 'block' && handler.onFailure !== 'continue') return 'a handler has an `onFailure` other than "block" or "continue"'
  for (const key of type === 'command' ? (['commandWindows', 'command_windows', 'statusMessage'] as const) : (['statusMessage'] as const)) {
    if (given(handler[key]) && typeof handler[key] !== 'string') return `a handler has a \`${key}\` that is not text`
  }
  for (const key of type === 'command' ? (['async', 'includeWorkspaceRoots'] as const) : (['includeWorkspaceRoots'] as const)) {
    if (handler[key] !== undefined && typeof handler[key] !== 'boolean') return `a handler has an \`${key}\` that is not true or false`
  }
  if (given(handler.additionalContextLimit) && !isCount(handler.additionalContextLimit)) return 'a handler has an `additionalContextLimit` that is not a whole number'
  return null
}

/**
 * The file as Codex hooks, or why Codex would refuse it, and so load none of its hooks: only
 * `description` and `hooks` at the top, each event a list of groups with a text `matcher` and a
 * list of handlers Codex can read (codex-rs `HooksFile`, `MatcherGroup`).
 */
function codexFile(value: unknown): CodexFile | string {
  if (!isObject(value)) return 'it is not a JSON object'
  const extra = Object.keys(value).filter((key) => key !== 'description' && key !== 'hooks')
  if (extra.length) return `it has ${extra.map((key) => `\`${key}\``).join(', ')}, which Codex does not allow beside \`description\` and \`hooks\``
  if (given(value.description) && typeof value.description !== 'string') return '`description` is not text'
  const hooks = value.hooks === undefined ? {} : value.hooks
  if (!isObject(hooks)) return '`hooks` is not an object'
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return `\`hooks.${event}\` is not a list`
    for (const group of groups) {
      if (!isObject(group)) return `\`hooks.${event}\` holds something that is not a group`
      if (group.matcher !== undefined && group.matcher !== null && typeof group.matcher !== 'string') return `a group under \`hooks.${event}\` has a \`matcher\` that is not text`
      if (group.hooks !== undefined && !Array.isArray(group.hooks)) return `a group under \`hooks.${event}\` has a \`hooks\` that is not a list`
      for (const handler of (group.hooks as unknown[] | undefined) ?? []) {
        const problem = codexHandlerProblem(handler)
        if (problem) return `under \`hooks.${event}\`, ${problem}`
      }
    }
  }
  return { ...value, hooks } as CodexFile
}

/** Whether a parsed JSON value holds an integer JavaScript did not keep exactly. */
const unsafeNumber = (value: unknown): boolean =>
  typeof value === 'number'
    ? Number.isInteger(value) && !Number.isSafeInteger(value)
    : Array.isArray(value)
      ? value.some(unsafeNumber)
      : isObject(value) && Object.values(value).some(unsafeNumber)

function readCodexFile(): CodexFile | string {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(codexHooksPath(), 'utf8'))
  } catch {
    return 'it is missing or not valid JSON'
  }
  // Rewriting the file would change such a number in someone else's hook.
  if (unsafeNumber(parsed)) return 'it holds an integer too large to rewrite exactly'
  return codexFile(parsed)
}

/** The events Codex 0.180.0 runs hooks for (`HookEventName`). */
const CODEX_EVENTS_KNOWN = new Set([
  'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreCompact', 'PostCompact',
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt',
])

/**
 * How many hooks Codex would list from ~/.codex/hooks.json if it loaded the file: its command and
 * MCP handlers under events Codex knows (it skips prompt and agent hooks), or null when the file
 * cannot be read.
 */
export function codexHandlerCount(): number | null {
  const checked = readCodexFile()
  if (typeof checked === 'string') return null
  let count = 0
  for (const [event, groups] of Object.entries(checked.hooks)) {
    if (!CODEX_EVENTS_KNOWN.has(event)) continue
    for (const group of groups) count += (group.hooks ?? []).filter((handler) => handler.type === 'command' || handler.type === 'mcp_tool').length
  }
  return count
}

/** Where our handler for `event` sits: its group and its place in the group, or null. */
function findOurs(file: CodexFile, event: string, command: string): { group: number; handler: number } | null {
  const groups = file.hooks[event] ?? []
  for (let group = 0; group < groups.length; group++) {
    const handler = (groups[group]?.hooks ?? []).findIndex((entry) => entry.command === command)
    if (handler !== -1) return { group, handler }
  }
  return null
}

/**
 * Merges our entries into ~/.codex/hooks.json and keeps the user's own. An earlier install of ours
 * is updated where it stands: Codex keys a hook's trust by its event, group and place
 * (`<file>:pre_tool_use:0:0`), so moving any handler asks for its trust again. A file Codex would
 * refuse, or one where ours shares a group under another matcher (repairing it would move the
 * user's handlers), is left alone and reported.
 */
export function installCodex(script: string): void {
  const path = codexHooksPath()
  let file: CodexFile = { hooks: {} }
  if (existsSync(path)) {
    const checked = readCodexFile()
    if (typeof checked === 'string') throw new Error(`${path}: ${checked}; fix or move it, then run agntz-scan init again`)
    file = { ...checked, hooks: { ...checked.hooks } }
  }
  for (const [event, [ours]] of Object.entries(codexHooks(bundlePath()).hooks)) {
    const groups = [...(file.hooks[event] ?? [])]
    const handler = (ours as CodexGroup).hooks?.[0] as CodexHandler
    const at = findOurs(file, event, handler.command as string)
    const matcher = (ours as CodexGroup).matcher ?? null
    if (at) {
      const { matcher: theirs = null, ...group } = groups[at.group] as CodexGroup
      if ((theirs ?? null) !== matcher && (group.hooks ?? []).length > 1) {
        throw new Error(
          `${path}: our ${event} hook shares a group with your hooks under another matcher; move ours to a group of its own with the matcher ${JSON.stringify(matcher)}, then run agntz-scan init again`,
        )
      }
      // Updated where it stands, trust key and all.
      const handlers = [...(group.hooks ?? [])]
      handlers[at.handler] = handler
      groups[at.group] = { ...(matcher ? { matcher } : {}), ...group, hooks: handlers }
    } else {
      groups.push(ours as CodexGroup)
    }
    file.hooks[event] = groups
  }
  // Nothing changes until the merge is known to succeed: the trusted hooks keep running the bundle
  // they were trusted with.
  copyBundle(script)
  mkdirSync(dirname(path), { recursive: true })
  writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`)
}

/** Codex's version, or null when it is not on PATH or does not run. */
export function codexVersion(): number[] | null {
  const result = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  const match = result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null
  return match ? match.slice(1, 4).map(Number) : null
}

/** Why Codex would load none of ~/.codex/hooks.json, when it exists; null when it would load it. */
export function codexUnreadable(): string | null {
  if (!existsSync(codexHooksPath())) return null
  const checked = readCodexFile()
  return typeof checked === 'string' ? `${codexHooksPath()}: ${checked}` : null
}

/** Whether ~/.codex/hooks.json holds a hook of ours. */
export function codexInstalled(): boolean {
  const checked = readCodexFile()
  if (typeof checked === 'string') return false
  return Object.entries(codexHooks(bundlePath()).hooks).some(([event, [ours]]) => findOurs(checked, event, (ours as CodexGroup).hooks?.[0]?.command as string) !== null)
}

/** What keeps our Codex hooks from running as init wrote them, or null. */
export function codexProblem(): string | null {
  const checked = readCodexFile()
  if (typeof checked === 'string') return `${codexHooksPath()}: ${checked}`
  for (const [event, [ours]] of Object.entries(codexHooks(bundlePath()).hooks)) {
    const expected = ours as CodexGroup
    const at = findOurs(checked, event, expected.hooks?.[0]?.command as string)
    if (!at) return `our ${event} hook is missing from ${codexHooksPath()}`
    const group = checked.hooks[event]?.[at.group] as CodexGroup
    if (canonical(group.hooks?.[at.handler]) !== canonical(expected.hooks?.[0]) || (group.matcher ?? null) !== (expected.matcher ?? null)) {
      return `our ${event} hook in ${codexHooksPath()} was changed`
    }
  }
  return null
}

/**
 * How Codex sees one of our hooks in our file: `trusted`, `untrusted`, `modified`, `managed`,
 * `disabled` (turned off in /hooks), or `missing`.
 */
export type CodexTrust = Record<(typeof CODEX_HOOK_EVENTS)[number], string>
const CODEX_HOOK_EVENTS = ['PreToolUse', 'SessionStart'] as const
const CODEX_EVENT_NAMES: Record<(typeof CODEX_HOOK_EVENTS)[number], string> = { PreToolUse: 'preToolUse', SessionStart: 'sessionStart' }

/** What Codex reports about ~/.codex/hooks.json. */
export type CodexStatus = {
  trust: CodexTrust
  /** Hooks Codex lists from the file: none while the file declares some means it was not loaded. */
  listed: number
  /** Errors Codex reports for the file. */
  errors: string[]
  /** Warnings naming the file: why it was not loaded, or advice. */
  warnings: string[]
}

/**
 * Asks Codex itself (`codex app-server`, `hooks/list` for the current folder) what it loads from
 * our file: our hooks, enabled and trusted, and what it reported about the file. Null when Codex
 * could not be asked or refused the request.
 */
export async function codexHookStatus(timeoutMs = 20_000): Promise<CodexStatus | null> {
  const { spawn } = await import('node:child_process')
  const commands = Object.fromEntries(Object.entries(codexHooks(bundlePath()).hooks).map(([event, [group]]) => [event, (group as CodexGroup).hooks?.[0]?.command]))
  return new Promise((done) => {
    let settled = false
    const child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const finish = (value: CodexStatus | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      done(value)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline: number
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let message: {
          id?: number
          error?: unknown
          result?: { data?: { hooks?: Record<string, unknown>[]; errors?: { message?: string; path?: string }[]; warnings?: string[] }[] }
        }
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if ((message.id === 1 || message.id === 2) && (message.error !== undefined || !message.result)) {
          finish(null)
        } else if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`)
          child.stdin.write(`${JSON.stringify({ id: 2, method: 'hooks/list', params: { cwds: [process.cwd()] } })}\n`)
        } else if (message.id === 2) {
          if (!Array.isArray(message.result?.data)) {
            finish(null)
            continue
          }
          const entries = message.result.data
          const hooks = entries.flatMap((entry) => entry.hooks ?? [])
          const real = (path: unknown) => {
            try {
              return realpathSync(String(path))
            } catch {
              return String(path)
            }
          }
          const ourFile = real(codexHooksPath())
          const trust = Object.fromEntries(
            CODEX_HOOK_EVENTS.map((event) => {
              const hook = hooks.find((entry) => entry.command === commands[event] && entry.eventName === CODEX_EVENT_NAMES[event] && real(entry.sourcePath) === ourFile)
              return [event, !hook ? 'missing' : hook.enabled === false ? 'disabled' : String(hook.trustStatus)]
            }),
          ) as CodexTrust
          // A file Codex cannot parse comes back as a warning, with none of its hooks listed; other
          // warnings naming it are advice (hooks in both config.toml and hooks.json).
          finish({
            trust,
            listed: hooks.filter((entry) => real(entry.sourcePath) === ourFile).length,
            errors: entries
              .flatMap((entry) => entry.errors ?? [])
              .filter((error) => real(error.path) === ourFile)
              .map((error) => error.message ?? 'unknown error'),
            warnings: entries.flatMap((entry) => entry.warnings ?? []).filter((warning) => warning.includes(codexHooksPath()) || warning.includes(ourFile)),
          })
        }
      }
    })
    child.stdin.write(`${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agntz-scan', version: '0' } } })}\n`)
  })
}
