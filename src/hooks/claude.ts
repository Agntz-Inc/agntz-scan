import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { describe } from '../api.ts'
import { scanDeadlineMs } from '../config.ts'
import { type Gate, gate } from '../gate.ts'
import { ACCEPTED, projectWork, scope } from '../scope.ts'
import { exists } from '../shell.ts'
import { bounded, type Host, inside, mentionProblem, mentionProblems, readVerdict, rootOf, searchVerdict, sessionNotice, shellVerdict, type Verdict } from './verdicts.ts'

// The Claude plugin's hooks run in three hosts. Cursor (desktop) and Grok Build's terminal agent
// load the Claude Code plugins enabled in ~/.claude/settings.json and run their hooks with their
// own tool names and argument keys (observed 2026-12-30, Cursor 3.36.19 and grok 2.0.31). A tool
// this handler did not know passed unscanned, so every known name of a read, a search and a shell
// call is gated here, and a call our matcher selected that is none of them is refused. The
// plugin's login skill is a slash command in all three.
const CLAUDE: Host = { client: 'Claude Code', agent: 'Claude', readTool: 'Read', login: '/agntz-scan:login' }
const CURSOR: Host = { client: 'Cursor', agent: 'Cursor', readTool: 'Read', login: '/agntz-scan:login', noAsk: true }
const GROK: Host = { client: 'Grok Build', agent: 'Grok', readTool: 'read_file', login: '/agntz-scan:login', mentions: 'grok' }
// Codex runs these handlers through `agntz-scan hook codex`, from hooks `init` writes (its events
// are Claude-shaped; observed with codex-cli 0.180.0, 2026-12-31). It has no read tool: files are
// read with its shell or `view_image`. It continues a call it was told to ask about, and it runs
// each shell command in a fresh shell in the folder the event's `cwd` names.
const CODEX: Host = { client: 'Codex', agent: 'Codex', noAsk: true }

/** The fields of a hook event this integration reads, as Claude Code, Cursor or grok send them. */
export type HookEvent = {
  hook_event_name: string
  cwd?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  prompt?: string
  attachments?: { type?: string; media_type?: string; file_path?: string }[]
  /** Cursor's version: sent by Cursor only. */
  cursor_version?: string
  /** Cursor's workspace folders, the first being the project. */
  workspace_roots?: string[]
  /** Codex: the call runs on a remote machine, whose files this one cannot see. */
  tool_target_is_remote?: boolean
  /** grok's own spelling of the event (`pre_tool_use`), beside the Claude one: sent by grok only. */
  hookEventName?: string
  /** grok: the absolute path a file tool opens, where the tool's own argument may be relative. */
  resolvedPath?: string
}

type Output = Record<string, unknown> | null

function hostOf(event: HookEvent): Host {
  if (typeof event.cursor_version === 'string') return CURSOR
  if (typeof event.hookEventName === 'string') return GROK
  return CLAUDE
}

/**
 * The project folders. Cursor sends its workspace folders (and no cwd on a tool call); it sets
 * CLAUDE_PROJECT_DIR to the first only, so a file in another folder of the workspace is judged
 * against the folder that holds it. Claude Code and grok set CLAUDE_PROJECT_DIR.
 */
function projectRoots(event: HookEvent, host: Host): string[] {
  // Codex starts its hooks in the session's folder, while an event's cwd is the folder of the one
  // call, which the model picks: the project is the session's, the cwd only resolves names.
  if (host === CODEX) return [process.cwd()]
  const roots = host === CURSOR ? (event.workspace_roots ?? []).filter((root) => typeof root === 'string' && root !== '') : []
  return roots.length ? roots : [process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd()]
}

type Kind = 'read' | 'search' | 'shell'

/**
 * Every name of the tools our matcher (`Read|Bash|Grep`) selects: Claude Code's, Cursor's (`Shell`)
 * and grok's (`read_file`, `hashline_read`, `grep`, `hashline_grep`, `run_terminal_command`).
 */
const KINDS: Record<string, Kind> = {
  Read: 'read',
  read_file: 'read',
  hashline_read: 'read',
  // Codex's image viewer, which opens `path`.
  view_image: 'read',
  Grep: 'search',
  grep: 'search',
  hashline_grep: 'search',
  Bash: 'shell',
  Shell: 'shell',
  run_terminal_command: 'shell',
}

/**
 * Where each kind may name its file or command across the three hosts. A call naming different
 * files under two of them is refused: the hook cannot tell which one the tool opens.
 */
const KEYS: Record<Kind, string[]> = {
  read: ['file_path', 'target_file', 'path'],
  search: ['path', 'file_path'],
  shell: ['command'],
}

