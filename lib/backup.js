/**
 * Profile configuration backups: reading a profile's text configuration into
 * one portable JSON document, validating such a document, and restoring it.
 *
 * Scope, and why:
 * - Only text configuration is carried. Installed packages (`node_modules`) and
 *   the lockfile are excluded: they are reproducible from `package.json`, and
 *   they are by far the largest thing in a profile.
 * - Binary and credential stores are excluded (a SQLite credential database is
 *   neither portable nor something to put in a Gist). The exclusion is listed
 *   in the export report, never silent.
 * - The document format is byte-compatible with `dsh-profile-backup` v0.2 as
 *   the DSH plugin market writes and validates it, so a backup produced here
 *   imports there and vice versa.
 *
 * Restore is merge-style and reversible:
 * - Files present in the backup are written; files the local profile has and
 *   the backup does not are left alone.
 * - `package.json` is merged (dependencies union, bundle list union) so a
 *   machine that already installed plugins keeps them.
 * - Every overwritten or created path is copied into
 *   `<profile>/.dsh-config-sync/undo/<stamp>/` first, so the import can be
 *   undone.
 */
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ConfigSyncError } from './errors.js'
import { atomicWriteFile, isInside, randomToken } from './fs-safe.js'

/** Identifies the document; shared with the plugin market's backup format. */
export const BACKUP_FORMAT = 'dsh-profile-backup'
/** Format revision this plugin writes and accepts. */
export const BACKUP_VERSION = 0.2
/** Upper bound for one whole-profile backup, matching the market's limit. */
export const MAX_BACKUP_BYTES = 2 * 1024 * 1024
/** GitHub's hard limit for a single Gist file. */
export const GIST_MAX_BYTES = 1024 * 1024
/** The file name a Gist import expects. */
export const BACKUP_FILENAME = 'dsh-profile-backup.json'
/** Marks objects returned by `validateBackup` so callers can skip revalidation. */
const VALIDATED_BACKUP = Symbol('dsh-profile-gist-sync.validatedBackup')

const MAX_FILES = 256
const MAX_FILE_BYTES = 512 * 1024
/** Directories that are dependencies or VCS state, never configuration. */
const SKIP_DIRS = new Set(['node_modules', '.git'])
/** Lock state: reproducible, large, and machine-specific by design. */
const SKIP_FILES = new Set(['pnpm-lock.yaml'])
/** This machine's usage counters, not configuration. */
const MACHINE_FILES = new Set(['data/usage.json'])
/** Paths holding credentials that must not travel. */
const CREDENTIAL_FILES = new Set(['data/auths/credentials.sqlite'])
const CREDENTIAL_RE = /(^|\/)(credentials\.sqlite3?|.*\.sqlite3?)$/i
/** Environment files routinely hold credentials; never carry them, even as text. */
const ENV_FILE_RE = /(^|\/)\.env(?:\.[^/]+)?$/i
/** Repair leftovers and manual copies: never configuration to sync back. */
const BACKUP_COPY_RE = /\.(?:bak|backup|orig|before-restore)(?:[-._]|$)/i
/** This plugin's own working directory (undo snapshots, exports). */
export const WORK_DIR = '.dsh-config-sync'

/**
 * High-confidence credential shapes. Findings carry a kind and a line number
 * only — never the matched value — so an error message can be shown or logged
 * without echoing the secret it is warning about.
 */
const SECRET_PATTERNS = [
  {
    kind: 'github-token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    kind: 'api-key',
    re: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,})\b/,
  },
  {
    kind: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    kind: 'npm-auth',
    re: /(?:^|\s)(?:\/\/[^=\s]+:)?_auth(?:Token)?\s*=\s*(?!\$\{)[^\s#]+/,
  },
  {
    kind: 'bearer-token',
    re: /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{16,}/,
  },
]

/** Values that look like placeholders rather than live credentials. */
const PLACEHOLDER_RE = /^(?:\$\{.*\}|%[^%]+%|\{\{.*\}\}|<[^>]+>|\$[A-Za-z_][A-Za-z0-9_]*|(?:process\.)?env\.[A-Za-z_][A-Za-z0-9_]*|process\.env\[.*\]|changeme|example|placeholder|your[-_].*|x{4,}|\*{3,}|null|undefined|true|false)$/i

/** One key/value pair in JSON, YAML, .properties, or a simple assignment. */
const CREDENTIAL_KV_RE = /(?:"([^"\r\n]{1,80})"|'([^'\r\n]{1,80})'|([A-Za-z_$][\w$.-]{0,80}))\s*[:=]\s*(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|([^\s,;#\]]{8,}))/g

/** Whether a key name is conventionally a secret-bearing setting. */
function isSecretKeyName(key) {
  const snake = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/^_+/, '')
  if (new Set([
    'password', 'passwd', 'pwd', 'secret', 'token', 'client_secret', 'secret_key',
    'api_key', 'apikey', 'private_key', 'access_token', 'refresh_token', 'auth_token',
    'id_token', 'authorization', 'credential', 'credentials', 'session_token',
    'bearer_token', 'signing_key',
  ]).has(snake)) return true
  return /(?:^|_)(?:password|passwd|secret|token|api_key|apikey|private_key|credential|credentials)$/.test(snake)
}

/** Whether a value is a placeholder, environment reference, or code expression. */
function isPlaceholderValue(value, quoted) {
  if (PLACEHOLDER_RE.test(value)) return true
  if (!quoted) {
    if (/^(?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*$/.test(value)) return true
    if (/^[A-Za-z_$][\w$]*\([^)]*\)$/.test(value)) return true
    if (/^[A-Za-z_$][\w$]*$/.test(value) && !/\d/.test(value)) return true
  }
  return false
}

/**
 * Scan text for credential material, returning kinds and line numbers only.
 * @param {string} text
 * @returns {Array<{ kind: string, line: number }>}
 */
export function scanTextForSecrets(text) {
  const found = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    for (const pattern of SECRET_PATTERNS) {
      const match = pattern.re.exec(line)
      if (match === null) continue
      found.push({ kind: pattern.kind, line: index + 1 })
    }
    for (const match of line.matchAll(CREDENTIAL_KV_RE)) {
      const key = match[1] ?? match[2] ?? match[3] ?? ''
      const value = match[4] ?? match[5] ?? match[6] ?? ''
      const quoted = match[4] !== undefined || match[5] !== undefined
      if (key === '' || value === '' || !isSecretKeyName(key) || isPlaceholderValue(value, quoted)) continue
      found.push({ kind: 'credential-assignment', line: index + 1 })
    }
  }
  return found
}

/**
 * Where this profile lives — the single fact the whole plugin needs.
 *
 * The DSH process does NOT necessarily carry `DSH_PROFILE_DIR`: the desktop
 * host is started as `... dsh-desktop-host/lib/index.js <checkout>
 * <profile dir> ...`, with no profile environment at all (`DSH_*` variables
 * seen by shell tools are injected per call, not inherited here). So the
 * profile is resolved from, in order:
 *
 *   1. what the running host itself reported (`rememberProfile`, set at apply
 *      time from the launcher's `profileContext`);
 *   2. `DSH_PROFILE_DIR`, then `DSH_HOME` + `DSH_PROFILE` (CLI installs);
 *   3. the `<profile dir>` positional argument the desktop host passes;
 *   4. the profile that has this plugin installed — the one running it;
 *   5. the only profile there is.
 *
 * Every source is checked against the filesystem, so a stale or wrong answer
 * cannot be returned silently, and the source that won is reported in
 * `/api/status` (`profileSource`) and by the tool's `status` action.
 */
