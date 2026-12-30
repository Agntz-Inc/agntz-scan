// Sets the release version in every place that carries it: `node scripts/bump-version.mjs 1.2.3`.
// Run `npm run build` afterwards so the bundle carries it too.
import { PLACES, VERSION_PATTERN } from './versions.mjs'

const version = process.argv[2]
if (!version || !VERSION_PATTERN.test(version)) {
  console.error('usage: node scripts/bump-version.mjs <major>.<minor>.<patch>[-<prerelease>]')
  process.exit(1)
}
for (const place of PLACES) place.write(version)
console.log(`version ${version}`)
