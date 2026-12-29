import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo } from 'node:net'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import {
  ApiRequestError,
  ForbiddenError,
  InputError,
  MissingTokenError,
  NotAllowedError,
  RateLimitedError,
  ScanFailedError,
  scanFile,
  scanned,
  ScanTimeoutError,
  TooLargeError,
  UnauthorizedError,
  UnreachableApiError,
  UnsupportedTypeError,
} from '../src/index.ts'
import { requestTimer } from '../src/api.ts'
import { FakeApi, isolate, sha256 } from './fake-api.ts'

let api: FakeApi
let dir: string
let home: string

before(async () => {
  api = await new FakeApi().start()
})

after(() => api.close())

beforeEach(() => {
  api.reset()
  home = isolate(api)
  dir = mkdtempSync(join(tmpdir(), 'agntz-library-'))
  process.env.AGNTZ_API_TOKEN = 'agntz_sk_test'
})

// Nothing a call with AGNTZ_API_TOKEN does may leave a cache or a credential behind.
afterEach(() => {
  if (process.env.AGNTZ_API_TOKEN) assert.deepEqual(readdirSync(home), [])
})

after(() => {
  delete process.env.AGNTZ_API_TOKEN
})

function file(name: string, content: string | Uint8Array): string {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

const text = (data: Uint8Array) => Buffer.from(data).toString('utf8')

describe('scanned()', () => {
  test('an allowed file resolves with the released original, downloaded from the API', async () => {
    const data = await scanned(file('notes.md', '# hello'))
    assert.equal(text(data), '# hello')
    assert.equal(api.count('GET /scans/msr_1/download'), 1)
    assert.deepEqual(api.presigned.map((p) => [p.filename, p.content_type]), [['notes.md', 'text/markdown']])
  })

  test('a file released as its cleaned copy resolves with the copy, not the input', async () => {
    api.scripts.default = { outcome: 'allow', recommended: 'sanitized', sanitized: 'CLEAN COPY', reasons: ['neutralised_by_copy'] }
    const released = await scanFile(file('report.pdf', '%PDF-1.7 hidden text'))
    assert.equal(text(released.data), 'CLEAN COPY')
    assert.equal(released.decision.recommended_artifact, 'sanitized')
    assert.equal(released.release.artifact?.type, 'sanitized')
  })

  for (const outcome of ['review', 'block', 'indeterminate'] as const) {
    test(`${outcome} rejects with the scan id, outcome and reasons, and downloads nothing`, async () => {
      api.scripts.default = { outcome, reasons: [`finding:${outcome}`] }
      const error = await scanned(file('a.pdf', '%PDF-1.7')).then(
        () => assert.fail('resolved'),
        (error: unknown) => error,
      )
      assert.ok(error instanceof NotAllowedError)
      assert.equal(error.scanId, 'msr_1')
      assert.equal(error.outcome, outcome)
      assert.deepEqual(error.reasons, [`finding:${outcome}`])
      assert.equal(api.count('GET /scans/msr_1/download'), 0)
    })
  }

  test('an allow that released nothing rejects instead of handing back the input', async () => {
    api.scripts.default = { outcome: 'allow', recommended: 'none', released: false }
    await assert.rejects(scanned(file('a.pdf', '%PDF-1.7')), (error: unknown) => {
      assert.ok(error instanceof NotAllowedError)
      assert.equal(error.code, 'not_released')
      assert.equal(error.outcome, 'allow')
      return true
    })
  })

  test('a failed scan rejects with its error code', async () => {
    api.scripts.default = { status: 'failed', errorCode: 'not_funded' }
    await assert.rejects(scanned(file('a.png', '\x89PNG')), (error: unknown) => {
      assert.ok(error instanceof ScanFailedError)
      assert.deepEqual([error.code, error.scanId, error.outcome, error.reasons], ['not_funded', 'msr_1', 'indeterminate', ['scan_failed']])
      return true
    })
  })

  test('a canceled scan rejects as failed, canceled', async () => {
    api.scripts.default = { status: 'canceled' }
    await assert.rejects(scanned(file('a.png', '\x89PNG')), (error: unknown) => {
      assert.ok(error instanceof ScanFailedError)
      assert.deepEqual([error.code, error.reasons], ['canceled', ['scan_canceled']])
      return true
    })
  })

  test('a scan that does not finish in time rejects with a timeout naming the scan', async () => {
    api.scripts.default = { polls: 1000 }
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 1_000 }), (error: unknown) => {
      assert.ok(error instanceof ScanTimeoutError)
      assert.equal(error.scanId, 'msr_1')
      return true
    })
    // Given up on, the scan is canceled so nobody is charged for it.
    await api.arrived('POST /scans/msr_1/cancel')
  })

  test('a failed cancel does not replace the timeout', async () => {
    api.scripts.default = { polls: 1000 }
    api.cancelStatus = 500
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 1_000 }), ScanTimeoutError)
    await api.arrived('POST /scans/msr_1/cancel')
  })

  test('a poll answer that is not JSON rejects as an API error naming the scan', async () => {
    api.garble = { match: 'GET /scans/msr_1', mode: 'invalid' }
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError)
      assert.deepEqual([error.code, error.scanId], ['invalid_response', 'msr_1'])
      return true
    })
  })

  test('a poll answer whose body stalls rejects at the deadline as a timeout, and cancels the scan', async () => {
    api.garble = { match: 'GET /scans/msr_1', mode: 'stall' }
    const started = Date.now()
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 1_000 }), (error: unknown) => error instanceof ScanTimeoutError && error.scanId === 'msr_1')
    assert.ok(Date.now() - started < 4_000)
    await api.arrived('POST /scans/msr_1/cancel')
  })

  test('an upload the storage refuses rejects with its status, without retrying', async () => {
    api.uploadStatus = 403
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError)
      assert.deepEqual([error.status, error.scanId], [403, 'msr_1'])
      return true
    })
    assert.equal(api.count('POST /s3'), 1)
  })

  describe('downloading the released file from storage', () => {
    let storage: Server
    let behaviour: 'hang' | 'flaky' = 'flaky'
    let requests = 0

    before(async () => {
      storage = createServer((_, response) => {
        requests++
        if (behaviour === 'hang') return
        if (requests === 1) {
          response.writeHead(503)
          response.end()
          return
        }
        response.end('stored bytes')
      })
      await new Promise<void>((done) => storage.listen(0, '127.0.0.1', done))
    })

    after(() => {
      storage.closeAllConnections()
      storage.close()
    })

    beforeEach(() => {
      requests = 0
      api.storage = `http://127.0.0.1:${(storage.address() as AddressInfo).port}/files`
    })

    test('one 503 is retried and the file arrives', async () => {
      behaviour = 'flaky'
      assert.equal(text(await scanned(file('a.txt', 'x'))), 'stored bytes')
      assert.equal(requests, 2)
    })

    test('storage that never answers rejects at the deadline as a timeout naming the scan', async () => {
      behaviour = 'hang'
      await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 1_500 }), (error: unknown) => error instanceof ScanTimeoutError && error.scanId === 'msr_1')
    })

    test('storage that refuses connections rejects as unreachable after retries, naming the scan', async () => {
      api.storage = 'http://127.0.0.1:9/files'
      await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => error instanceof UnreachableApiError && error.scanId === 'msr_1')
    })
  })

  test('a path that cannot be read rejects with an InputError, before anything is sent', async () => {
    await assert.rejects(scanned(join(dir, 'missing.pdf')), (error: unknown) => error instanceof InputError && error.code === 'ENOENT')
    await assert.rejects(scanned(dir), (error: unknown) => error instanceof InputError && error.code === 'EISDIR')
    if (process.getuid?.() !== 0) {
      const locked = file('locked.pdf', '%PDF-1.7')
      chmodSync(locked, 0o000)
      await assert.rejects(scanned(locked), (error: unknown) => error instanceof InputError && error.code === 'EACCES')
    }
    await assert.rejects(scanned(42 as unknown as string), InputError)
    assert.deepEqual(api.calls, [])
  })

  test('a pipe or a device is refused before it is opened, so no read is left pending', async () => {
    const fifo = join(dir, 'pipe')
    execFileSync('mkfifo', [fifo])
    // No writer: opening the pipe would block, so only refusing it first returns at all.
    await assert.rejects(scanned(fifo, { filename: 'piped.txt' }), (error: unknown) => error instanceof InputError && error.code === 'not_a_file')
    await assert.rejects(scanned('/dev/null', { filename: 'null.txt' }), (error: unknown) => error instanceof InputError && error.code === 'not_a_file')
    assert.deepEqual(api.calls, [])
  })

  test('a timeout too long for a timer (Infinity, 30 days) does not end the call at once', async () => {
    assert.equal(text(await scanned(file('a.txt', 'x'), { timeoutMs: Number.POSITIVE_INFINITY })), 'x')
    assert.equal(text(await scanned(file('b.txt', 'y'), { timeoutMs: 30 * 24 * 3600 * 1000 })), 'y')
  })

  test('a request without a deadline is never ended "by the deadline", so a stalled attempt is retried', () => {
    assert.equal(requestTimer(20_000, undefined).byDeadline, false)
    assert.equal(requestTimer(20_000, Date.now() + 60_000).byDeadline, false)
    assert.equal(requestTimer(20_000, Date.now() + 5_000).byDeadline, true)
  })

  test('the timeout is reported without waiting for the cancel, which still arrives', async () => {
    api.scripts.default = { polls: 1000 }
    api.cancelDelayMs = 400
    const started = Date.now()
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 220 }), ScanTimeoutError)
    assert.ok(Date.now() - started < 220 + 150, `took ${Date.now() - started} ms`)
    await api.arrived('POST /scans/msr_1/cancel')
  })

  test('an error answer whose body stalls rejects at the deadline as a timeout naming the scan, and cancels it', async () => {
    api.garble = { match: 'GET /scans/msr_1', mode: 'stall', status: 400 }
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 800 }), (error: unknown) => error instanceof ScanTimeoutError && error.scanId === 'msr_1')
    await api.arrived('POST /scans/msr_1/cancel')
  })

  test('an error answer that is not JSON is invalid_response; a proper envelope keeps its code and message', async () => {
    api.garble = { match: 'GET /scans/msr_1', mode: 'invalid', status: 400 }
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError)
      assert.deepEqual([error.code, error.status, error.scanId], ['invalid_response', 400, 'msr_1'])
      return true
    })
    api.garble = null
    api.fail = { status: 422, code: 'invalid_request' }
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError)
      assert.deepEqual([error.code, error.status], ['invalid_request', 422])
      assert.match(error.message, /invalid_request/)
      return true
    })
  })

  test('an unreachable API rejects as unreachable', async () => {
    api.down = true
    await assert.rejects(scanned(file('a.txt', 'x')), UnreachableApiError)
  })

  test('401, 403 and 429 reject with the fix in the message', async () => {
    api.unauthorized = true
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => error instanceof UnauthorizedError && /AGNTZ_API_TOKEN/.test(error.message))
    api.unauthorized = false
    api.fail = { status: 403, code: 'insufficient_scope' }
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => error instanceof ForbiddenError && /scans:read and scans:write/.test(error.message))
    api.fail = { status: 429, code: 'rate_limited' }
    // The deadline cannot cover a retry, so the 429 itself is the answer.
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 400 }), (error: unknown) => error instanceof RateLimitedError && /per-minute/.test(error.message))
  })

  test('a file over 25 MiB is refused before anything is sent', async () => {
    await assert.rejects(scanned(new Uint8Array(25 * 1024 * 1024 + 1), { filename: 'big.txt' }), TooLargeError)
    await assert.rejects(scanned(file('big.pdf', new Uint8Array(25 * 1024 * 1024 + 1))), TooLargeError)
    assert.deepEqual(api.calls, [])
  })

  test('an unsupported type is refused before anything is uploaded', async () => {
    await assert.rejects(scanned(file('tool.exe', new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03]))), UnsupportedTypeError)
    await assert.rejects(scanned(file('a.docx', 'x'), { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), UnsupportedTypeError)
    await assert.rejects(scanned(new Uint8Array([0, 1, 2, 3]), { filename: 'blob' }), UnsupportedTypeError)
    await assert.rejects(scanned(new Uint8Array([0, 1, 2, 3])), UnsupportedTypeError)
    // Names inherited by every object are not types the API accepts.
    await assert.rejects(scanned(new TextEncoder().encode('x'), { contentType: 'constructor' }), UnsupportedTypeError)
    assert.deepEqual(api.calls, [])
  })

  test('source code and other files a coding agent would skip are scanned too', async () => {
    assert.equal(text(await scanned(file('app.py', 'print("hi")'))), 'print("hi")')
    assert.deepEqual(api.presigned.map((p) => p.content_type), ['text/plain'])
  })

  test('bytes are scanned under the given name, or typed by their first bytes', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])
    assert.deepEqual(await scanned(png, { filename: 'pasted' }), png)
    const svg = new TextEncoder().encode('<?xml version="1.0"?>\n<!-- x -->\n<svg xmlns="http://www.w3.org/2000/svg"/>')
    await scanned(svg, { filename: 'drawing' })
    await scanned(new TextEncoder().encode('hello'), { contentType: 'text/markdown; charset=utf-8' })
    const pdf = new TextEncoder().encode('%PDF-1.7')
    await scanned(pdf)
    assert.deepEqual(
      api.presigned.map((p) => [p.filename, p.content_type, p.sha256]),
      [
        ['pasted', 'image/png', sha256(Buffer.from(png))],
        ['drawing', 'image/svg+xml', sha256(Buffer.from(svg))],
        ['upload', 'text/markdown', sha256('hello')],
        ['upload', 'application/pdf', sha256(Buffer.from(pdf))],
      ],
    )
  })

  test('the release a cleaned copy comes with says what was removed', async () => {
    api.scripts.default = { outcome: 'allow', recommended: 'sanitized', sanitized: 'PNG' }
    const released = await scanFile(file('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'))
    assert.deepEqual([released.release.policy, released.release.removed, released.contentType], ['clean_or_unsupported', ['hidden text'], 'image/png'])
  })

  test('the token comes from options.token, else AGNTZ_API_TOKEN, and none is refused naming it', async () => {
    process.env.AGNTZ_API_TOKEN = 'agntz_sk_wrong'
    assert.equal(text(await scanned(file('a.txt', 'x'), { token: 'agntz_sk_test' })), 'x')
    await assert.rejects(scanned(file('a.txt', 'x')), UnauthorizedError)
    delete process.env.AGNTZ_API_TOKEN
    await assert.rejects(scanned(file('a.txt', 'x')), (error: unknown) => error instanceof MissingTokenError && /AGNTZ_API_TOKEN/.test(error.message))
  })

  test('options.apiUrl takes precedence over AGNTZ_API_URL', async () => {
    process.env.AGNTZ_API_URL = 'http://127.0.0.1:9/api/public/v1'
    assert.equal(text(await scanned(file('a.txt', 'x'), { apiUrl: api.url })), 'x')
  })
})

