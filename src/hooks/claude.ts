import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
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
  ['cp', 'mv', 'rm', 'ln', 'ls', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'stat', 'du', 'echo', 'printf', 'true', 'false', 'test', '[', 'export', 'unset', 'which', 'type', 'popd', 'sleep', 'kill', 'mktemp', 'open', 'xdg-open', 'tr'].map((name) => [name, true]),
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

/**
 * Shells whose code is not sh: it is searched for the file names written in it, not parsed. Read
 * from stdin, or encoded, it is refused like any shell fed its commands.
 */
const FOREIGN_SHELLS: Record<string, true> = { fish: true, pwsh: true, powershell: true }
const FISH_CODE = /^(-[a-z]*c[a-z]*|--command)$/
const PWSH_CODE = /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i
const PWSH_ENCODED = /^-(e|ec|en(c(o(d(e(d(c(o(m(m(a(n(d)?)?)?)?)?)?)?)?)?)?)?)?)$/i
const SHELL_INFO = /^(--version|-v|-version|--help|-h|-\?|-help)$/i
const PWSH_FILE = /^-f(i(l(e)?)?)?$/i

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
  // `-c`/`--css` is a link written into the output, not a file pandoc reads.
  pandoc: ['-f', '--from', '-r', '--read', '-t', '--to', '-w', '--write', '--resource-path', '-M', '--metadata', '-V', '--variable', '--data-dir', '-c', '--css'],
  tar: ['--exclude', '-b', '--blocking-factor', '--format', '--transform', '--strip-components', '--owner', '--group', '--mode', '--mtime'],
  bsdtar: ['--exclude', '-b', '--format', '--strip-components', '--include', '-s'],
  pdftotext: ['-f', '-l', '-r', '-x', '-y', '-W', '-H', '-enc', '-opw', '-upw'],
  pdftoppm: ['-f', '-l', '-r', '-scale-to'],
  tesseract: ['-l', '--psm', '--oem', '-c'],
  python: ['-m', '-W', '-X'],
  python3: ['-m', '-W', '-X'],
}

/**
 * Options whose value is a file the command reads, per command: resolved like an operand (globs
 * expanded, existing files scanned), and a URL there is not refused (`pandoc -c https://…/style.css`).
 */
const FILE_OPTIONS: Record<string, string[]> = {
  pandoc: [
    '--csl', '-H', '--include-in-header', '-B', '--include-before-body', '-A', '--include-after-body', '--template',
    '--reference-doc', '-L', '--lua-filter', '-F', '--filter', '--bibliography', '--metadata-file', '--highlight-style',
    '--syntax-definition', '--abbreviations',
  ],
  tar: ['-T', '--files-from', '-X', '--exclude-from'],
  bsdtar: ['-T', '--files-from', '-X', '--exclude-from'],
}

/** Interpreter options whose next word is code, not a file (`python -c '…'`, `node -e '…'`). */
const CODE_OPTIONS: Record<string, true> = { '-c': true, '-e': true, '--eval': true, '-p': true, '--print': true }

/**
 * Commands whose `-e`/`-c`/`-p` is never inline code that opens files: searches (`git grep -e`),
 * environment settings (`docker run -e NAME=value`). Readers are left out too: theirs are flags.
 */
const NOT_CODE: Record<string, true> = { git: true, docker: true, podman: true, kubectl: true, gh: true, make: true, ag: true, ack: true, ssh: true }

/**
 * Interpreters: their `-c`/`-e` value is code, which may name files in strings. For any other
 * command these are flags (`cat -e`, `xxd -p`, `unzip -p`), and the next word is an operand.
 */
const INTERPRETER = /^(python[\d.]*|pypy[\d.]*|ipython[\d.]*|node(js)?|tsx|ts-node|ruby|perl|php|deno|bun|Rscript|R|julia|osascript|lua|tclsh|swift)$/

/** Runners that start the program named after them (and their subcommand): `uv run python -c …`. */
const RUNNER_SUBCOMMAND: Record<string, string | null> = {
  uv: 'run', poetry: 'run', pipenv: 'run', pdm: 'run', rye: 'run', hatch: 'run', conda: 'run', pixi: 'run', pipx: 'run',
  pnpm: 'exec', npm: 'exec', npx: null, bunx: null, uvx: null,
}

/** Runner options whose value is the next word (`uv run --with pypdf python`). */
const RUNNER_OPTION_VALUES: Record<string, true> = { '--with': true, '--from': true, '-p': true, '--python': true, '--project': true, '--directory': true, '-n': true, '--name': true, '-e': true, '--env': true, '--package': true }

/**
 * Where the interpreter is in the command at `index`: `index` itself, the program a runner starts
 * (`uv run python`, `npm exec -- node`), or -1 for none.
 */
