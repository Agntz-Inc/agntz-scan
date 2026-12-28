// Builds src/cli.ts into the one file the plugin and the npm package run.
// `--check` rebuilds in memory and fails when the committed bundle differs.
import { readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { build } from 'esbuild'

const OUT = 'plugin/dist/agntz-scan.mjs'
const result = await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: false,
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node\n// agntz-scan: built from src/ by scripts/build.mjs. Do not edit.' },
  write: false,
})
const text = result.outputFiles[0].text
if (process.argv.includes('--check')) {
  let committed = ''
  try { committed = readFileSync(OUT, 'utf8') } catch {}
  if (committed !== text) {
    console.error(`${OUT} is out of date: run npm run build and commit it.`)
    process.exit(1)
  }
} else {
  writeFileSync(OUT, text)
  chmodSync(OUT, 0o755)
}