let reportedProfile = null

/** Remember the profile the running host reported. Called once at apply. */
export function rememberProfile(value) {
  reportedProfile = value
  return value
}

/** The Harness home: `DSH_HOME` when set, else `~/.dsh`. */
export function dshHome() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return resolve(home.trim())
  return resolve(join(homedir(), '.dsh'))
}

/** Every profile directory on this machine, newest first. */
function profileDirectories() {
  const root = join(dshHome(), 'profiles')
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(entry => join(root, entry.name))
    .filter(directory => existsSync(join(directory, 'package.json')))
    .map(directory => {
      let at = 0
      try {
        at = statSync(join(directory, 'package.json')).mtimeMs
      } catch {
        at = 0
      }
      return { directory, at }
    })
    .sort((a, b) => b.at - a.at)
    .map(entry => entry.directory)
}

/**
 * A directory that looks like the profile this process was started for.
 *
 * Used for values the process was *not* told to trust — a launcher report can
 * be stale, and the host's argument list mixes the profile with the checkout
 * and runtime directories. An explicit environment value is not checked here:
 * it is an instruction, and a missing one gets the dedicated "the profile
 * directory does not exist" error instead of a silent fallback to some other
 * profile.
 */
function usableProfile(directory) {
  if (typeof directory !== 'string' || directory.trim() === '') return null
  const absolute = resolve(directory.trim())
  return existsSync(join(absolute, 'package.json')) ? absolute : null
}

/** An explicitly configured profile directory, taken as given. */
function configuredProfile(directory) {
  if (typeof directory !== 'string' || directory.trim() === '') return null
  return resolve(directory.trim())
}

/**
 * The full shape of a profile, for arguments that were not meant as one: a
 * manifest AND a patch layer. The desktop host's argument list mixes the
 * checkout, the profile, and runtime directories, and only the profile has
 * both files.
 */
function looksLikeProfile(directory) {
  return usableProfile(directory) !== null && existsSync(join(resolve(directory.trim()), 'cordis.patch.yml'))
}

/** The desktop host's own argument list carries the profile directory. */
function profileFromArgv() {
  for (const argument of process.argv.slice(1)) {
    if (typeof argument !== 'string') continue
    if (!looksLikeProfile(argument)) continue
    return resolve(argument.trim())
  }
  return null
}

/** The profile that has this package installed is the one running it. */
function profileHoldingThisPlugin() {
  // The legacy name is checked too: this package was published as
  // `dsh-config-sync` before 1.0.0, and an install of that name still runs
  // exactly this code from exactly this directory.
  const mine = ['node_modules/dsh-profile-gist-sync', 'node_modules/dsh-config-sync']
  const holders = profileDirectories().filter(directory => mine.some(name => existsSync(join(directory, name))))
  return holders.length === 0 ? null : holders[holders.length - 1]
}

/**
 * Walk the chain and name the source of the answer.
 *
 * Deliberately not cached: a caller may change these variables between calls
 * (the checks do exactly that, to run against a throwaway profile), and the
 * cost of an answer is a handful of `existsSync` calls.
 */
export function resolveProfile() {
  const attempts = []

  const reportedDir = usableProfile(reportedProfile?.dir)
  if (reportedDir !== null) {
    return { dir: reportedDir, name: profileNameOf(reportedProfile?.name, reportedDir), source: 'host' }
  }
  attempts.push('host')

  const explicit = configuredProfile(process.env.DSH_PROFILE_DIR)
  if (explicit !== null) {
    return { dir: explicit, name: profileNameOf(process.env.DSH_PROFILE, explicit), source: 'DSH_PROFILE_DIR' }
  }
  attempts.push('DSH_PROFILE_DIR')

  const home = process.env.DSH_HOME
  const name = process.env.DSH_PROFILE
  if (typeof home === 'string' && home.trim() !== '' && typeof name === 'string' && name.trim() !== '') {
    return { dir: resolve(home.trim(), 'profiles', name.trim()), name: name.trim(), source: 'DSH_HOME/DSH_PROFILE' }
  }
  attempts.push('DSH_HOME/DSH_PROFILE')

  const fromArgv = profileFromArgv()
  if (fromArgv !== null) {
    return { dir: fromArgv, name: profileNameOf(null, fromArgv), source: 'host arguments' }
  }
  attempts.push('host arguments')

  const holder = profileHoldingThisPlugin()
  if (holder !== null) {
    return { dir: holder, name: profileNameOf(null, holder), source: 'profile with this plugin installed' }
  }
  attempts.push('profile with this plugin installed')

  const profiles = profileDirectories()
  if (profiles.length === 1) {
    return { dir: profiles[0], name: profileNameOf(null, profiles[0]), source: 'the only profile present' }
  }
  attempts.push('the only profile present')

  throw new ConfigSyncError(
    `no profile directory found under ${join(dshHome(), 'profiles')} (tried: ${attempts.join(', ')})`,
    'no-profile',
  )
}

/** The profile directory this process works on. */
export function profileRoot() {
  return resolveProfile().dir
}

/** Which source answered, for the status payload and the tool. */
export function profileSource() {
  try {
    return resolveProfile().source
  } catch {
    return 'unresolved'
  }
}

/** A profile's name, preferring what the caller reported. */
function profileNameOf(reported, directory) {
  if (typeof reported === 'string' && reported.trim() !== '') return reported.trim()
  const env = process.env.DSH_PROFILE
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  const parts = resolve(directory).split(/[\\/]/).filter(part => part !== '')
  return parts[parts.length - 1] ?? 'default'
}

/** The profile's name, for the document and the UI. */
export function profileName() {
  try {
    return resolveProfile().name
  } catch {
    return 'default'
  }
}

/** Whether a buffer is text this format can carry losslessly. */
function isText(buffer) {
  if (buffer.includes(0)) return false
  return !buffer.toString('utf8').includes('\uFFFD')
}

/** Excluded-entry codes the client localizes. */
const EXCLUSION_CODES = {
  dependency: 'dependency',
  'local-dependency': 'local-dependency',
  lockfile: 'lockfile',
  'hidden-dir': 'hidden-dir',
  'backup-copy': 'backup-copy',
  symlink: 'symlink',
  'machine-state': 'machine-state',
  credential: 'credential',
  secret: 'secret',
  binary: 'binary',
  'too-large': 'too-large',
  'tool-state': 'tool-state',
}

/**
 * Walk the profile and split its files into what a backup carries and what it
 * deliberately leaves out (with a reason for each omission).
 * @param {string} root - the profile directory.
 * @param {{ includeMachine?: boolean }} [options] - include local usage state.
 * @returns {{ included: Array<{ path: string, bytes: number }>, excluded: Array<{ path: string, code: string }> }}
 */
