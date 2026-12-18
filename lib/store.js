/**
 * What this plugin remembers between visits: which Gist holds the cloud copy,
 * which options were last used, and when the last upload or sync happened.
 *
 * One small file inside the profile's work directory — a hidden directory the
 * exporter never carries, so remembering never feeds back into a backup. Reads
 * are tolerant (a missing or damaged file is simply "nothing remembered yet")
 * and writes are atomic, so a crash mid-write cannot leave a half document that
 * would later be read as settings.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORK_DIR, profileRoot } from './backup.js'
import { atomicWriteFile } from './fs-safe.js'

const FILE = 'settings.json'
const GIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const OAUTH_TOKEN_RE = /^[A-Za-z0-9_.-]{16,512}$/

/** A recorded common ancestor (three-way sync base), or null when unusable. */
function normalizeBase(value, gistId) {
  if (gistId === null || value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.gistId !== gistId) return null
  if (value.files === null || typeof value.files !== 'object' || Array.isArray(value.files)) return null
  // Null prototype so a legitimate root file named `__proto__` is retained.
  const files = Object.create(null)
  for (const [path, hash] of Object.entries(value.files)) {
    if (
      typeof hash === 'string' && SHA256_RE.test(hash)
      && path !== '' && path.length <= 512 && !/[\u0000-\u001f]/.test(path)
    ) {
      files[path] = hash
    }
  }
  if (Object.keys(files).length === 0) return null
  return {
    gistId,
    capturedAt: typeof value.capturedAt === 'string' ? value.capturedAt : null,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    files,
  }
}

/**
 * Locally stored OAuth authorization. The access token never enters a backup
 * or an HTTP status payload; only this hidden settings file and the Host's
 * outbound Authorization header see it.
 */
function normalizeOAuth(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.accessToken !== 'string' || !OAUTH_TOKEN_RE.test(value.accessToken.trim())) return null
  const login = typeof value.login === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(value.login.trim())
    ? value.login.trim()
    : null
  const scopes = Array.isArray(value.scopes)
    ? value.scopes.filter(scope => typeof scope === 'string' && scope.length <= 100).slice(0, 32)
    : []
  return {
    accessToken: value.accessToken.trim(),
    tokenType: typeof value.tokenType === 'string' && value.tokenType !== '' ? value.tokenType : 'bearer',
    login,
    scopes,
    obtainedAt: typeof value.obtainedAt === 'string' ? value.obtainedAt : null,
  }
}

/** The shape a reader can rely on, whatever the file happens to hold. */
function normalize(value) {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const gistId = typeof source.gistId === 'string' && GIST_ID_RE.test(source.gistId.trim()) ? source.gistId.trim() : null
  return {
    gistId,
    includeMachine: source.includeMachine === true,
    lastUpload: objectOrNull(source.lastUpload),
    lastSync: objectOrNull(source.lastSync),
    base: normalizeBase(source.base, gistId),
    oauth: normalizeOAuth(source.oauth),
  }
}

/** A record this plugin wrote, or null. */
function objectOrNull(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

/** Path of the settings file inside this profile. */
export function settingsPath() {
  return join(profileRoot(), WORK_DIR, FILE)
}

/** Everything remembered here, defaulted. */
export function readSettings() {
  const path = settingsPath()
  if (!existsSync(path)) return normalize(null)
  try {
    return normalize(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    // A damaged file must not take the page down; it just means nothing is known.
    return normalize(null)
  }
}

/**
 * Merge a patch into the remembered settings and write them.
 * @param {object} patch - any of `gistId`, `includeMachine`, `lastUpload`, `lastSync`.
 * @returns {object} the settings as stored.
 */
export function writeSettings(patch) {
  const next = normalize({ ...readSettings(), ...patch })
  const path = settingsPath()
  atomicWriteFile(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return next
}
