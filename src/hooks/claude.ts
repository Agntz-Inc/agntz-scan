import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { describe } from '../api.ts'
import { ensureSignInStarted } from '../auth.ts'
import { scanDeadlineMs } from '../config.ts'
import { load } from '../credentials.ts'
import { type Gate, gate, gateFile } from '../gate.ts'
import { ACCEPTED, IN_SCOPE_EXTENSION, scope } from '../scope.ts'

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

function home(word: string): string {
  return word === '~' || word.startsWith('~/') ? join(homedir(), word.slice(1)) : word
}

async function onRead(event: HookEvent, deadline: number): Promise<Output> {
  const input = event.tool_input ?? {}
  const path = input.file_path
  if (typeof path !== 'string') return null
  const root = projectDir(event)
  const result = await gateFile(path, root, CLIENT, deadline)
  if (!result || result.kind === 'pass') return null
  switch (result.kind) {
    case 'sanitized':
      // The copy sits in our cache, outside the project: auto-approve only what the user's own
      // rules would have let Claude read without asking. Deny and ask rules still apply.
      return preToolUse(inside(path, root) ? 'allow' : 'ask', result.note, {
        updatedInput: { ...input, file_path: result.path },
        additionalContext: result.note,
      })
    case 'ask':
      return preToolUse('ask', result.reason)
    case 'deny':
    case 'sign-in':
      return preToolUse('deny', result.reason)
  }
}

/** The Grep tool reads file contents too; a single named file is gated like a Read. */
async function onGrep(event: HookEvent, deadline: number): Promise<Output> {
  const path = event.tool_input?.path
  if (typeof path !== 'string') return null
  const result = await gateFile(resolve(event.cwd || process.cwd(), path), projectDir(event), CLIENT, deadline)
  if (!result || result.kind === 'pass') return null
  if (result.kind === 'sanitized') return preToolUse('deny', `agntz releases only a sanitized copy of ${path}. Read it with the Read tool instead.`)
  return preToolUse(result.kind === 'ask' ? 'ask' : 'deny', result.reason)
}

/** Commands that put a file's contents in front of the model. */
const READERS: Record<string, true> = Object.fromEntries(
  [
    'cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'strings', 'xxd', 'hexdump', 'od', 'base64',
    'pdftotext', 'pdfinfo', 'pdftohtml', 'pdfdetach', 'pdftoppm', 'qpdf', 'mutool', 'exiftool', 'identify', 'tesseract',
    'unzip', 'zipinfo', 'zcat', 'gzcat', 'gunzip', 'bzcat', 'xzcat', 'tar', 'bsdtar', '7z', 'unrar',
    'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'markitdown', 'pandoc', 'jq',
  ].map((name) => [name, true]),
)

/** Commands that run another command; their own options are skipped to find it. */
const WRAPPERS: Record<string, true> = Object.fromEntries(
  ['sudo', 'command', 'exec', 'env', 'nice', 'nohup', 'time', 'timeout', 'stdbuf', 'caffeinate'].map((name) => [name, true]),
)

const SHELLS: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true }

/** Splits a command line into words per simple command, honouring quotes. */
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
    } else if ('|;&\n()`'.includes(c)) {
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
  const path = resolve(cwd, home(word))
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

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/** Skips a wrapper's own options (and `timeout`'s duration) to reach the command it runs. */
function unwrap(words: string[], start: number): number {
  let index = start
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] as string)) index++
  while (WRAPPERS[(words[index] ?? '').split('/').pop() ?? '']) {
    const name = (words[index] ?? '').split('/').pop()
    index++
    while (index < words.length && ((words[index] as string).startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] as string))) {
      const option = words[index] as string
      index++
      if (name === 'sudo' && /^-[ugCDhpRrT]$/.test(option)) index++
      if (name === 'nice' && option === '-n') index++
    }
    if (name === 'timeout') index++
  }
  return index
}

export type Reads = { paths: string[]; unresolved: string[] }

/** Readers whose first operand is a pattern or program, unless `-e`/`-f` supplied it. */
const PATTERN_FIRST: Record<string, true> = { grep: true, egrep: true, fgrep: true, rg: true, sed: true, awk: true, jq: true }

