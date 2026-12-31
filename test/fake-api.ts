import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Outcome = 'allow' | 'review' | 'block' | 'indeterminate'

/** How the fake answers for a file, keyed by its sha256 (or `default`). */
export type Script = {
  outcome?: Outcome
  reasons?: string[]
  recommended?: 'sanitized' | 'original' | 'none'
  status?: 'succeeded' | 'failed' | 'canceled'
  errorCode?: string
  /** Polls that see `running` before the scan finishes. */
  polls?: number
  sanitized?: string
  engine?: string
  /** Overrides whether the release released anything (a release policy can withhold an `allow`). */
  released?: boolean
  /** `download` answers 410 `file_expired`, as for a release past its 24 h retention. */
  downloadExpired?: boolean
  /** How long ago the scan finished, in hours (`finished_at`); default just now. */
  finishedHoursAgo?: number
}

type FakeScan = {
  id: string
  sha: string
  key: string
  status: string
  filename: string
  contentType: string
  pollsLeft: number
  script: Script
  uploaded?: Uint8Array
}

export class FakeApi {
  readonly calls: string[] = []
  readonly scripts: Record<string, Script> = {}
  /** Every presign body, in order. */
  readonly presigned: Array<{ filename: string; content_type: string; size_bytes: number; sha256: string }> = []
  unauthorized = false
  /** Every authenticated request is answered with this error. */
  fail: { status: number; code: string } | null = null
  /** Requests starting with `match` (`GET /scans/msr_1`) get an answer (200 unless `status`) whose body stalls or is not JSON. */
  garble: { match: string; mode: 'stall' | 'invalid'; status?: number } | null = null
  /** Milliseconds `cancel` waits before it answers. */
  cancelDelayMs = 0
  /** The released file's storage GET answers with this status. */
  fileStatus: number | null = null
  private waiters: Array<{ prefix: string; resolve: () => void }> = []
  /** Where `download` sends the client for the released file; default this server's `/files/`. */
  storage: string | null = null
  /** The presigned upload is refused with this status. */
  uploadStatus: number | null = null
  /** `cancel` answers with this error status. */
  cancelStatus: number | null = null
  /** Every connection is dropped, as when the API cannot be reached. */
  down = false
  approveAfter = 1
  engine = 'media-scan/1.6.0'
  private scans: FakeScan[] = []
  private tokenPolls = 0
  private minted = false
  private server: Server
  url = ''

  constructor() {
    this.server = createServer((request, response) => {
      void this.route(request, response)
    })
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('no address')
    this.url = `http://127.0.0.1:${address.port}/api/public/v1`
    return this
  }

  close(): Promise<void> {
    this.server.closeAllConnections()
    return new Promise((resolve) => this.server.close(() => resolve()))
  }

  reset(): void {
    this.calls.length = 0
    this.presigned.length = 0
    this.fail = null
    this.garble = null
    this.storage = null
    this.uploadStatus = null
    this.cancelStatus = null
    this.cancelDelayMs = 0
    this.fileStatus = null
    this.waiters = []
    this.scans = []
    this.tokenPolls = 0
    this.minted = false
    this.unauthorized = false
    this.down = false
    this.approveAfter = 1
    for (const key of Object.keys(this.scripts)) delete this.scripts[key]
  }

  /** Changes what a scan reports from now on (as a server-side change would). */
  rescript(id: string, script: Script): void {
    const scan = this.scans.find((item) => item.id === id)
    if (scan) scan.script = script
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length
  }

