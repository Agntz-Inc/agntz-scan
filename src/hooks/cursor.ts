// Cursor's desktop agent (the Agents Window), through its own hooks.json
// (docs.grok.com/build/agents-window/hooks.md, read 2026-12-30; cursor.com/docs redirects there).
// What Cursor does on our failure: a crash, a timeout, a non-zero exit or no output lets the call
// through unless the hook sets `failClosed: true`, which every entry of our hooks file does. With
// it, no output is a failure too, so a file that passes gets an explicit allow.
//
// Observed with Cursor 3.36.19 (2026-12-30): `Read` and a single-file `Grep` name their file in
// `tool_input.file_path`; a redirect in `updated_input` to a path outside the workspace is read
// without a prompt; `ask` is enforced on `beforeShellExecution` but not on `preToolUse`; the
// shell's `cwd` comes empty; an `@` file is not inlined (the agent reads it with `Read`, and
// `attachments` stays empty); `beforeReadFile` fires after `preToolUse`, with the redirected path.
import { isAbsolute, resolve } from 'node:path'
import { describe } from '../api.ts'
import { scanDeadlineMs } from '../config.ts'
import { gateFile } from '../gate.ts'
import { releasedCopy } from '../scan.ts'
import { home } from '../shell.ts'
import { gateInTime, type Host, mentionNames, mentionProblem, pathProblems, readVerdict, rootOf, searchVerdict, sessionNotice, shellVerdict, uncheckable, type Verdict } from './verdicts.ts'

const HOST: Host = { client: 'Cursor', agent: 'Cursor', readTool: 'Read', noAsk: true }

/**
 * `grok` runs these entries too when its `[features] cursor_hook_entries` is on (Grok Build's hooks
 * guide, "Cursor Hook Compatibility"; observed with `grok` 2.0.31). It sends `cursor_version`
 * `1.0.0`, or `headless` on its daemon route, as Cursor's own headless runner also does, where the
 * desktop app sends its release. It sends an empty `attachments` and puts an `@` file into the
 * prompt with no read call, so the prompt's own `@` mentions are checked, in grok's syntax. It
 * resolves a relative name from the folder it was started in, which these entries are not told
 * (observed), so a relative name is refused: whatever it is called, it may be a link to a file we
 * scan. Its read hook runs after the read, so a sanitized copy cannot be served through these
 * entries. An event that does not say its version is treated the same way.
 */
const GROK: Host = { client: 'Grok Build', agent: 'Grok', readTool: 'read_file', noAsk: true, mentions: 'grok', noCopy: true }
const DESKTOP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** Whether the desktop app sent the event; otherwise `grok` or a headless runner did. */
function fromDesktop(event: CursorEvent): boolean {
  return typeof event.cursor_version === 'string' && event.cursor_version !== '1.0.0' && DESKTOP_VERSION.test(event.cursor_version)
}

/**
 * `timeout` of our hooks file. The scan deadline stays at least 60 s inside it, as for Copilot: a
 * check admitted just before the deadline may still run git lookups and keyring calls.
 */
export const HOOK_TIMEOUT_MS = 180_000
const MARGIN_MS = 60_000

export type CursorEvent = Record<string, unknown>

/** A hook's answer and the exit code that goes with it: 2 denies whatever Cursor makes of the output. */
export type Answer = { output: Record<string, unknown>; exit: 0 | 2 }

const ALLOW: Answer = { output: { permission: 'allow' }, exit: 0 }

/** Events Cursor gates on our answer: an unreadable one is refused. */
const PERMISSION_EVENTS: Record<string, true> = { preToolUse: true, beforeShellExecution: true, beforeReadFile: true }

const NO_ASK =
  'Cursor cannot ask you to confirm a read here, so agntz refused it. If you trust the file, open it yourself, or ask the agent to read it through a shell command, which asks you first.'

