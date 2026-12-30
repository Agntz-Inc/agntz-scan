// Plans the next release (.github/workflows/release-pr.yml): the version after the released one,
// bumped by the `release:minor` or `release:major` label on the open release pull request (a
// patch otherwise), and the pull requests merged into main since the released commit, whatever
// their merge method.
//
//   node --experimental-strip-types scripts/release-plan.ts <released version> [label ...]
//
// Writes to $GITHUB_OUTPUT (stdout without it) `action`: `update` (with `next` and `title`, and the
// description in release-pr-body.md), `close` (nothing merged since the release) or `none` (main
// carries a prerelease: the next version is set by hand).
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const RELEASE_BRANCH = 'release/next'

export type Bump = 'patch' | 'minor' | 'major'
export type MergedPr = { number: number; title: string; mergedAt: string; headRefName: string }

const PLAIN = /^(\d+)\.(\d+)\.(\d+)$/

/** Whether `version` is a plain release the workflow can bump (not a prerelease). */
export const isPlain = (version: string): boolean => PLAIN.test(version)

/** The version after a plain `current` for a bump of `patch`, `minor` or `major`. */
export function nextVersion(current: string, bump: Bump): string {
  const match = PLAIN.exec(current)
  if (!match) throw new Error(`${current} is not a plain release version; bump it by hand`)
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number]
  if (bump === 'major') return `${major + 1}.0.0`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** The bump the release pull request's labels ask for: the largest one. */
export const bumpOf = (labels: string[]): Bump => (labels.includes('release:major') ? 'major' : labels.includes('release:minor') ? 'minor' : 'patch')

/**
 * The pull requests merged after the released commit (`since`, its commit time), newest first.
 * The release pull request itself is the released commit; any other from `release/next` is ours too.
 */
export function sinceRelease(prs: MergedPr[], since: string): MergedPr[] {
  const cut = Date.parse(since)
  return prs.filter((pr) => Date.parse(pr.mergedAt) > cut && pr.headRefName !== RELEASE_BRANCH).sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))
}

/** The ticket of the newest pull request that names one, for the release pull request's title. */
export function ticketOf(titles: string[]): string | null {
  for (const title of titles) {
    const ticket = /\[([A-Z][A-Z0-9]*-\d+)\]/.exec(title)?.[1]
    if (ticket) return ticket
  }
  return null
}

export const releaseTitle = (next: string, ticket: string | null): string => (ticket ? `🔧 [${ticket}] - Release ${next}` : `🔧 Release ${next}`)

export function releaseBody(next: string, prs: MergedPr[]): string {
  return [
    `Releases agntz-scan ${next}. The \`Release PR\` workflow keeps \`${RELEASE_BRANCH}\` current after each merge to \`main\`.`,
    '',
    '## Merged since the last release',
    ...prs.map((pr) => `- #${pr.number} ${pr.title}`),
    '',
    '## Merging it',
    `1. The workflow tags the merge commit \`v${next}\` and starts \`Release\`, which runs every check again, packs and stages ${next} on npm.`,
    '2. A maintainer approves the staged version on npmjs.com after checking the version, the dist-tag, the SHASUM printed by the "Pack" step, and that the publisher ref is a tag on a commit of `main`.',
    '',
    'A patch by default: add the label `release:minor` or `release:major` for a larger step, and the workflow redoes the branch.',
    '',
    `Version set in every place by \`node scripts/bump-version.mjs ${next}\`, bundle rebuilt. Do not push to \`${RELEASE_BRANCH}\`: the workflow replaces it.`,
    '',
  ].join('\n')
}

function main(): void {
  const [current, ...labels] = process.argv.slice(2)
  if (!current) throw new Error('usage: release-plan.ts <released version> [label ...]')
  const out = (line: string) => (process.env.GITHUB_OUTPUT ? appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`) : console.log(line))
  if (!isPlain(current)) {
    out('action=none')
    return
  }
  const since = execFileSync('git', ['log', '-1', '--format=%cI', `v${current}`], { encoding: 'utf8' }).trim()
  const merged = JSON.parse(
    execFileSync('gh', ['pr', 'list', '--base', 'main', '--state', 'merged', '--limit', '200', '--json', 'number,title,mergedAt,headRefName'], { encoding: 'utf8' }),
  ) as MergedPr[]
  const prs = sinceRelease(merged, since)
  if (!prs.length) {
    out('action=close')
    return
  }
  const next = nextVersion(current, bumpOf(labels))
  writeFileSync('release-pr-body.md', releaseBody(next, prs))
  out('action=update')
  out(`next=${next}`)
  out(`title=${releaseTitle(next, ticketOf(prs.map((pr) => pr.title)))}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
