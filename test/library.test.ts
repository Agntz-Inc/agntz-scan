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
    assert.equal(api.count('POST /scans/msr_1/cancel'), 1)
  })

  test('a failed cancel does not replace the timeout', async () => {
    api.scripts.default = { polls: 1000 }
    api.cancelStatus = 500
    await assert.rejects(scanned(file('a.txt', 'x'), { timeoutMs: 1_000 }), ScanTimeoutError)
    assert.equal(api.count('POST /scans/msr_1/cancel'), 1)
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
    assert.equal(api.count('POST /scans/msr_1/cancel'), 1)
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

  test('a pipe is read without blocking, and one that stalls is given up at the deadline', async () => {
    const fifo = join(dir, 'pipe')
    execFileSync('mkfifo', [fifo])
    const writer = spawn('sh', ['-c', 'printf "piped text" > "$0"', fifo])
    const written = new Promise((done) => writer.on('close', done))
    assert.equal(text(await scanned(fifo, { filename: 'piped.txt' })), 'piped text')
    await written

    // A writer that opens the pipe, writes a little and then holds it open.
    const stalled = spawn('sh', ['-c', 'exec 3>"$0"; printf x >&3; exec sleep 30', fifo])
    try {
      const started = Date.now()
      await assert.rejects(scanned(fifo, { filename: 'slow.txt', timeoutMs: 500 }), (error: unknown) => error instanceof ScanTimeoutError && error.scanId === undefined)
      assert.ok(Date.now() - started < 2_000)
      assert.equal(api.count('POST /scans/presign'), 1)
    } finally {
      stalled.kill()
    }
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