function interpreterAt(words: string[], index: number): number {
  const name = commandName(words[index])
  if (INTERPRETER.test(name)) return index
  if (!(name in RUNNER_SUBCOMMAND)) return -1
  let j = index + 1
  const sub = RUNNER_SUBCOMMAND[name]
  if (sub) {
    if (words[j] !== sub) return -1
    j++
  }
  while (j < words.length && (words[j] as string).startsWith('-')) j += RUNNER_OPTION_VALUES[words[j] as string] ? 2 : 1
  return INTERPRETER.test(commandName(words[j])) ? j : -1
}

const commandName = (word: string | undefined) => (word ?? '').split('/').pop() ?? ''
const isGlob = (word: string) => /[*?[]/.test(word)
const isDynamic = (word: string) => /[$`{}]/.test(word)
/** A word that is nothing but a variable or a command substitution: its value is unknown. */
const WHOLE_EXPANSION = /^(\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]*\}|\$\(…\)|\$[@*0-9#?])$/

/** `$(( … ))` rather than `$( (…) … )`: the inner text is one parenthesised group. */
function isArithmetic(inner: string): boolean {
  if (!inner.startsWith('(')) return false
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') depth++
    else if (inner[i] === ')' && --depth === 0) return i === inner.length - 1
  }
  return false
}

/** A heredoc body: data for the command it feeds, but an unquoted one still runs `$(…)`. */
type Body = { text: string; quoted: boolean; at: number }

/**
 * A command line split into simple commands, the command substitutions in it, and heredoc bodies.
 * `substitutionAt[n]` (and a body's `at`) is the index of the command it runs in, or before.
 * `pipes[n]` is true when command `n` pipes its output into command `n + 1`.
 */
export type Parsed = { commands: string[][]; substitutions: string[]; substitutionAt: number[]; bodies: Body[]; pipes: boolean[] }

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
  const substitutionAt: number[] = []
  const bodies: Body[] = []
  const pipes: boolean[] = []
  const found = (...inner: string[]) => {
    for (const text of inner) {
      substitutions.push(text)
      substitutionAt.push(commands.length)
    }
  }
  // `at`: the command that owns the `<<`, where its body runs.
  const heredocs: { delimiter: string; quoted: boolean; tabs: boolean; at: number }[] = []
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
        found(inner)
        word += '$(…)'
        i = next - 1
      } else if (c === '`') {
        const close = command.indexOf('`', i + 1)
        found(command.slice(i + 1, close < 0 ? command.length : close))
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
      // A heredoc body starts on the next line and runs to its delimiter: not commands.
      for (const { delimiter, quoted, tabs, at } of heredocs.splice(0)) {
        const lines = command.slice(i + 1).split('\n')
        let consumed = 0
        const text: string[] = []
        for (const line of lines) {
          consumed += line.length + 1
          if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break
          text.push(line)
        }
        bodies.push({ text: text.join('\n'), quoted, at })
        i += consumed
      }
    } else if (c === '$' && command.startsWith('((', i + 1) && isArithmetic(substitution(command, i + 1)[0])) {
      // Arithmetic `$(( … ))` is a number (its `<<` is a shift), but a `$(…)` inside it still runs.
      const [inner, next] = substitution(command, i + 1)
      found(...substitutionsIn(inner))
      word += '0'
      started = true
      i = next - 1
    } else if (c === '$' && command[i + 1] === '(') {
      // An unquoted substitution: its own commands, and a dynamic word where it stood.
      const [inner, next] = substitution(command, i + 1)
      found(inner)
      word += '$(…)'
      started = true
      i = next - 1
    } else if (c === '&' && command[i + 1] === '>') {
      endWord()
      words.push('>')
      i += command[i + 2] === '>' ? 2 : 1
    } else if ('|;&()`'.includes(c)) {
      const before = commands.length
      endCommand()
      if (c === '|' && command[i + 1] !== '|' && command[i - 1] !== '|' && commands.length > before) pipes[commands.length - 1] = true
    } else if (c === '<' && command.startsWith('<<<', i)) {
      endWord()
      words.push('<<<')
      i += 2
    } else if (c === '<' && command[i + 1] === '<') {
      endWord()
      words.push('<<')
      const tabs = command[i + 2] === '-'
      i += tabs ? 2 : 1
      // The delimiter, without its quotes; any quoting makes the body literal.
      let j = i + 1
      while (command[j] === ' ' || command[j] === '\t') j++
      let delimiter = ''
      let quoted = false
      while (j < command.length && !' \t\n;|&<>'.includes(command[j] as string)) {
        const d = command[j] as string
        if (d === "'" || d === '"') {
          quoted = true
          const close = command.indexOf(d, j + 1)
          delimiter += command.slice(j + 1, close < 0 ? command.length : close)
          j = close < 0 ? command.length : close + 1
          continue
        }
        if (d === '\\') quoted = true
        else delimiter += d
        j++
      }
      if (delimiter) {
        heredocs.push({ delimiter, quoted, tabs, at: commands.length })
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
  return { commands, substitutions, substitutionAt, bodies, pipes }
}

/**
 * Most files one command may name before the hook refuses it: scanning them all would outlast the
 * hook's time (one scan takes 3–9 s, two run at once).
 */
const MAX_EXPANSION = 2_000

/** A shell glob component as a regular expression, or null when it is not a valid pattern. */
function globPattern(part: string): RegExp | null {
  try {
    const source = part
      .replace(/[.+^${}()|\\]/g, '\\$&')
      .replace(/\[(!|\\\^)/g, '[^')
      .replace(/\*+/g, '[^/]*')
      .replace(/\?/g, '[^/]')
    return new RegExp(`^${source}$`)
  } catch {
    return null // `items[` and the like: a literal name, as the shell treats it
  }
}

/** Whether `target` is a path the glob `pattern` (an absolute path) can match, component by component. */
function matchesGlob(pattern: string, target: string): boolean {
  const parts = pattern.split(sep)
  const names = target.split(sep)
  if (parts.length !== names.length) return false
  return parts.every((part, i) => (isGlob(part) ? (globPattern(part)?.test(names[i] as string) ?? part === names[i]) : part === names[i]))
}

/** A word expanded the way the shell expands pathnames: a glob may stand in any component. */
function expand(cwd: string, word: string): string[] | null {
  const path = resolve(cwd, home(word))
  if (!isGlob(path)) return [path]
  const root = parse(path).root
  let found = [root]
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    const regex = isGlob(part) ? globPattern(part) : null
    if (!regex) {
      found = found.map((dir) => join(dir, part))
      continue
    }
    found = found.flatMap((dir) => {
      try {
        return readdirSync(dir)
          .filter((entry) => regex.test(entry) && (part.startsWith('.') || !entry.startsWith('.')))
          .map((entry) => join(dir, entry))
      } catch {
        return []
      }
    })
    if (found.length > MAX_EXPANSION) return null
  }
  return found
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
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

/** Options whose value is a file the command writes, per command. */
const OUTPUT_OPTIONS: Record<string, string[]> = {
  curl: ['-o', '--output'],
  wget: ['-O', '--output-document'],
  sort: ['-o', '--output'],
  pandoc: ['-o', '--output'],
}

/** Commands that bring a file into existence from elsewhere: a later read of it cannot be scanned first. */
const FETCHERS: Record<string, true> = { curl: true, wget: true, cp: true, mv: true, ln: true, install: true, rsync: true, scp: true }

/** Fetchers that can put remote bytes on stdout, so what a later command writes may be them. */
const STREAMERS: Record<string, true> = { curl: true, wget: true }
const STDOUT = /^\/dev\/(stdout|fd\/1)$/

/** xargs and parallel options whose value is the next word. */
const RUNNER_VALUE_OPTIONS: Record<string, true> = { '-I': true, '-i': true, '-n': true, '-P': true, '-L': true, '-l': true, '-d': true, '-E': true, '-s': true, '-j': true }

/**
 * What a Bash command may read, in two lists: existing files it names, which are scanned, and
 * operands it cannot pin down, for which the hook refuses the command.
 *
 * Every command except a short list of ones that never print a file (named bare, as found on the
 * PATH) is assumed to read the files it names, so an option the parser does not know causes at
 * worst a needless scan. Known readers are held stricter: a variable, command substitution or brace
 * expansion among their operands is refused. An in-scope name a reader is given that does not exist
 * yet is refused (an earlier part of the command may download, copy or extract it), unless an
 * earlier local command writes it with `>`; so is any in-scope file an earlier downloader or copier
 * creates, whoever reads it. The operators between commands are not parsed, so a relative name
 * after a `cd` is looked up in every directory the command may be in. This is a net under the Read
 * hook, not a shell (D-12): forms it does not model are listed in the README.
 */
export function readPaths(command: string, startCwd: string, startKnown = true): Reads {
  const paths: string[] = []
  const unresolved: string[] = []
  const { commands, substitutions, substitutionAt, bodies, pipes } = commandWords(command)
  let cwds = [startCwd]
  let cwdKnown = startKnown
  // Where each command starts, for the substitutions that run in it.
  const cwdsAt: string[][] = []
  const knownAt: boolean[] = []
  const hasCd = commands.some((words) => ['cd', 'pushd'].includes(commandName(words[0])) || (words[0] === 'builtin' && words[1] === 'cd'))
  const hasRead = commands.some((words) => words.includes('read') || words.includes('mapfile') || words.includes('readarray'))
  const loopVars: Record<string, true> = {}
  // In-scope files an earlier command downloads or copies (their bytes cannot be scanned first), and
  // files an earlier local command writes with `>` (its own output, which the model sees anyway).
  const fetched = new Set<string>()
  const written = new Set<string>()
  // Directories a copy fills with names the command line does not give (`cp -r`, a glob, a directory).
  const copiedTrees = new Set<string>()
  let fetchedUnknown = false // `curl -O`, `wget URL`: a download under a name the command line does not give
  let writersSeen = 0 // earlier commands that may create files
  let streamerSeen = false // an earlier curl or wget: a later local output may hold what it fetched

  /**
   * File names written in code: each is scanned if it exists. Every quoted name is kept. A word
   * found inside a quoted name that is a file is its tail (`Report.pdf` in `"Annual Report.pdf"`)
   * and is dropped; inside quoted text that is not a file (`'gs -o - docs/a.pdf'` in `os.system`,
   * or a new file's name) it is kept, since the text may be a command.
   */
  const scanNames = (text: string) => {
    const spans: { from: number; to: number }[] = []
    for (const match of text.matchAll(IN_SCOPE_STRING)) {
      const name = match[2] as string
      if (isDynamic(name)) continue
      operand(name, false, true)
      if ((isAbsolute(home(name)) ? [startCwd] : cwds).some((cwd) => exists(resolve(cwd, home(name))))) {
        spans.push({ from: (match.index ?? 0) + 1, to: (match.index ?? 0) + 1 + name.length })
      }
    }
    for (const match of text.matchAll(IN_SCOPE_TOKEN)) {
      const at = match.index ?? 0
      if (isDynamic(match[0]) || spans.some((span) => at >= span.from && at < span.to)) continue
      operand(match[0], false, true)
    }
  }

  /** `strict`: the word is a reader's input. `literal`: an option value, not expanded as a glob. */
  /** `missingOk`: a name that need not exist locally (an archive member). */
  const operand = (word: string, strict: boolean, literal = false, missingOk = false) => {
    const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word)
    if (variable && loopVars[variable[1] as string]) return // its list was scanned where it was set
    if (isDynamic(word)) {
      if (strict || IN_SCOPE_EXTENSION.test(word)) unresolved.push(word.includes('$(…)') ? `${word} (a command substitution)` : word)
      return
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) {
      // A reader given a URL may fetch it itself (pandoc, tesseract), whatever the URL ends in.
      if (strict) unresolved.push(`${word} (a URL the reader fetches itself)`)
      return
    }
    const path = home(word)
    if (path.startsWith('/dev/')) return // a device, not a file to scan
    const absolute = isAbsolute(path)
    if (!absolute && !cwdKnown) {
      // An option value (`--format=[%h]`) is not expanded, so only its name can matter.
      if ((isGlob(word) && !literal) || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (after a cd it cannot follow)`)
      return
    }
    const candidates = (absolute ? [startCwd] : cwds).map((cwd) => resolve(cwd, path))
    const inScope = IN_SCOPE_EXTENSION.test(word)
    if (inScope && candidates.some((candidate) => fetched.has(candidate))) {
      unresolved.push(`${word} (downloaded or copied earlier in the same command)`)
      return
    }
    if (literal && isGlob(word)) return
    if (isGlob(word) && (fetchedUnknown || [...fetched].some((target) => candidates.some((pattern) => matchesGlob(pattern, target))))) {
      unresolved.push(`${word} (may match a file downloaded earlier in the same command)`)
      return
    }
    const expansions = (absolute ? [startCwd] : cwds).map((cwd) => expand(cwd, word))
    if (expansions.some((list) => list === null)) {
      unresolved.push(`${word} (matches too many files)`)
      return
    }
    const found = expansions.flatMap((list) => list ?? []).filter(exists)
    paths.push(...found)
    // Missing now, and an earlier command (not a known non-writer) may create it before it is read.
    // Under a tree copied earlier (`cp -r`), a name may be one of the copied files, new or
    // overwritten: what is there now is not what will be read.
    if (inScope && candidates.some((candidate) => [...copiedTrees].some((tree) => candidate.startsWith(tree + sep)))) {
      unresolved.push(`${word} (copied earlier in the same command)`)
      return
    }
    const missing = !missingOk && !found.length && inScope && !isGlob(word) && writersSeen > 0 && !candidates.some((candidate) => written.has(candidate))
    if (missing && (strict || fetchedUnknown)) unresolved.push(`${word} (not there before the command runs)`)
  }

  /** After a command runs: what it downloads, copies or writes, for the commands after it. */
  const recordWrites = (words: string[], index: number, name: string) => {
    const at = (word: string) => (isAbsolute(home(word)) ? [resolve(home(word))] : cwds.map((cwd) => resolve(cwd, home(word))))
    const fetcher = FETCHERS[name] === true
    if (fetcher || (name && !NON_READERS[name] && name !== 'cd' && name !== 'pushd')) writersSeen++
    // scp or rsync can stream remote bytes too, when an operand (not a redirection) is stdout; so
    // can cp, when what it copies is not known (`cp "$F" /dev/stdout`).
    const operands = words.slice(index + 1).filter((word, i, all) => word !== '>' && word !== '<' && all[i - 1] !== '>' && all[i - 1] !== '<')
    const toStdout = operands.some((word) => STDOUT.test(word))
    if (STREAMERS[name] || (toStdout && (name === 'scp' || name === 'rsync' || (name === 'cp' && operands.some(isDynamic))))) streamerSeen = true
    for (let i = index + 1; i < words.length; i++) {
      if (words[i] !== '>' || !words[i + 1] || isDynamic(words[i + 1] as string)) continue
      for (const target of at(words[i + 1] as string)) (fetcher || streamerSeen ? fetched : written).add(target)
    }
    if (!fetcher) {
      // A local command's own outputs: `tee out.txt`, `sort -o s.txt`, `pdftotext a.pdf a.txt`.
      const local = (word: string | undefined) => {
        // After a curl or wget in the same command, what a local command writes may be that download.
        if (word && !isDynamic(word)) for (const target of at(word)) (streamerSeen ? fetched : written).add(target)
      }
      const positional = words.slice(index + 1).filter((word, i, all) => !word.startsWith('-') && all[i - 1] !== '>' && word !== '>')
      if (name === 'tee') positional.forEach(local)
      for (let i = index + 1; i < words.length; i++) {
        const word = words[i] as string
        if ((OUTPUT_OPTIONS[name] ?? []).includes(word)) local(words[i + 1])
      }
      if (INPUT_THEN_OUTPUT[name]) {
        const input = positional.find((word) => IN_SCOPE_EXTENSION.test(word))
        const output = input ? positional[positional.indexOf(input) + 1] : undefined
        if (output) local(output)
        else if (input && name === 'pdftotext') local(input.replace(/\.pdf$/i, '.txt'))
      }
      return
    }
    const outputs = OUTPUT_OPTIONS[name] ?? []
    const plain: string[] = []
    for (let i = index + 1; i < words.length; i++) {
      const word = words[i] as string
      if (word === '>' || word === '<') {
        i++
        continue
      }
      // `-o x.pdf`, `--output=x.pdf`, and short flags bundled before it (`-sLo x.pdf`, `-qO x.pdf`).
      const bundled = /^-[A-Za-z]+$/.test(word) && outputs.some((option) => option.length === 2 && word.endsWith(option[1] as string))
      if (outputs.includes(word) || bundled) {
        const value = words[++i]
        if (value && !isDynamic(value) && value !== '-') for (const target of at(value)) fetched.add(target)
        continue
      }
      if (outputs.some((option) => word.startsWith(`${option}=`))) {
        for (const target of at(word.slice(word.indexOf('=') + 1))) fetched.add(target)
        continue
      }
      if (name === 'curl' && (/^-[A-Za-z]*O[A-Za-z]*$/.test(word) || word.startsWith('--remote-name'))) fetchedUnknown = true // remote name
      if (!word.startsWith('-')) plain.push(word)
    }
    if (name === 'wget' && !words.some((word) => /^-[A-Za-z]*O/.test(word) || word.startsWith('--output-document'))) fetchedUnknown = true
    if (name === 'curl' || name === 'wget') return
    // cp/mv/ln/install/rsync/scp: the last operand is the destination, a file or a directory.
    if (plain.length < 2) return
    const destination = plain[plain.length - 1] as string
    if (isDynamic(destination)) {
      fetchedUnknown = true
      return
    }
    const sources = plain.slice(0, -1)
    const recursive = words.slice(index + 1).some((word) => /^-[A-Za-z]*[rRa][A-Za-z]*$/.test(word) || word === '--recursive' || word === '--archive')
    // A copy that brings names the command line does not give (a tree, a glob, a directory's
    // contents, an unknown source) may create or overwrite anything under its destination: where
    // exactly it lands (`--parents`, `-T`, a destination removed earlier) is not modelled.
    const tree = recursive || sources.some((source) => isGlob(source) || isDynamic(source) || /\/\.?$/.test(source) || at(source).some(isDirectory))
    for (const target of at(destination)) {
      fetched.add(target)
      for (const source of sources) fetched.add(join(target, basename(source)))
      if (tree) copiedTrees.add(target)
    }
  }

  for (const [position, original] of commands.entries()) {
    cwdsAt[position] = cwds
    knownAt[position] = cwdKnown
    const words = [...original]
    while (words.length && KEYWORDS[words[0] as string]) words.shift()
    if (!words.length) continue
    if (words[0] === 'builtin') words.shift()
    const head = commandName(words[0])
    const writer = unwrap(words, 0)
    try {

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
      let urls = false // a URL in the list is not read here; a reader given the variable is checked then
      for (const word of words.slice(list + 1)) {
        if (word === 'do') continue
        if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) urls = true
        else operand(word, true)
      }
      // The variable stands for files already scanned only while nothing can change it or the directory.
      const assigned = commands.some((other) => other.some((word) => word.startsWith(`${variable}=`)))
      if (variable && unresolved.length === before && !urls && !hasCd && !hasRead && !assigned) loopVars[variable] = true
      continue
    }
    if (head === 'eval') {
      if (words.length > 1) unresolved.push('a command built by eval')
      continue
    }

    const index = unwrap(words, 0)
    const word0 = words[index]
    if (word0 === undefined) continue
    if (WHOLE_EXPANSION.test(word0)) {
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
          if (word === '-a' || word === '--arg-file') operand(words[++i] ?? '', true) // arguments read from a file
          else if (RUNNER_VALUE_OPTIONS[word]) i++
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
        if (WHOLE_EXPANSION.test(code)) unresolved.push('sh -c with code built at run time')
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
    const scriptFile = FOREIGN_SHELLS[name] && name !== 'fish' ? words.findIndex((word, i) => i > index && PWSH_FILE.test(word)) : -1
    // `pwsh -File script.ps1 …`: a script, whose stdin is data; it is checked like any program.
    if (FOREIGN_SHELLS[name] && !(scriptFile >= 0 && words[scriptFile + 1] !== undefined && words[scriptFile + 1] !== '-')) {
      const rest = words.slice(index + 1)
      const flag = rest.findIndex((word) => (name === 'fish' ? FISH_CODE : PWSH_CODE).test(word))
      const code = flag >= 0 ? rest[flag + 1] : undefined
      if (name !== 'fish' && rest.some((word) => PWSH_ENCODED.test(word))) {
        unresolved.push('an encoded PowerShell command')
        continue
      }
      if (code !== undefined && code !== '-') {
        // Code that is a whole variable may be the caller's (`fish -c "$CMD"`): quotes are not kept,
        // so the shell's own (`pwsh -Command '$PSVersionTable'`) is refused with it.
        if (WHOLE_EXPANSION.test(code)) unresolved.push(`${name} -c with code built at run time`)
        else scanNames(code)
        // What follows is more of the command (pwsh) or its `$argv` (fish): files it may read.
        for (let i = index + flag + 3; i < words.length; i++) {
          const word = words[i] as string
          if (word === '>' || word === '<<' || word === '<<<') i++ // a destination, a delimiter, data
          else if (word === '<') operand(words[++i] ?? '', true)
          else if (!word.startsWith('-')) operand(word, false)
        }
        continue
      }
      // No code given, or `-` / a pipe / a heredoc: it reads its commands from stdin.
      const info = rest.some((word) => SHELL_INFO.test(word))
      const script = rest.some((word) => !word.startsWith('-') && word !== '<' && word !== '>' && word !== '<<' && word !== '<<<')
      if (!info && (flag >= 0 || rest.includes('<<') || rest.includes('<<<') || rest.includes('-') || !script)) {
        unresolved.push('commands fed to a shell')
        continue
      }
    }

    // `tar c…` writes the archive it names; it reads the other operands, which are still scanned.
    const creates =
      (name === 'tar' || name === 'bsdtar') &&
      words.slice(index + 1).some((word, i) => word === '--create' || /^-[A-Za-z]*c[A-Za-z]*$/.test(word) || (i === 0 && /^[A-Za-z]*c[A-Za-z]*$/.test(word)))
    // An archive's member names are not local files: tar is checked on the archive, not strictly.
    const isTar = name === 'tar' || name === 'bsdtar'
    const strict = READERS[name] === true && !creates
    // Listing, extracting or deleting: tar's operands select members inside the archive.
    const members =
      isTar &&
      words.slice(index + 1).some((word, i) => /^-[A-Za-z]*[tx][A-Za-z]*$/.test(word) || /^--(list|extract|get|delete)$/.test(word) || (i === 0 && /^[A-Za-z]*[tx][A-Za-z]*$/.test(word)))
    // tar -C: the local files after it are relative to that directory (null: not known).
    let tarDir: string | null | undefined
    // `-c`/`-e`/`-p` are code only after the interpreter and before its script (`python3 x.py -p *.pdf`
    // passes the glob to the script).
    const interpreter = interpreterAt(words, index)
    let scriptSeen = false
    const fileOptions = FILE_OPTIONS[name] ?? []
    let archiveNext = false // tar: the word after `-f`/`…f` is the archive, the rest are member names
    const valueOptions = VALUE_OPTIONS[name] ?? []
    const outputs = OUTPUT_OPTIONS[name] ?? []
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
        // A runner's `--` ends its own options; the interpreter after it has options of its own.
        if (interpreter > i) continue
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
          const value = word.slice(equals + 1)
          if (isTar && option === '--file') operand(value, strict)
          else if (isTar && option === '--directory') tarDir = tarDirectory(tarDir, value, cwdKnown)
          else if (fileOptions.includes(option)) operand(value, false)
          else if (isTar && valueOptions.includes(option)) {
            // A pattern or a format, never read.
          } else if (!outputs.includes(option)) operand(value, false, true)
          continue
        }
        if (fileOptions.includes(word)) {
          if (i + 1 < words.length) operand(words[++i] as string, false)
          continue
        }
        if (isTar && (word === '-C' || word === '--directory' || /^-C./.test(word))) {
          tarDir = tarDirectory(tarDir, word.length > 2 && word.startsWith('-C') ? word.slice(2) : words[++i], cwdKnown)
          continue
        }
        if (isTar && (word === '--file' || /^-[A-Za-z]*f[A-Za-z]*$/.test(word))) {
          archiveNext = true
          continue
        }
        // jq binds names to strings (`--arg name value`) or to files it reads (`--rawfile name path`).
        if (name === 'jq' && (word === '--arg' || word === '--argjson')) {
          i += 2
          continue
        }
        if (name === 'jq' && (word === '--rawfile' || word === '--slurpfile')) {
          i++
          if (i + 1 < words.length) operand(words[++i] as string, strict)
          continue
        }
        // `-c`/`-e`/`-p`: code for an interpreter (also one a runner starts), a flag for readers and
        // for commands whose `-e` is never code. For anything else (`npx tsx -e "…'a.pdf'…"`), file
        // names written in what follows are scanned, and the word is still taken as an operand.
        const codeFlag = CODE_OPTIONS[word] === true && !PATTERN_FIRST[name] && !valueOptions.includes(word)
        const code = codeFlag && interpreter >= 0 && interpreter < i && !scriptSeen
        if (codeFlag && !code && !READERS[name] && !NOT_CODE[name] && i + 1 < words.length) scanNames(words[i + 1] as string)
        const takesValue = valueOptions.includes(word) || code || outputs.includes(word) || (PATTERN_FIRST[name] && /^(-e|-f|--regexp|--expression|--file)$/.test(word))
        if (takesValue && i + 1 < words.length) {
          const value = words[++i] as string
          if (outputs.includes(word)) continue
          if (PATTERN_FIRST[name] && (word === '-f' || word === '--file')) operand(value, strict)
          else if (code) scanNames(value)
          // Patterns are not files; one that names an existing file is scanned anyway. tar's values
          // (`--exclude pattern`, a format, a block size) select or shape, and are never read.
          else if (!isDynamic(value) && !isTar) operand(value, false, true)
        }
        continue
      }
      // `tar xzf a.tar`: a first word without a dash is tar's bundled options, not a file.
      if (isTar && i === index + 1 && /^[A-Za-z]+$/.test(word)) {
        if (word.includes('f')) archiveNext = true
        continue
      }
      if (patternPending) {
        patternPending = false
        // A pattern that happens to name a file is scanned; where the directory is unknown, a
        // pattern (`'[a-z]'`) is not taken for a glob.
        if (!isDynamic(word)) operand(word, false, !cwdKnown)
        continue
      }
      // After a converter's input, its next operand is the output it writes.
      if (INPUT_THEN_OUTPUT[name] && inputSeen) {
        operand(word, false)
        continue
      }
      if (isTar) {
        // The archive is a reader's input. Listing or extracting, the other operands select members
        // inside it; in any other mode (create, append, update, compare) they are local files.
        if (archiveNext) operand(word, strict)
        else if (!members) {
          const local = home(word)
          // Unknown: tar's directory, or (for a glob the shell expands) where the shell runs.
          if ((tarDir === null || (!cwdKnown && isGlob(word))) && !isAbsolute(local)) {
            if (isGlob(word) || IN_SCOPE_EXTENSION.test(word)) unresolved.push(`${word} (after a tar -C or cd it cannot follow)`)
          } else if (tarDir && !isAbsolute(local) && isGlob(word) && !isDynamic(word)) {
            // The shell expands the glob where it runs; tar then reads each name under its -C.
            const lists = cwds.map((cwd) => ({ cwd, list: expand(cwd, word) }))
            if (lists.some(({ list }) => list === null)) unresolved.push(`${word} (matches too many files)`)
            for (const { cwd, list } of lists) for (const match of (list ?? []).filter(exists)) operand(join(tarDir, relative(cwd, match)), false)
          } else operand(tarDir && !isAbsolute(local) ? join(tarDir, word) : word, false)
        }
        archiveNext = false
        continue
      }
      operand(word, strict)
      inputSeen = true
      if (interpreter >= 0 && i > interpreter) scriptSeen = true
    }
    } finally {
      recordWrites(words, writer, commandName(words[writer]))
    }
  }
  // Substitutions and heredoc bodies, with the directories the command may be in where they run.
  const inline = substitutions.map((text, n) => ({ text, at: substitutionAt[n] as number }))
  const fromBodies = bodies.filter((body) => !body.quoted).flatMap((body) => substitutionsIn(body.text).map((text) => ({ text, at: body.at })))
  for (const { text: inner, at } of [...inline, ...fromBodies]) {
    const known = knownAt[at] ?? cwdKnown
    const where = cwdsAt[at] ?? cwds
    if (!known) {
      // Where it runs is unknown: absolute names are scanned; refused if it names an in-scope file,
      // or if it would be refused anyway, a relative glob or in-scope name included.
      const nested = readPaths(inner, startCwd, false)
      paths.push(...nested.paths)
      const refused = nested.unresolved.filter((reason) => !reason.includes('(not there before'))
      if (refused.length || new RegExp(IN_SCOPE_TOKEN.source, 'i').test(inner)) unresolved.push('a command substitution after a cd it cannot follow')
      continue
    }
    for (const cwd of where) {
      const nested = readPaths(inner, cwd)
      paths.push(...nested.paths)
      unresolved.push(...nested.unresolved)
    }
  }
  // A heredoc may be a script (`python3 - <<EOF`, `uv run - <<EOF`, `cat <<EOF | python3 -`) that
  // names its files in strings: scan the ones that exist. Only a heredoc that every command in its
  // pipeline treats as data (a commit message, `cat > notes.md <<EOF`) is not searched. Checked
  // with the directory state of the command that owns the heredoc (the last use of these).
  const dataOnly = (at: number) => {
    const owner = [...(commands[at] ?? [])]
    while (owner.length && KEYWORDS[owner[0] as string]) owner.shift()
    return DATA_COMMANDS[commandName(owner[unwrap(owner, 0)])] === true
  }
  const searched = (at: number) => {
    for (let k = at; ; k++) {
      if (!dataOnly(k)) return true
      if (!pipes[k]) return false
    }
  }
  for (const body of bodies.filter((body) => searched(body.at))) {
    cwds = cwdsAt[body.at] ?? cwds
    cwdKnown = knownAt[body.at] ?? cwdKnown
    scanNames(body.text)
  }
  return { paths: [...new Set(paths)], unresolved }
}

const EXTENSIONS = IN_SCOPE_EXTENSION.source.replace(/\$$/, '')
/** Path-like words with an in-scope extension, inside free text. */
// Bounded, so a long unbroken line (base64 in a heredoc) is searched in linear time.
const IN_SCOPE_TOKEN = new RegExp(`[^\\s'"\`;|&<>()=,]{1,400}${EXTENSIONS}(?![\\w.])`, 'gi')
/** Quoted strings ending in an in-scope extension, spaces allowed (`'Annual Report.pdf'`). */
const IN_SCOPE_STRING = new RegExp(`(['"])([^'"\\n]{1,400}${EXTENSIONS})\\1`, 'gi')

/**
 * Commands that treat a heredoc as data, or run it away from this machine's files (a database,
 * a server, a container, a remote host): what they are fed is not searched for local file names.
 */
const DATA_COMMANDS: Record<string, true> = Object.fromEntries(
  [
    'cat', 'tee', 'git', 'gh', 'sed', 'awk', 'grep', 'rg', 'sort', 'uniq', 'head', 'tail', 'tac', 'nl', 'paste', 'rev', 'tr', 'wc', 'cut',
    'jq', 'yq', 'column', 'fold', 'envsubst', 'mail', 'less', 'more', 'base64', 'xxd', 'diff', 'patch',
    'psql', 'mysql', 'sqlite3', 'redis-cli', 'mongosh', 'curl', 'http', 'kubectl', 'docker', 'podman', 'ssh',
    'pbcopy', 'xclip', 'xsel', 'wl-copy',
  ].map((name) => [name, true]),
)

/**
 * tar's directory after a `-C value`: relative values chain; an unknown one (dynamic, or relative
 * where the shell's directory is not known) stays unknown (null) until an absolute one.
 */
function tarDirectory(current: string | null | undefined, value: string | undefined, cwdKnown: boolean): string | null {
  if (value === undefined || isDynamic(value)) return null
  const dir = home(value)
  if (isAbsolute(dir)) return dir
  if (current === null) return null
  if (current) return join(current, value)
  return cwdKnown ? value : null
}

/** The `$(…)` and backtick commands inside an unquoted heredoc body, which the shell runs. */
function substitutionsIn(text: string): string[] {
  const found: string[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      const [inner, next] = substitution(text, i + 1)
      found.push(inner)
      i = next - 1
    } else if (text[i] === '`') {
      const close = text.indexOf('`', i + 1)
      found.push(text.slice(i + 1, close < 0 ? text.length : close))
      i = close < 0 ? text.length : close
    }
  }
  return found
}

/** Converters whose operand after the input is the output they write. */
const INPUT_THEN_OUTPUT: Record<string, true> = { pdftotext: true, pdftohtml: true, pdftoppm: true, tesseract: true, qpdf: true }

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
