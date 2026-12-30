import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bumpOf, firstUnused, isPlain, landedSince, nextVersion, releaseBody, releaseTitle, ticketOf, versionTransition } from '../scripts/release-plan.ts'

describe('release plan', () => {
  test('the next version is a patch unless a label asks for a minor or major step', () => {
    assert.equal(nextVersion('0.2.4', bumpOf([])), '0.2.5')
    assert.equal(nextVersion('0.2.4', bumpOf(['infra', 'release:minor'])), '0.3.0')
    assert.equal(nextVersion('0.2.4', bumpOf(['release:minor', 'release:major'])), '1.0.0')
  })

  test('after a version was rolled back on main, the plan skips versions already released', () => {
    const released = new Set(['0.2.4', '0.2.5'])
    assert.equal(firstUnused(nextVersion('0.2.3', 'patch'), (v) => released.has(v)), '0.2.6')
    assert.equal(firstUnused('0.3.0', (v) => released.has(v)), '0.3.0')
  })

  test('a prerelease on main is left for a person to bump', () => {
    assert.equal(isPlain('0.3.0-rc.1'), false)
    assert.throws(() => nextVersion('0.3.0-rc.1', 'patch'), /bump it by hand/)
  })

  test('the release commit is the one that changed the version value, not a later edit of the same line', () => {
    // newest first: a reformat of package.json and a feature on top of the 0.2.5 release merge
    assert.equal(versionTransition(['0.2.5', '0.2.5', '0.2.5', '0.2.4', '0.2.4']), 2)
    assert.equal(versionTransition(['0.2.5', '0.2.4']), 0)
    assert.equal(versionTransition(['0.1.0']), 0)
  })

  test('each merged pull request is listed once, newest first, and commits without one are counted', () => {
    const { prs, direct } = landedSince([
      { sha: 'c3', prs: [{ number: 17, title: 'rebase-merged, second commit' }] },
      { sha: 'c2', prs: [{ number: 17, title: 'rebase-merged, second commit' }] },
      { sha: 'c1', prs: [] },
      { sha: 'c0', prs: [{ number: 16, title: 'merge commit' }] },
    ])
    assert.deepEqual(
      prs.map((pr) => pr.number),
      [17, 16],
    )
    assert.equal(direct, 1)
    assert.match(releaseBody('0.2.5', prs, direct), /1 commit pushed to `main` without a pull request/)
  })

  test("the release takes the newest merged pull request's ticket, and goes without one when none names it", () => {
    assert.equal(ticketOf(['Bump esbuild', '🐛 [TAGN-302] - Refuse an empty path', '✨ [TAGN-240] - Cursor']), 'TAGN-302')
    assert.equal(releaseTitle('0.2.5', ticketOf(['Bump esbuild'])), '🔧 Release 0.2.5')
    assert.equal(releaseTitle('0.2.5', 'TAGN-302'), '🔧 [TAGN-302] - Release 0.2.5')
  })
})