export function collectProfileFiles(root, options = {}) {
  const includeMachine = options.includeMachine === true
  const included = []
  const excluded = []
  /** @param {string} dir @param {string} prefix */
  const walk = (dir, prefix) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (prefix === '') throw new ConfigSyncError(`cannot read the profile directory: ${String(error)}`, 'other')
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isSymbolicLink()) {
        excluded.push({ path, code: EXCLUSION_CODES.symlink })
        continue
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          excluded.push({ path, code: EXCLUSION_CODES.dependency })
          continue
        }
        // Plugin caches and state live in hidden directories; walking them
        // would count megabytes of logs as configuration.
        if (entry.name.startsWith('.')) {
          excluded.push({ path, code: EXCLUSION_CODES['hidden-dir'] })
          continue
        }
        walk(join(dir, entry.name), path)
        continue
      }
      if (!entry.isFile()) continue
      if (SKIP_FILES.has(entry.name)) {
        excluded.push({ path, code: EXCLUSION_CODES.lockfile })
        continue
      }
      if (BACKUP_COPY_RE.test(entry.name)) {
        excluded.push({ path, code: EXCLUSION_CODES['backup-copy'] })
        continue
      }
      if (CREDENTIAL_FILES.has(path) || CREDENTIAL_RE.test(path) || ENV_FILE_RE.test(path)) {
        excluded.push({ path, code: EXCLUSION_CODES.credential })
        continue
      }
      if (MACHINE_FILES.has(path) && !includeMachine) {
        excluded.push({ path, code: EXCLUSION_CODES['machine-state'] })
        continue
      }
      const absolute = join(dir, entry.name)
      let buffer
      try {
        buffer = readFileSync(absolute)
      } catch {
        excluded.push({ path, code: EXCLUSION_CODES['tool-state'] })
        continue
      }
      if (buffer.byteLength > MAX_FILE_BYTES) {
        excluded.push({ path, code: EXCLUSION_CODES['too-large'] })
        continue
      }
      if (!isText(buffer)) {
        excluded.push({ path, code: EXCLUSION_CODES.binary })
        continue
      }
      included.push({ path, bytes: buffer.byteLength })
      if (included.length > MAX_FILES) {
        throw new ConfigSyncError(
          `this profile has more than ${MAX_FILES} configuration files, which does not fit one backup`,
          'too-large',
        )
      }
    }
  }
  walk(root, '')
  return { included, excluded }
}

/**
 * Spec forms that only resolve on the machine whose manifest recorded them.
 * `workspace:` names a workspace protocol rather than a path, but it is just as
 * meaningless outside the tree that declared the workspace.
 */
const MACHINE_LOCAL_PREFIXES = ['link:', 'file:', 'portal:', 'workspace:']
/** A bare path: `./x`, `../x`, `/x`, `C:\x`, `E:/x`, `\\host\share`. */
const BARE_PATH_RE = /^(?:\.{1,2}(?:[/\\]|$)|[/\\]|[A-Za-z]:(?:[/\\]|$))/

/** Whether a version spec is a path this machine resolved, not a package. */
function isAbsoluteSpecPath(value) {
  return /^[/\\]/.test(value) || /^[A-Za-z]:/.test(value)
}

/**
 * Whether a dependency spec can only mean something on the machine that wrote
 * it. Such a value is a statement about a filesystem — a link into a checkout, a
 * tarball on a disk, a workspace member — and a backup that carries it hands the
 * reader a path that does not exist where the backup lands.
 * @param {unknown} spec - the value from a manifest's `dependencies`.
 */
export function isMachineLocalSpec(spec) {
  if (typeof spec !== 'string') return false
  const trimmed = spec.trim()
  if (trimmed === '') return false
  const lower = trimmed.toLowerCase()
  if (MACHINE_LOCAL_PREFIXES.some(prefix => lower.startsWith(prefix))) return true
  return BARE_PATH_RE.test(trimmed)
}

/**
 * The directory a machine-local spec points at on this machine, when it names
 * one that exists. Used only to report which plugin a dropped dependency was —
 * never to decide whether to drop it, because the drop is about portability, not
 * about whether this particular machine happens to have the directory.
 * @param {string} root - the profile directory, for resolving relative specs.
 * @param {string} spec - the manifest value.
 * @returns {string | null}
 */
export function localSpecTarget(root, spec) {
  if (typeof spec !== 'string') return null
  const trimmed = spec.trim()
  const lower = trimmed.toLowerCase()
  const prefix = MACHINE_LOCAL_PREFIXES.find(candidate => lower.startsWith(candidate)) ?? null
  if (prefix === 'workspace:') return null
  const body = prefix === null ? trimmed : trimmed.slice(prefix.length)
  if (body === '') return null
  const absolute = isAbsoluteSpecPath(body) ? resolve(body) : resolve(root, body)
  return existsSync(join(absolute, 'package.json')) ? absolute : null
}

/** The package a directory declares, for naming what a dropped dependency was. */
function readPackageIdentity(directory) {
  try {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    return {
      name: typeof manifest?.name === 'string' && manifest.name !== '' ? manifest.name : null,
      version: typeof manifest?.version === 'string' && manifest.version !== '' ? manifest.version : null,
    }
  } catch {
    return null
  }
}

/**
 * A copy of a manifest whose `dependencies` no longer name this machine.
 *
 * Key order is preserved exactly, and an untouched manifest is returned as the
 * same object: `planRestore` decides whether a restore changes anything by
 * comparing the merged manifest with the bytes on disk, so a needless rewrite
 * would turn "nothing to do" into "merge".
 * @param {Record<string, unknown>} manifest - the profile's parsed package.json.
 * @param {string} root - the profile directory.
 * @returns {{ json: Record<string, unknown>, dropped: Array<object> }}
 */
function stripMachineLocalDependencies(manifest, root) {
  const fields = ['dependencies', 'optionalDependencies', 'devDependencies']
  const cleaned = {}
  const dropped = []
  for (const field of fields) {
    const dependencies = manifest[field]
    if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue
    const kept = Object.create(null)
    let changed = false
    for (const [name, spec] of Object.entries(dependencies)) {
      if (!isMachineLocalSpec(spec)) {
        kept[name] = spec
        continue
      }
      changed = true
      const target = localSpecTarget(root, spec)
      const identity = target === null ? null : readPackageIdentity(target)
      dropped.push({
        name,
        spec,
        code: EXCLUSION_CODES['local-dependency'],
        field,
        package: identity?.name ?? null,
        version: identity?.version ?? null,
      })
    }
    if (changed) cleaned[field] = kept
  }
  if (dropped.length === 0) return { json: manifest, dropped }
  return { json: { ...manifest, ...cleaned }, dropped }
}

/**
 * Serialize the profile's configuration into one backup document.
 * @param {{ includeMachine?: boolean }} [options] - include local usage state.
 * @returns {object} the backup document.
 */
export function exportBackup(options = {}) {
  return exportBackupWithReport(options).backup
}

/**
 * Serialize the profile's configuration into one backup document, together with
 * what had to be left out to make that document portable.
 *
 * A dependency spec such as `link:E:/work/my-plugin` describes the machine that
 * wrote it. Copied into a backup it reaches another machine and — because a
 * restore unions dependency maps with the incoming side winning — overwrites a
 * perfectly good `^1.0.0` with a path that does not exist there, after which
 * every `pnpm install` in that profile fails. Such a spec is therefore dropped
 * from the exported manifest and named in the report.
 *
 * Nothing is put in its place: a synthesized `^1.0.0` cannot be verified to
 * exist on any registry, and an unresolvable dependency breaks the same install
 * a different way. Dropping plus reporting is the whole behavior.
 *
 * `dsh.profile.bundles` is left exactly as it is. A bundle name whose dependency
 * was dropped is still a statement of intent, and DSH logs
 * `skipping profile bundle "..."` and boots normally for one that is not
 * installed.
 *
 * The report travels beside the document, never inside it: the format is shared
 * with the DSH plugin market, so neither the document nor its `package.json`
 * entry gains a key the market does not write itself.
 * @param {{ includeMachine?: boolean }} [options] - include local usage state.
 * @returns {{ backup: object, dropped: Array<object>, droppedEntries: number }}
 */
