// GitHub Copilot (CLI, VS Code agent mode, app): one harness, one hook contract
// (docs.github.com/en/copilot/reference/hooks-reference, read 2026-12-29). The event name comes on
// the command line, since camelCase payloads do not carry it. What Copilot does on our failure:
// a crash or a non-zero exit denies a preToolUse; a host timeout lets it through (accepted, D-14),
// so our own deadline answers first. A crash in a prompt hook is skipped by Copilot, so the prompt
// hook catches its own errors and stops the prompt instead.
//
// No progress lines. The docs say `{"type":"progress",…}` lines are stripped before the decision is
// parsed, but Copilot CLI 1.0.129 drops the whole output when one is present and goes on as if the
// hook said nothing: a deny or a redirect after a progress line let the original file through
// (observed live, 2026-12-30). The hook writes exactly one JSON object.
import { describe } from '../api.ts'
import { ensureSignInStarted } from '../auth.ts'
import { scanDeadlineMs } from '../config.ts'
import { load } from '../credentials.ts'
import { type Host, mentionProblems, readVerdict, searchManyVerdict, searchVerdict, shellVerdict, unparsedVerdict, type Verdict } from './verdicts.ts'

const HOST: Host = { client: 'GitHub Copilot', agent: 'Copilot', readTool: 'view' }

/**
 * `timeoutSec` of our hooks file. The scan deadline stays at least 60 s inside it whatever the
 * setting: a check admitted just before the deadline may still run git lookups (up to four of 5 s
 * for a linked file) and, on Linux, two keyring calls (10 s each).
 */
export const HOOK_TIMEOUT_MS = 180_000
const MARGIN_MS = 60_000

/** A Copilot hook payload: camelCase (`toolName`, `toolArgs`) or VS Code style (`tool_name`, `tool_input`). */
export type CopilotEvent = Record<string, unknown>

type Output = Record<string, unknown> | null

/**
 * Runtime tool names and their Claude names, which PascalCase-configured hooks receive. Our hooks
 * file matches exactly these runtime names. `str_replace_editor` (Claude name `Edit`) reads a file
 * with its `view` command. PowerShell, and input typed into a running shell, is code the shell net
 * does not parse (`unparsedVerdict`).
 */
const READ_TOOLS: Record<string, true> = { view: true, Read: true }
const EDITOR_TOOLS: Record<string, true> = { str_replace_editor: true, Edit: true }
const SEARCH_TOOLS: Record<string, true> = { grep: true, rg: true, Grep: true }
const SHELL_TOOLS: Record<string, true> = { bash: true, Bash: true }
const UNPARSED_TOOLS: Record<string, true> = { powershell: true, write_bash: true, write_powershell: true }

function field(event: CopilotEvent, camel: string, snake: string): unknown {
  return event[camel] ?? event[snake]
}

/** The tool's arguments as an object; Copilot may hand them over as a JSON string. */
function toolArgs(event: CopilotEvent): Record<string, unknown> | null {
  let raw = field(event, 'toolArgs', 'tool_input')
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return null
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

/** The first of `keys` holding a string, with its key, so a redirect rewrites the same argument. */
function argument(args: Record<string, unknown>, keys: string[]): [string, string] | null {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value) return [key, value]
  }
  return null
}

function deny(reason: string): Output {
  return { permissionDecision: 'deny', permissionDecisionReason: reason }
}

/** What reaches the model in place of a prompt that may not go through. */
function stop(why: string): Output {
  return {
    modifiedTransformedPrompt: `agntz stopped this prompt before it reached you. ${why} Tell the user what happened and do not try to read the file another way.`,
  }
}

/** Copilot's preToolUse output for a verdict; a redirect rewrites `key` to the sanitized copy. */
function decision(verdict: Verdict, args: Record<string, unknown>, key: string): Output {
  if (!verdict) return null
  const output: Record<string, unknown> = { permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason }
  if (verdict.readFrom) output.modifiedArgs = { ...args, [key]: verdict.readFrom }
  return output
}