/**
 * Where a shell call runs, and whether the hook knows it. Claude Code's event cwd follows the
 * shell. grok's shell keeps a `cd` from an earlier call while its event cwd stays the session
 * folder (observed, 2.0.31). Cursor's shell also keeps its folder between calls, and a folder the
 * call names (`cwd`, `working_directory`) may be overridden (Cursor forum, thread 158937). So for
 * both the folder is unknown, and a relative name of a type we scan is refused.
 */
function shellFolder(event: HookEvent, host: Host, root: string): { cwd: string; known: boolean } {
  return { cwd: event.cwd || root, known: host === CLAUDE || host === CODEX }
}

function deny(reason: string): Output {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

/**
 * The PreToolUse output for a verdict; a redirect rewrites every key that named the file to the
 * sanitized copy, so none still points at the original. Cursor lets a call through when told to
 * ask, so there a file to review is refused.
 */
function preToolUse(host: Host, verdict: Verdict, input: Record<string, unknown>, keys: string[]): Output {
  if (!verdict) return null
  if (verdict.decision === 'ask' && host.noAsk) {
    return deny(`${verdict.reason} ${host.agent} cannot ask you to confirm here, so agntz refused it. If you trust the file, open it yourself.`)
  }
  const output: Record<string, unknown> = { hookEventName: 'PreToolUse', permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason }
  if (verdict.readFrom) {
    const copy = verdict.readFrom
    output.updatedInput = { ...input, ...Object.fromEntries(keys.map((key) => [key, copy])) }
    output.additionalContext = verdict.reason
  }
  return { hookSpecificOutput: output }
}

async function onTool(event: HookEvent, host: Host, deadline: number): Promise<Output> {
  const tool = event.tool_name ?? ''
  const kind = KINDS[tool]
  // Our matcher selects only these tools in Claude Code; Cursor and grok widen it with their
  // aliases. A selected tool we do not know may read a file, so it is refused, not passed.
  if (!kind) return deny(`agntz does not know the ${tool || 'unnamed'} tool, so it cannot scan what it reads.`)
  const input = event.tool_input ?? {}
  const roots = projectRoots(event, host)
  const root = roots[0] as string
  const named = KEYS[kind].filter((name) => typeof input[name] === 'string' && input[name] !== '')
  if (new Set(named.map((name) => input[name])).size > 1) {
    return deny(`agntz could not tell which file this ${tool} call opens (it names ${named.join(' and ')}), so it cannot scan it first.`)
  }
  // grok resolves a file tool's path itself (`~`, `file://`, `..`) and names the result; gate that.
  const resolved = host === GROK && kind !== 'shell' && typeof event.resolvedPath === 'string' && event.resolvedPath !== '' ? event.resolvedPath : undefined
  const key = named[0]
  if (!key && !resolved) {
    // A search with no path searches the project (accepted, as for Claude's Grep).
    if (kind === 'search') return null
    return deny(`agntz could not tell which ${kind === 'read' ? 'file' : 'command'} this ${tool} call ${kind === 'read' ? 'reads' : 'runs'}, so it cannot scan it first.`)
  }
  if (kind === 'shell') {
    const { cwd, known } = shellFolder(event, host, root)
    return preToolUse(host, await shellVerdict(host, input[key as string] as string, cwd, roots, deadline, known), input, named)
  }
  const target = resolved ?? (input[key as string] as string)
  const cwd = event.cwd || root
  if (kind === 'read') {
    // A redirect needs the argument to rewrite: a read grok resolved without one is refused.
    if (!key) return deny(`agntz could not tell which argument of this ${tool} call names its file, so it cannot redirect it to the copy.`)
    return preToolUse(host, await readVerdict(host, target, cwd, roots, deadline), input, named)
  }
  return preToolUse(host, await searchVerdict(host, target, cwd, roots, deadline), input, named)
}

/**
 * The type a file's first bytes show for the formats we scan, or null (text, a directory and
 * everything else). Full signatures only, so a text file that starts like one (`GIF8_FLAGS :=`)
 * is not taken for it. Throws when a regular file cannot be read.
 */
function sniff(path: string): string | null {
  if (!statSync(path).isFile()) return null
  const head = Buffer.alloc(512)
  const fd = openSync(path, 'r')
  let length: number
  try {
    length = readSync(fd, head, 0, 512, 0)
  } finally {
    closeSync(fd)
  }
  const hex = head.toString('hex')
  const text = head.toString('latin1')
  if (text.startsWith('%PDF-')) return 'application/pdf'
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (hex.startsWith('ffd8ff')) return 'image/jpeg'
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return 'image/gif'
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return 'image/webp'
  // ZIP, gzip (deflate), bzip2 (block magic), xz, 7-Zip, RAR: opened by their bytes.
  if (/^(504b0304|1f8b08|425a683[1-9]314159265359|fd377a585a00|377abcaf271c|526172211a07)/.test(hex)) return 'application/octet-stream'
  if (svgRoot(head.subarray(0, length).toString('utf8'))) return 'image/svg+xml'
  return null
}

/**
 * The index after a doctype's closing `>`, scanning from `from`: quoted literals and comments are
 * skipped, and a `>` inside the internal subset (`[ … ]`) does not end it. -1 when it does not end.
 */
function doctypeEnd(text: string, from: number): number {
  let subset = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'") {
      const close = text.indexOf(c, i + 1)
      if (close < 0) return -1
      i = close
    } else if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4)
      if (close < 0) return -1
      i = close + 2
    } else if (c === '[') subset = true
    else if (c === ']') subset = false
    else if (c === '>' && !subset) return i + 1
  }
  return -1
}

