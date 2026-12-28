import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { describe } from '../api.ts'
import { ensureSignInStarted } from '../auth.ts'
import { scanDeadlineMs } from '../config.ts'
import { load } from '../credentials.ts'
import { type Gate, gate, gateFile } from '../gate.ts'
import { ACCEPTED, IN_SCOPE_EXTENSION, projectWork, scope } from '../scope.ts'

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

/**
 * Commands whose file operands never reach the model: their operands are not scanned. Every other
 * command is assumed able to print a file it names, and each existing file it names is scanned.
 */
const NON_READERS: Record<string, true> = Object.fromEntries(
  ['cp', 'mv', 'rm', 'ln', 'ls', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'stat', 'du', 'echo', 'printf', 'true', 'false', 'test', '[', 'export', 'unset', 'which', 'type', 'popd', 'sleep', 'kill', 'mktemp', 'open', 'xdg-open'].map((name) => [name, true]),
)

/** Commands known to print the files they are given; they are held to the strict rules. */
const READERS: Record<string, true> = Object.fromEntries(
  [
    'cat', 'tac', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'strings', 'xxd', 'hexdump', 'od', 'base64',
    'pdftotext', 'pdfinfo', 'pdftohtml', 'pdfdetach', 'pdftoppm', 'qpdf', 'mutool', 'exiftool', 'identify', 'tesseract',
    'unzip', 'zipinfo', 'zcat', 'gzcat', 'gunzip', 'bzcat', 'xzcat', 'tar', 'bsdtar', '7z', 'unrar',
    'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'markitdown', 'pandoc', 'jq',
    'python', 'python3', 'node', 'ruby', 'perl', 'deno', 'bun',
  ].map((name) => [name, true]),
)

/** Commands that run another command; their own options are skipped to find it. */
const WRAPPERS: Record<string, true> = Object.fromEntries(
  ['sudo', 'command', 'builtin', 'exec', 'env', 'nice', 'nohup', 'time', 'timeout', 'stdbuf', 'caffeinate'].map((name) => [name, true]),
)

/** Words that open a compound command; the simple command after them is what runs. */
const KEYWORDS: Record<string, true> = Object.fromEntries(
  ['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'case', 'esac', '!', '{', '}'].map((name) => [name, true]),
)

const SHELLS: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true, ksh: true }

/** Commands that build other commands from their input; refused when what they run may read. */
const RUNNERS: Record<string, true> = { xargs: true, parallel: true }

/** Readers whose first operand is a pattern or program, unless an option supplied it. */
const PATTERN_FIRST: Record<string, true> = { grep: true, egrep: true, fgrep: true, rg: true, sed: true, awk: true, jq: true }
const PATTERN_OPTION = /^(-e|-f|--regexp|--expression|--file|--from-file)(=.*)?$|^-[ef].+/

/** Options whose value is the next word, per reader (the value is never taken as the pattern). */
const VALUE_OPTIONS: Record<string, string[]> = {
  grep: ['-A', '-B', '-C', '-m', '-d', '-D', '--max-count', '--include', '--exclude'],
  egrep: ['-A', '-B', '-C', '-m'],
  fgrep: ['-A', '-B', '-C', '-m'],
  rg: ['-A', '-B', '-C', '-m', '-g', '-t', '-T', '-M', '-j', '--glob', '--type', '--max-count'],
  awk: ['-v', '-F'],
  head: ['-n', '-c'],
  tail: ['-n', '-c'],
  cut: ['-d', '-f', '-c', '-b'],
  sort: ['-k', '-t', '-o'],
  pdftotext: ['-f', '-l', '-r', '-x', '-y', '-W', '-H', '-enc', '-opw', '-upw'],
  pdftoppm: ['-f', '-l', '-r', '-scale-to'],
  tesseract: ['-l', '--psm', '--oem'],
  python: ['-m', '-W', '-X'],
  python3: ['-m', '-W', '-X'],
}

/** Options whose next word is code, not a file (`python -c '…'`, `node -e '…'`). */
const CODE_OPTIONS: Record<string, true> = { '-c': true, '-e': true, '--eval': true, '-p': true, '--print': true }

