// Release planning for .github/workflows/release-pr.yml.
//
//   node --experimental-strip-types scripts/release-plan.ts plan <released version> [label ...]
//     The next release: a patch after the released version, or the step the `release:minor` or
//     `release:major` label on the open release pull request asks for, and what reached main's
//     first-parent line since the release tag. Writes to $GITHUB_OUTPUT (stdout without it)
//     `action`: `update` (with `next`, `title`, and the description in release-pr-body.md), `close`
//     (nothing since the release) or `none` (main carries a prerelease: a person sets the next one).
//
//   node --experimental-strip-types scripts/release-plan.ts version-commit
//     The commit on HEAD's first-parent line that set the version HEAD carries: the release merge.
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const RELEASE_BRANCH = 'release/next'

export type Bump = 'patch' | 'minor' | 'major'
export type Pr = { number: number; title: string }
/** A commit on main's first-parent line since the release, with the merged pull requests that brought it. */
export type Landed = { sha: string; prs: Pr[] }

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

const parts = (version: string): number[] => (PLAIN.exec(version)?.slice(1) ?? []).map(Number)

/** Compares two plain versions. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

/**
 * The version to bump from: main's, or the highest plain release when main was rolled back below
 * it. npm stages a stable version under `latest` only above every one published, so the next
 * release must be bumped from the top.
 */
export function bumpBase(current: string, released: string[]): string {
  return released.filter(isPlain).reduce((top, version) => (compareVersions(version, top) > 0 ? version : top), current)
}

/** A `v*` tag: the version it names, its commit, and that commit's package.json version. */
export type ReleaseTag = { version: string; onMainLine: boolean; packageVersion: string | null }

/**
 * The tags that are releases: on main's first-parent line, carrying the version they name. Any
 * other stops the plan by name, as the tag job does: bumping from a stray tag (on a branch's
 * commit, or naming another version) could jump the version.
 */
export function releasedVersions(tags: ReleaseTag[]): string[] {
  const bad = tags.filter((tag) => !tag.onMainLine || tag.packageVersion !== tag.version)
  if (bad.length) throw new Error(`these tags are not releases of main and need an administrator: ${bad.map((tag) => `v${tag.version}`).join(', ')}`)
  return tags.map((tag) => tag.version)
}

/**
 * Given the version at each commit of a first-parent line, newest first, the index of the commit
 * that set the newest one: the oldest of the run of commits carrying it. A whitespace-only or
 * unrelated edit to package.json is not a change of version.
 */
export function versionTransition(versions: (string | null)[]): number {
  let index = 0
  while (index + 1 < versions.length && versions[index + 1] === versions[0]) index++
  return index
}

/** The merged pull requests among commits since the release, newest first and once each, and how many commits came without one. */
export function landedSince(commits: Landed[]): { prs: Pr[]; direct: number } {
  const seen = new Map<number, Pr>()
  let direct = 0
  for (const commit of commits) {
    if (!commit.prs.length) direct++
    for (const pr of commit.prs) if (!seen.has(pr.number)) seen.set(pr.number, pr)
  }
  return { prs: [...seen.values()], direct }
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

export function releaseBody(next: string, prs: Pr[], direct: number): string {
  return [
    `Releases agntz-scan ${next}. The \`Release PR\` workflow keeps \`${RELEASE_BRANCH}\` current after each merge to \`main\`.`,
    '',
    '## Since the last release',
    ...prs.map((pr) => `- #${pr.number} ${pr.title}`),
    ...(direct ? [`- ${direct} commit${direct === 1 ? '' : 's'} pushed to \`main\` without a pull request`] : []),
    '',
    '## Merging it',
    `1. The workflow tags the merge commit \`v${next}\` and starts \`Release\`, which runs every check again, packs and stages ${next} on npm.`,
    '2. A maintainer approves the staged version on npmjs.com after checking the version, the dist-tag, the SHASUM printed by the "Pack" step, and that the `Release` run is on a tag of a commit on `main`.',
    '',
    'A patch by default: add the label `release:minor` or `release:major` for a larger step, and the workflow redoes the branch.',
    '',
    `Version set in every place by \`node scripts/bump-version.mjs ${next}\`, bundle rebuilt. Do not push to \`${RELEASE_BRANCH}\`: the workflow replaces it.`,
    '',
  ].join('\n')
}

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' }).trim()

function versionAt(sha: string): string | null {
  try {
    return (JSON.parse(run('git', ['show', `${sha}:package.json`])) as { version?: string }).version ?? null
  } catch {
    return null
  }
}

function versionCommit(): string {
  const line = run('git', ['rev-list', '--first-parent', 'HEAD']).split('\n')
  const versions: (string | null)[] = []
  // Read versions only as far as the run of the newest one goes.
  for (const sha of line) {
    const version = versionAt(sha)
    versions.push(version)
    if (version !== versions[0]) break
  }
  return line[versionTransition(versions)] as string
}

function plan(current: string, labels: string[]): void {
  const out = (line: string) => (process.env.GITHUB_OUTPUT ? appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`) : console.log(line))
  if (!isPlain(current)) {
    out('action=none')
    return
  }
  const repo = process.env.GH_REPO
  if (!repo) throw new Error('GH_REPO must name the repository (owner/name)')
  const shas = run('git', ['rev-list', '--first-parent', `v${current}..HEAD`]).split('\n').filter(Boolean)
  if (!shas.length) {
    out('action=close')
    return
  }
  // GitHub's commit-to-pull-request association: any merge method, no date cut-off, no list cap.
  const commits: Landed[] = shas.map((sha) => ({
    sha,
    prs: JSON.parse(run('gh', ['api', `repos/${repo}/commits/${sha}/pulls`, '--jq', '[.[] | select(.merged_at != null and .base.ref == "main") | {number, title}]'])) as Pr[],
  }))
  const { prs, direct } = landedSince(commits)
  const mainLine = new Set(run('git', ['rev-list', '--first-parent', 'HEAD']).split('\n'))
  const tags: ReleaseTag[] = run('git', ['tag', '--list', 'v*'])
    .split('\n')
    .filter(Boolean)
    .map((tag) => {
      const sha = run('git', ['rev-parse', `${tag}^{commit}`])
      return { version: tag.slice(1), onMainLine: mainLine.has(sha), packageVersion: versionAt(sha) }
    })
  const next = nextVersion(bumpBase(current, releasedVersions(tags)), bumpOf(labels))
  writeFileSync('release-pr-body.md', releaseBody(next, prs, direct))
  out('action=update')
  out(`next=${next}`)
  out(`title=${releaseTitle(next, ticketOf(prs.map((pr) => pr.title)))}`)
}

function main(): void {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'version-commit') console.log(versionCommit())
  else if (mode === 'plan' && args[0]) plan(args[0], args.slice(1))
  else throw new Error('usage: release-plan.ts plan <released version> [label ...] | version-commit')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