  /**
   * Resolves once a request starting with `prefix` has arrived (at once if one already has);
   * rejects naming the prefix when none arrives within `timeoutMs`, so a test fails instead of hanging.
   */
  arrived(prefix: string, timeoutMs = 2_000): Promise<void> {
    if (this.count(prefix)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no request starting with "${prefix}" within ${timeoutMs} ms`)), timeoutMs)
      this.waiters.push({ prefix, resolve: () => {
        clearTimeout(timer)
        resolve()
      } })
    })
  }

  private send(response: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    response.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_test', ...headers })
    response.end(body === undefined ? undefined : JSON.stringify(body))
  }

  private error(response: ServerResponse, status: number, code: string): void {
    this.send(response, status, { error: { code, message: code, request_id: 'req_test' } })
  }

  /** The presign body (`PresignedScan`): a reference to poll, never a decision. */
  private ref(scan: FakeScan) {
    return {
      id: scan.id,
      status: scan.status,
      filename: scan.filename,
      sha256: scan.sha,
      upload: scan.status === 'awaiting_upload' ? { method: 'POST', url: this.url.replace('/api/public/v1', '/s3'), fields: { key: scan.id } } : null,
    }
  }

  /** `GET /scans/{id}`. */
  private view(scan: FakeScan) {
    const done = scan.status !== 'awaiting_upload' && scan.status !== 'queued' && scan.status !== 'running'
    const outcome = scan.script.outcome ?? 'allow'
    const recommended = scan.script.recommended ?? (outcome === 'allow' ? 'original' : 'none')
    const failed = scan.status === 'failed' || scan.status === 'canceled'
    const released = !failed && (scan.script.released ?? recommended !== 'none')
    return {
      ...this.ref(scan),
      upload: undefined,
      error: scan.status === 'failed' ? { code: scan.script.errorCode ?? 'internal_error' } : null,
      finished_at: done ? new Date(Date.now() - (scan.script.finishedHoursAgo ?? 0) * 3_600_000).toISOString() : null,
      decision: done
        ? failed
          ? { outcome: 'indeterminate', reasons: [scan.status === 'failed' ? 'scan_failed' : 'scan_canceled'], recommended_artifact: 'none' }
          : { outcome, reasons: scan.script.reasons ?? [], recommended_artifact: recommended }
        : null,
      release: done
        ? {
            allowed: released,
            policy: 'clean_or_unsupported',
            reason: released ? 'Released: the file is clean.' : 'Not released.',
            removed: released && recommended === 'sanitized' ? ['hidden text'] : [],
            message: released && recommended === 'sanitized' ? 'The copy carries no hidden text.' : null,
            artifact:
              !released || recommended === 'none'
                ? null
                : {
                    type: recommended,
                    content_type: recommended === 'original' ? scan.contentType : scan.filename.endsWith('.pdf') ? 'application/pdf' : 'image/png',
                    filename: scan.filename,
                  },
          }
        : null,
    }
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.down) {
      request.socket.destroy()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks)
    const url = new URL(request.url ?? '/', 'http://x')
    const path = url.pathname.replace('/api/public/v1', '')
    const call = `${request.method} ${path}`
    this.calls.push(call)
    for (const waiter of this.waiters.filter((item) => call.startsWith(item.prefix))) waiter.resolve()

    if (path === '/cli-auth' && request.method === 'POST') {
      return this.send(response, 201, {
        device_code: 'device-1',
        user_code: 'BCDF-GHJK',
        verification_uri: 'http://app.test/connect',
        verification_uri_complete: 'http://app.test/connect?code=BCDF-GHJK',
        expires_in: 600,
        interval: 0,
      })
    }
    if (path === '/cli-auth/token') {
      this.tokenPolls++
      if (this.tokenPolls < this.approveAfter) return this.error(response, 400, 'authorization_pending')
      // The token is minted by one poll only; later polls find the code spent.
      if (this.minted) return this.error(response, 400, 'expired_token')
      this.minted = true
      return this.send(response, 200, {
        access_token: 'agntz_sk_test',
        token_type: 'Bearer',
        token_id: 'tok_1',
        token_name: 'Claude Code on test',
        scopes: ['scans:read', 'scans:write'],
        expires_at: '2099-01-01T00:00:00Z',
        account_email: 'dev@example.test',
      })
    }
    if (path.startsWith('/s3') && this.uploadStatus) return this.error(response, this.uploadStatus, 'AccessDenied')
    if (path.startsWith('/s3')) {
      const form = await new Response(raw, { headers: { 'content-type': String(request.headers['content-type']) } }).formData()
      const scan = this.scans.find((item) => item.id === form.get('key'))
      const file = form.get('file')
      if (scan) {
        scan.status = 'queued'
        if (file instanceof Blob) scan.uploaded = new Uint8Array(await file.arrayBuffer())
      }
      return this.send(response, 204)
    }
    if (path.startsWith('/files/') && this.fileStatus) {
      response.writeHead(this.fileStatus)
      response.end()
      return
    }
    if (path.startsWith('/files/')) {
      // The released file: the cleaned copy when the scan recommends it, else the upload itself.
      const scan = this.scans.find((item) => item.id === path.slice('/files/'.length))
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(scan?.script.recommended === 'sanitized' || !scan?.uploaded ? (scan?.script.sanitized ?? 'sanitized bytes') : scan.uploaded)
      return
    }
    if (this.unauthorized || request.headers.authorization !== 'Bearer agntz_sk_test') return this.error(response, 401, 'unauthorized')
    if (this.fail) return this.error(response, this.fail.status, this.fail.code)
    if (this.garble && `${request.method} ${path}`.startsWith(this.garble.match)) {
      const status = this.garble.status ?? 200
      if (this.garble.mode === 'invalid') {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end('{"id": "msr_1", "status": <html>')
        return
      }
      // Headers and the start of the body, then nothing: the client is left reading.
      response.writeHead(status, { 'content-type': 'application/json', 'content-length': '1000' })
      response.write('{"id": "msr_1",')
      return
    }

    if (path === '/me') return this.send(response, 200, { token_name: 'Claude Code on test', scopes: ['scans:read', 'scans:write'] })
    if (path === '/scans/presign' && request.method === 'POST') {
      const body = JSON.parse(raw.toString('utf8')) as FakeApi['presigned'][number]
      this.presigned.push(body)
      const key = String(request.headers['idempotency-key'] ?? '')
      const replay = this.scans.find((item) => item.key === key)
      if (replay) return this.send(response, 201, this.ref(replay))
      const script = this.scripts[body.sha256] ?? this.scripts.default ?? {}
      const scan: FakeScan = {
        id: `msr_${this.scans.length + 1}`,
        sha: body.sha256,
        key,
        status: 'awaiting_upload',
        filename: body.filename,
        contentType: body.content_type,
        pollsLeft: script.polls ?? 1,
        script,
      }
      this.scans.push(scan)
      return this.send(response, 201, this.ref(scan))
    }
    const match = /^\/scans\/([^/]+)(\/result|\/download|\/cancel)?$/.exec(path)
    const scan = match && this.scans.find((item) => item.id === match[1])
    if (!match || !scan) return this.error(response, 404, 'not_found')
    if (match[2] === '/download') {
      if (!this.view(scan).release?.allowed) return this.error(response, 403, 'file_blocked')
      if (scan.script.downloadExpired) return this.error(response, 410, 'file_expired')
      const location = this.storage ? `${this.storage}/${scan.id}` : this.url.replace('/api/public/v1', `/files/${scan.id}`)
      return this.send(response, 302, undefined, { location })
    }
    if (match[2] === '/cancel') {
      if (this.cancelDelayMs) await new Promise((resolve) => setTimeout(resolve, this.cancelDelayMs))
      if (this.cancelStatus) return this.error(response, this.cancelStatus, 'internal_error')
      if (scan.status === 'awaiting_upload' || scan.status === 'queued' || scan.status === 'running') scan.status = 'canceled'
      return this.send(response, 200, this.view(scan))
    }
    if (match[2] === '/result') return this.send(response, 200, { versions: { engine_version: scan.script.engine ?? this.engine } })
    if (scan.status === 'queued' || scan.status === 'running') {
      if (scan.pollsLeft-- > 0) scan.status = 'running'
      else scan.status = scan.script.status ?? 'succeeded'
    }
    return this.send(response, 200, this.view(scan))
  }
}

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

/** Points every module at `api` and a fresh home, with tokens in a file. */
export function isolate(api: FakeApi): string {
  const home = mkdtempSync(join(tmpdir(), 'agntz-scan-test-'))
  process.env.AGNTZ_API_URL = api.url
  process.env.AGNTZ_SCAN_HOME = home
  process.env.AGNTZ_SCAN_CREDENTIAL_STORE = 'file'
  process.env.AGNTZ_SCAN_NO_BROWSER = '1'
  delete process.env.CLAUDE_PROJECT_DIR
  return home
}
