// Installs the hooks of agents that have no plugin route we can use: Cursor (its own hooks.json)
// and Grok Build's terminal agent (a hook file of its own). Both run one stable copy of this
// bundle, since `npx` runs it from a cache that does not last.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { configDir, VERSION } from './config.ts'

/** The copy of the bundle the Cursor and grok hooks run. */
export const bundlePath = (): string => join(configDir(), 'agntz-scan.mjs')

export const cursorHome = (): string => join(homedir(), '.cursor')
export const grokHome = (): string => process.env.GROK_HOME || join(homedir(), '.grok')
export const cursorHooksPath = (): string => join(cursorHome(), 'hooks.json')
export const grokHooksPath = (): string => join(grokHome(), 'hooks', 'agntz-scan.json')

/** The events of our Cursor hooks file, the permission ones failing closed (Cursor fails open). */
const CURSOR_EVENTS: { event: string; matcher?: string; timeout: number; failClosed?: true }[] = [
  { event: 'sessionStart', timeout: 20 },
  { event: 'preToolUse', matcher: '^(Read|Grep)$', timeout: 180, failClosed: true },
  { event: 'beforeShellExecution', timeout: 180, failClosed: true },
  { event: 'beforeReadFile', timeout: 180, failClosed: true },
  { event: 'beforeSubmitPrompt', timeout: 180, failClosed: true },
]

/** What marks an entry of a Cursor hooks file as ours, whichever copy of the bundle it runs. */
const OURS = /agntz-scan\.mjs"? hook cursor /

type CursorEntry = { command: string; matcher?: string; timeout?: number; failClosed?: boolean }
type CursorFile = { version: number; hooks: Record<string, CursorEntry[]> }

/** Our Cursor hooks for a bundle at `script` (a path, or `${CURSOR_PLUGIN_ROOT}/…` in a plugin). */
export function cursorHooks(script: string): CursorFile {
  const hooks: Record<string, CursorEntry[]> = {}
  for (const { event, ...rest } of CURSOR_EVENTS) hooks[event] = [{ command: `node "${script}" hook cursor ${event}`, ...rest }]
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

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.agntz-scan-${process.pid}`
  writeFileSync(temp, content)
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
 * user's own. A file that is not a Cursor hooks file is left alone and reported.
 */
export function installCursor(script: string): void {
  const path = cursorHooksPath()
  let file: CursorFile = { version: 1, hooks: {} }
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const hooks = (parsed as { hooks?: unknown })?.hooks
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (hooks !== undefined && (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)))) {
      throw new Error(`${path} is not a Cursor hooks file; fix or move it, then run agntz-scan init again`)
    }
    file = { ...(parsed as CursorFile), version: (parsed as CursorFile).version || 1, hooks: { ...((hooks as CursorFile['hooks']) ?? {}) } }
  }
  copyBundle(script)
  const ours = cursorHooks(bundlePath()).hooks
  for (const [event, list] of Object.entries(file.hooks)) {
    if (!Array.isArray(list)) throw new Error(`${path}: "${event}" is not a list of hooks; fix it, then run agntz-scan init again`)
    file.hooks[event] = list.filter((entry) => !(typeof entry?.command === 'string' && OURS.test(entry.command)))
  }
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

/** Whether our entries are in the Cursor hooks file at all. */
export function cursorInstalled(): boolean {
  try {
    return OURS.test(readFileSync(cursorHooksPath(), 'utf8').replace(/\\"/g, '"'))
  } catch {
    return false
  }
}

/** Whether our grok hook file is there. */
export const grokInstalled = (): boolean => existsSync(grokHooksPath())

/** What is wrong with our entries in the Cursor hooks file, or null when all are there. */
export function cursorProblem(): string | null {
  let file: CursorFile
  try {
    file = JSON.parse(readFileSync(cursorHooksPath(), 'utf8')) as CursorFile
  } catch {
    return `${cursorHooksPath()} is missing or not valid JSON`
  }
  const want = cursorHooks(bundlePath()).hooks
  for (const [event, [entry]] of Object.entries(want)) {
    const found = file.hooks?.[event]?.find((candidate) => candidate?.command === entry?.command)
    if (!found || found.failClosed !== entry?.failClosed || found.timeout !== entry?.timeout || found.matcher !== entry?.matcher) return `the ${event} hook is missing or changed`
  }
  return null
}

/** What is wrong with our grok hook file, or null when it is as installed. */
export function grokProblem(): string | null {
  try {
    return readFileSync(grokHooksPath(), 'utf8') === `${JSON.stringify(grokHooks(bundlePath()), null, 2)}\n` ? null : `${grokHooksPath()} was changed`
  } catch {
    return `${grokHooksPath()} is missing`
  }
}

/** Whether the bundle copy the hooks run is this version. */
export const bundleCurrent = (): boolean => bundleVersion() === VERSION
