// Every place that carries the release version, read and written in one list: check-version.mjs
// checks they agree, bump-version.mjs sets them. The bundle carries src/config.ts's VERSION;
// `npm run build` brings it along and `npm run check:bundle` keeps it in step.
import { readFileSync, writeFileSync } from 'node:fs'

const CONFIG_VERSION = /^export const VERSION = '([^']+)'$/m

const json = (path) => JSON.parse(readFileSync(path, 'utf8'))

/**
 * Rewrites one `"version": "…"` in `path` in place, keeping the file's own layout, and fails when
 * `pattern` (two groups around the value) does not match exactly once.
 */
function replaceVersion(path, pattern, version) {
  const problem = layoutProblem(path, pattern)
  if (problem) throw new Error(problem)
  writeFileSync(path, readFileSync(path, 'utf8').replace(pattern, `$1${version}$2`))
}

/** Why bump-version could not set the version in `path` with `pattern`, or null. */
function layoutProblem(path, pattern) {
  const matches = readFileSync(path, 'utf8').match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`)) ?? []
  return matches.length === 1 ? null : `${path}: expected one version line bump-version can set, found ${matches.length} (keep the two-space layout)`
}

/** The top-level `"version"`: the only key indented by exactly two spaces in these files. */
const TOP_LEVEL = /^( {2}"version": ")[^"]*(")/m

/** A JSON file's top-level `version`. */
const jsonVersion = (path) => ({
  path,
  read: () => json(path).version,
  write: (version) => replaceVersion(path, TOP_LEVEL, version),
  problem: () => layoutProblem(path, TOP_LEVEL),
})

const LOCK_ROOT = /^( {4}"": \{\n(?: {6}.*\n)*? {6}"version": ")[^"]*(")/m

export const PLACES = [
  jsonVersion('package.json'),
  jsonVersion('package-lock.json'),
  {
    path: 'package-lock.json packages[""]',
    read: () => json('package-lock.json').packages?.['']?.version,
    // The root package's entry: `"": {` and its keys, six spaces in, up to its own version.
    write: (version) => replaceVersion('package-lock.json', LOCK_ROOT, version),
    problem: () => layoutProblem('package-lock.json', LOCK_ROOT),
  },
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
