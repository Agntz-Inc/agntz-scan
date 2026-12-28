import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { ensureSignInStarted } from '../auth.ts'
import { describe } from '../api.ts'
import { load } from '../credentials.ts'
import { type Gate, gateFile } from '../gate.ts'

const CLIENT = 'Claude Code'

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

function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function preToolUse(decision: 'allow' | 'ask' | 'deny', reason: string, extra: Record<string, unknown> = {}): Output {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason, ...extra } }
}

async function onRead(event: HookEvent): Promise<Output> {
  const input = event.tool_input ?? {}
  const path = input.file_path
  if (typeof path !== 'string') return null
  const root = projectDir(event)
  const gate = await gateFile(path, root, CLIENT)
  if (!gate || gate.kind === 'pass') return null
  switch (gate.kind) {
    case 'sanitized':
      // The copy sits in our cache, outside the project: auto-approve only what the user's own
      // rules would have let Claude read without asking.
      return preToolUse(inside(path, root) ? 'allow' : 'ask', gate.note, {
        updatedInput: { ...input, file_path: gate.path },
        additionalContext: gate.note,
      })
    case 'ask':
      return preToolUse('ask', gate.reason)
    case 'deny':
    case 'sign-in':
      return preToolUse('deny', gate.reason)
  }
}

/** Commands that put a file's contents in front of the model. */
const READERS: Record<string, true> = Object.fromEntries(
  [
    'cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'strings', 'xxd', 'hexdump', 'od', 'base64',
    'pdftotext', 'pdfinfo', 'pdftohtml', 'pdfdetach', 'qpdf', 'mutool', 'exiftool', 'identify', 'tesseract',
    'unzip', 'zipinfo', 'zcat', 'gzcat', 'gunzip', 'bzcat', 'xzcat', 'tar', 'bsdtar', '7z',
    'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'markitdown', 'pandoc',
  ].map((name) => [name, true]),
)

/** Splits a command line into words per simple command, honouring quotes; enough to find file operands. */
export function commandWords(command: string): string[][] {
  const commands: string[][] = []
  let words: string[] = []
  let word = ''
  let quote: string | null = null
  let started = false
  const endWord = () => {
    if (started) words.push(word)
    word = ''
    started = false
  }
  const endCommand = () => {
    endWord()
    if (words.length) commands.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < command.length) word += command[++i]
      else word += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      started = true
    } else if (c === '\\' && i + 1 < command.length) {
      word += command[++i]
      started = true
    } else if (c === ' ' || c === '\t') {
      endWord()
    } else if (c === '|' || c === ';' || c === '&' || c === '\n' || c === '(' || c === ')') {
      endCommand()
    } else if (c === '<' || c === '>') {
      endWord()
      words.push(c)
    } else {
      word += c
      started = true
    }
  }
  endCommand()
  return commands
}

/** A shell glob in the last path segment (`docs/*.pdf`) expanded the way the shell would. */
function expand(cwd: string, word: string): string[] {
  const path = word === '~' || word.startsWith('~/') ? join(homedir(), word.slice(1)) : resolve(cwd, word)
  const pattern = basename(path)
  if (!/[*?[]/.test(pattern)) return [path]
  const source = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
  const regex = new RegExp(`^${source}$`)
  try {
    return readdirSync(dirname(path))
      .filter((entry) => regex.test(entry) && (pattern.startsWith('.') || !entry.startsWith('.')))
      .map((entry) => join(dirname(path), entry))
  } catch {
    return []
  }
}

/** The files a Bash command reads: operands of known readers, and anything redirected in with `<`. */
export function readPaths(command: string, cwd: string): string[] {
  const paths: string[] = []
  for (const words of commandWords(command)) {
    let index = 0
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] as string)) index++
    if (words[index] === 'sudo' || words[index] === 'command' || words[index] === 'xargs') index++
    const name = (words[index] ?? '').split('/').pop() ?? ''
    const reader = READERS[name] === true
    for (let i = index + 1; i < words.length; i++) {
      const word = words[i] as string
      if (word === '>') {
        i++
        continue
      }
      if (word === '<') {
        const next = words[++i]
        if (next) paths.push(...expand(cwd, next))
        continue
      }
      if (reader && !word.startsWith('-')) paths.push(...expand(cwd, word))
    }
  }
  return [...new Set(paths)]
}

