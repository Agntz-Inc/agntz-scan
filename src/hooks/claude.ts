import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { describe } from '../api.ts'
import { scanDeadlineMs } from '../config.ts'
import { type Gate, gate, gateFile } from '../gate.ts'
import { ACCEPTED, IN_SCOPE_EXTENSION, projectWork, scope } from '../scope.ts'
import { exists } from '../shell.ts'
import { bounded, type Host, inside, mentionedPaths, mentionProblem, readVerdict, searchVerdict, sessionNotice, shellVerdict, type Verdict } from './verdicts.ts'

// The Claude plugin's hooks run in three hosts. Cursor (desktop) and Grok Build's terminal agent
// load the Claude Code plugins enabled in ~/.claude/settings.json and run their hooks with their
// own tool names and argument keys (observed 2026-12-30, Cursor 3.36.19 and grok 2.0.31). A tool
// this handler did not know passed unscanned, so every known name of a read, a search and a shell
// call is gated here, and a call our matcher selected that is none of them is refused. The
// plugin's login skill is a slash command in all three.
const CLAUDE: Host = { client: 'Claude Code', agent: 'Claude', readTool: 'Read', login: '/agntz-scan:login' }
const CURSOR: Host = { client: 'Cursor', agent: 'Cursor', readTool: 'Read', login: '/agntz-scan:login' }
const GROK: Host = { client: 'Grok Build', agent: 'Grok', readTool: 'read_file', login: '/agntz-scan:login' }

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
  /** grok's own spelling of the event (`pre_tool_use`), beside the Claude one: sent by grok only. */
  hookEventName?: string
}

type Output = Record<string, unknown> | null

function hostOf(event: HookEvent): Host {
  if (typeof event.cursor_version === 'string') return CURSOR
  if (typeof event.hookEventName === 'string') return GROK
  return CLAUDE
}

/** The project root; Cursor and grok set CLAUDE_PROJECT_DIR too, and Cursor sends no cwd. */
const projectDir = (event: HookEvent) => process.env.CLAUDE_PROJECT_DIR || event.workspace_roots?.[0] || event.cwd || process.cwd()

type Kind = 'read' | 'search' | 'shell'

/**
 * Every name of the tools our matcher (`Read|Bash|Grep`) selects: Claude Code's, Cursor's (`Shell`)
 * and grok's (`read_file`, `hashline_read`, `grep`, `run_terminal_command`).
 */
const KINDS: Record<string, Kind> = {
  Read: 'read',
  read_file: 'read',
  hashline_read: 'read',
  Grep: 'search',
  grep: 'search',
  Bash: 'shell',
  Shell: 'shell',
  run_terminal_command: 'shell',
}

/** Where each kind names its file or command: Claude Code, Cursor and grok use different keys. */
const KEYS: Record<Kind, string[]> = {
  read: ['file_path', 'target_file', 'path'],
  search: ['path', 'file_path'],
  shell: ['command'],
}

