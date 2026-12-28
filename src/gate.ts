import { basename } from 'node:path'
import { ApiError, describe, UnreachableError } from './api.ts'
import { ensureSignInStarted, type Pending } from './auth.ts'
import { SUPPORT } from './config.ts'
import { load, remove } from './credentials.ts'
import { ScanFailed, scanFile, ScanTimeout, TooLarge } from './scan.ts'
import { scanType } from './scope.ts'

/** What an agent should do with one file, whatever the agent. */
export type Gate =
  | { kind: 'pass' }
  | { kind: 'sanitized'; path: string; note: string }
  | { kind: 'ask'; reason: string }
  | { kind: 'deny'; reason: string }
  | { kind: 'sign-in'; pending: Pending | null; reason: string }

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

async function signIn(client: string, why: string): Promise<Gate> {
  try {
    const pending = await ensureSignInStarted(client)
    return {
      kind: 'sign-in',
      pending,
      reason: `${why} Approve code ${pending.user_code} at ${pending.verification_uri_complete} (opened in the browser), then try again.`,
    }
  } catch (error) {
    return { kind: 'sign-in', pending: null, reason: `${why} Starting the sign-in failed: ${describe(error)}. Run: agntz-scan login` }
  }
}

/** Null when the file is not one we scan; otherwise what the agent should do with it. */
export async function gateFile(path: string, projectDir: string, client: string): Promise<Gate | null> {
  const contentType = scanType(path, projectDir)
  if (!contentType) return null
  const name = basename(path)
  const credential = load()
  if (!credential || (credential.expires_at && Date.parse(credential.expires_at) <= Date.now())) {
    return signIn(client, `agntz scans ${name} before Claude reads it, and this machine is not signed in to agntz.`)
  }
  try {
    const verdict = await scanFile(credential.token, path, contentType)
    const { outcome, reasons } = verdict.decision
    const why = reasons.length ? reasons.join(', ') : 'no reasons given'
    switch (outcome) {
      case 'allow':
        if (verdict.sanitizedPath) {
          const removed = verdict.release?.message ? ` ${verdict.release.message}` : ''
          return {
            kind: 'sanitized',
            path: verdict.sanitizedPath,
            note: `agntz scan ${verdict.scanId}: ${name} is read from its sanitized copy ${verdict.sanitizedPath}.${removed}`,
          }
        }
        return { kind: 'pass' }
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
  } catch (error) {
    if (error instanceof ApiError && UNAUTHORIZED[error.code]) {
      remove()
      return signIn(client, `agntz no longer accepts this machine's token (revoked, expired or its owner left the organization).`)
    }
    if (error instanceof ApiError) return failure(name, `${error.code}: ${error.message}`, undefined, error.requestId)
    if (error instanceof ScanFailed && error.code === 'not_funded') {
      return failure(name, "the organization's media-file allowance or balance does not cover another scan", error.scanId)
    }
    if (error instanceof ScanFailed) return failure(name, `the scan ${error.code === 'canceled' ? 'was canceled' : `failed: ${error.code}`}`, error.scanId)
    if (error instanceof ScanTimeout) return failure(name, 'the scan did not finish in time', error.scanId)
    if (error instanceof TooLarge) return failure(name, error.message)
    if (error instanceof UnreachableError) return failure(name, error.message)
    return failure(name, describe(error))
  }
}