/** Readers whose operands after the input are outputs (`pdftotext in.pdf out.txt`). */
const INPUT_THEN_OUTPUT: Record<string, true> = { pdftotext: true, pdftohtml: true, pdftoppm: true, tesseract: true }

const commandName = (word: string | undefined) => (word ?? '').split('/').pop() ?? ''

/**
 * What a Bash command reads: operands of known readers, `<` redirects and `for … in` lists,
 * followed through `cd`, wrappers and `sh -c`. Anything it cannot pin down is reported as
 * unresolved, and the hook refuses the command rather than guessing: an operand that looks like a
 * file we scan but is not found, a variable that is not a resolved loop variable, brace expansion,
 * file names fed through `xargs` or `find -exec`, and a working directory it cannot follow.
 *
 * The operators between commands are not parsed, so a relative operand after a `cd` is checked
 * in every directory the command may be in at that point.
 */
export function readPaths(command: string, startCwd: string): Reads {
  const paths: string[] = []
  const unresolved: string[] = []
  let cwds = [startCwd]
  let cwdKnown = true
  const loopVars: Record<string, true> = {}
  const operand = (word: string, reader: boolean) => {
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word)
    if (variable && loopVars[variable[1] as string]) return // its list was gated where it was set
    if (word.includes('$') || /[{}]/.test(word)) {
      if (reader) unresolved.push(word)
      return
    }
    const absolute = isAbsolute(home(word))
    if (!absolute && !cwdKnown) {
      if (reader) unresolved.push(`${word} (after a cd it cannot follow)`)
      return
    }
    const found = (absolute ? [startCwd] : cwds).flatMap((cwd) => expand(cwd, word)).filter(exists)
    if (found.length) {
      paths.push(...found)
      return
    }
    if (reader && IN_SCOPE_EXTENSION.test(word)) unresolved.push(word)
  }
  for (const words of commandWords(command)) {
    if (words[0] === 'do' || words[0] === 'then' || words[0] === 'else') words.shift()
    if (words[0] === 'cd') {
      const target = words[1]
      if (!target || target === '-' || target.includes('$')) cwdKnown = false
      else cwds = [...new Set([...cwds, ...cwds.map((cwd) => resolve(cwd, home(target)))])]
      continue
    }
    if (words[0] === 'for') {
      const list = words.indexOf('in')
      if (words[1]) loopVars[words[1]] = true
      // Every listed item is gated; one that cannot be resolved leaves the loop variable unknown.
      for (const word of list < 0 ? [] : words.slice(list + 1)) {
        if (word === 'do') continue
        const before = unresolved.length
        operand(word, true)
        if (unresolved.length > before && words[1]) delete loopVars[words[1]]
      }
      if (list < 0) unresolved.push('a for loop over its arguments')
      continue
    }
    const index = unwrap(words, 0)
    const name = commandName(words[index])
    // File names produced at run time: refused when anything after them could read a file.
    if (name === 'xargs' || (name === 'find' && words.some((word) => /^-(exec|execdir|ok|okdir)$/.test(word)))) {
      const rest = words.slice(index + 1).map(commandName)
      if (rest.some((word) => READERS[word] || SHELLS[word] || WRAPPERS[word])) unresolved.push(`file names fed through ${name}`)
      continue
    }
    if (SHELLS[name]) {
      // `sh -c '…'` is parsed in every directory the command may be in; a script file is not
      // followed (documented as best effort, like any program that opens files itself).
      const flag = words.findIndex((word, i) => i > index && /^-[a-z]*c[a-z]*$/.test(word))
      const code = flag >= 0 ? words[flag + 1] : undefined
      if (code && !cwdKnown) unresolved.push('sh -c after a cd it cannot follow')
      else if (code) {
        for (const cwd of cwds) {
          const inner = readPaths(code, cwd)
          paths.push(...inner.paths)
          unresolved.push(...inner.unresolved)
        }
      }
      continue
    }
    const reader = READERS[name] === true
    let inputSeen = false
    let patternPending = PATTERN_FIRST[name] === true
    for (let i = index + 1; i < words.length; i++) {
      const word = words[i] as string
      if (word === '>') {
        i++
        continue
      }
      if (word === '<') {
        const next = words[++i]
        if (next) operand(next, true)
        continue
      }
      if (!reader) continue
      if (PATTERN_FIRST[name] && /^(-e|-f|--regexp|--file)$/.test(word)) {
        i++
        patternPending = false
        continue
      }
      if (word.startsWith('-')) continue
      if (patternPending) {
        patternPending = false
        continue
      }
      if (INPUT_THEN_OUTPUT[name] && inputSeen) continue
      if (INPUT_THEN_OUTPUT[name] && !IN_SCOPE_EXTENSION.test(word) && !exists(resolve(cwds[0] as string, home(word)))) continue // an option's value
      operand(word, true)
      inputSeen = true
    }
  }
  return { paths: [...new Set(paths)], unresolved }
}