function deny(reason: string): Output {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

/**
 * The PreToolUse output for a verdict; a redirect rewrites `key` to the sanitized copy. Cursor lets
 * a call through when told to ask, so there a file to review is refused.
 */
function preToolUse(host: Host, verdict: Verdict, input: Record<string, unknown>, key: string): Output {
  if (!verdict) return null
  if (verdict.decision === 'ask' && host === CURSOR) {
    return deny(`${verdict.reason} Cursor cannot ask you to confirm here, so agntz refused it. If you trust the file, open it yourself.`)
  }
  const output: Record<string, unknown> = { hookEventName: 'PreToolUse', permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason }
  if (verdict.readFrom) {
    output.updatedInput = { ...input, [key]: verdict.readFrom }
    output.additionalContext = verdict.reason
  }
  return { hookSpecificOutput: output }
}

async function onTool(event: HookEvent, deadline: number): Promise<Output> {
  const host = hostOf(event)
  const tool = event.tool_name ?? ''
  const kind = KINDS[tool]
  // Claude Code sends only the three tools our matcher names. Cursor and grok widen it with their
  // aliases, so a selected tool we do not know may read a file: it is refused, not passed.
  if (!kind) return host === CLAUDE ? null : deny(`agntz does not know the ${tool || 'unnamed'} tool, so it cannot scan what it reads.`)
  const input = event.tool_input ?? {}
  const root = projectDir(event)
  // Cursor sends no cwd for a tool call, and an empty one for a shell call.
  const cwd = (kind === 'shell' && typeof input.cwd === 'string' && input.cwd) || event.cwd || root
  const key = KEYS[kind].find((name) => typeof input[name] === 'string' && input[name] !== '')
  if (!key) {
    // A search with no path searches the project (accepted, as before). Claude Code's own reads
    // and commands always carry theirs; another host's may not, and is refused.
    if (kind === 'search' || host === CLAUDE) return null
    return deny(`agntz could not tell which ${kind === 'read' ? 'file' : 'command'} this ${tool} call ${kind === 'read' ? 'reads' : 'runs'}, so it cannot scan it first.`)
  }
  const value = input[key] as string
  switch (kind) {
    case 'read':
      return preToolUse(host, await readVerdict(host, value, cwd, root, deadline), input, key)
    case 'search':
      return preToolUse(host, await searchVerdict(host, value, cwd, root, deadline), input, key)
    case 'shell':
      return preToolUse(host, await shellVerdict(host, value, cwd, root, deadline), input, key)
  }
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
 */
async function onPrompt(event: HookEvent, deadline: number): Promise<Output> {
  const host = hostOf(event)
  const root = projectDir(event)
  const cwd = event.cwd || root
  const strict = host === GROK
  type Item = { label: string; run: () => Promise<string | null> }
  const items: Item[] = [
    ...mentionedPaths(event.prompt ?? '', cwd).map((path) => ({
      label: path,
      run: async () => {
        const result = await gateFile(path, root, host.client, deadline)
        if (result) return mentionProblem(host, path, result)
        return strict && IN_SCOPE_EXTENSION.test(path) && !exists(path) ? `agntz could not check ${path}: it could not be found or opened.` : null
      },
    })),
    ...(event.attachments ?? []).map((attachment) => ({
      label: `the pasted ${attachment.type ?? 'file'}`,
      run: async () => mentionProblem(host, `the pasted ${attachment.type ?? 'file'}`, await attachmentGate(host, attachment, root, deadline)),
    })),
  ]
  const results = await bounded(items, 2, (item) => item.run())
  const problems = results.filter((text): text is string => Boolean(text))
  return problems.length ? { decision: 'block', reason: `agntz stopped this prompt. ${problems.join(' ')}` } : null
}

async function onSessionStart(host: Host, deadline: number): Promise<Output> {
  const message = await sessionNotice(host, deadline)
  return message ? { systemMessage: message } : null
}

/** `timeout` of the plugin's hooks file. */
const HOOK_TIMEOUT_MS = 180_000

export async function handle(event: HookEvent): Promise<Output> {
  // One deadline for the whole hook, inside the 180 s timeout of our hooks file, so a slow scan
  // ends in a denial that names the scan rather than a killed hook. Cursor lets a call through
  // when it times a hook out (it ignores `onFailure`), so there the deadline keeps the 60 s margin
  // Copilot's does: a check admitted just before it may still run git lookups and keyring calls.
  const host = hostOf(event)
  const deadline = Date.now() + (host === CURSOR ? Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS - 60_000) : scanDeadlineMs())
  // Cursor may name the event in its own spelling when it runs a Claude plugin's hook.
  switch (event.hook_event_name) {
    case 'PreToolUse':
    case 'preToolUse':
      return onTool(event, deadline)
    case 'UserPromptSubmit':
    case 'beforeSubmitPrompt':
      return onPrompt(event, deadline)
    case 'SessionStart':
    case 'sessionStart':
      return onSessionStart(host, Date.now() + 15_000)
    default:
      return null
  }
}