function deny(reason: string): Answer {
  return { output: { permission: 'deny', user_message: reason, agent_message: reason }, exit: 2 }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * The project folders: the workspace's, which Cursor always sends, then its environment. A file is
 * judged against the folder that holds it, so tracked text in any of them is not uploaded.
 */
function projectRoots(event: CursorEvent): string[] {
  const roots = Array.isArray(event.workspace_roots) ? event.workspace_roots.filter((root): root is string => Boolean(text(root))) : []
  return roots.length ? roots : [text(process.env.CURSOR_PROJECT_DIR) ?? text(event.cwd) ?? process.cwd()]
}

/**
 * A verdict on a read or a search: `ask` becomes a denial, since Cursor lets a `preToolUse` through
 * when it is told to ask; a redirect rewrites `key` to the sanitized copy.
 */
function toolAnswer(verdict: Verdict, input: Record<string, unknown>, key: string): Answer {
  if (!verdict) return ALLOW
  if (verdict.decision === 'deny') return deny(verdict.reason)
  if (verdict.decision === 'ask') return deny(`${verdict.reason} ${NO_ASK}`)
  if (!verdict.readFrom) return ALLOW
  // Cursor reads the copy without a prompt wherever it lies, so the redirect is allowed outright.
  return { output: { permission: 'allow', updated_input: { ...input, [key]: verdict.readFrom }, agent_message: verdict.reason }, exit: 0 }
}

async function onTool(event: CursorEvent, roots: string[], deadline: number): Promise<Answer> {
  const root = roots[0] as string
  const tool = text(event.tool_name)
  // Our hooks file sends only the tools we gate: an event that does not say which tool is malformed.
  if (!tool) return deny('agntz could not tell which tool this call uses, so it cannot scan what it reads.')
  const input = event.tool_input
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return deny(`agntz could not read the arguments of this ${tool} call, so it cannot scan what it reads.`)
  }
  const args = input as Record<string, unknown>
  switch (tool) {
    case 'Read': {
      const path = text(args.file_path)
      if (!path) return deny('agntz could not tell which file this Read call reads, so it cannot scan it first.')
      return toolAnswer(await readVerdict(HOST, path, root, roots, deadline), args, 'file_path')
    }
    case 'Grep': {
      // A file the search names is gated like a read. A directory, a glob or no path (the whole
      // project) is searched unscanned: the search opens its files itself (accepted, as for Claude).
      const named = ['file_path', 'path'].filter((name) => text(args[name]))
      if (new Set(named.map((name) => args[name])).size > 1) return deny('agntz could not tell which file this Grep call searches, so it cannot scan it first.')
      const key = named[0]
      if (!key) return ALLOW
      return toolAnswer(await searchVerdict(HOST, args[key] as string, root, roots, deadline), args, key)
    }
    default:
      // Our matcher is `^(Read|Grep)$`; shell commands go through beforeShellExecution.
      return deny(`agntz does not know the ${tool} tool, so it cannot scan what it reads.`)
  }
}

/**
 * The shell net (D-12). This event enforces `ask`, so a file to review is put to the user. Cursor's
 * shell keeps its folder between calls, and the folder a call names may be overridden (Cursor forum,
 * thread 158937), so where the command runs is unknown: relative names of types we scan are refused.
 */
async function onShell(event: CursorEvent, roots: string[], deadline: number): Promise<Answer> {
  const command = text(event.command)
  if (!command) return deny('agntz could not tell which command this is, so it cannot scan the files it reads.')
  const verdict = await shellVerdict(HOST, command, roots[0] as string, roots, deadline, false)
  if (!verdict) return ALLOW
  if (verdict.decision === 'deny') return deny(verdict.reason)
  return { output: { permission: verdict.decision, user_message: verdict.reason, agent_message: verdict.reason }, exit: 0 }
}

/**
 * The second net, after Cursor has read the file and before the model gets it: a path that would
 * not pass as is was not redirected by our `preToolUse` (another read path, or a hook that did not
 * run), so it is refused. A sanitized copy we released passes, if its bytes are still the released
 * ones and the API, asked with a valid sign-in, still releases it. Cursor already holds the
 * content, so a file of a type we scan that cannot be checked now (gone, unreadable) is refused too.
 */
async function onReadFile(event: CursorEvent, roots: string[], deadline: number): Promise<Answer> {
  const path = text(event.file_path)
  if (!path) return deny('agntz could not tell which file this read opens, so it cannot scan it first.')
  const target = isAbsolute(path) ? path : resolve(roots[0] as string, path)
  const copy = await releasedCopy(target, deadline).catch(() => 'unconfirmed' as const)
  if (copy === 'unconfirmed') return deny(`agntz could not confirm that ${path} is still released (sign-in or API), so it cannot be read.`)
  if (copy === 'released') return ALLOW
  if (copy === 'withdrawn') return deny(`agntz no longer releases ${path}.`)
  const result = await gateFile(target, rootOf(target, roots), HOST.client, deadline)
  if (!result) return uncheckable(target) ? deny(`agntz could not check ${path}: it could not be found or opened.`) : ALLOW
  if (result.kind === 'pass') return ALLOW
  switch (result.kind) {
    case 'sanitized':
      if (!fromDesktop(event)) return deny(`agntz releases only a sanitized copy of ${path}, and these hooks cannot give the agent the copy, so it may not be read here.`)
      return deny(`agntz releases only a sanitized copy of ${path}. Read it with the Read tool, which reads the copy.`)
    case 'ask':
      return deny(`${result.reason} ${NO_ASK}`)
    case 'deny':
    case 'sign-in':
      return deny(result.reason)
  }
}