/** Runs `work` over `items`, at most `limit` at a time (one token runs two scans at once). */
async function bounded<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}

async function onBash(event: HookEvent, deadline: number): Promise<Output> {
  const command = event.tool_input?.command
  if (typeof command !== 'string') return null
  const root = projectDir(event)
  const { paths, unresolved } = readPaths(command, event.cwd || process.cwd())
  if (unresolved.length) {
    return preToolUse(
      'deny',
      `agntz cannot tell which files this command reads (${unresolved.join(', ')}), so it cannot scan them first. Read PDFs, images, archives and outside text with the Read tool, or name each file in the command.`,
    )
  }
  // Every file the command reads is decided, so the reason names all of them.
  const gates = await bounded(paths, 2, async (path) => ({ path, result: await gateFile(path, root, CLIENT, deadline) }))
  const denies: string[] = []
  const copies: string[] = []
  const asks: string[] = []
  for (const { path, result } of gates) {
    if (!result || result.kind === 'pass') continue
    if (result.kind === 'deny' || result.kind === 'sign-in') denies.push(result.reason)
    else if (result.kind === 'sanitized') copies.push(path)
    else asks.push(result.reason)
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
  for (const match of prompt.matchAll(/(?:^|[\s(\[{"'])@(?:"([^"]+)"|([^\s)\]}"']+))/g)) {
    const raw = (match[1] ?? match[2] ?? '').replace(/[.,;:!?]+$/, '').replace(/#L?\d+(-\d+)?$/, '')
    if (raw) paths.push(resolve(cwd, home(raw)))
  }
  return paths
}

function problem(name: string, result: Gate): string | null {
  switch (result.kind) {
    case 'pass':
      return null
    case 'sanitized':
      return `${name}: only its sanitized copy is safe. Mention it without "@" and ask Claude to read it; the read gets the copy.`
    case 'ask':
      return `${result.reason} To use it anyway, mention it without "@" and ask Claude to read it: you will be asked to confirm.`
    case 'deny':
    case 'sign-in':
      return result.reason
  }
}

/**
 * A pasted image or document. A file whose name says it is not ours to scan (source code, tracked
 * project text) is left alone, as for a Read; one whose name says nothing is scanned by its media
 * type; one that is not on disk stops the prompt.
 */
async function attachmentGate(attachment: NonNullable<HookEvent['attachments']>[number], root: string, deadline: number): Promise<Gate> {
  const kind = attachment.type ?? 'file'
  const path = attachment.file_path
  if (!path || !exists(path)) {
    return { kind: 'deny', reason: `agntz could not check a pasted ${kind}: Claude Code did not leave it on disk. Save it as a file and mention it instead.` }
  }
  const found = scope(path, root)
  if (found && 'problem' in found) return { kind: 'deny', reason: `agntz did not scan the pasted ${kind}: ${found.problem}.` }
  if (found) return gate(found.path, found.type, CLIENT, deadline, `the pasted ${kind}`)
  if (extname(path)) return { kind: 'pass' }
  const type = attachment.media_type && ACCEPTED[attachment.media_type] ? attachment.media_type : 'application/octet-stream'
  return gate(path, type, CLIENT, deadline, `the pasted ${kind}`)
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
    return result && problem(item.label, result)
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
      if (event.tool_name === 'Read') return onRead(event, deadline)
      if (event.tool_name === 'Bash') return onBash(event, deadline)
      if (event.tool_name === 'Grep') return onGrep(event, deadline)
      return null
    case 'UserPromptSubmit':
      return onPrompt(event, deadline)
    case 'SessionStart':
      return onSessionStart(Date.now() + 15_000)
    default:
      return null
  }
}
