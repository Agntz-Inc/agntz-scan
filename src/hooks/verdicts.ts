// What a coding agent should do with a read, a search, a shell command or an `@` mention, whatever
// the agent. Each adapter (claude.ts, copilot.ts) turns a verdict into its agent's hook output.
import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { describe } from '../api.ts'
import { ensureSignInStarted } from '../auth.ts'
import { load } from '../credentials.ts'
import { type Gate, gateFile } from '../gate.ts'
import { IN_SCOPE_EXTENSION, scope, typeForExtension } from '../scope.ts'
import { exists, home, readPaths } from '../shell.ts'

/**
 * The agent an adapter serves: its name for sign-in and messages, the name of its read tool, how
 * its user signs in (default: the CLI), `noAsk` when it cannot ask the user to confirm a read, and
 * `mentions: 'grok'` when it reads `@` mentions in grok's syntax. `noCopy` when its hooks cannot
 * serve a sanitized copy in place of the original. No `readTool` when the agent has none (Codex
 * reads through its shell): a refusal then names the sanitized copy to read instead.
 */
export type Host = { client: string; agent: string; readTool?: string; login?: string; noAsk?: true; mentions?: 'grok'; noCopy?: true }

/** A file released only as a sanitized copy, and where that copy is. */
type Copy = { path: string; copy: string }

/**
 * What to do instead of reading files released only as their sanitized copy: the agent's read
 * tool (redirected to the copy; `shell` when the refused call was a shell command), or, without
 * one, the copies themselves.
 */
function copiesAdvice(host: Host, copies: Copy[], shell: boolean): string {
  const names = copies.map((c) => c.path).join(', ')
  const it = copies.length > 1 ? 'them' : 'it'
  if (!host.readTool) {
    const where = copies.length > 1 ? copies.map((c) => `${c.path}: ${c.copy}`).join('; ') : (copies[0] as Copy).copy
    return `agntz releases only a sanitized copy of ${names}. Read the copy instead: ${where}`
  }
  if (shell) return `agntz releases only a sanitized copy of ${names}. Use the ${host.readTool} tool on ${it} instead of a shell command: the read is redirected to the copy.`
  return `agntz releases only a sanitized copy of ${names}. Read ${it} with the ${host.readTool} tool instead.`
}

/**
 * The project folders: one, or a workspace's several. What lies in none of them is outside the
 * project; a file inside one is judged against the one that holds it (tracked there or not).
 */
export type Roots = string | readonly string[]

/** `path` with its links resolved, as far as it exists: a missing file keeps its own name. */
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path))
    } catch {
      return resolve(path)
    }
  }
}

/**
 * The project folder that holds `path`, the deepest when they nest; else the first. Decided on
 * real paths (links resolved), where the file's bytes are; only when no folder holds the real path
 * does the spelling decide.
 */
export function rootOf(path: string, roots: Roots): string {
  if (typeof roots === 'string') return roots
  const deepest = (holds: (root: string) => string | null): string | undefined => {
    let best: string | undefined
    let depth = -1
    for (const root of roots) {
      const at = holds(root)
      if (at !== null && at.length > depth) {
        best = root
        depth = at.length
      }
    }
    return best
  }
  const real = canonical(path)
  return (
    deepest((root) => {
      const realRoot = canonical(root)
      return inside(real, realRoot) ? realRoot : null
    }) ??
    deepest((root) => (inside(path, root) ? root : null)) ??
    (roots[0] as string)
  )
}

/**
 * `readFrom`: read this path instead (the sanitized copy). `allow` with no `readFrom` never occurs:
 * a file that passes yields null, and the agent's own permission flow decides.
 */
export type Verdict = { decision: 'allow' | 'ask' | 'deny'; reason: string; readFrom?: string } | null

/** Whether `path` lies below `root` (a folder named `..drafts` is below it; `..` is not). */
export function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel)
}