describe('agntz-scan scan with AGNTZ_API_TOKEN', () => {
  function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const child = spawn(process.execPath, ['plugin/dist/agntz-scan.mjs', 'scan', ...args], { env: process.env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })))
  }

  test('an allowed file exits 0, prints the verdict and writes the released copy to --out', async () => {
    api.scripts.default = { outcome: 'allow', recommended: 'sanitized', sanitized: 'CLEAN COPY' }
    const out = join(dir, 'out.pdf')
    const { code, stdout } = await run([file('in.pdf', '%PDF-1.7'), '--out', out])
    assert.equal(code, 0)
    assert.equal(JSON.parse(stdout).decision.outcome, 'allow')
    assert.equal(readFileSync(out, 'utf8'), 'CLEAN COPY')
  })

  test('a blocked file exits 1, prints the verdict and writes nothing', async () => {
    api.scripts.default = { outcome: 'block', reasons: ['finding:x'] }
    const out = join(dir, 'out.pdf')
    const { code, stdout } = await run(['--out', out, file('in.pdf', '%PDF-1.7')])
    assert.equal(code, 1)
    assert.deepEqual(JSON.parse(stdout).decision.reasons, ['finding:x'])
    assert.equal(existsSync(out), false)
  })

  /** The CLI's own sign-in instead of AGNTZ_API_TOKEN. */
  function signIn(): void {
    delete process.env.AGNTZ_API_TOKEN
    mkdirSync(join(home, 'config'), { recursive: true })
    writeFileSync(
      join(home, 'config', 'credentials.json'),
      JSON.stringify({ [new URL(api.url).host]: { token: 'agntz_sk_test', token_id: 't', token_name: 'n', account_email: 'e', expires_at: null } }),
    )
  }

  test('without it, the stored sign-in scans and --out gets the released file from the API', async () => {
    signIn()
    const out = join(dir, 'out.pdf')
    const { code, stdout } = await run([file('in.pdf', '%PDF-1.7'), '--out', out])
    assert.equal(code, 0)
    assert.equal(JSON.parse(stdout).decision.outcome, 'allow')
    assert.equal(readFileSync(out, 'utf8'), '%PDF-1.7')
    assert.equal(api.count('GET /scans/msr_1/download'), 1)
  })

  test('signed in, a second run of a cached file still writes what /download serves, not the cached copy', async () => {
    signIn()
    api.scripts.default = { outcome: 'allow', recommended: 'sanitized', sanitized: 'FIRST COPY' }
    const input = file('in.pdf', '%PDF-1.7')
    const out = join(dir, 'out.pdf')
    assert.equal((await run([input, '--out', out])).code, 0)
    assert.equal(readFileSync(out, 'utf8'), 'FIRST COPY')
    api.rescript('msr_1', { outcome: 'allow', recommended: 'sanitized', sanitized: 'SERVED NOW' })
    const second = await run([input, '--out', out])
    assert.equal(second.code, 0)
    assert.equal(JSON.parse(second.stdout).cached, true)
    assert.equal(readFileSync(out, 'utf8'), 'SERVED NOW')
    assert.equal(api.count('GET /scans/msr_1/download'), 2)
    assert.equal(api.count('POST /scans/presign'), 1)
  })

  test('signed in, a cached copy deleted since is put back from the downloaded bytes, without a rescan', async () => {
    signIn()
    api.scripts.default = { outcome: 'allow', recommended: 'sanitized', sanitized: 'CLEAN COPY' }
    const input = file('in.pdf', '%PDF-1.7')
    const out = join(dir, 'out.pdf')
    assert.equal((await run([input, '--out', out])).code, 0)
    const copies = (readdirSync(join(home, 'cache'), { recursive: true }) as string[]).filter((path) => path.endsWith(join('released', 'msr_1')))
    assert.equal(copies.length, 1)
    rmSync(join(home, 'cache', copies[0] ?? ''), { recursive: true })
    const second = await run([input, '--out', out])
    assert.equal(second.code, 0)
    assert.equal(readFileSync(out, 'utf8'), 'CLEAN COPY')
    assert.equal(readFileSync(JSON.parse(second.stdout).sanitizedPath, 'utf8'), 'CLEAN COPY')
    // One /download and one storage GET per run; the second run neither rescans nor fetches twice.
    assert.equal(api.count('GET /scans/msr_1/download'), 2)
    assert.equal(api.count('GET /files/msr_1'), 2)
    assert.equal(api.count('POST /scans/presign'), 1)
  })

  test('signed in, a cached decision whose release has expired is scanned anew and written', async () => {
    signIn()
    const input = file('in.pdf', '%PDF-1.7')
    const out = join(dir, 'out.pdf')
    assert.equal((await run([input, '--out', out])).code, 0)
    api.rescript('msr_1', { outcome: 'allow', downloadExpired: true })
    rmSync(out)
    const { code, stdout } = await run([input, '--out', out])
    assert.equal(code, 0)
    assert.equal(JSON.parse(stdout).scanId, 'msr_2')
    assert.equal(readFileSync(out, 'utf8'), '%PDF-1.7')
    assert.equal(api.count('POST /scans/presign'), 2)
  })

  test('signed in, an allow that released nothing exits 1 and writes nothing', async () => {
    signIn()
    api.scripts.default = { outcome: 'allow', recommended: 'none', released: false }
    const out = join(dir, 'out.pdf')
    const { code, stdout } = await run([file('in.pdf', '%PDF-1.7'), '--out', out])
    assert.equal(code, 1)
    assert.equal(JSON.parse(stdout).decision.outcome, 'allow')
    assert.equal(existsSync(out), false)
  })

  test('an unsupported type exits non-zero without an upload', async () => {
    const { code, stderr } = await run([file('tool.exe', new Uint8Array([0x4d, 0x5a, 0]))])
    assert.equal(code, 2)
    assert.match(stderr, /tool\.exe/)
    assert.deepEqual(api.calls, [])
  })
})
