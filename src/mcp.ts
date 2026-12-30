import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, json, type Scan } from './api.ts'
import { scanDeadlineMs, VERSION } from './config.ts'
import { type Credential, load } from './credentials.ts'
import { scanFile } from './scan.ts'
import { scope } from './scope.ts'

/**
 * A stdio MCP server for deliberate requests ("scan this file"). It is not the protection: the
 * read hooks are (D-1). Messages are newline-delimited JSON-RPC 2.0.
 */

type Request = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, unknown> }

class MethodNotFound extends Error {}

const TOOLS = [
  {
    name: 'scan_file',
    description:
      'Scan a local file with agntz for prompt injection, secrets, personal data, active content and malware, and return the decision (allow, review, block, indeterminate) with its reasons. PDFs, images, SVG, archives, Markdown and text are accepted.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path of the file, absolute or relative to the project.' } },
      required: ['path'],
    },
  },
  {
    name: 'get_scan',
    description: 'Fetch an agntz scan by id (msr_…): status, decision, release and finding counts.',
    inputSchema: { type: 'object', properties: { scan_id: { type: 'string' } }, required: ['scan_id'] },
  },
]

function signedIn(): Credential {
  const credential = load()
  if (!credential) throw new Error('This machine is not signed in to agntz. Run: npx agntz-scan login')
  return credential
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === 'scan_file') {
    const path = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd(), String(args.path ?? ''))
    // Any listed type is scanned on request, tracked project text included.
    const found = scope(path, '/nonexistent-project')
    if (!found) throw new Error(`${path} is not a file type agntz scans (PDF, images, SVG, archives, Markdown, text).`)
    if ('problem' in found) throw new Error(found.problem)
    const verdict = await scanFile(signedIn(), found.path, found.type, Date.now() + scanDeadlineMs())
    return JSON.stringify({ scan_id: verdict.scanId, decision: verdict.decision, release: verdict.release, sanitized_copy: verdict.sanitizedPath, cached: verdict.cached }, null, 2)
  }
  if (name === 'get_scan') {
    const scan = await json<Scan>('GET', `/scans/${encodeURIComponent(String(args.scan_id ?? ''))}`, { token: signedIn().token })
    return JSON.stringify(scan, null, 2)
  }
  throw new Error(`unknown tool ${name}`)
}

async function answer(request: Request): Promise<unknown> {
  switch (request.method) {
    case 'initialize': {
      const asked = request.params?.protocolVersion
      return {
        protocolVersion: typeof asked === 'string' ? asked : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'agntz-scan', version: VERSION },
      }
    }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: TOOLS }
    case 'tools/call': {
      const params = request.params ?? {}
      const args = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {}
      try {
        const text = await callTool(String(params.name), args)
        return { content: [{ type: 'text', text }] }
      } catch (error) {
        return { content: [{ type: 'text', text: describe(error) }], isError: true }
      }
    }
    default:
      throw new MethodNotFound(`method not found: ${request.method}`)
  }
}

export async function serve(): Promise<void> {
  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`)
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue
    let request: Request
    try {
      request = JSON.parse(line) as Request
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      continue
    }
    if (request.id === undefined || request.id === null) continue // a notification
    try {
      send({ jsonrpc: '2.0', id: request.id, result: await answer(request) })
    } catch (error) {
      send({ jsonrpc: '2.0', id: request.id, error: { code: error instanceof MethodNotFound ? -32601 : -32603, message: describe(error) } })
    }
  }
}