export function exportBackupWithReport(options = {}) {
  const root = profileRoot()
  if (!existsSync(root)) {
    throw new ConfigSyncError(`the profile directory does not exist: ${root}`, 'no-profile')
  }
  const { included } = collectProfileFiles(root, options)
  const files = []
  const dropped = []
  const scanSecrets = options.scanSecrets !== false
  const secretHits = []
  for (const entry of included) {
    const absolute = resolve(root, entry.path)
    const content = readFileSync(absolute, 'utf8')
    if (entry.path === 'package.json') {
      let json
      try {
        json = JSON.parse(content)
      } catch (error) {
        throw new ConfigSyncError(`the profile package.json is not valid JSON: ${String(error)}`, 'invalid')
      }
      const portable = stripMachineLocalDependencies(json, root)
      dropped.push(...portable.dropped)
      if (scanSecrets) {
        for (const hit of scanTextForSecrets(JSON.stringify(portable.json))) {
          secretHits.push({ path: entry.path, ...hit })
        }
      }
      files.push({ path: entry.path, json: portable.json })
    } else {
      if (scanSecrets) {
        for (const hit of scanTextForSecrets(content)) {
          secretHits.push({ path: entry.path, ...hit })
        }
      }
      // Split on LF only: a CRLF line keeps its `\r`, so a backup of a Windows
      // file restores byte-for-byte instead of silently rewriting every line.
      files.push({ path: entry.path, lines: content.split('\n') })
    }
  }
  if (!files.some(file => file.path === 'package.json')) {
    throw new ConfigSyncError('the profile package.json is missing', 'invalid')
  }
  if (secretHits.length > 0) {
    const summary = secretHits
      .slice(0, 8)
      .map(hit => `${hit.path}:${hit.line} (${hit.kind})`)
      .join(', ')
    const more = secretHits.length > 8 ? ` and ${secretHits.length - 8} more` : ''
    throw new ConfigSyncError(
      `possible credential material would leave this machine: ${summary}${more}. `
      + 'Remove or rotate it before backing up; the values were not included in this message.',
      'secret',
    )
  }
  const backup = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    profile: profileName(),
    files,
  }
  const bytes = backupBytes(backup)
  if (bytes > MAX_BACKUP_BYTES) {
    throw new ConfigSyncError(
      `this profile's configuration is ${(bytes / (1024 * 1024)).toFixed(1)} MB, which does not fit one backup`,
      'too-large',
    )
  }
  return { backup, dropped, droppedEntries: dropped.length }
}

/** Serialized size of a backup document. */
export function backupBytes(backup) {
  return Buffer.byteLength(JSON.stringify(backup))
}

/** The text a `lines` entry restores to. */
function linesText(lines) {
  return lines.join('\n')
}

/**
 * Why this entry must not be written into the profile, or null when it may be.
 * Answering with a reason instead of throwing keeps a backup written elsewhere
 * importable: a credential store this plugin never exports (the plugin market's
 * exporter does include it) or a cached binary is skipped and reported, while
 * the rest of the configuration still arrives.
 * @param {string[]} parts - the normalized path segments.
 * @param {string | null} text - the file's text, or null for a JSON entry.
 * @param {number} bytes - the serialized size.
 */
function skipReason(parts, text, bytes) {
  if (parts.some((part, index) => part.startsWith('.') && index < parts.length - 1)) {
    return EXCLUSION_CODES['hidden-dir']
  }
  if (parts.some(part => CREDENTIAL_RE.test(part) || ENV_FILE_RE.test(part))) return EXCLUSION_CODES.credential
  if (parts.some(part => BACKUP_COPY_RE.test(part))) return EXCLUSION_CODES['backup-copy']
  if (bytes > MAX_FILE_BYTES) return EXCLUSION_CODES['too-large']
  if (text !== null && (text.includes('\u0000') || text.includes('\uFFFD'))) return EXCLUSION_CODES.binary
  return null
}

/** Names Windows maps to devices regardless of extension. */
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
/** Characters Windows forbids in a path segment (and `:` enables NTFS ADS). */
const NON_PORTABLE_PATH_RE = /[<>:"|?*\u0000-\u001f]/

/**
 * Normalize and validate one path from an untrusted backup document.
 *
 * A path must mean the same file on Windows, macOS, and Linux: relative, with
 * no empty, dot, parent, or trailing-dot/space segments, no colons (which would
 * open an NTFS alternate data stream), no reserved device names, and no
 * non-portable punctuation. The returned form always uses `/`.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeBackupPath(raw) {
  if (typeof raw !== 'string') {
    throw new ConfigSyncError(`unsafe backup path: ${String(raw)}`, 'unsafe-path')
  }
  const path = raw.replaceAll('\\', '/')
  if (path === '' || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new ConfigSyncError(`unsafe backup path: ${raw}`, 'unsafe-path')
  }
  const parts = path.split('/')
  for (const part of parts) {
    if (
      part === '' || part === '.' || part === '..'
      || NON_PORTABLE_PATH_RE.test(part)
      || /[. ]$/.test(part)
      || WINDOWS_DEVICE_RE.test(part)
    ) {
      throw new ConfigSyncError(`unsafe backup path: ${path}`, 'unsafe-path')
    }
  }
  if (parts.some(part => SKIP_DIRS.has(part) || SKIP_FILES.has(part))) {
    throw new ConfigSyncError(`excluded backup path: ${path}`, 'unsafe-path')
  }
  return path
}

/**
 * Accept only a document this plugin is willing to write into the profile.
 *
 * Hard refusals are the ones that make a document untrustworthy: a path that
 * escapes the profile, a dependency directory, a duplicate path, a malformed
 * entry, or no usable `package.json`. Entries that are merely not configuration
 * this plugin carries — hidden directories, credential stores, backup copies,
 * binaries, oversized files — are dropped with a reason for the caller to show.
 * @param {unknown} value - parsed JSON from a file or a Gist.
 * @returns {object} the validated backup, with `files` normalized and `dropped` listed.
 */
export function validateBackup(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigSyncError('this file is not a DSH profile backup', 'invalid')
  }
  const backup = /** @type {Record<string, unknown>} */ (value)
  if (backup.format !== BACKUP_FORMAT || backup.version !== BACKUP_VERSION || !Array.isArray(backup.files)) {
    throw new ConfigSyncError(
      `unsupported backup format: expected ${BACKUP_FORMAT} v${BACKUP_VERSION}`,
      'invalid',
    )
  }
  if (backup.files.length > MAX_FILES) throw new ConfigSyncError('the backup carries too many files', 'invalid')
  const files = []
  const dropped = []
  const seen = new Map()
  for (const raw of backup.files) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ConfigSyncError('the backup carries an invalid file entry', 'invalid')
    }
    const file = /** @type {{ path?: unknown, json?: unknown, lines?: unknown }} */ (raw)
    const path = normalizeBackupPath(file.path)
    const parts = path.split('/')
    const folded = path.toLowerCase()
    if (seen.has(folded)) throw new ConfigSyncError(`duplicate backup path: ${path}`, 'invalid')
    for (const other of seen.keys()) {
      if (folded.startsWith(`${other}/`) || other.startsWith(`${folded}/`)) {
        throw new ConfigSyncError(`conflicting backup paths: ${seen.get(other)} and ${path}`, 'invalid')
      }
    }
    seen.set(folded, path)
    // Read the entry before judging it: content that cannot be read at all is a
    // corrupt document, while readable content this plugin does not write is a
    // reported omission.
    let json = null
    let lines = null
    if (path === 'package.json') {
      if (file.json === null || typeof file.json !== 'object' || Array.isArray(file.json)) {
        throw new ConfigSyncError('the backup package.json is invalid', 'invalid')
      }
      json = /** @type {Record<string, unknown>} */ (file.json)
    } else {
      if (!Array.isArray(file.lines) || !file.lines.every(line => typeof line === 'string')) {
        throw new ConfigSyncError(`invalid file content: ${path}`, 'invalid')
      }
      lines = /** @type {string[]} */ (file.lines)
    }
    const text = lines === null ? null : linesText(lines)
    const bytes = text === null ? Buffer.byteLength(JSON.stringify(json)) : Buffer.byteLength(text)
    const reason = skipReason(parts, text, bytes)
    if (reason !== null) {
      dropped.push({ path, code: reason })
      continue
    }
    const secretText = text === null ? JSON.stringify(json) : text
    if (scanTextForSecrets(secretText).length > 0) {
      if (path === 'package.json') {
        throw new ConfigSyncError(
          'the backup package.json contains possible credential material; refusing to treat it as a profile backup',
          'secret',
        )
      }
      dropped.push({ path, code: 'secret' })
      continue
    }
    files.push(json === null ? { path, lines } : { path, json })
  }
  if (!files.some(file => file.path === 'package.json')) {
    throw new ConfigSyncError('the backup has no usable package.json, so it is not a profile backup', 'invalid')
  }
  const total = Buffer.byteLength(JSON.stringify({ ...backup, files }))
  if (total > MAX_BACKUP_BYTES) throw new ConfigSyncError('the backup is too large', 'too-large')
  const result = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: typeof backup.createdAt === 'string' ? backup.createdAt : new Date().toISOString(),
    profile: typeof backup.profile === 'string' ? backup.profile : 'unknown',
    files,
    dropped,
    droppedEntries: dropped.length,
  }
  Object.defineProperty(result, VALIDATED_BACKUP, { value: true })
  return result
}

