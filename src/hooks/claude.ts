import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { describe } from '../api.ts'
import { ensureSignInStarted } from '../auth.ts'
import { scanDeadlineMs } from '../config.ts'
import { load } from '../credentials.ts'
import { type Gate, gate, gateFile } from '../gate.ts'
import { ACCEPTED, projectWork, scope } from '../scope.ts'
import { exists } from '../shell.ts'
import { bounded, type Host, inside, mentionedPaths, mentionProblem, readVerdict, searchVerdict, shellVerdict, type Verdict } from './verdicts.ts'

const HOST: Host = { client: 'Claude Code', agent: 'Claude', readTool: 'Read' }
const CLIENT = HOST.client

/** The fields of a Claude Code hook event this integration reads. */
export type HookEvent = {
  hook_event_name: string
  cwd?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  prompt?: string
  attachments?: { type?: string; media_type?: string; file_path?: string }[]
}

type Output = Record<string, unknown> | null

const projectDir = (event: HookEvent) => process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd()

/** Claude Code's PreToolUse output for a verdict; a redirect rewrites `key` to the sanitized copy. */
function preToolUse(verdict: Verdict, input: Record<string, unknown>, key: string): Output {
  if (!verdict) return null
  const output: Record<string, unknown> = { hookEventName: 'PreToolUse', permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason }
  if (verdict.readFrom) {
    output.updatedInput = { ...input, [key]: verdict.readFrom }
    output.additionalContext = verdict.reason
  }
  return { hookSpecificOutput: output }
}

async function onTool(event: HookEvent, deadline: number): Promise<Output> {
  const input = event.tool_input ?? {}
  const cwd = event.cwd || process.cwd()
  const root = projectDir(event)
  switch (event.tool_name) {
    case 'Read':
      return typeof input.file_path === 'string' ? preToolUse(await readVerdict(HOST, input.file_path, cwd, root, deadline), input, 'file_path') : null
    case 'Grep':
      return typeof input.path === 'string' ? preToolUse(await searchVerdict(HOST, input.path, cwd, root, deadline), input, 'path') : null
    case 'Bash':
      return typeof input.command === 'string' ? preToolUse(await shellVerdict(HOST, input.command, cwd, root, deadline), input, 'command') : null
    default:
      return null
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
async function attachmentGate(attachment: NonNullable<HookEvent['attachments']>[number], root: string, deadline: number): Promise<Gate> {
  const kind = attachment.type ?? 'file'
  const label = `the pasted ${kind}`
  const path = attachment.file_path
  if (!path || !exists(path)) {
    return { kind: 'deny', reason: `agntz could not check a pasted ${kind}: Claude Code did not leave it on disk. Save it as a file and mention it instead.` }
  }
  const found = scope(path, root)
  if (found && 'problem' in found) return { kind: 'deny', reason: `agntz did not scan ${label}: ${found.problem}.` }
  if (found) return gate(found.path, found.type, CLIENT, deadline, label, basename(path))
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
  if (dotfile && sniffed && !work && (!claimed || agrees)) return gate(target, sniffed, CLIENT, deadline, label, basename(path))
  if (work || named) {
    return claimed ? { kind: 'deny', reason: `agntz did not scan ${label}: its name and its type disagree.` } : { kind: 'pass' }
  }
  // A nameless file: its bytes decide the type when they show one, then Claude Code's media type.
  const type = sniffed ?? (media && ACCEPTED[media] ? media : 'application/octet-stream')
  return gate(target, type, CLIENT, deadline, label, basename(path))
}

async function onPrompt(event: HookEvent, deadline: number): Promise<Output> {
  const cwd = event.cwd || process.cwd()
  const root = projectDir(event)
  type Item = { label: string; run: () => Promise<Gate | null> }
  const items: Item[] = [
    ...mentionedPaths(event.prompt ?? '', cwd).map((path) => ({ label: path, run: () => gateFile(path, root, CLIENT, deadline) })),
    ...(event.attachments ?? []).map((attachment) => ({ label: `the pasted ${attachment.type ?? 'file'}`, run: () => attachmentGate(attachment, root, deadline) })),
  ]
  const results = await bounded(items, 2, async (item) => {
    const result = await item.run()
    return result && mentionProblem(HOST, item.label, result)
  })
  const problems = results.filter((text): text is string => Boolean(text))
  return problems.length ? { decision: 'block', reason: `agntz stopped this prompt. ${problems.join(' ')}` } : null
}

async function onSessionStart(deadline: number): Promise<Output> {
  const credential = load()
  const now = Date.now()
  if (credential && (!credential.expires_at || Date.parse(credential.expires_at) > now)) {
    const left = credential.expires_at ? Date.parse(credential.expires_at) - now : Infinity
    if (left < 7 * 24 * 3600 * 1000) {
      return { systemMessage: `agntz-scan: this machine's token expires ${credential.expires_at}. Run /agntz-scan:login to renew it.` }
    }
    return null
  }
  try {
    const pending = await ensureSignInStarted(CLIENT, deadline)
    return {
      systemMessage: `agntz-scan: approve code ${pending.user_code} at ${pending.verification_uri_complete} to scan files before Claude reads them. Until then, PDFs, images and archives are not read.`,
    }
  } catch (error) {
    return { systemMessage: `agntz-scan: not signed in, and the sign-in could not start (${describe(error)}). Run /agntz-scan:login.` }
  }
}

export async function handle(event: HookEvent): Promise<Output> {
  // One deadline for the whole hook, inside the 180 s Claude Code gives it, so a slow scan ends in
  // a denial that names the scan rather than a killed hook.
  const deadline = Date.now() + scanDeadlineMs()
  switch (event.hook_event_name) {
    case 'PreToolUse':
      return onTool(event, deadline)
    case 'UserPromptSubmit':
      return onPrompt(event, deadline)
    case 'SessionStart':
      return onSessionStart(Date.now() + 15_000)
    default:
      return null
  }
}
