import { basename } from 'node:path'
import { ApiError, describe, UnreachableError } from './api.ts'
import { ensureSignInStarted, takeSignInError } from './auth.ts'
import { SUPPORT } from './config.ts'
import { load, remove } from './credentials.ts'
import { releasedCopy, ScanFailed, scanFile, ScanRequestFailed, ScanTimeout, TooLarge, type Verdict } from './scan.ts'
import { scope } from './scope.ts'

/** What an agent should do with one file, whatever the agent. */
export type Gate =
  | { kind: 'pass' }
  | { kind: 'sanitized'; path: string; note: string }
  | { kind: 'ask'; reason: string }
  | { kind: 'deny'; reason: string }
  | { kind: 'sign-in'; reason: string }

const UNAUTHORIZED: Record<string, true> = { unauthorized: true, token_reissue_required: true }

function failure(name: string, cause: string, scanId?: string, requestId?: string): Gate {
  const ids = [scanId && `scan ${scanId}`, requestId && `request ${requestId}`].filter(Boolean).join(', ')
  return {
    kind: 'deny',
    reason:
      `agntz could not scan ${name} (${cause}${ids ? `; ${ids}` : ''}), so it may not be read. ` +
      `Tell the user; support can help at ${SUPPORT}${ids ? ' with the ids above' : ''}.`,
  }
}

async function signIn(client: string, why: string, deadline: number): Promise<Gate> {
  const failed = takeSignInError()
  if (failed) return { kind: 'sign-in', reason: `${why} The last sign-in failed on this machine: ${failed}. Run: npx agntz-scan doctor` }
  try {
    const pending = await ensureSignInStarted(client, deadline)
    return {
      kind: 'sign-in',
      reason: `${why} Approve code ${pending.user_code} at ${pending.verification_uri_complete} (opened in the browser), then try again.`,
    }
  } catch (error) {
    return { kind: 'sign-in', reason: `${why} Starting the sign-in failed: ${describe(error)}. Run: npx agntz-scan login` }
  }
}

/** Maps a decision to an action. Only `allow` with a released file lets anything through (D-10). */
function decide(name: string, verdict: Verdict): Gate {
  const { outcome, reasons, recommended_artifact: recommended } = verdict.decision
  const why = reasons.length ? reasons.join(', ') : 'no reasons given'
  const artifact = verdict.release?.allowed ? verdict.release.artifact?.type : undefined
  switch (outcome) {
    case 'allow':
      if (recommended === 'sanitized' && artifact === 'sanitized' && verdict.sanitizedPath) {
        const removed = verdict.release?.message ? ` ${verdict.release.message}` : ''
        return {
          kind: 'sanitized',
          path: verdict.sanitizedPath,
          note: `agntz scan ${verdict.scanId}: ${name} is read from its sanitized copy ${verdict.sanitizedPath}.${removed}`,
        }
      }
      if (recommended === 'original' && artifact === 'original') return { kind: 'pass' }
      return failure(name, 'the scan allowed the file but released nothing', verdict.scanId)
    case 'review':
      return { kind: 'ask', reason: `agntz flagged ${name} for review (scan ${verdict.scanId}: ${why}). Allow the read only if you trust this file.` }
    case 'indeterminate':
      return { kind: 'ask', reason: `agntz could not fully check ${name} (scan ${verdict.scanId}: ${why}). Allow the read only if you trust this file.` }
    case 'block':
      return {
        kind: 'deny',
        reason: `Blocked by agntz (scan ${verdict.scanId}): ${name} carries ${why}. Do not read it another way; tell the user.`,
      }
  }
  return failure(name, `unknown decision ${String(outcome)}`, verdict.scanId)
}

/** Scans `path` as `contentType` and says what to do. Every error denies (D-2). */
export async function gate(path: string, contentType: string, client: string, deadline: number, name = basename(path), filename = basename(path)): Promise<Gate> {
  const credential = load()
  if (!credential || (credential.expires_at && Date.parse(credential.expires_at) <= Date.now())) {
    return signIn(client, `agntz scans ${name} before ${client} reads it, and this machine is not signed in to agntz.`, deadline)
  }
  try {
    return decide(name, await scanFile(credential, path, contentType, deadline, filename))
  } catch (error) {
    if (error instanceof ApiError && UNAUTHORIZED[error.code]) {
      remove()
      return signIn(client, `agntz no longer accepts this machine's token (revoked, expired or its owner left the organization).`, deadline)
    }
    if (error instanceof ApiError) return failure(name, `${error.code}: ${error.message}`, undefined, error.requestId)
    if (error instanceof ScanFailed && error.code === 'not_funded') {
      return failure(name, "the organization's media-file allowance or balance does not cover another scan", error.scanId)
    }
    if (error instanceof ScanFailed) return failure(name, `the scan ${error.code === 'canceled' ? 'was canceled' : `failed: ${error.code}`}`, error.scanId)
    if (error instanceof ScanTimeout) return failure(name, 'the scan did not finish in time', error.scanId)
    if (error instanceof ScanRequestFailed) {
      const cause = error.cause
      return failure(name, describe(cause), error.scanId, cause instanceof ApiError ? cause.requestId : undefined)
    }
    if (error instanceof TooLarge || error instanceof UnreachableError) return failure(name, error.message)
    return failure(name, describe(error))
  }
}

/**
 * Null when the file is not one we scan; otherwise what the agent should do with it. A sanitized
 * copy agntz released to this account passes as itself once the API confirms it still releases
 * it, so an agent sent to the copy can read it with any tool (Codex has only its shell).
 */
export async function gateFile(path: string, projectDir: string, client: string, deadline: number): Promise<Gate | null> {
  try {
    const copy = await releasedCopy(path, deadline)
    if (copy === 'released') return { kind: 'pass' }
    if (copy === 'withdrawn') return { kind: 'deny', reason: `agntz no longer releases ${basename(path)}, so it may not be read.` }
  } catch (error) {
    return { kind: 'deny', reason: `agntz could not confirm that ${basename(path)} is still released (${describe(error)}), so it may not be read.` }
  }
  const found = scope(path, projectDir)
  if (!found) return null
  if ('problem' in found) return { kind: 'deny', reason: `agntz did not scan ${basename(path)}: ${found.problem}, so it may not be read.` }
  // The bytes come from the link's target; the name the engine judges is the one the agent asked for.
  return gate(found.path, found.type, client, deadline, basename(path), basename(path))
}
