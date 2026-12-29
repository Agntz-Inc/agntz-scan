import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { FakeApi } from './fake-api.ts'

let api: FakeApi

before(async () => {
  api = await new FakeApi().start()
})

after(() => api.close())

const npm = (args: string[], cwd: string) => execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

test('the packed tarball holds the library, its types and the plugin bundle, and installs and scans', async () => {
  // The library only: the committed plugin bundle is packed as it is.
  execFileSync(process.execPath, ['scripts/build.mjs', '--library'])
  const work = mkdtempSync(join(tmpdir(), 'agntz-pack-'))
  const [packed] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', work], process.cwd())) as [
    { filename: string; files: Array<{ path: string }> },
  ]
  assert.ok(packed)
  assert.deepEqual(packed.files.map((f) => f.path).sort(), [
    'LICENSE',
    'README.md',
    'dist/api.d.ts',
    'dist/index.d.ts',
    'dist/index.js',
    'package.json',
    'plugin/dist/agntz-scan.mjs',
  ])

  const project = join(work, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }))
  npm(['install', '--no-audit', '--no-fund', '--offline', join(work, packed.filename)], project)

  writeFileSync(
    join(project, 'consumer.ts'),
    "import { scanned, NotAllowedError, type ScanOptions } from 'agntz-scan'\n" +
      "const options: ScanOptions = { filename: 'note.txt' }\n" +
      'const data: Uint8Array = await scanned(new Uint8Array([104, 105]), options)\n' +
      'export const blocked = (error: unknown) => error instanceof NotAllowedError && error.outcome\n' +
      'export { data }\n',
  )
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2022', '--types', 'node', '--typeRoots', resolve('node_modules/@types'), 'consumer.ts'], {
    cwd: project,
  })

  writeFileSync(
    join(project, 'scan.mjs'),
    "import { scanned } from 'agntz-scan'\nprocess.stdout.write(Buffer.from(await scanned(new TextEncoder().encode('hi'), { filename: 'note.txt' })))\n",
  )
  const child = spawn(process.execPath, ['scan.mjs'], { cwd: project, env: { ...process.env, AGNTZ_API_URL: api.url, AGNTZ_API_TOKEN: 'agntz_sk_test' } })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
  const code = await new Promise((done) => child.on('close', done))
  assert.equal(code, 0, stderr)
  assert.equal(stdout, 'hi')
  assert.equal(api.count('POST /scans/presign'), 1)
})
