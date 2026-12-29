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
    'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'markitdown', 'pandoc', 'jq', 'diff', 'paste', 'iconv', 'fold', 'rev',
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

/** A command line split into simple commands, plus the command substitutions found inside quotes. */
export type Parsed = { commands: string[][]; substitutions: string[] }

/** The text of a `$(…)` starting at `open` (the `(`), and the index after its `)`. */
function substitution(command: string, open: number): [string, number] {
  let depth = 1
  let quote: string | null = null
  for (let i = open + 1; i < command.length; i++) {
    const c = command[i] as string
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"') i++
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (c === '\\') i++
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return [command.slice(open + 1, i), i + 1]
  }
  return [command.slice(open + 1), command.length]
}

/**
 * Splits a command line into words per simple command, honouring quotes. Comments are dropped,
 * heredoc bodies are skipped as data (the `<<` and its delimiter stay as words), and `$(…)` or
 * backticks inside double quotes are returned as substitutions to analyse as commands of their own.
 */
export function commandWords(command: string): Parsed {
  const commands: string[][] = []
  const substitutions: string[] = []
  const heredocs: string[] = []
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
    if (quote === "'") {
      if (c === "'") quote = null
      else word += c
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = null
      else if (c === '\\' && i + 1 < command.length) word += command[++i]
      else if (c === '$' && command[i + 1] === '(') {
        const [inner, next] = substitution(command, i + 1)
        substitutions.push(inner)
        word += '$(…)'
        i = next - 1
      } else if (c === '`') {
        const close = command.indexOf('`', i + 1)
        substitutions.push(command.slice(i + 1, close < 0 ? command.length : close))
        word += '$(…)'
        i = close < 0 ? command.length : close
      } else word += c
      continue
    }
    if (c === '#' && !started) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++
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
    } else if (c === '\n') {
      endCommand()
      // A heredoc body starts on the next line and runs to its delimiter: data, not commands.
      for (const delimiter of heredocs.splice(0)) {
        const lines = command.slice(i + 1).split('\n')
        let consumed = 0
        for (const line of lines) {
          consumed += line.length + 1
          if (line.replace(/^\t+/, '') === delimiter) break
        }
        i += consumed
      }
    } else if (c === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
      // An unquoted substitution: its own commands, and a dynamic word where it stood.
      const [inner, next] = substitution(command, i + 1)
      substitutions.push(inner)
      word += '$(…)'
      started = true
      i = next - 1
    } else if ('|;&()`'.includes(c)) {
      endCommand()
    } else if (c === '<' && command.startsWith('<<<', i)) {
      endWord()
      words.push('<<<')
      i += 2
    } else if (c === '<' && command[i + 1] === '<') {
      endWord()
      words.push('<<')
      i += command[i + 2] === '-' ? 2 : 1
      // The delimiter, without its quotes.
      let j = i + 1
      while (command[j] === ' ' || command[j] === '\t') j++
      let delimiter = ''
      while (j < command.length && !' \t\n;|&<>'.includes(command[j] as string)) {
        if (command[j] !== "'" && command[j] !== '"' && command[j] !== '\\') delimiter += command[j]
        j++
      }
      if (delimiter) {
        heredocs.push(delimiter)
        words.push(delimiter)
      }
      i = j - 1
    } else if (c === '<' || c === '>') {
      endWord()
      words.push(c)
      if (command[i + 1] === '>' || command[i + 1] === '&') i++
    } else {
      word += c
      started = true
    }
  }
  endCommand()
  return { commands, substitutions }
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

/** Options whose value is a file the command writes, never reads. */
const OUTPUT_OPTIONS: Record<string, true> = { '-o': true, '--output': true, '--out': true, '-O': true }

/** xargs and parallel options whose value is the next word. */
const RUNNER_VALUE_OPTIONS: Record<string, true> = { '-I': true, '-i': true, '-n': true, '-P': true, '-L': true, '-l': true, '-d': true, '-E': true, '-s': true, '-a': true, '-j': true }