/**
 * The gate for one of several files: past the deadline no new work starts (a git lookup alone may
 * take seconds), and the file is refused, so a long list cannot outrun the agent's own timeout.
 */
export function gateInTime(path: string, roots: Roots, host: Host, deadline: number): Promise<Gate | null> {
  if (Date.now() >= deadline) return Promise.resolve({ kind: 'deny', reason: `agntz ran out of time before checking ${path}, so it may not be read. Try again with fewer files.` })
  return gateFile(path, rootOf(path, roots), host.client, deadline)
}

/** Runs `work` over `items`, at most `limit` at a time (one token runs two scans at once). */
export async function bounded<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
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

/** A read of one file through the agent's read tool. */
export async function readVerdict(host: Host, path: string, cwd: string, roots: Roots, deadline: number): Promise<Verdict> {
  const target = resolve(cwd, path)
  const root = rootOf(target, roots)
  const result = await gateFile(target, root, host.client, deadline)
  if (!result || result.kind === 'pass') return null
  switch (result.kind) {
    case 'sanitized':
      // The copy sits in our cache, outside the project: auto-approve only what the agent's own
      // rules would have let it read without asking. Its deny and ask rules still apply. An agent
      // that cannot ask reads outside the project without asking (Cursor), so the copy is allowed.
      return { decision: inside(target, root) || host.noAsk ? 'allow' : 'ask', reason: result.note, readFrom: result.path }
    case 'ask':
      return { decision: 'ask', reason: result.reason }
    case 'deny':
    case 'sign-in':
      return { decision: 'deny', reason: result.reason }
  }
}

/** A search tool reads file contents too; a single named file is gated like a read. */
export async function searchVerdict(host: Host, path: string, cwd: string, roots: Roots, deadline: number): Promise<Verdict> {
  const target = resolve(cwd, path)
  const result = await gateFile(target, rootOf(target, roots), host.client, deadline)
  if (!result || result.kind === 'pass') return null
  if (result.kind === 'sanitized') return { decision: 'deny', reason: copiesAdvice(host, [{ path, copy: result.path }], false) }
  return { decision: result.kind === 'ask' ? 'ask' : 'deny', reason: result.reason }
}

/**
 * Gates several files at once and decides for all of them, the reason naming every one refused or
 * to review (D-12). `shell`: the call was a shell command, which says how to read a file released
 * only as its sanitized copy (`copiesAdvice`).
 */
async function gateAll(paths: string[], roots: Roots, host: Host, deadline: number, shell: boolean): Promise<Verdict> {
  const gates = await bounded(paths, 2, async (path) => ({ path, result: await gateInTime(path, roots, host, deadline) }))
  const denies: string[] = []
  const copies: Copy[] = []
  const asks: string[] = []
  for (const { path, result } of gates) {
    if (!result || result.kind === 'pass') continue
    if (result.kind === 'deny' || result.kind === 'sign-in') denies.push(result.reason)
    else if (result.kind === 'sanitized') copies.push({ path, copy: result.path })
    else asks.push(result.reason)
  }
  if (copies.length) denies.push(copiesAdvice(host, copies, shell))
  if (denies.length) return { decision: 'deny', reason: [...denies, ...asks].join(' ') }
  return asks.length ? { decision: 'ask', reason: asks.join(' ') } : null
}

/** A search over several named paths: every file among them is gated like a single search target. */
export function searchManyVerdict(host: Host, paths: string[], cwd: string, roots: Roots, deadline: number): Promise<Verdict> {
  return gateAll(paths.map((path) => resolve(cwd, path)), roots, host, deadline, false)
}

/**
 * A shell command: every file it reads is decided, so the reason names all of them (D-12).
 * `cwdKnown` false: the shell may not be in `cwd` (its directory carries over from an earlier call
 * the hook did not see), so a relative name of a type we scan is refused, not looked up.
 */
