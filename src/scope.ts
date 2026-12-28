import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Always scanned: what an agent reads as a whole document or image, and archives. */
const MEDIA: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  // An archive declares no type: the engine opens it by its bytes, and one it cannot open
  // (7-Zip, RAR) comes back indeterminate, which asks the user.
  '.zip': 'application/octet-stream',
  '.tar': 'application/octet-stream',
  '.gz': 'application/octet-stream',
  '.tgz': 'application/octet-stream',
  '.bz2': 'application/octet-stream',
  '.tbz2': 'application/octet-stream',
  '.xz': 'application/octet-stream',
  '.txz': 'application/octet-stream',
  '.7z': 'application/octet-stream',
  '.rar': 'application/octet-stream',
}

/** Scanned only from outside the project, or untracked inside it: downloads, attachments, notes. */
const TEXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
}

/** Every type the scanner accepts, for files whose name says nothing (pasted attachments). */
export const ACCEPTED: Record<string, true> = {
  'text/plain': true,
  'text/markdown': true,
  'application/octet-stream': true,
  'image/png': true,
  'image/jpeg': true,
  'image/gif': true,
  'image/webp': true,
  'image/svg+xml': true,
  'application/pdf': true,
}

export const IN_SCOPE_EXTENSION = new RegExp(`\\.(${[...Object.keys(MEDIA), ...Object.keys(TEXT)].map((e) => e.slice(1)).join('|')})$`, 'i')

export const MAX_BYTES = 25 * 1024 * 1024

/** What to do with a path: scan it as `type`, refuse it (`problem`), or leave it alone (null). */
export type Scope = { type: string; path: string } | { problem: string } | null

function inside(path: string, root: string): boolean {
  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch {
    realRoot = resolve(root)
  }
  const rel = relative(realRoot, path)
  return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel)
}

/** True, false, or null when git could not say (not installed, timed out, a broken index). */
function tracked(path: string): boolean | null {
  const result = spawnSync('git', ['-C', dirname(path), 'ls-files', '--error-unmatch', '--', path], {
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    timeout: 5_000,
    // English messages whatever the user's locale, and no GIT_DIR from the agent's environment.
    env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_DIR: undefined, GIT_WORK_TREE: undefined },
  })
  if (result.status === 0) return true
  if (result.status === 1) return false
  // Only ordinary discovery finding no repository means nothing tracks it; a repository git
  // cannot open (a broken index or .git) leaves the answer unknown.
  if (result.status === 128 && /not a git repository \(or any of the parent directories\)/.test(result.stderr ?? '')) return false
  return null
}

/** Whether `path` is the user's tracked project work (never uploaded); null when git cannot say. */
export function projectWork(path: string, projectDir: string): boolean | null {
  let target = path
  try {
    target = realpathSync(path)
  } catch {
    return false
  }
  return inside(target, projectDir) ? tracked(target) : false
}

function typeOf(path: string, projectDir: string): string | null | { problem: string } {
  const extension = extname(path).toLowerCase()
  const media = MEDIA[extension]
  if (media) return media
  const text = TEXT[extension]
  if (!text || !inside(path, projectDir)) return text ?? null
  const isTracked = tracked(path)
  if (isTracked === null) return { problem: `could not tell whether ${path} is tracked by git` }
  return isTracked ? null : text
}

/**
 * How to treat `path`. The decision is made on the file whose bytes would be read: a link is
 * followed, and a link whose name and target disagree about being scanned is refused rather than
 * guessed (a `.pdf` name on a `.py` target must neither skip the scan nor upload source code).
 */
export function scope(path: string, projectDir: string): Scope {
  let target: string
  let named: string
  try {
    target = realpathSync(path)
    if (!statSync(target).isFile()) return null
    // The name as given, with only its directories resolved: differs from the target only when
    // the file itself is a link.
    named = join(realpathSync(dirname(resolve(path))), basename(path))
  } catch {
    return null
  }
  const byTarget = typeOf(target, projectDir)
  if (byTarget !== null && typeof byTarget === 'object') return byTarget
  if (target !== named) {
    const byName = typeOf(named, projectDir)
    if (byName !== null && typeof byName === 'object') return byName
    if (byName !== byTarget) return { problem: `${path} is a link to ${target}, and the two names call for different handling` }
  }
  return byTarget ? { type: byTarget, path: target } : null
}