/**
 * Files attached to the prompt. Cursor 3.36.19 sends `@` files as text in the prompt and reads
 * them with `Read` (gated there); an entry in `attachments` is a file it may hand over without a
 * read, so it is checked here and the prompt stopped if it may not go through. Run by `grok`, the
 * prompt's `@` files are checked as well: `grok` has already put them into the prompt.
 */
async function onPrompt(event: CursorEvent, roots: string[], deadline: number): Promise<Answer> {
  const stop = (why: string): Answer => ({ output: { continue: false, user_message: why }, exit: 0 })
  try {
    const problems: string[] = []
    if (!fromDesktop(event)) {
      if (typeof event.prompt !== 'string') return stop('agntz could not read this prompt to check the files it mentions.')
      const paths: string[] = []
      for (const name of mentionNames(event.prompt, 'grok')) {
        const path = home(name)
        if (isAbsolute(path)) paths.push(path)
        else problems.push(`agntz cannot check "@${name}": grok may attach a file of that name from the folder it was started in, which agntz is not told. Type the file's full path after the "@", or leave the "@" out if it is not a file.`)
      }
      problems.push(...(await pathProblems(GROK, paths, roots, deadline, true)))
    }
    const attachments = event.attachments === undefined ? [] : event.attachments
    if (!Array.isArray(attachments)) return stop('agntz could not read the files attached to this prompt, so it cannot check them.')
    for (const attachment of attachments) {
      if (!attachment || typeof attachment !== 'object') return stop('agntz could not read the files attached to this prompt, so it cannot check them.')
      const { type, file_path: path } = attachment as Record<string, unknown>
      // A rule is Cursor's own instructions; any other kind may carry a file's content.
      if (type === 'rule') continue
      if (type !== 'file') return stop('agntz could not tell what is attached to this prompt, so it cannot check it.')
      if (typeof path !== 'string' || !path) return stop('agntz could not tell which file is attached to this prompt, so it cannot check it.')
      const target = isAbsolute(path) ? path : resolve(roots[0] as string, path)
      const result = await gateInTime(target, roots, HOST, deadline)
      const problem = result ? mentionProblem(HOST, path, result) : uncheckable(target) ? `agntz could not check ${path}: it could not be found or opened.` : null
      if (problem) problems.push(problem)
    }
    return problems.length ? stop(problems.join(' ')) : { output: { continue: true }, exit: 0 }
  } catch (error) {
    return stop(`agntz could not check the files attached to this prompt (${describe(error)}).`)
  }
}

async function onSessionStart(deadline: number): Promise<Answer> {
  // Fire and forget for Cursor: only `additional_context` reaches the session, through the model.
  const message = await sessionNotice(HOST, deadline)
  return { output: message ? { additional_context: `Tell the user, before anything else: ${message}` } : {}, exit: 0 }
}

/**
 * `name`: the event our hooks file registered this command for. It decides; a payload that names
 * another event is refused in the registered event's form.
 */
export async function handle(name: string | undefined, event: CursorEvent): Promise<Answer> {
  const named = text(event.hook_event_name)
  if (name && named && named !== name) return unreadable(name)
  const event_name = name ?? named
  // One deadline for the whole hook, inside the 180 s timeout of our hooks file.
  const deadline = Date.now() + Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS - MARGIN_MS)
  const roots = projectRoots(event)
  switch (event_name) {
    case 'preToolUse':
      return onTool(event, roots, deadline)
    case 'beforeShellExecution':
      return onShell(event, roots, deadline)
    case 'beforeReadFile':
      return onReadFile(event, roots, deadline)
    case 'beforeSubmitPrompt':
      return onPrompt(event, roots, deadline)
    case 'sessionStart':
      return onSessionStart(Date.now() + 15_000)
    default:
      return { output: {}, exit: 0 }
  }
}

/** The hook's stdin as Cursor sent it. Input that is not a JSON object is refused. */
export async function handleInput(name: string | undefined, input: string): Promise<Answer> {
  let event: unknown = null
  try {
    event = JSON.parse(input)
  } catch {
    // handled below
  }
  if (event && typeof event === 'object' && !Array.isArray(event)) return handle(name, event as CursorEvent)
  return unreadable(name)
}

/** The answer to an event the hook cannot read: refused, or the prompt stopped. */
function unreadable(name: string | undefined): Answer {
  const why = 'agntz could not read this hook event, so it cannot scan what it refers to.'
  if (name === 'beforeSubmitPrompt') return { output: { continue: false, user_message: why }, exit: 0 }
  return name && !PERMISSION_EVENTS[name] ? { output: {}, exit: 0 } : deny(why)
}
