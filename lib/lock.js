/**
 * Per-profile async serialization for operations that span network I/O.
 *
 * An upload/sync reads settings and the cloud copy, waits on GitHub, writes
 * files, and finally commits a new baseline. Without a queue, a settings save
 * or another upload arriving during that wait can interleave with those steps
 * and leave the old Gist id or a mismatched baseline behind. One FIFO tail per
 * resolved profile path keeps each such operation's read-decide-write sequence
 * contiguous; different profiles do not block each other.
 */
import { resolve } from 'node:path'

/** @type {Map<string, Promise<void>>} */
const tails = new Map()

/**
 * Run `task` exclusively for one profile, in arrival order.
 * @template T
 * @param {string} profileRoot
 * @param {() => Promise<T> | T} task
 * @returns {Promise<T>}
 */
export async function withProfileLock(profileRoot, task) {
  const key = resolve(profileRoot)
  const previous = tails.get(key) ?? Promise.resolve()
  let release
  const gate = new Promise(resolveGate => { release = resolveGate })
  const tail = previous.then(() => gate)
  tails.set(key, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }
}