export async function shellVerdict(host: Host, command: string, cwd: string, roots: Roots, deadline: number, cwdKnown = true): Promise<Verdict> {
  const { paths, unresolved } = readPaths(command, cwd, cwdKnown)
  if (unresolved.length) {
    return {
      decision: 'deny',
      reason: `agntz cannot tell which files this command reads (${unresolved.join(', ')}), so it cannot scan them first. ${host.readTool ? `Read PDFs, images, archives and outside text with the ${host.readTool} tool, or name each file in the command.` : 'Name each file in the command.'}`,
    }
  }
  return gateAll(paths, roots, host, deadline, true)
}

/**
 * Code the shell net does not parse: PowerShell, and input typed into a running shell or REPL.
 * Every file of a type we scan that it names is refused, not scanned, and the agent is sent to its
 * read tool. A quoted string that looks like one path of a type we scan (a path with spaces) is one
 * name; any other quoted string is code and is searched word by word, like the rest.
 * Backslashes count as separators; trailing dots and spaces, which Windows drops, are ignored. A
 * document, image or archive is refused whether or not it exists yet (the code may create it).
 * Markdown and text pass only when the file exists and a read would not scan it (tracked project
 * work). Past the deadline every remaining text name is refused without a lookup.
 */
export function unparsedVerdict(host: Host, code: string, cwd: string, roots: Roots, deadline: number): Verdict {
  const words = new Set<string>()
  const rest = code.replace(/"([^"]*)"|'([^']*)'/g, (all: string, double?: string, single?: string) => {
    const quoted = double ?? single ?? ''
    if (!/^[^"'`()[\]{},;|&<>=+]+$/.test(quoted) || !IN_SCOPE_EXTENSION.test(quoted.replace(/[.\s]+$/, ''))) return all
    words.add(quoted)
    return ' '
  })
  for (const word of rest.split(/[\s"'`()[\]{},;|&<>=+]+/)) words.add(word)
  const refused = new Set<string>()
  for (const word of words) {
    const name = word.replace(/\\/g, '/').replace(/[.\s]+$/, '')
    if (!IN_SCOPE_EXTENSION.test(name)) continue
    const text = typeForExtension(extname(name).toLowerCase())?.startsWith('text/')
    const path = resolve(cwd, home(name))
    if (!text || name.includes('$') || Date.now() >= deadline || !exists(path) || scope(path, rootOf(path, roots))) refused.add(word)
  }
  if (!refused.size) return null
  return {
    decision: 'deny',
    reason: `agntz cannot check files named in this code (${[...refused].join(', ')}): it scans what a shell command reads only for POSIX shells. ${host.readTool ? `Read ${refused.size > 1 ? 'them' : 'it'} with the ${host.readTool} tool, which scans first.` : `Name ${refused.size > 1 ? 'them' : 'it'} in a POSIX shell command, which scans first.`}`,
  }
}

/**
 * What a session should tell the user when it starts: the token expires within a week, or this
 * machine is not signed in (a sign-in is started and its code given). Null when all is well.
 */
export async function sessionNotice(host: Host, deadline: number): Promise<string | null> {
  const credential = load()
  const now = Date.now()
  if (credential && (!credential.expires_at || Date.parse(credential.expires_at) > now)) {
    const left = credential.expires_at ? Date.parse(credential.expires_at) - now : Infinity
    return left < 7 * 24 * 3600 * 1000 ? `agntz-scan: this machine's token expires ${credential.expires_at}. Run: ${host.login ?? 'npx agntz-scan login'}` : null
  }
  try {
    const pending = await ensureSignInStarted(host.client, deadline)
    return `agntz-scan: approve code ${pending.user_code} at ${pending.verification_uri_complete} to scan files before ${host.agent} reads them. Until then, PDFs, images and archives are not read.`
  } catch (error) {
    return `agntz-scan: not signed in, and the sign-in could not start (${describe(error)}). Run: ${host.login ?? 'npx agntz-scan login'}`
  }
}

/**
 * The file names of `@` mentions in a prompt, as typed; agents inline those files without a read
 * call. A line range is dropped from the name as the agent reads it: `#L5-10` for Claude Code and
 * Copilot, `:5-10` for grok, whose `@!name` also names `name` and which attaches nothing for a name
 * that starts with two slashes or backslashes. Elsewhere a `!` or a `:` is part of the file's name.
 */
export function mentionNames(prompt: string, syntax?: 'grok'): string[] {
  const names: string[] = []
  // Plain, in brackets or quotes, or wrapped in `<…>` or backticks, which Copilot also expands.
  for (const match of prompt.matchAll(/(?:^|[\s(\[{"'<`])@(!?)(?:"([^"]+)"|([^\s)\]}"'>`]+))/g)) {
    const bang = syntax === 'grok' ? '' : (match[1] ?? '')
    const name = (bang + (match[2] ?? match[3] ?? '')).replace(/[.,;:!?]+$/, '')
    const raw = name.replace(syntax === 'grok' ? /:\d+(-\d+)?$/ : /#L?\d+(-\d+)?$/, '')
    if (syntax === 'grok' && /^(\/\/|\\\\)/.test(raw)) continue
    if (raw && raw !== '!') names.push(raw)
  }
  return names
}

/** `@path` mentions in a prompt, resolved against `cwd` (see `mentionNames`). */
export function mentionedPaths(prompt: string, cwd: string, syntax?: 'grok'): string[] {
  return mentionNames(prompt, syntax).map((raw) => resolve(cwd, home(raw)))
}

/**
 * Whether a file the gate passed without a scan was in fact not checked: a document, image or
 * archive always is in scope when it can be opened, so it could not be; text is out of scope when
 * tracked, so it must still be a regular file (one replaced by a folder or a device was not
 * checked). For a file an agent may already hold (inlined, read).
 */
export function uncheckable(path: string): boolean {
  if (!IN_SCOPE_EXTENSION.test(path)) return false
  if (!typeForExtension(extname(path).toLowerCase())?.startsWith('text/')) return true
  try {
    return !statSync(path).isFile()
  } catch {
    return true
  }
}

/** Why a mentioned or pasted file stops the prompt, or null when it may go through. */
export function mentionProblem(host: Host, name: string, result: Gate): string | null {
  switch (result.kind) {
    case 'pass':
      return null
    case 'sanitized':
      if (host.noCopy) return `${name}: only its sanitized copy is safe, and these hooks cannot give ${host.agent} the copy, so it may not be used here.`
      return `${name}: only its sanitized copy is safe. Mention it without "@" and ask ${host.agent} to read it; the read gets the copy.`
    case 'ask':
      if (host.noAsk) return `${result.reason} ${host.agent} cannot ask you to confirm a read, so it may not be read here; if you trust it, open it yourself.`
      return `${result.reason} To use it anyway, mention it without "@" and ask ${host.agent} to read it: you will be asked to confirm.`
    case 'deny':
    case 'sign-in':
      return result.reason
  }
}

/**
 * The problems of every file a prompt mentions with `@`, two scans at a time. `strict`: a mention
 * of a type we scan that cannot be looked up is a problem too, for an agent that has already
 * inlined the file by the time the hook runs.
 */
export function mentionProblems(host: Host, prompt: string, cwd: string, roots: Roots, deadline: number, strict = false): Promise<string[]> {
  return pathProblems(host, mentionedPaths(prompt, cwd, host.mentions), roots, deadline, strict)
}

/** The problems of files a prompt hands over, as `mentionProblems` judges them. */
export async function pathProblems(host: Host, paths: string[], roots: Roots, deadline: number, strict = false): Promise<string[]> {
  const results = await bounded([...new Set(paths)], 2, async (path) => {
    const result = await gateInTime(path, roots, host, deadline)
    if (result) return mentionProblem(host, path, result)
    return strict && uncheckable(path) ? `agntz could not check ${path}: it could not be found or opened.` : null
  })
  return results.filter((text): text is string => Boolean(text))
}
