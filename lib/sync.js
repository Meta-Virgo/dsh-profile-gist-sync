/**
 * Three-way comparison for profile sync.
 *
 * The settings file records the per-file digests of the last cloud state both
 * sides agreed on (the base). Comparing local, base, and remote tells apart
 * "this machine changed" from "another machine changed" instead of guessing
 * from a two-way diff. That prevents a stale cloud copy from looking "ahead"
 * merely because the local copy was edited.
 */
import { createHash } from 'node:crypto'

/** Deterministic JSON representation (object keys sorted, array order kept). */
function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value !== null && typeof value === 'object') {
    const result = {}
    for (const key of Object.keys(value).sort()) result[key] = canonicalJson(value[key])
    return result
  }
  return value
}

/** SHA-256 of one portable backup file entry. */
export function fileDigest(file) {
  const hash = createHash('sha256')
  if (file !== null && typeof file === 'object' && Object.prototype.hasOwnProperty.call(file, 'json')) {
    hash.update('json\0')
    hash.update(JSON.stringify(canonicalJson(file.json)))
  } else {
    hash.update('text\0')
    hash.update(Array.isArray(file?.lines) ? file.lines.join('\n') : '', 'utf8')
  }
  return hash.digest('hex')
}

/** Own-property lookup: never consult Object.prototype for a file named `constructor`. */
function own(object, key) {
  return object !== null && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key)
    ? object[key]
    : undefined
}

/** Map every path in a backup document to its digest. */
export function digestBackup(backup) {
  // Null prototype: a root-level file literally named `__proto__` must be an
  // ordinary map key, not a prototype mutation that silently disappears.
  const files = Object.create(null)
  for (const file of Array.isArray(backup?.files) ? backup.files : []) {
    if (typeof file?.path !== 'string') continue
    files[file.path] = fileDigest(file)
  }
  return files
}

/** A new base record after an upload or a sync. */
export function baseFromBackup(backup, gistId, updatedAt = null) {
  return {
    gistId,
    capturedAt: new Date().toISOString(),
    updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
    files: digestBackup(backup),
  }
}

/**
 * Compare local and remote digest maps against the recorded base.
 *
 * States:
 * - `in-sync`: all three sides agree.
 * - `local-ahead`: only local changed since the base.
 * - `remote-ahead`: only remote changed since the base.
 * - `diverged`: both sides changed (disjoint files or the same file).
 * - `unbased`: no usable base for this Gist; only a two-way difference is known.
 *
 * @param {{ local: Record<string,string>, remote: Record<string,string>, base: null | { files: Record<string,string>, capturedAt?: string|null, updatedAt?: string|null } }} input
 */