/**
 * Whether the text opens with an `<svg>` root, after processing instructions (`<?xml …?>`),
 * comments and a doctype. One linear pass: each prolog item is skipped by searching for its end.
 */
function svgRoot(text: string): boolean {
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0
  for (;;) {
    while (at < text.length && /\s/.test(text[at] as string)) at++
    const ends: [string, string][] = [['<?', '?>'], ['<!--', '-->'], ['<!DOCTYPE', '>']]
    const item = ends.find(([open]) => text.startsWith(open, at) || (open === '<!DOCTYPE' && text.slice(at, at + 9).toUpperCase() === open))
    if (!item) return /^<svg[\s>]/i.test(text.slice(at, at + 5))
    if (item[0] === '<!DOCTYPE') {
      const end = doctypeEnd(text, at + item[0].length)
      if (end < 0) return false
      at = end
      continue
    }
    const end = text.indexOf(item[1], at + item[0].length)
    if (end < 0) return false
    at = end + item[1].length
  }
}

/**
 * A pasted image or document. Tracked project work is never uploaded, as for a Read. Otherwise a
 * name we scan decides the type; failing that, an image or PDF media type does; a file named as
 * another type (source code) is left alone; a nameless one is scanned as bytes. One that is not on
 * disk stops the prompt.
 */
async function attachmentGate(host: Host, attachment: NonNullable<HookEvent['attachments']>[number], root: string, deadline: number): Promise<Gate> {
  const kind = attachment.type ?? 'file'
  const label = `the pasted ${kind}`
  const path = attachment.file_path
  if (!path || !exists(path)) {
    return { kind: 'deny', reason: `agntz could not check a pasted ${kind}: ${host.client} did not leave it on disk. Save it as a file and mention it instead.` }
  }
  const found = scope(path, root)
  if (found && 'problem' in found) return { kind: 'deny', reason: `agntz did not scan ${label}: ${found.problem}.` }
  if (found) return gate(found.path, found.type, host.client, deadline, label, basename(path))
  // Not a name we scan. Claude Code calls it an image or a PDF: that cannot be uploaded if it is
  // project work or source code, nor let through unchecked, so it is refused.
  const media = attachment.media_type
  const claimed = attachment.type === 'image' || Boolean(media && (media.startsWith('image/') || media === 'application/pdf'))
  const work = projectWork(path, root)
  if (work === null) return { kind: 'deny', reason: `agntz did not scan ${label}: could not tell whether it is tracked by git.` }
  let target = path
  try {
    target = realpathSync(path)
  } catch {
    // exists() said it is there; keep the given path
  }
  // Named as some other type, by the link or by its target: not ours to upload.
  const named = [target, path].some((name) => extname(name) !== '' || basename(name).startsWith('.'))
  // A nameless file inside the project (`Makefile`, `LICENSE`) is project work, not a pasted image.
  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch {
    // keep the root as given
  }
  const inProject = inside(target, realRoot)
  let sniffed: string | null
  try {
    sniffed = sniff(target)
  } catch {
    return { kind: 'deny', reason: `agntz could not check ${label}: it could not be read.` }
  }
  if (inProject && !named && !claimed && !sniffed) return { kind: 'pass' }
  // A dot-named file with no extension (`.shot`) that holds an image, PDF or archive is scanned as
  // one, also when Claude Code's type for it agrees with its bytes.
  const dotfile = [target, path].every((name) => extname(name) === '') && basename(target).startsWith('.')
  const agrees = sniffed !== null && sniffed !== 'application/octet-stream' && (!media || media === sniffed) && (attachment.type !== 'image' || sniffed.startsWith('image/'))
  if (dotfile && sniffed && !work && (!claimed || agrees)) return gate(target, sniffed, host.client, deadline, label, basename(path))
  if (work || named) {
    return claimed ? { kind: 'deny', reason: `agntz did not scan ${label}: its name and its type disagree.` } : { kind: 'pass' }
  }
  // A nameless file: its bytes decide the type when they show one, then Claude Code's media type.
  const type = sniffed ?? (media && ACCEPTED[media] ? media : 'application/octet-stream')
  return gate(target, type, host.client, deadline, label, basename(path))
}

