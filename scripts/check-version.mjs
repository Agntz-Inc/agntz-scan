// Fails unless every place that carries the release version agrees, and, given a tag (`v1.2.3`),
// unless they all equal it. CI runs it without a tag; the release workflow runs it with the pushed tag.
// The bundle carries src/config.ts's VERSION; `npm run check:bundle` keeps it in step.
import { readFileSync } from 'node:fs'

const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const lock = json('package-lock.json')
const found = {
  'package.json': json('package.json').version,
  'package-lock.json': lock.version,
  'package-lock.json packages[""]': lock.packages?.['']?.version,
  'plugin/.claude-plugin/plugin.json': json('plugin/.claude-plugin/plugin.json').version,
  'src/config.ts': readFileSync('src/config.ts', 'utf8').match(/^export const VERSION = '([^']+)'$/m)?.[1],
}

const tag = process.argv[2]
if (tag !== undefined && !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) {
  console.error(`${tag} is not a release tag: expected v<major>.<minor>.<patch>[-<prerelease>]`)
  process.exit(1)
}
const want = tag?.slice(1) ?? found['package.json']
const wrong = Object.entries(found).filter(([, version]) => version !== want)
if (wrong.length) {
  console.error(`Expected version ${want}${tag ? ` (tag ${tag})` : ' (package.json)'}; these differ:`)
  for (const [path, version] of wrong) console.error(`  ${path}: ${version ?? 'not found'}`)
  process.exit(1)
}
console.log(`version ${want}`)