export function compareSnapshots({ local, remote, base = null }) {
  const L = local ?? {}
  const R = remote ?? {}
  const hasBase = base !== null && typeof base === 'object'
    && base.files !== null && typeof base.files === 'object'
  if (!hasBase) {
    const localOnly = []
    const remoteOnly = []
    const different = []
    const same = []
    const keys = [...new Set([...Object.keys(L), ...Object.keys(R)])].sort()
    for (const path of keys) {
      const l = own(L, path)
      const r = own(R, path)
      if (l === undefined) remoteOnly.push(path)
      else if (r === undefined) localOnly.push(path)
      else if (l === r) same.push(path)
      else different.push(path)
    }
    return {
      state: localOnly.length === 0 && remoteOnly.length === 0 && different.length === 0 ? 'in-sync' : 'unbased',
      baseAvailable: false,
      counts: {
        localChanged: 0,
        remoteChanged: 0,
        conflicts: 0,
        localOnly: localOnly.length,
        remoteOnly: remoteOnly.length,
        different: different.length,
        converged: 0,
        same: same.length,
      },
      localChanged: [],
      remoteChanged: [],
      conflicts: [],
      localOnly,
      remoteOnly,
      different,
      converged: [],
      localModified: [],
      localDeleted: [],
      remoteModified: [],
      remoteDeleted: [],
      baseAt: null,
      remoteUpdatedAt: null,
    }
  }
  const B = base.files
  const localChanged = []
  const remoteChanged = []
  const conflicts = []
  const localOnly = []
  const remoteOnly = []
  const different = []
  const converged = []
  const localModified = []
  const localDeleted = []
  const remoteModified = []
  const remoteDeleted = []
  const keys = [...new Set([...Object.keys(L), ...Object.keys(R), ...Object.keys(B)])].sort()
  for (const path of keys) {
    const l = own(L, path)
    const r = own(R, path)
    const b = own(B, path)
    const localChangedHere = l !== b
    const remoteChangedHere = r !== b
    if (!localChangedHere && !remoteChangedHere) continue
    if (localChangedHere && remoteChangedHere) {
      if (l === r) {
        converged.push(path)
      } else {
        conflicts.push(path)
        if (l === undefined) localDeleted.push(path)
        else localModified.push(path)
        if (r === undefined) remoteDeleted.push(path)
        else remoteModified.push(path)
      }
      continue
    }
    if (localChangedHere) {
      localChanged.push(path)
      if (b === undefined && l !== undefined) localOnly.push(path)
      if (l === undefined) localDeleted.push(path)
      else localModified.push(path)
    } else {
      remoteChanged.push(path)
      if (b === undefined && r !== undefined) remoteOnly.push(path)
      if (r === undefined) remoteDeleted.push(path)
      else remoteModified.push(path)
    }
  }
  let state = 'in-sync'
  if (conflicts.length > 0 || (localChanged.length > 0 && remoteChanged.length > 0)) state = 'diverged'
  else if (localChanged.length > 0) state = 'local-ahead'
  else if (remoteChanged.length > 0) state = 'remote-ahead'
  return {
    state,
    baseAvailable: true,
    counts: {
      localChanged: localChanged.length,
      remoteChanged: remoteChanged.length,
      conflicts: conflicts.length,
      localOnly: localOnly.length,
      remoteOnly: remoteOnly.length,
      different: conflicts.length,
      converged: converged.length,
      same: keys.length - localChanged.length - remoteChanged.length - conflicts.length - converged.length,
    },
    localChanged,
    remoteChanged,
    conflicts,
    localOnly,
    remoteOnly,
    different,
    converged,
    localModified,
    localDeleted,
    remoteModified,
    remoteDeleted,
    baseAt: typeof base.capturedAt === 'string' ? base.capturedAt : null,
    remoteUpdatedAt: typeof base.updatedAt === 'string' ? base.updatedAt : null,
  }
}

/**
 * Decide which remote files a sync should consider.
 *
 * - `onlyPaths: null` means the whole remote backup (unbased, explicitly
 *   confirmed override).
 * - `onlyPaths: []` means no-op.
 * - `blocked` asks the caller to show a conflict/baseline refusal first.
 *
 * Remote deletions are deliberately not selected: restore is merge-style and
 * never deletes local files implicitly. The caller keeps their old baseline
 * entries via `preserveUnresolvedDeletions`, so they stay visibly unresolved
 * instead of being marked synced and later resurrected by an upload.
 */
export function selectSyncPaths(comparison, { confirm = false } = {}) {
  if (!comparison.baseAvailable) {
    if (comparison.state === 'in-sync') return { onlyPaths: [], blocked: null }
    if (!confirm) return { onlyPaths: [], blocked: { kind: 'no-base', paths: comparison.different } }
    return { onlyPaths: null, blocked: null }
  }
  if (comparison.conflicts.length > 0 && !confirm) {
    return { onlyPaths: [], blocked: { kind: 'conflicts', paths: comparison.conflicts } }
  }
  const remoteDeleted = Array.isArray(comparison.remoteDeleted) ? comparison.remoteDeleted : []
  const deleted = new Set(remoteDeleted)
  const paths = new Set([...(comparison.remoteModified ?? []), ...(comparison.remoteOnly ?? [])])
  if (confirm) {
    for (const path of comparison.conflicts) {
      if (!deleted.has(path)) paths.add(path)
    }
  }
  return { onlyPaths: [...paths].sort(), blocked: null, unresolvedDeletions: remoteDeleted }
}

/**
 * Keep the previous baseline for remote deletions that were not applied.
 * Without this the caller would advance the baseline past a deletion that
 * still exists locally, making the next comparison call it a local addition.
 * @param {object} base - the freshly built remote baseline (mutated in place).
 * @param {null | { files: Record<string, string> }} previousBase
 * @param {string[]} unresolvedDeletions
 */
export function preserveUnresolvedDeletions(base, previousBase, unresolvedDeletions) {
  if (previousBase === null || typeof previousBase !== 'object' || !Array.isArray(unresolvedDeletions)) return base
  for (const path of unresolvedDeletions) {
    const old = own(previousBase.files, path)
    if (typeof old === 'string' && !Object.prototype.hasOwnProperty.call(base.files, path)) {
      base.files[path] = old
    }
  }
  return base
}