/** Union of two string lists, keeping `first`'s order and appending new items. */
function union(first, second) {
  const out = []
  for (const value of [...first, ...second]) {
    if (typeof value === 'string' && !out.includes(value)) out.push(value)
  }
  return out
}

/**
 * Merge a backup manifest into the local one: the local machine's plugins and
 * settings survive, and the backup's entries are added.
 * @param {Record<string, unknown>} current - the local package.json.
 * @param {Record<string, unknown>} incoming - the backup's package.json.
 */
function mergeManifest(current, incoming) {
  const merged = { ...current, ...incoming }
  const currentDeps = current.dependencies !== null && typeof current.dependencies === 'object' && !Array.isArray(current.dependencies)
    ? /** @type {Record<string, unknown>} */ (current.dependencies)
    : {}
  const incomingDeps = incoming.dependencies !== null && typeof incoming.dependencies === 'object' && !Array.isArray(incoming.dependencies)
    ? /** @type {Record<string, unknown>} */ (incoming.dependencies)
    : {}
  const added = Object.keys(incomingDeps).filter(name => !Object.prototype.hasOwnProperty.call(currentDeps, name))
  merged.dependencies = { ...currentDeps, ...incomingDeps }
  const currentDsh = current.dsh !== null && typeof current.dsh === 'object' && !Array.isArray(current.dsh)
    ? /** @type {Record<string, unknown>} */ (current.dsh)
    : {}
  const incomingDsh = incoming.dsh !== null && typeof incoming.dsh === 'object' && !Array.isArray(incoming.dsh)
    ? /** @type {Record<string, unknown>} */ (incoming.dsh)
    : {}
  const currentProfile = currentDsh.profile !== null && typeof currentDsh.profile === 'object' && !Array.isArray(currentDsh.profile)
    ? /** @type {Record<string, unknown>} */ (currentDsh.profile)
    : {}
  const incomingProfile = incomingDsh.profile !== null && typeof incomingDsh.profile === 'object' && !Array.isArray(incomingDsh.profile)
    ? /** @type {Record<string, unknown>} */ (incomingDsh.profile)
    : {}
  const currentBundles = Array.isArray(currentProfile.bundles) ? currentProfile.bundles : []
  const incomingBundles = Array.isArray(incomingProfile.bundles) ? incomingProfile.bundles : []
  const bundles = union(
    currentBundles.filter(name => typeof name === 'string'),
    incomingBundles.filter(name => typeof name === 'string'),
  )
  merged.dsh = {
    ...currentDsh,
    ...incomingDsh,
    profile: { ...currentProfile, ...incomingProfile, bundles },
  }
  return {
    manifest: merged,
    dependenciesAdded: added,
    bundlesAdded: bundles.filter(name => !currentBundles.includes(name)),
  }
}

/** Executable/config-bearing files that deserve an explicit restore confirmation. */
const EXECUTABLE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|sh|bash|zsh|ps1|bat|cmd|py|rb|pl|php|lua)$/i

/** Risk kinds carried by one incoming file. */
function riskKindsForFile(file) {
  const kinds = []
  if (EXECUTABLE_EXT_RE.test(file.path) || file.path.startsWith('suppliers/')) kinds.push('executable')
  const text = 'json' in file ? JSON.stringify(file.json) : linesText(file.lines)
  if (/\.ya?ml$/i.test(file.path) && /(?:^|\s)!!js\b|tag:yaml\.org,2002:js/.test(text)) kinds.push('dynamic-config')
  return kinds
}

/**
 * Inspect one incoming file against what is on disk. The returned action is
 * the single source of truth for both the plan and the write, so the page can
 * never preview one decision while `applyRestore` takes another.
 */
function analyzeFile(root, file) {
  const target = resolve(root, file.path)
  if (!isInside(root, target)) {
    throw new ConfigSyncError(`unsafe backup path: ${file.path}`, 'unsafe-path')
  }
  let stats = null
  let existing = null
  try {
    stats = lstatSync(target)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (stats !== null) {
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new ConfigSyncError(`backup path is not a regular file: ${file.path}`, 'unsafe-path')
    }
    existing = readFileSync(target)
  }
  const mode = stats === null ? 0o600 : stats.mode & 0o777
  const existingHash = existing === null ? null : createHash('sha256').update(existing).digest('hex')
  if ('json' in file) {
    const pretty = `${JSON.stringify(file.json, null, 2)}\n`
    if (existing === null) {
      return { file, path: file.path, target, existed: false, mode, existingHash, status: 'add', content: pretty, manifest: null, bytes: Buffer.byteLength(pretty) }
    }
    let current = null
    try {
      current = JSON.parse(existing.toString('utf8'))
    } catch {
      current = null
    }
    if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
      const merged = mergeManifest(current, file.json)
      if (isDeepStrictEqual(merged.manifest, current)) {
        return { file, path: file.path, target, existed: true, mode, status: 'identical', content: null, manifest: merged, bytes: Buffer.byteLength(existing) }
      }
      const content = `${JSON.stringify(merged.manifest, null, 2)}\n`
      return { file, path: file.path, target, existed: true, mode, existingHash, status: 'merge', content, manifest: merged, bytes: Buffer.byteLength(content) }
    }
    return { file, path: file.path, target, existed: true, mode, existingHash, status: 'overwrite', content: pretty, manifest: null, bytes: Buffer.byteLength(pretty) }
  }
  const incoming = linesText(file.lines)
  if (existing !== null) {
    const incomingBuffer = Buffer.from(incoming, 'utf8')
    if (existing.equals(incomingBuffer)) {
      return { file, path: file.path, target, existed: true, mode, status: 'identical', content: null, manifest: null, bytes: incomingBuffer.byteLength }
    }
    return { file, path: file.path, target, existed: true, mode, existingHash, status: 'overwrite', content: incoming, manifest: null, bytes: Buffer.byteLength(incoming) }
  }
  return { file, path: file.path, target, existed: false, mode, existingHash, status: 'add', content: incoming, manifest: null, bytes: Buffer.byteLength(incoming) }
}

