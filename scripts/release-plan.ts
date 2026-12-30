// Plans the next release pull request (.github/workflows/release-pr.yml): the version after the
// released one, bumped by the `release:minor` or `release:major` label on the open release pull
// request (a patch otherwise), and the pull requests merged since the last release tag.
//
//   node --experimental-strip-types scripts/release-plan.ts <released version> [label ...]
//
// Writes `skip`, `next` and `title` to $GITHUB_OUTPUT (stdout without it) and the body to
// release-pr-body.md. `skip=true` when nothing was merged since the tag.
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const RELEASE_BRANCH = 'release/next'

export type Bump = 'patch' | 'minor' | 'major'
type MergedPr = { number: number; title: string }

/** The version after `current` for a bump of `patch`, `minor` or `major`. */
export function nextVersion(current: string, bump: Bump): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
  if (!match) throw new Error(`${current} is not a plain release version; bump it by hand`)
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number]
  if (bump === 'major') return `${major + 1}.0.0`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** The bump the release pull request's labels ask for: the largest one. */
export const bumpOf = (labels: string[]): Bump => (labels.includes('release:major') ? 'major' : labels.includes('release:minor') ? 'minor' : 'patch')

/** Pull request numbers in first-parent commit subjects, newest first: merge commits and squashes. */
export function mergedNumbers(subjects: string[]): number[] {
  const numbers: number[] = []
  for (const subject of subjects) {
    const merge = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/.exec(subject)
    if (merge) {
      if (merge[2] !== RELEASE_BRANCH) numbers.push(Number(merge[1]))
      continue
    }
    const squash = /\(#(\d+)\)$/.exec(subject)
    if (squash) numbers.push(Number(squash[1]))
  }
  return numbers
}

/** The ticket of the newest pull request that names one, for the release pull request's title. */
export function ticketOf(titles: string[]): string | null {
  for (const title of titles) {
    const ticket = /\[([A-Z][A-Z0-9]*-\d+)\]/.exec(title)?.[1]
    if (ticket) return ticket
  }
  return null
}

export function releaseBody(next: string, prs: MergedPr[]): string {
  return [
    `Releases agntz-scan ${next}. The \`Release PR\` workflow keeps \`${RELEASE_BRANCH}\` current after each merge to \`main\`.`,
    '',
    '## Merged since the last release',
    ...prs.map((pr) => `- #${pr.number} ${pr.title}`),
    '',
    '## Merging it',
    `1. The workflow tags the merge commit \`v${next}\` and starts \`Release\`, which checks, packs and stages ${next} on npm.`,
    '2. A maintainer approves the staged version on npmjs.com after checking the version, the dist-tag, the SHASUM printed by the "Pack" step and the publisher.',
    '',
    'A patch by default: add the label `release:minor` or `release:major` for a larger step, and the workflow updates this pull request.',
    '',
    `Version set in every place by \`node scripts/bump-version.mjs ${next}\`, bundle rebuilt. Do not push to \`${RELEASE_BRANCH}\`: the workflow replaces it.`,
    '',
  ].join('\n')
}

function main(): void {
  const [current, ...labels] = process.argv.slice(2)
  if (!current) throw new Error('usage: release-plan.ts <released version> [label ...]')
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const subjects = git('log', '--first-parent', '--format=%s', `v${current}..HEAD`).split('\n').filter(Boolean)
  const prs = mergedNumbers(subjects).map((number) => JSON.parse(execFileSync('gh', ['pr', 'view', String(number), '--json', 'number,title'], { encoding: 'utf8' })) as MergedPr)
  const out = (line: string) => (process.env.GITHUB_OUTPUT ? appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`) : console.log(line))
  if (!prs.length) {
    out('skip=true')
    return
  }
  const ticket = ticketOf(prs.map((pr) => pr.title))
  if (!ticket) throw new Error(`none of #${prs.map((pr) => pr.number).join(', #')} names a ticket; the release title needs one`)
  const next = nextVersion(current, bumpOf(labels))
  writeFileSync('release-pr-body.md', releaseBody(next, prs))
  out('skip=false')
  out(`next=${next}`)
  out(`title=🔧 [${ticket}] - Release ${next}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