/**
 * What a Bash command may read, in two lists: existing files it names, which are scanned, and
 * operands it cannot pin down, for which the hook refuses the command.
 *
 * Every command except a short list of ones that never print a file (named bare, as found on the
 * PATH) is assumed to read the files it names, so an option the parser does not know causes at
 * worst a needless scan. Known readers are held stricter: a variable, command substitution or brace
 * expansion among their operands is refused, and so is an in-scope name that does not exist yet
 * (an earlier command may create it), except where it is the reader's output. The operators
 * between commands are not parsed, so a relative name after a `cd` is looked up in every directory
 * the command may be in. This is a net under the Read hook, not a shell: forms it does not model
 * are listed in the README.
 */
export function readPaths(command: string, startCwd: string): Reads {
  const paths: string[] = []
  const unresolved: string[] = []
  const { commands, substitutions } = commandWords(command)
  for (const inner of substitutions) {
    const nested = readPaths(inner, startCwd)
    paths.push(...nested.paths)
    unresolved.push(...nested.unresolved)
  }
  let cwds = [startCwd]
  let cwdKnown = true
  const hasCd = commands.some((words) => ['cd', 'pushd'].includes(commandName(words[0])) || (words[0] === 'builtin' && words[1] === 'cd'))
  const hasRead = commands.some((words) => words.includes('read') || words.includes('mapfile') || words.includes('readarray'))
  const loopVars: Record<string, true> = {}

  /** `strict`: the word is a reader's input. */
  const operand = (word: string, strict: boolean) => {
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word)
    if (variable && loopVars[variable[1] as string]) return // its list was scanned where it was set
    if (isDynamic(word)) {
      if (strict || IN_SCOPE_EXTENSION.test(word)) unresolved.push(word.includes('$(…)') ? `${word} (a command substitution)` : word)
      return
    }
    const path = home(word)
    if (path.startsWith('/dev/')) return // a device, not a file to scan
    const absolute = isAbsolute(path)
    if (!absolute && !cwdKnown) {
      if (isGlob(word) || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (after a cd it cannot follow)`)
      return
    }
    if (isGlob(dirname(path))) {
      // The shell expands every component; only a glob in the file name is modelled here.
      if (strict || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (a glob in a directory name)`)
      return
    }
    const found = (absolute ? [startCwd] : cwds).flatMap((cwd) => expand(cwd, word)).filter(exists)
    paths.push(...found)
    if (!found.length && strict && !isGlob(word) && IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (not there before the command runs)`)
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
      if (variable && unresolved.length === before && !hasCd && !hasRead && !assigned) loopVars[variable] = true
      continue
    }
    if (head === 'eval') {
      if (words.length > 1) unresolved.push('a command built by eval')
      continue
    }

    const index = unwrap(words, 0)
    const word0 = words[index]
    if (word0 === undefined) continue
    if (isDynamic(word0)) {
      unresolved.push(`a command named by ${word0}`)
      continue
    }
    const name = commandName(word0)
    // `cp x.pdf /dev/stdout` prints the file, so a device among cp's operands makes it a reader.
    const toDevice = name === 'cp' && words.slice(index + 1).some((word) => word.startsWith('/dev/'))
    if (NON_READERS[name] && !word0.includes('/') && !toDevice) {
      redirects(words, index, operand)
      continue
    }
    if (RUNNERS[name] || name === 'find' || name === 'fd') {
      // Where the command it runs starts: after xargs' options and their values, or after -exec.
      let at = -1
      if (RUNNERS[name]) {
        for (let i = index + 1; i < words.length; i++) {
          const word = words[i] as string
          if (RUNNER_VALUE_OPTIONS[word]) i++
          else if (!word.startsWith('-')) {
            at = i
            break
          }
        }
      } else {
        const exec = words.findIndex((word) => /^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(word))
        at = exec >= 0 ? exec + 1 : -1
      }
      const runs = at >= 0 && at < words.length ? words[unwrap(words, at)] : undefined
      if (runs !== undefined && (isDynamic(runs) || !NON_READERS[commandName(runs)] || runs.includes('/'))) unresolved.push(`file names fed through ${name}`)
      continue
    }
    if (SHELLS[name]) {
      let flag = words.findIndex((word, i) => i > index && /^-[a-z]*c[a-z]*$/.test(word))
      if (flag >= 0 && words[flag + 1] === '--') flag++
      const code = flag >= 0 ? words[flag + 1] : undefined
      if (code !== undefined) {
        if (isDynamic(code)) unresolved.push('sh -c with code built at run time')
        else if (!cwdKnown) unresolved.push('sh -c after a cd it cannot follow')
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
      // A shell with no script reads its commands from a pipe, a heredoc or a here-string.
      const rest = words.slice(index + 1)
      if (rest.includes('<<') || rest.includes('<<<') || !rest.some((word) => !word.startsWith('-') && word !== '<' && word !== '>')) {
        unresolved.push('commands fed to a shell')
        continue
      }
    }

    // `tar c…` writes the archive it names; it reads the other operands, which are still scanned.
    const creates = (name === 'tar' || name === 'bsdtar') && words.slice(index + 1).some((word, i) => word === '--create' || (i === 0 && /^-?[A-Za-z]*c[A-Za-z]*$/.test(word)))
    const strict = READERS[name] === true && !creates
    const valueOptions = VALUE_OPTIONS[name] ?? []
    let patternPending = PATTERN_FIRST[name] === true
    let options = true
    let inputSeen = false
    for (let i = index + 1; i < words.length; i++) {
      const word = words[i] as string
      if (word === '>') {
        i++
        continue
      }
      if (word === '<<' || word === '<<<') {
        i++ // heredoc delimiter or here-string: data
        continue
      }
      if (word === '<') {
        const next = words[++i]
        if (next) operand(next, true)
        continue
      }
      if (options && word === '--') {
        options = false
        continue
      }
      if (options && word.startsWith('-') && word !== '-') {
        const equals = word.indexOf('=')
        const option = equals > 0 ? word.slice(0, equals) : word
        if (PATTERN_FIRST[name] && PATTERN_OPTION.test(word)) patternPending = false
        // A pattern file given to -f, attached (`-fpats.txt`) or not, is read like any input.
        const attachedFile = PATTERN_FIRST[name] && /^-f./.test(word) ? word.slice(2) : undefined
        if (attachedFile !== undefined) {
          operand(attachedFile, strict)
          continue
        }
        if (equals > 0) {
          if (!OUTPUT_OPTIONS[option]) operand(word.slice(equals + 1), false)
          continue
        }
        const takesValue = valueOptions.includes(word) || CODE_OPTIONS[word] || OUTPUT_OPTIONS[word] || (PATTERN_FIRST[name] && /^(-e|-f|--regexp|--expression|--file)$/.test(word))
        if (takesValue && i + 1 < words.length) {
          const value = words[++i] as string
          if (OUTPUT_OPTIONS[word]) continue
          if (PATTERN_FIRST[name] && (word === '-f' || word === '--file')) operand(value, strict)
          // Code and patterns are not files; one that names an existing file is scanned anyway.
          else if (!isDynamic(value)) operand(value, false)
        }
        continue
      }
      if (patternPending) {
        patternPending = false
        if (!isDynamic(word)) operand(word, false) // a pattern that happens to name a file is scanned
        continue
      }
      // After a converter's input, its next operand is the output it writes.
      if (INPUT_THEN_OUTPUT[name] && inputSeen) {
        operand(word, false)
        continue
      }
      operand(word, strict)
      inputSeen = true
    }
  }
  return { paths: [...new Set(paths)], unresolved }
}

/** Converters whose operand after the input is the output they write. */
const INPUT_THEN_OUTPUT: Record<string, true> = { pdftotext: true, pdftohtml: true, pdftoppm: true, tesseract: true, pandoc: true }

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
  if (found) return gate(found.path, found.type, CLIENT, deadline, label, basename(path))
  const work = projectWork(path, root)
  if (work === null) return { kind: 'deny', reason: `agntz did not scan ${label}: could not tell whether it is tracked by git.` }
  if (work) return { kind: 'pass' }
  const media = attachment.media_type
  const document = Boolean(media && ACCEPTED[media] && (media.startsWith('image/') || media === 'application/pdf'))
  if (extname(path)) {
    // Named as a type we never upload (source code) but described as an image or PDF: refuse
    // rather than either upload the bytes or let them through unchecked.
    if (document) return { kind: 'deny', reason: `agntz did not scan ${label}: its name and its type disagree.` }
    return { kind: 'pass' }
  }
  return gate(path, document && media ? media : 'application/octet-stream', CLIENT, deadline, label, basename(path))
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