/** Internal link from a plan to the exact actions its preview described. */
const PLAN_ACTIONS = Symbol('dsh-profile-gist-sync.planActions')

/** Plan a document that has already passed `validateBackup`. */
function planValidated(backup, options = {}) {
  const root = resolve(profileRoot())
  const only = options.onlyPaths === undefined ? null : new Set(options.onlyPaths)
  const entries = []
  const actions = []
  const risks = []
  let manifest = null
  let total = 0
  for (const file of backup.files) {
    if (only !== null && !only.has(file.path)) continue
    const action = analyzeFile(root, file)
    actions.push(action)
    total += action.bytes
    entries.push({ path: file.path, status: action.status, bytes: action.bytes })
    if (action.manifest !== null) manifest = action.manifest
    if (action.status !== 'identical') {
      const kinds = riskKindsForFile(file)
      if (kinds.length > 0) risks.push({ path: file.path, kinds })
    }
  }
  const counts = {
    add: entries.filter(entry => entry.status === 'add').length,
    overwrite: entries.filter(entry => entry.status === 'overwrite').length,
    merge: entries.filter(entry => entry.status === 'merge').length,
    identical: entries.filter(entry => entry.status === 'identical').length,
  }
  counts.changed = counts.add + counts.overwrite + counts.merge
  const plan = {
    profile: profileName(),
    root,
    createdAt: backup.createdAt,
    sourceProfile: backup.profile,
    files: entries,
    counts,
    bytes: total,
    manifest: manifest === null
      ? null
      : { dependenciesAdded: manifest.dependenciesAdded, bundlesAdded: manifest.bundlesAdded },
    risks,
    requiresTrust: risks.length > 0,
    dropped: Array.isArray(backup.dropped) ? backup.dropped : [],
    droppedEntries: backup.droppedEntries ?? 0,
    gistFile: BACKUP_FILENAME,
  }
  Object.defineProperty(plan, PLAN_ACTIONS, { value: actions })
  return plan
}

/**
 * What restoring this backup would do, without writing anything.
 * @param {object} backup - a backup document (validated here too, so callers
 *   may pass either parsed input or an already validated document).
 * @param {{ onlyPaths?: Iterable<string> }} [options] - smart-sync subset.
 */
export function planRestore(backup, options = {}) {
  const validated = backup !== null && typeof backup === 'object' && backup[VALIDATED_BACKUP] === true
    ? backup
    : validateBackup(backup)
  return planValidated(validated, options)
}

/** Directory holding this plugin's own state inside the profile. */
function workRoot() {
  return join(resolve(profileRoot()), WORK_DIR)
}

/** Check an existing parent chain without creating anything. */
function validateParentChain(root, parent, path) {
  if (parent === root) return
  if (!isInside(root, parent)) throw new ConfigSyncError(`unsafe backup path: ${path}`, 'unsafe-path')
  const rel = relative(root, parent)
  let current = root
  for (const part of rel.split(sep)) {
    current = join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ConfigSyncError(`unsafe backup path: ${path}`, 'unsafe-path')
    }
  }
}

/** Create missing parents one level at a time, refusing symlinks. */
function ensureParent(root, parent, path) {
  if (parent === root) return
  if (!isInside(root, parent)) throw new ConfigSyncError(`unsafe backup path: ${path}`, 'unsafe-path')
  let current = root
  for (const part of relative(root, parent).split(sep)) {
    current = join(current, part)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new ConfigSyncError(`unsafe backup path: ${path}`, 'unsafe-path')
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      mkdirSync(current, { mode: 0o700 })
    }
  }
}

