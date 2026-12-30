import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bumpOf, mergedNumbers, nextVersion, ticketOf } from '../scripts/release-plan.ts'

describe('release plan', () => {
  test('the next version is a patch unless a label asks for a minor or major step', () => {
    assert.equal(nextVersion('0.2.4', bumpOf([])), '0.2.5')
    assert.equal(nextVersion('0.2.4', bumpOf(['infra', 'release:minor'])), '0.3.0')
    assert.equal(nextVersion('0.2.4', bumpOf(['release:minor', 'release:major'])), '1.0.0')
  })

  test('a prerelease is not bumped by the workflow', () => {
    assert.throws(() => nextVersion('0.3.0-rc.1', 'patch'), /bump it by hand/)
  })

  test('merged pull requests come from merge commits and squashes, never the release pull request itself', () => {
    const subjects = [
      'Merge pull request #15 from Agntz-Inc/fix/TAGN-301-doctor',
      'Merge pull request #14 from Agntz-Inc/release/next',
      '🐛 [TAGN-302] - Refuse an empty path (#13)',
      'Fix a typo directly on a branch',
    ]
    assert.deepEqual(mergedNumbers(subjects), [15, 13])
  })

  test("the release takes the newest merged pull request's ticket", () => {
    assert.equal(ticketOf(['Bump esbuild', '🐛 [TAGN-302] - Refuse an empty path', '✨ [TAGN-240] - Cursor']), 'TAGN-302')
    assert.equal(ticketOf(['Bump esbuild']), null)
  })
})