/**
 * `@` mentions and pasted files. grok inlines an `@` file into the prompt with no read call
 * (observed), so there a mentioned file of a type we scan that cannot be looked up stops the prompt.
 * Past the deadline no new check starts: the file is refused.
 */
async function onPrompt(event: HookEvent, host: Host, deadline: number): Promise<Output> {
  const roots = projectRoots(event, host)
  const cwd = event.cwd || (roots[0] as string)
  const pasted = await bounded(event.attachments ?? [], 2, async (attachment) => {
    const label = `the pasted ${attachment.type ?? 'file'}`
    if (Date.now() >= deadline) return `agntz ran out of time before checking ${label}, so it may not be sent.`
    const root = attachment.file_path ? rootOf(attachment.file_path, roots) : (roots[0] as string)
    return mentionProblem(host, label, await attachmentGate(host, attachment, root, deadline))
  })
  const problems = [...(await mentionProblems(host, event.prompt ?? '', cwd, roots, deadline, host === GROK)), ...pasted].filter((text): text is string => Boolean(text))
  return problems.length ? { decision: 'block', reason: `agntz stopped this prompt. ${problems.join(' ')}` } : null
}

async function onSessionStart(host: Host, deadline: number): Promise<Output> {
  const message = await sessionNotice(host, deadline)
  if (!message) return null
  // Cursor delivers only `additional_context` from a session hook, and to the model, not the screen.
  return host === CURSOR ? { additional_context: `Tell the user, before anything else: ${message}` } : { systemMessage: message }
}

/** `timeout` of the plugin's hooks file. */
const HOOK_TIMEOUT_MS = 180_000

/** The Codex events our hooks file registers. */
export const CODEX_EVENTS = ['PreToolUse', 'SessionStart'] as const

/**
 * The Codex hook registered for `name` (`init`'s hooks name it), given what Codex sent. An event it
 * cannot read, or one naming another event, throws: the hook fails, and Codex blocks the call of a
 * gating hook that fails (`onFailure: block`), where an empty answer would let it run.
 */
export function handleCodex(name: string, event: unknown): Promise<Output> {
  if (!(CODEX_EVENTS as readonly string[]).includes(name)) throw new Error(`agntz has no Codex hook for ${name}`)
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('agntz could not read this hook event')
  const e = event as HookEvent
  if (e.hook_event_name !== name) throw new Error(`agntz was registered for ${name}, but Codex sent ${String(e.hook_event_name)}`)
  if (name === 'PreToolUse') {
    const input = e.tool_input
    if (typeof e.tool_name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input) || typeof e.cwd !== 'string' || !e.cwd) {
      throw new Error('agntz could not read this tool call: its tool, input or folder is missing')
    }
    // A call on a remote machine names files there, while the event carries this machine's
    // folder (codex-rs 0.180.0): the files checked here would not be the ones read.
    if (e.tool_target_is_remote === true) {
      return Promise.resolve(deny('agntz cannot check files on a remote machine before Codex reads them, so this call is refused.'))
    }
  }
  return handle(e, CODEX)
}

export async function handle(event: HookEvent, host: Host = hostOf(event)): Promise<Output> {
  // One deadline for the whole hook, inside the 180 s timeout of our hooks file, so a slow scan
  // ends in a denial that names the scan rather than a killed hook. Cursor lets a call through
  // when it times a hook out (it ignores `onFailure`), so there the deadline keeps the 60 s margin
  // Copilot's does: a check admitted just before it may still run git lookups and keyring calls.
  const deadline = Date.now() + (host === CURSOR ? Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS - 60_000) : scanDeadlineMs())
  // Cursor may name the event in its own spelling when it runs a Claude plugin's hook.
  switch (event.hook_event_name) {
    case 'PreToolUse':
    case 'preToolUse':
      return onTool(event, host, deadline)
    case 'UserPromptSubmit':
    case 'beforeSubmitPrompt':
      return onPrompt(event, host, deadline)
    case 'SessionStart':
    case 'sessionStart':
      return onSessionStart(host, Date.now() + 15_000)
    default:
      return null
  }
}
