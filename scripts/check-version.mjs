// Fails unless every place that carries the release version agrees, and, given a tag (`v1.2.3`),
// unless they all equal it. CI runs it without a tag; the release workflow runs it with the tag.
import { PLACES, VERSION_PATTERN } from './versions.mjs'

const found = Object.fromEntries(PLACES.map((place) => [place.path, place.read()]))

const tag = process.argv[2]
if (tag !== undefined && !(tag.startsWith('v') && VERSION_PATTERN.test(tag.slice(1)))) {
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
