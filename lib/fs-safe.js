/**
 * Small filesystem helpers shared by the backup, settings, and snapshot code.
 *
 * Every replacement goes through a randomly named sibling opened with `wx` and
 * is then renamed over the destination. That makes a half-written file
 * impossible for a reader to observe and prevents a predictable temporary name
 * from being pre-created by another local process.
 */
import { randomBytes } from 'node:crypto'
import {
  closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** A short random token safe for a file name. */
export function randomToken(bytes = 6) {
  return randomBytes(bytes).toString('hex')
}

/**
 * Whether `target` is strictly inside `root` (not equal to it).
 * `path.relative` handles drive letters and separators on every platform.
 */
export function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Replace a file atomically, creating missing parent directories.
 *
 * @param {string} target - final path.
 * @param {string | Buffer} data - content.
 * @param {{ encoding?: BufferEncoding, mode?: number }} [options]
 */
export function atomicWriteFile(target, data, options = {}) {
  const directory = dirname(target)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(
    directory,
    `.${basename(target)}.${String(process.pid)}.${randomToken(8)}.tmp`,
  )
  let fd = null
  try {
    fd = openSync(temporary, 'wx', options.mode ?? 0o600)
    if (typeof data === 'string') writeFileSync(fd, data, options.encoding ?? 'utf8')
    else writeFileSync(fd, data)
    try {
      fsyncSync(fd)
    } catch {
      // Some network or virtual filesystems do not support fsync; rename still
      // keeps the replacement atomic on them.
    }
    closeSync(fd)
    fd = null
    renameSync(temporary, target)
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* best-effort cleanup */ }
    }
    try { unlinkSync(temporary) } catch { /* best-effort cleanup */ }
    throw error
  }
}