async function onTool(event: CopilotEvent, deadline: number): Promise<Output> {
  const tool = field(event, 'toolName', 'tool_name')
  // Our hooks file sends only the tools we gate: an event that does not say which tool is malformed.
  if (typeof tool !== 'string') return deny('agntz could not tell which tool this call uses, so it cannot scan what it reads.')
  const isEditor = Boolean(EDITOR_TOOLS[tool])
  const isRead = Boolean(READ_TOOLS[tool])
  const isSearch = Boolean(SEARCH_TOOLS[tool])
  const isShell = Boolean(SHELL_TOOLS[tool])
  const isUnparsed = Boolean(UNPARSED_TOOLS[tool])
  if (!isRead && !isEditor && !isSearch && !isShell && !isUnparsed) return null
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd()
  const args = toolArgs(event)
  // A read or a command we cannot make out is refused: it may be the file we exist to stop.
  if (!args) return deny(`agntz could not read the arguments of this ${tool} call, so it cannot scan what it reads.`)
  // The editor's other commands write; only `view` reads (a missing command is taken as a read).
  if (isEditor && args.command !== undefined && args.command !== 'view') return null
  if (isRead || isEditor) {
    const found = argument(args, ['path', 'file_path', 'filePath'])
    if (!found) return deny(`agntz could not tell which file this ${tool} call reads, so it cannot scan it first.`)
    const [key, path] = found
    return decision(await readVerdict(HOST, path, cwd, cwd, deadline), args, key)
  }
  if (isSearch) {
    // A file the search names is gated like a read. A directory, or no path (the whole project), is
    // searched unscanned: the search opens its files itself (accepted, as for Claude's Grep).
    // Copilot CLI 1.0.129's `rg` takes `paths` as one string or an array of strings.
    const many = args.paths
    if (Array.isArray(many)) {
      if (!many.every((path) => typeof path === 'string' && path !== '')) {
        return deny(`agntz could not tell which files this ${tool} call searches, so it cannot scan them first.`)
      }
      return decision(await searchManyVerdict(HOST, many as string[], cwd, cwd, deadline), args, 'paths')
    }
    const found = argument(args, ['path', 'paths', 'file_path'])
    if (!found) return null
    return decision(await searchVerdict(HOST, found[1], cwd, cwd, deadline), args, found[0])
  }
  const found = argument(args, isUnparsed ? ['command', 'input', 'text'] : ['command'])
  if (!found) return deny(`agntz could not tell which command this ${tool} call runs, so it cannot scan the files it reads.`)
  if (isUnparsed) return decision(unparsedVerdict(HOST, found[1], cwd, cwd, deadline), args, found[0])
  return decision(await shellVerdict(HOST, found[1], cwd, cwd, deadline), args, found[0])
}

/**
 * Copilot discards the output of a submitted-prompt hook, so the gate sits on the transformed
 * prompt: a refused `@` file replaces the whole model-facing content with the refusal.
 */
async function onPromptTransformed(event: CopilotEvent, deadline: number): Promise<Output> {
  try {
    const prompt = event.prompt
    // Copilot skips a hook that fails, so a prompt we cannot see is stopped rather than passed.
    if (typeof prompt !== 'string') return stop('agntz could not read this prompt to check the files it mentions.')
    if (!prompt.includes('@')) return null
    const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd()
    const problems = await mentionProblems(HOST, prompt, cwd, cwd, deadline, true)
    return problems.length ? stop(problems.join(' ')) : null
  } catch (error) {
    return stop(`agntz could not check the files this prompt mentions (${describe(error)}).`)
  }
}

async function onSessionStart(deadline: number): Promise<Output> {
  // Copilot reads only `additionalContext` from sessionStart, and it reaches the model, not the
  // screen: the model is asked to pass it on.
  const say = (message: string): Output => ({ additionalContext: `Tell the user, before anything else: ${message}` })
  const credential = load()
  const now = Date.now()
  if (credential && (!credential.expires_at || Date.parse(credential.expires_at) > now)) {
    const left = credential.expires_at ? Date.parse(credential.expires_at) - now : Infinity
    return left < 7 * 24 * 3600 * 1000 ? say(`agntz-scan: this machine's token expires ${credential.expires_at}. Run: npx agntz-scan login`) : null
  }
  try {
    const pending = await ensureSignInStarted(HOST.client, deadline)
    return say(
      `agntz-scan: approve code ${pending.user_code} at ${pending.verification_uri_complete} to scan files before Copilot reads them. Until then, PDFs, images and archives are not read.`,
    )
  } catch (error) {
    return say(`agntz-scan: not signed in, and the sign-in could not start (${describe(error)}). Run: npx agntz-scan login`)
  }
}

/**
 * The hook's stdin as Copilot sent it. Input that is not a JSON object is refused for a tool call
 * and stops a prompt: Copilot skips a prompt hook that exits with an error.
 */
export async function handleInput(name: string, input: string): Promise<Output> {
  let event: unknown = null
  try {
    event = JSON.parse(input)
  } catch {
    // handled below
  }
  if (event && typeof event === 'object' && !Array.isArray(event)) return handle(name, event as CopilotEvent)
  const why = 'agntz could not read this hook event, so it cannot scan what it refers to.'
  if (name === 'preToolUse' || name === 'PreToolUse') return deny(why)
  return name === 'userPromptTransformed' ? stop(why) : null
}

/** `name` is the event as configured in Copilot's hooks file, camelCase or PascalCase. */
export async function handle(name: string, event: CopilotEvent): Promise<Output> {
  // One deadline for the whole hook, inside the 180 s timeoutSec of our hooks file: Copilot lets a
  // call through when it times a hook out, so the scan must end in our denial first.
  const deadline = Date.now() + Math.min(scanDeadlineMs(), HOOK_TIMEOUT_MS - MARGIN_MS)
  switch (name) {
    case 'preToolUse':
    case 'PreToolUse':
      return onTool(event, deadline)
    case 'userPromptTransformed':
      return onPromptTransformed(event, deadline)
    case 'sessionStart':
    case 'SessionStart':
      return onSessionStart(Date.now() + 15_000)
    default:
      return null
  }
}
