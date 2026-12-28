import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { dirname, extname, relative, isAbsolute, resolve } from 'node:path'

/** Always scanned: what an agent reads as a whole document or image, and archives. */
const MEDIA: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  // An archive declares no type: the engine opens it by its bytes.
  '.zip': 'application/octet-stream',
  '.tar': 'application/octet-stream',
  '.gz': 'application/octet-stream',
  '.tgz': 'application/octet-stream',
  '.bz2': 'application/octet-stream',
  '.xz': 'application/octet-stream',
}

/** Scanned only from outside the project, or untracked inside it: downloads, attachments, notes. */
const TEXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
}

export const MAX_BYTES = 25 * 1024 * 1024

function real(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function inside(path: string, root: string): boolean {
  const rel = relative(real(root), real(path))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function tracked(path: string): boolean {
  const result = spawnSync('git', ['-C', dirname(path), 'ls-files', '--error-unmatch', '--', path], {
    stdio: 'ignore',
    timeout: 5_000,
  })
  return result.status === 0
}

/**
 * The media type to scan `path` as, or null when the file is not ours to scan. Source code and
 * any type not listed are never uploaded; tracked project text is the user's own work.
 */
export function scanType(path: string, projectDir: string): string | null {
  let stats
  try {
    stats = statSync(path)
  } catch {
    return null
  }
  if (!stats.isFile()) return null
  const extension = extname(path).toLowerCase()
  const media = MEDIA[extension]
  if (media) return media
  const text = TEXT[extension]
  if (text && (!inside(path, projectDir) || !tracked(path))) return text
  return null
}