const commandName = (word: string | undefined) => (word ?? '').split('/').pop() ?? ''
const isGlob = (word: string) => /[*?[]/.test(word)
const isDynamic = (word: string) => /[$`{}]/.test(word)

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
  while (WRAPPERS[commandName(words[index])]) {
    const name = commandName(words[index])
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

/**
 * What a Bash command may read, in two lists: existing files it names, which are scanned, and
 * operands it cannot pin down, for which the hook refuses the command.
 *
 * Every command except a short list of ones that never print a file is assumed to read the files
 * it names, so an option the parser does not know can at worst cause a needless scan. Known
 * readers are held stricter: a variable, command substitution or brace expansion among their
 * operands is refused. A file that does not exist cannot be read and is ignored. The operators
 * between commands are not parsed, so a relative name after a `cd` is looked up in every
 * directory the command may be in.
 */
export function readPaths(command: string, startCwd: string): Reads {
  const paths: string[] = []
  const unresolved: string[] = []
  const commands = commandWords(command)
  let cwds = [startCwd]
  let cwdKnown = true
  const hasCd = commands.some((words) => ['cd', 'pushd'].includes(commandName(words[0])) || (words[0] === 'builtin' && words[1] === 'cd'))
  const loopVars: Record<string, true> = {}

  const operand = (word: string, strict: boolean) => {
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word)
    if (variable && loopVars[variable[1] as string]) return // its list was scanned where it was set
    if (isDynamic(word)) {
      if (strict || IN_SCOPE_EXTENSION.test(word)) unresolved.push(word)
      return
    }
    const absolute = isAbsolute(home(word))
    if (!absolute && !cwdKnown) {
      if (isGlob(word) || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (after a cd it cannot follow)`)
      return
    }
    paths.push(...(absolute ? [startCwd] : cwds).flatMap((cwd) => expand(cwd, word)).filter(exists))
  }

  for (const original of commands) {
    const words = [...original]
    while (words.length && KEYWORDS[words[0] as string]) words.shift()
    if (!words.length) continue
    if (words[0] === 'builtin') words.shift()
    const head = commandName(words[0])

    if (head === 'cd' || head === 'pushd') {
      const target = words.slice(1).find((word) => !word.startsWith('-') || word === '-')
      if (!target || target === '-' || isDynamic(target) || isGlob(target) || /^~[^/]/.test(target)) {
        cwdKnown = false
      } else {
        const next = cwds.map((cwd) => resolve(cwd, home(target))).filter((dir) => exists(dir))
        if (!next.length) cwdKnown = false
        cwds = [...new Set([...cwds, ...next])]
      }
      continue
    }
    if (head === 'for') {
      const variable = words[1]
      const list = words.indexOf('in')
      if (list < 0) {
        unresolved.push('a for loop over its arguments')
        continue
      }
      const before = unresolved.length
      for (const word of words.slice(list + 1)) if (word !== 'do') operand(word, true)
      // The variable stands for files already scanned only while nothing can change it or the directory.
      const assigned = commands.some((other) => other.some((word) => word.startsWith(`${variable}=`)))
      if (variable && unresolved.length === before && !hasCd && !assigned) loopVars[variable] = true
      continue
    }
    if (head === 'eval') {
      if (words.length > 1) unresolved.push('a command built by eval')
      continue
    }

    const index = unwrap(words, 0)
    const name = commandName(words[index])
    if (!name || NON_READERS[name]) {
      redirects(words, index, operand)
      continue
    }
    if (RUNNERS[name] || name === 'find' || name === 'fd') {
      // Where the command it runs starts: xargs' first operand, or the word after find's -exec.
      let at = -1
      if (RUNNERS[name]) at = words.findIndex((word, i) => i > index && !word.startsWith('-') && !/^\d+$/.test(word))
      else {
        const exec = words.findIndex((word) => /^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(word))
        at = exec >= 0 ? exec + 1 : -1
      }
      if (at >= 0 && at < words.length && !NON_READERS[commandName(words[unwrap(words, at)])]) unresolved.push(`file names fed through ${name}`)
      continue
    }
    if (SHELLS[name]) {
      const flag = words.findIndex((word, i) => i > index && /^-[a-z]*c[a-z]*$/.test(word))
      const code = flag >= 0 ? words[flag + 1] : undefined
      if (code !== undefined) {
        if (!cwdKnown) unresolved.push('sh -c after a cd it cannot follow')
        else {
          for (const cwd of cwds) {
            const inner = readPaths(code, cwd)
            paths.push(...inner.paths)
            unresolved.push(...inner.unresolved)
          }
        }
        redirects(words, index, operand, flag + 1)
        continue
      }
      // A shell with no script reads its commands from a pipe: what it runs cannot be known.
      if (!words.slice(index + 1).some((word) => !word.startsWith('-') && word !== '<' && word !== '>')) {
        unresolved.push('commands piped into a shell')
        continue
      }
    }

    const strict = READERS[name] === true
    const valueOptions = VALUE_OPTIONS[name] ?? []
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
      if (word.startsWith('-') && word !== '-') {
        if (PATTERN_FIRST[name] && PATTERN_OPTION.test(word)) patternPending = false
        const equals = word.indexOf('=')
        if (equals > 0) {
          operand(word.slice(equals + 1), false) // `--file=notes.md`: the value may be a file
          continue
        }
        const takesValue = valueOptions.includes(word) || CODE_OPTIONS[word] || (PATTERN_FIRST[name] && /^(-e|-f|--regexp|--expression|--file)$/.test(word))
        if (takesValue && i + 1 < words.length) {
          const value = words[++i] as string
          // Code and patterns are not files; a value that names an existing file is scanned anyway.
          if (!isDynamic(value)) operand(value, false)
        }
        continue
      }
      if (patternPending) {
        patternPending = false
        if (!isDynamic(word)) operand(word, false) // a pattern that happens to name a file is scanned
        continue
      }
      operand(word, strict)
    }
  }
  return { paths: [...new Set(paths)], unresolved }
}

/** Files fed to a command with `<`, which reach it whatever the command is. */
function redirects(words: string[], from: number, operand: (word: string, strict: boolean) => void, skipTo = from): void {
  for (let i = Math.max(from, skipTo) + 1; i < words.length; i++) {
    if (words[i] === '>') i++
    else if (words[i] === '<' && words[i + 1]) operand(words[++i] as string, true)
  }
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
  if (found) return gate(found.path, found.type, CLIENT, deadline, label)
  const work = projectWork(path, root)
  if (work === null) return { kind: 'deny', reason: `agntz did not scan ${label}: could not tell whether it is tracked by git.` }
  if (work) return { kind: 'pass' }
  const media = attachment.media_type
  if (media && ACCEPTED[media] && (media.startsWith('image/') || media === 'application/pdf')) return gate(path, media, CLIENT, deadline, label)
  if (extname(path)) return { kind: 'pass' }
  return gate(path, 'application/octet-stream', CLIENT, deadline, label)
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