/** Filesystem-safe, collision-resistant stamp for an undo snapshot directory. */
function stamp() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomToken(3)}`
}

/** Write the undo journal atomically so a crash never leaves half a JSON document. */
function writeManifest(undoDir, manifest) {
  atomicWriteFile(
    join(undoDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600 },
  )
}

/** Message of any thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Copy every file this restore will overwrite, then persist the journal. */
function prepareSnapshot(root, changes) {
  const undoRoot = join(workRoot(), 'undo')
  mkdirSync(undoRoot, { recursive: true, mode: 0o700 })
  let undoDir = join(undoRoot, stamp())
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      mkdirSync(undoDir, { mode: 0o700 })
      break
    } catch (error) {
      if (error?.code !== 'EEXIST' || attempt === 4) throw error
      undoDir = join(undoRoot, stamp())
    }
  }
  const entries = []
  try {
    for (const action of changes) {
      const entry = {
        path: action.path,
        existed: action.existed,
        state: 'prepared',
        mode: action.mode,
        // The post-image hash lets undo tell "our restore is still there"
        // from "the user edited this file afterwards"; never overwrite blind.
        resultSha256: createHash('sha256').update(Buffer.from(action.content, 'utf8')).digest('hex'),
      }
      if (action.existed) {
        const saved = join(undoDir, 'files', ...action.path.split('/'))
        // Snapshot the bytes that are on disk now, not an older in-memory copy.
        const bytes = readFileSync(action.target)
        const currentHash = createHash('sha256').update(bytes).digest('hex')
        if (action.existingHash !== null && currentHash !== action.existingHash) {
          throw new ConfigSyncError(`the file changed while preparing its undo snapshot: ${action.path}`, 'conflict')
        }
        atomicWriteFile(saved, bytes, { mode: 0o600 })
        entry.size = bytes.byteLength
        entry.sha256 = currentHash
      } else {
        // A file that did not exist at plan time must still not exist now.
        try {
          lstatSync(action.target)
          throw new ConfigSyncError(`a file appeared while preparing the restore: ${action.path}`, 'conflict')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
      entries.push(entry)
    }
    const manifest = {
      version: 2,
      createdAt: new Date().toISOString(),
      profile: profileName(),
      status: 'prepared',
      entries,
    }
    writeManifest(undoDir, manifest)
    return { undoDir, manifest }
  } catch (error) {
    // Nothing in the profile was touched yet; only the incomplete snapshot is removed.
    try { rmSync(undoDir, { recursive: true, force: true }) } catch { /* best effort */ }
    throw error
  }
}

/**
 * Revert applied entries in reverse order, updating the journal after each
 * one. On failure the journal remains accurate, so a later undo resumes with
 * the entries that are still applied instead of replaying already-reverted ones.
 */
function revertApplied(undoDir, root, manifest, { persist = true } = {}) {
  let reverted = 0
  let failure = null
  const hasPending = () => manifest.entries.some(item => item.state === 'applied' || item.state === 'applying')
  const settleWithoutChange = (entry) => {
    entry.state = 'reverted'
    if (!persist) return
    manifest.status = hasPending() ? 'undoing' : 'reverted'
    try { writeManifest(undoDir, manifest) } catch { /* rollback must keep going */ }
  }
  for (let index = manifest.entries.length - 1; index >= 0; index -= 1) {
    const entry = manifest.entries[index]
    if (entry.state !== 'applied' && entry.state !== 'applying') continue
    try {
      const path = normalizeBackupPath(entry.path)
      const target = resolve(root, path)
      if (!isInside(root, target)) throw new ConfigSyncError(`unsafe backup path: ${path}`, 'unsafe-path')
      validateParentChain(root, dirname(target), path)
      let stat = null
      try { stat = lstatSync(target) } catch (error) { if (error?.code !== 'ENOENT') throw error }
      if (stat !== null && (stat.isSymbolicLink() || !stat.isFile())) {
        throw new ConfigSyncError(`refusing to undo over a non-file at ${path}`, 'undo-conflict')
      }
      const currentHash = stat === null
        ? null
        : createHash('sha256').update(readFileSync(target)).digest('hex')
      const originalHash = typeof entry.sha256 === 'string' ? entry.sha256 : null
      const resultHash = typeof entry.resultSha256 === 'string' ? entry.resultSha256 : null
      if (entry.state === 'applying') {
        // A crash may have happened before or after the atomic rename. The
        // target's hash decides which; anything else is a real conflict.
        if (resultHash === null) {
          throw new ConfigSyncError(`an interrupted restore entry lacks its result hash: ${path}`, 'undo-conflict')
        }
        const applied = stat !== null && currentHash === resultHash
        if (!applied) {
          const untouched = entry.existed === true
            ? stat !== null && originalHash !== null && currentHash === originalHash
            : stat === null
          if (untouched) {
            settleWithoutChange(entry)
            continue
          }
          throw new ConfigSyncError(`the target of an interrupted restore matches neither its original nor restored content: ${path}`, 'undo-conflict')
        }
      } else if (resultHash !== null) {
        // Undo must not clobber edits made after the restore. The target still
        // has to be exactly the post-image this journal recorded.
        if (entry.existed === false) {
          if (stat === null) {
            // The added file is already gone; nothing to delete.
            settleWithoutChange(entry)
            continue
          }
          if (currentHash !== resultHash) {
            throw new ConfigSyncError(`refusing to delete ${path}: it changed after the restore`, 'undo-conflict')
          }
        } else if (stat === null || currentHash !== resultHash) {
          throw new ConfigSyncError(`refusing to overwrite ${path}: it ${stat === null ? 'was removed' : 'changed'} after the restore`, 'undo-conflict')
        }
      }
      ensureParent(root, dirname(target), path)
      if (entry.existed === true) {
        const saved = join(undoDir, 'files', ...path.split('/'))
        if (!isInside(join(undoDir, 'files'), saved)) {
          throw new ConfigSyncError(`unsafe undo snapshot path: ${path}`, 'unsafe-path')
        }
        if (!existsSync(saved)) {
          throw new ConfigSyncError(`undo snapshot is missing saved bytes for ${path}`, 'undo-partial')
        }
        const bytes = readFileSync(saved)
        if (entry.sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
          throw new ConfigSyncError(`undo snapshot bytes for ${path} no longer match their recorded hash`, 'undo-partial')
        }
        atomicWriteFile(target, bytes, { mode: typeof entry.mode === 'number' ? entry.mode : 0o600 })
      } else {
        if (stat !== null) {
          rmSync(target, { force: true })
        }
        pruneEmptyDirs(root, target)
      }
      entry.state = 'reverted'
      reverted += 1
      if (persist) {
        manifest.status = hasPending() ? 'undoing' : 'reverted'
        try { writeManifest(undoDir, manifest) } catch { /* the rollback itself must continue */ }
      }
    } catch (error) {
      failure = error
      break
    }
  }
  if (persist) {
    manifest.status = failure !== null ? 'partial' : (hasPending() ? 'undoing' : 'reverted')
    try { writeManifest(undoDir, manifest) } catch { /* keep original failure */ }
  }
  if (failure !== null) throw failure
  return reverted
}

/**
 * Restore a backup into the profile, keeping a complete undo snapshot first.
 *
 * Unchanged files are never rewritten. Every changed target is validated and
 * snapshotted before the first byte is replaced. If a write fails, already
 * applied entries are reverted in reverse order; a rollback that itself fails
 * keeps the journal and says so instead of silently leaving partial state.
 *
 * @param {unknown} value - the document (validated here, never trusted).
 * @param {{ onlyPaths?: Iterable<string>, plan?: object }} [options] - pass the
 *   exact plan object whose risks/conflicts were just confirmed so a second
 *   planning pass cannot silently change what the user approved.
 * @returns {{ report: object, undoDir: string | null }}
 */
export function applyRestore(value, options = {}) {
  const backup = value !== null && typeof value === 'object' && value[VALIDATED_BACKUP] === true
    ? value
    : validateBackup(value)
  let plan
  if (options.plan !== undefined) {
    if (
      options.plan === null || typeof options.plan !== 'object'
      || !Array.isArray(options.plan[PLAN_ACTIONS])
      || options.plan.root !== resolve(profileRoot())
    ) {
      throw new ConfigSyncError('invalid precomputed restore plan', 'invalid')
    }
    plan = options.plan
  } else {
    plan = planValidated(backup, options)
  }
  const actions = /** @type {Array<any>} */ (plan[PLAN_ACTIONS])
  const root = plan.root
  const changes = actions.filter(action => action.status !== 'identical')
  if (changes.length === 0) {
    return {
      report: { ...plan, restored: 0, undoDir: null, restart: 'Restart DSH to activate configuration restored here.' },
      undoDir: null,
    }
  }
  // Preflight every target before snapshotting or changing anything.
  for (const action of changes) {
    const parent = dirname(action.target)
    validateParentChain(root, parent, action.path)
    let stat = null
    try { stat = lstatSync(action.target) } catch (error) { if (error?.code !== 'ENOENT') throw error }
    if (stat !== null && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new ConfigSyncError(`backup path is not a regular file: ${action.path}`, 'unsafe-path')
    }
  }
  const { undoDir, manifest } = prepareSnapshot(root, changes)
  try {
    for (let index = 0; index < changes.length; index += 1) {
      const action = changes[index]
      ensureParent(root, dirname(action.target), action.path)
      // Write-ahead: record the intent before touching the target. If the
      // process dies between rename and the next journal write, undo can
      // compare the target with resultSha256 and still tell what happened.
      const entry = manifest.entries[index]
      entry.state = 'applying'
      manifest.status = 'applying'
      writeManifest(undoDir, manifest)
      atomicWriteFile(action.target, action.content, { mode: action.mode })
      entry.state = 'applied'
      writeManifest(undoDir, manifest)
    }
    manifest.status = 'complete'
    writeManifest(undoDir, manifest)
  } catch (error) {
    let rollbackError = null
    try {
      revertApplied(undoDir, root, manifest, { persist: true })
    } catch (caught) {
      rollbackError = caught
    }
    if (rollbackError !== null) {
      manifest.status = 'partial'
      manifest.error = `${messageOf(error)}; rollback: ${messageOf(rollbackError)}`
      try { writeManifest(undoDir, manifest) } catch { /* the snapshot is already preserved */ }
      throw new ConfigSyncError(
        `restore failed (${messageOf(error)}); automatic rollback was incomplete (${messageOf(rollbackError)}). `
        + `The undo snapshot was kept at ${undoDir}; use undo or clean up the remaining files manually.`,
        'rollback',
      )
    }
    try { rmSync(undoDir, { recursive: true, force: true }) } catch { /* best effort */ }
    throw error
  }
  return {
    report: {
      ...plan,
      restored: changes.length,
      undoDir,
      restart: 'Restart DSH to activate configuration restored here.',
    },
    undoDir,
  }
}

/**
 * Remove directories an undo emptied, deepest first, so reverting an import
 * does not leave a trail of empty folders behind. `rmdirSync` refuses a
 * non-empty directory, which is exactly the stopping condition wanted here.
 */
function pruneEmptyDirs(root, target) {
  let current = dirname(target)
  while (current !== root && isInside(root, current)) {
    try {
      rmdirSync(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

/**
 * Read and normalize one undo journal. Legacy snapshots (no `state`) are
 * treated as fully applied; prepared-only snapshots are ignored. `applying`
 * is an interrupted write-ahead record, resolved against target bytes on undo.
 */
function readUndoManifest(undoDir) {
  const manifestPath = join(undoDir, 'manifest.json')
  if (!existsSync(manifestPath)) return null
  let raw
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.entries)) return null
  const entries = []
  for (const item of raw.entries) {
    if (item === null || typeof item !== 'object' || typeof item.path !== 'string') continue
    let path
    try {
      path = normalizeBackupPath(item.path)
    } catch {
      continue
    }
    entries.push({
      path,
      existed: item.existed === true,
      state: typeof item.state === 'string' ? item.state : 'applied',
      ...(typeof item.mode === 'number' ? { mode: item.mode } : {}),
      ...(typeof item.sha256 === 'string' ? { sha256: item.sha256 } : {}),
      ...(typeof item.resultSha256 === 'string' ? { resultSha256: item.resultSha256 } : {}),
    })
  }
  return {
    version: typeof raw.version === 'number' ? raw.version : 1,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    profile: typeof raw.profile === 'string' ? raw.profile : null,
    status: typeof raw.status === 'string' ? raw.status : 'complete',
    entries,
  }
}

/** Newest snapshot that still has at least one applied entry to revert. */
function loadLatestUndo() {
  const dir = join(workRoot(), 'undo')
  if (!existsSync(dir)) return null
  const candidates = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .reverse()
  for (const stamp of candidates) {
    const undoDir = join(dir, stamp)
    const manifest = readUndoManifest(undoDir)
    if (manifest === null) continue
    if (!manifest.entries.some(entry => entry.state === 'applied' || entry.state === 'applying')) continue
    return { stamp, undoDir, manifest }
  }
  return null
}

/** The newest undo snapshot that still has something to revert. */
export function undoStatus() {
  const latest = loadLatestUndo()
  if (latest === null) return null
  return {
    stamp: latest.stamp,
    createdAt: latest.manifest.createdAt,
    files: latest.manifest.entries.filter(entry => entry.state === 'applied' || entry.state === 'applying').length,
  }
}

/**
 * Revert the newest restore. The snapshot is removed only after every applied
 * entry was reverted; a failed undo keeps the remaining journal for a retry.
 */
export function undoLastRestore() {
  const latest = loadLatestUndo()
  if (latest === null) throw new ConfigSyncError('there is no restore to undo', 'nothing-to-undo')
  const unverifiable = latest.manifest.entries.filter(
    entry => entry.state === 'applied' && typeof entry.resultSha256 !== 'string',
  )
  if (unverifiable.length > 0) {
    // A snapshot from the old plugin version saved only pre-restore bytes. It
    // has no post-image to compare with, so silently overwriting a file the
    // user edited since would lose newer work. Keep the saved bytes for manual
    // recovery and refuse the blind automatic undo.
    throw new ConfigSyncError(
      `this snapshot at ${latest.undoDir} was written by an older plugin version and has no post-restore hashes; `
      + 'refusing to overwrite or delete files without checking what changed since. The snapshot was kept for manual recovery.',
      'undo-conflict',
    )
  }
  const root = resolve(profileRoot())
  let reverted
  try {
    reverted = revertApplied(latest.undoDir, root, latest.manifest, { persist: true })
  } catch (error) {
    const remaining = latest.manifest.entries.filter(entry => entry.state === 'applied' || entry.state === 'applying').length
    if (error instanceof ConfigSyncError && error.code === 'undo-conflict') {
      throw new ConfigSyncError(
        `undo stopped to protect a file changed after the restore (${messageOf(error)}); ${remaining} file(s) still need attention. `
        + `The snapshot at ${latest.undoDir} was kept; put the file back to its restored content (or remove it yourself) and retry.`,
        'undo-conflict',
      )
    }
    throw new ConfigSyncError(
      `undo stopped before every file was reverted (${messageOf(error)}); ${remaining} file(s) still need reverting. `
      + `The snapshot at ${latest.undoDir} was kept; retry undo after resolving the problem.`,
      'undo-partial',
    )
  }
  rmSync(latest.undoDir, { recursive: true, force: true })
  return { stamp: latest.stamp, reverted }
}

/**
 * Write a backup document next to this plugin's state and return its path.
 * The agent tool uses this instead of accepting arbitrary output paths.
 */
export function writeExportFile(backup, fileName) {
  const directory = join(workRoot(), 'exports')
  const name = fileName ?? `dsh-profile-backup-${stamp()}.json`
  if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) {
    throw new ConfigSyncError(`invalid export file name: ${name}`, 'unsafe-path')
  }
  const target = join(directory, name)
  if (!isInside(directory, target)) {
    throw new ConfigSyncError(`invalid export file name: ${name}`, 'unsafe-path')
  }
  atomicWriteFile(target, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600 })
  return target
}

/** Read a backup document from a path inside the DSH home directory. */
export function readBackupFile(path) {
  const root = resolve(dshHome())
  const target = resolve(path)
  if (!isInside(root, target)) {
    throw new ConfigSyncError(
      'the agent tool only reads backups inside the DSH home directory; import other files from the settings page',
      'unsafe-path',
    )
  }
  if (!existsSync(target)) throw new ConfigSyncError(`no such backup file: ${target}`, 'notfound')
  let realRoot
  let realTarget
  try {
    realRoot = realpathSync(root)
    realTarget = realpathSync(target)
  } catch (error) {
    throw new ConfigSyncError(`cannot resolve that backup file: ${messageOf(error)}`, 'notfound')
  }
  if (!isInside(realRoot, realTarget)) {
    throw new ConfigSyncError('that backup path resolves outside the DSH home directory', 'unsafe-path')
  }
  if (!lstatSync(realTarget).isFile()) {
    throw new ConfigSyncError(`that backup path is not a regular file: ${target}`, 'unsafe-path')
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(realTarget, 'utf8'))
  } catch (error) {
    throw new ConfigSyncError(`that file is not valid JSON: ${String(error)}`, 'invalid')
  }
  return validateBackup(parsed)
}
