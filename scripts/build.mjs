// Builds the two outputs:
// - plugin/dist/agntz-scan.mjs from src/cli.ts: the one file the plugin and the npm `bin` run. It is
//   committed, since the plugin is installed from git and runs it as is.
// - dist/index.js and its declarations from src/index.ts: the library (`import { scanned } from
//   'agntz-scan'`). Only the npm package carries it, built by `prepack`, so it is not committed.
// `--check` fails when the committed bundle differs from a fresh build, and builds the library in
// memory so a library that no longer builds fails too. `--library` writes the library only.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, relative, sep } from 'node:path'
import { build } from 'esbuild'
import ts from 'typescript'

const BUNDLE = 'plugin/dist/agntz-scan.mjs'
const LIBRARY = 'dist/index.js'

const common = { bundle: true, platform: 'node', format: 'esm', target: 'node20', minify: false, legalComments: 'none', write: false }

async function bundle() {
  const result = await build({
    ...common,
    entryPoints: ['src/cli.ts'],
    banner: { js: '#!/usr/bin/env node\n// agntz-scan: built from src/ by scripts/build.mjs. Do not edit.' },
  })
  return result.outputFiles[0].text
}

/** The library and its declarations, as `{ path: text }`. */
async function library() {
  const result = await build({
    ...common,
    entryPoints: ['src/index.ts'],
    banner: { js: '// agntz-scan: built from src/ by scripts/build.mjs. Do not edit.' },
  })
  const files = { [LIBRARY]: result.outputFiles[0].text }
  const parsed = ts.getParsedCommandLineOfConfigFile('tsconfig.json', {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })
  const options = { ...parsed.options, noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: 'src', outDir: 'dist' }
  const emitted = {}
  const emit = ts.createProgram(['src/index.ts'], options).emit(undefined, (name, text) => {
    // Keyed with forward slashes on every platform, as the lookup below builds its paths.
    emitted[relative(process.cwd(), name).split(sep).join('/')] = text
  }, undefined, true)
  if (emit.diagnostics.length) throw new Error(ts.formatDiagnostics(emit.diagnostics, { getCanonicalFileName: (f) => f, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n' }))
  // Only the declarations the entry's types reach, with `./x.ts` imports pointed at `./x.js`
  // (which a consumer resolves to `./x.d.ts`).
  const pending = ['dist/index.d.ts']
  while (pending.length) {
    const path = pending.pop()
    if (files[path]) continue
    const text = emitted[path]
    if (text === undefined) throw new Error(`no declarations emitted for ${path}`)
    files[path] = text.replace(/(from\s+'\.\/[^']+)\.ts'/g, (_, start) => {
      pending.push(`dist/${start.replace(/^from\s+'\.\//, '')}.d.ts`)
      return `${start}.js'`
    })
  }
  return files
}

if (process.argv.includes('--check')) {
  let committed = ''
  try { committed = readFileSync(BUNDLE, 'utf8') } catch {}
  if (committed !== (await bundle())) {
    console.error(`${BUNDLE} is out of date: run npm run build and commit it.`)
    process.exit(1)
  }
  await library()
} else {
  if (!process.argv.includes('--library')) {
    writeFileSync(BUNDLE, await bundle())
    chmodSync(BUNDLE, 0o755)
  }
  const files = await library()
  // Nothing from an earlier build stays to be packed.
  rmSync('dist', { recursive: true, force: true })
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
}
