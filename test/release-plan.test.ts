import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bumpOf, isPlain, type MergedPr, nextVersion, releaseTitle, sinceRelease, ticketOf } from '../scripts/release-plan.ts'

const pr = (number: number, mergedAt: string, headRefName = `fix/${number}`, title = `PR ${number}`): MergedPr => ({ number, title, mergedAt, headRefName })

describe('release plan', () => {
  test('the next version is a patch unless a label asks for a minor or major step', () => {
    assert.equal(nextVersion('0.2.4', bumpOf([])), '0.2.5')
    assert.equal(nextVersion('0.2.4', bumpOf(['infra', 'release:minor'])), '0.3.0')
    assert.equal(nextVersion('0.2.4', bumpOf(['release:minor', 'release:major'])), '1.0.0')
  })

  test('a prerelease on main is left for a person to bump', () => {
    assert.equal(isPlain('0.3.0-rc.1'), false)
    assert.throws(() => nextVersion('0.3.0-rc.1', 'patch'), /bump it by hand/)
  })

  test('pull requests merged after the released commit count, whatever their merge method; the release itself does not', () => {
    const released = '2026-12-30T22:06:54Z'
    const merged = [
      pr(14, released, 'release/next'),
      pr(13, '2026-12-30T21:53:50Z'),
      pr(16, '2026-12-31T09:00:00Z'),
      pr(17, '2026-12-31T10:00:00Z', 'release/next'),
      pr(15, '2026-12-31T08:00:00Z'),
    ]
    assert.deepEqual(
      sinceRelease(merged, '2026-12-31T00:06:54+02:00').map((p) => p.number),
      [16, 15],
    )
  })

  test("the release takes the newest merged pull request's ticket, and goes without one when none names it", () => {
    assert.equal(ticketOf(['Bump esbuild', '🐛 [TAGN-302] - Refuse an empty path', '✨ [TAGN-240] - Cursor']), 'TAGN-302')
    assert.equal(releaseTitle('0.2.5', ticketOf(['Bump esbuild'])), '🔧 Release 0.2.5')
    assert.equal(releaseTitle('0.2.5', 'TAGN-302'), '🔧 [TAGN-302] - Release 0.2.5')
  })
})
