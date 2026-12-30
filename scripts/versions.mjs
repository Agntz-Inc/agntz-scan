// Every place that carries the release version, read and written in one list: check-version.mjs
// checks they agree, bump-version.mjs sets them. The bundle carries src/config.ts's VERSION;
// `npm run build` brings it along and `npm run check:bundle` keeps it in step.
import { readFileSync, writeFileSync } from 'node:fs'

const CONFIG_VERSION = /^export const VERSION = '([^']+)'$/m

const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)

/** A JSON file's top-level `version`. */
const jsonVersion = (path) => ({
  path,
  read: () => json(path).version,
  write: (version) => writeJson(path, { ...json(path), version }),
})

export const PLACES = [
  jsonVersion('package.json'),
  {
    path: 'package-lock.json',
    read: () => json('package-lock.json').version,
    write: (version) => {
      const lock = json('package-lock.json')
      lock.version = version
      if (lock.packages?.['']) lock.packages[''].version = version
      writeJson('package-lock.json', lock)
    },
  },
  { path: 'package-lock.json packages[""]', read: () => json('package-lock.json').packages?.['']?.version, write: () => {} },
  jsonVersion('plugin/.claude-plugin/plugin.json'),
  jsonVersion('plugin/plugin.json'),
  jsonVersion('plugin/.cursor-plugin/plugin.json'),
  {
    path: 'src/config.ts',
    read: () => readFileSync('src/config.ts', 'utf8').match(CONFIG_VERSION)?.[1],
    write: (version) => writeFileSync('src/config.ts', readFileSync('src/config.ts', 'utf8').replace(CONFIG_VERSION, `export const VERSION = '${version}'`)),
  },
]

// SemVer 2.0.0 without build metadata: no leading zeros, no empty prerelease identifiers.
const number = '(?:0|[1-9]\\d*)'
const identifier = `(?:${number}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
export const VERSION_PATTERN = new RegExp(`^${number}\\.${number}\\.${number}(?:-${identifier}(?:\\.${identifier})*)?$`)