async function onBash(event: HookEvent): Promise<Output> {
  const command = event.tool_input?.command
  if (typeof command !== 'string') return null
  const cwd = event.cwd || process.cwd()
  const root = projectDir(event)
  // Every file the command reads is decided, so the reason names all of them.
  const denies: string[] = []
  const copies: string[] = []
  const asks: string[] = []
  for (const path of readPaths(command, cwd)) {
    const gate = await gateFile(path, root, CLIENT)
    if (!gate || gate.kind === 'pass') continue
    if (gate.kind === 'deny' || gate.kind === 'sign-in') denies.push(gate.reason)
    else if (gate.kind === 'sanitized') copies.push(path)
    else asks.push(gate.reason)
  }
  if (copies.length) {
    denies.push(
      `agntz releases only a sanitized copy of ${copies.join(', ')}. Use the Read tool on ${copies.length > 1 ? 'them' : 'it'} instead of a shell command: the read is redirected to the copy.`,
    )
  }
  if (denies.length) return preToolUse('deny', [...denies, ...asks].join(' '))
  return asks.length ? preToolUse('ask', asks.join(' ')) : null
}

/** `@path` mentions in a prompt; Claude Code inlines those files without a Read call. */
export function mentionedPaths(prompt: string, cwd: string): string[] {
  const paths: string[] = []
  for (const match of prompt.matchAll(/(?<!\S)@(?:"([^"]+)"|(\S+))/g)) {
    const raw = (match[1] ?? match[2] ?? '').replace(/[.,;:!?)\]]+$/, '').replace(/#L\d+(-\d+)?$/, '')
    if (raw) paths.push(resolve(cwd, raw))
  }
  return paths
}

function problem(name: string, gate: Gate): string | null {
  switch (gate.kind) {
    case 'pass':
      return null
    case 'sanitized':
      return `${name}: only its sanitized copy is safe. Mention it without "@" and ask Claude to read it; the read gets the copy.`
    case 'ask':
      return `${gate.reason} To use it anyway, mention it without "@" and ask Claude to read it: you will be asked to confirm.`
    case 'deny':
    case 'sign-in':
      return gate.reason
  }
}

async function onPrompt(event: HookEvent): Promise<Output> {
  const cwd = event.cwd || process.cwd()
  const root = projectDir(event)
  const problems: string[] = []
  for (const path of mentionedPaths(event.prompt ?? '', cwd)) {
    const gate = await gateFile(path, root, CLIENT)
    const text = gate && problem(path, gate)
    if (text) problems.push(text)
  }
  for (const attachment of event.attachments ?? []) {
    if (!attachment.file_path) {
      problems.push(`agntz could not check a pasted ${attachment.type ?? 'file'}: Claude Code did not save it to disk. Save it as a file and mention it instead.`)
      continue
    }
    // A pasted file is never project text: scan it whatever its type.
    const gate = await gateFile(attachment.file_path, '/nonexistent-project', CLIENT)
    const text = gate && problem('the pasted file', gate)
    if (text) problems.push(text)
  }
  return problems.length ? { decision: 'block', reason: `agntz stopped this prompt. ${problems.join(' ')}` } : null
}

async function onSessionStart(): Promise<Output> {
  const credential = load()
  const now = Date.now()
  if (credential && (!credential.expires_at || Date.parse(credential.expires_at) > now)) {
    const left = credential.expires_at ? Date.parse(credential.expires_at) - now : Infinity
    if (left < 7 * 24 * 3600 * 1000) {
      return { systemMessage: `agntz-scan: this machine's token expires ${credential.expires_at}. Run "agntz-scan login" or /agntz-scan:login to renew it.` }
    }
    return null
  }
  try {
    const pending = await ensureSignInStarted(CLIENT)
    return {
      systemMessage: `agntz-scan: approve code ${pending.user_code} at ${pending.verification_uri_complete} to scan files before Claude reads them. Until then, PDFs, images and archives are not read.`,
    }
  } catch (error) {
    return { systemMessage: `agntz-scan: not signed in, and the sign-in could not start (${describe(error)}). Run /agntz-scan:login.` }
  }
}

export async function handle(event: HookEvent): Promise<Output> {
  switch (event.hook_event_name) {
    case 'PreToolUse':
      if (event.tool_name === 'Read') return onRead(event)
      if (event.tool_name === 'Bash') return onBash(event)
      return null
    case 'UserPromptSubmit':
      return onPrompt(event)
    case 'SessionStart':
      return onSessionStart()
    default:
      return null
  }
}
