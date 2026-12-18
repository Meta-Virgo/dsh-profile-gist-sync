/**
 * The Host half's HTTP surface.
 *
 * Every route lives under one `prefix` registration on the bare web server, so
 * this plugin adds one route to the deployment rather than a dozen. The route
 * explicitly asks the host for `auth: 'required'`; the Host/Origin check below
 * is a second, local fence rather than a replacement for the host's own gate.
 *
 * The routes are deliberately thin: the settings page and the agent tool call
 * the same backup, sync, Gist, and plugin functions, so there is only one
 * implementation of each guarantee.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BACKUP_FILENAME, GIST_MAX_BYTES, MAX_BACKUP_BYTES, WORK_DIR,
  applyRestore, backupBytes, collectProfileFiles, exportBackupWithReport, planRestore,
  profileName, profileRoot, profileSource, readBackupFile, undoLastRestore, undoStatus, validateBackup,
} from './backup.js'
import { createGist, parseGistId, readGist, resolveTokenSource, tokenSourceNames, updateGist, verifyToken } from './gist.js'
import { ConfigSyncError, describeError, statusOf } from './errors.js'
import { discoverStoredGistId, disconnectGitHub, pollDeviceFlow, startDeviceFlow } from './github-oauth.js'
import { withProfileLock } from './lock.js'
import { installMissingPlugins, pluginInventory } from './plugins.js'
import { readSettings, settingsPath, writeSettings } from './store.js'
import {
  baseFromBackup, compareSnapshots, digestBackup, preserveUnresolvedDeletions, selectSyncPaths,
} from './sync.js'

/** The one route prefix this plugin owns. */
export const BASE_PATH = '/dsh-profile-gist-sync'
/** Largest request body accepted for an import (a backup plus JSON framing). */
const MAX_BODY_BYTES = 4 * 1024 * 1024
/** Routes whose read-decide-write span must not interleave for one profile. */
const SERIALIZED_ROUTES = new Set([
  'GET /api/plugins',
  'POST /api/plugins/install',
  'POST /api/settings',
  'POST /api/restore',
  'POST /api/undo',
  'POST /api/gist/upload',
  'POST /api/gist/read',
  'POST /api/sync',
  'POST /api/github/device/poll',
  'POST /api/github/disconnect',
])

/** Version is read from the package actually running, never hard-coded. */
const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

/** Register this plugin's routes; the returned disposer removes them. */
export function registerRoutes(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined || webServer === null) return () => {}
  return webServer.register({
    kind: 'prefix',
    path: BASE_PATH,
    auth: 'required',
    handler: (request, response) => { void handleRequest(ctx, request, response) },
  })
}

/** Write a JSON payload with no-store caching. */
function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

/** Read and parse a JSON request body. */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new ConfigSyncError('the request body is too large', 'too-large')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ConfigSyncError('the request body is not valid JSON', 'invalid')
  }
}

/**
 * Authorities this deployment serves besides loopback, as the host declared
 * them (`dsh web --trusted-host <name>`, plus the LAN literals it derives).
 */
function trustedHosts(ctx) {
  let connection
  try {
    connection = ctx.get('connection')
  } catch {
    return []
  }
  const hosts = connection?.trustedHosts
  return Array.isArray(hosts) ? hosts.filter(host => typeof host === 'string') : []
}

/**
 * A local Host/Origin fence in addition to the host's own admission gate:
 * Host must be present and name loopback or a declared authority; fetch
 * metadata must not be cross-site; an Origin, when present, must match Host.
 */
function sameOrigin(ctx, request) {
  const host = typeof request.headers.host === 'string' ? request.headers.host : undefined
  const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined
  const site = typeof request.headers['sec-fetch-site'] === 'string' ? request.headers['sec-fetch-site'] : undefined
  if (site === 'cross-site' || host === undefined) return false
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  let hostname
  try {
    hostname = new URL(`http://${host}`).hostname
  } catch {
    return false
  }
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (bare === 'localhost' || bare === '127.0.0.1' || bare === '::1' || bare.endsWith('.localhost')) return true
  return trustedHosts(ctx).includes(hostname) || trustedHosts(ctx).includes(bare)
}

/**
 * Answer the request with the host's rejection if it has one.
 * @returns true when the request was refused and answered here.
 */
function refuseUnadmitted(ctx, request, response) {
  let connection
  try {
    connection = ctx.get('connection')
  } catch {
    connection = undefined
  }
  const gate = connection?.requestRejection
  if (typeof gate === 'function') {
    let status
    try {
      status = gate.call(connection, request)
    } catch {
      status = 403
    }
    if (typeof status === 'number') {
      sendJson(response, status, {
        error: 'DSH refused this request: not signed in, or an untrusted origin',
        code: 'auth',
      })
      return true
    }
  }
  if (!sameOrigin(ctx, request)) {
    sendJson(response, 403, {
      error: 'refused: the Host or Origin of this request is not one this deployment serves',
      code: 'auth',
    })
    return true
  }
  return false
}

/** Profile summary for the settings page. */
function statusPayload() {
  const root = profileRoot()
  const { included, excluded } = collectProfileFiles(root)
  let bytes = 0
  for (const file of included) bytes += file.bytes
  const settings = readSettings()
  return {
    profile: profileName(),
    root,
    profileSource: profileSource(),
    workDir: join(root, WORK_DIR),
    version: PLUGIN_VERSION,
    files: included,
    excluded,
    counts: {
      files: included.length,
      bytes,
      excluded: excluded.length,
      machineFiles: excluded.filter(entry => entry.code === 'machine-state').length,
    },
    limits: { maxBackupBytes: MAX_BACKUP_BYTES, gistMaxBytes: GIST_MAX_BYTES },
    gistFile: BACKUP_FILENAME,
    envTokens: tokenSourceNames(),
    github: {
      connected: settings.oauth !== null,
      login: settings.oauth?.login ?? null,
      connectedAt: settings.oauth?.obtainedAt ?? null,
    },
    undo: undoStatus(),
    cloud: {
      gistId: settings.gistId,
      includeMachine: settings.includeMachine,
      lastUpload: settings.lastUpload,
      lastSync: settings.lastSync,
      hasBase: settings.base !== null,
      baseAt: settings.base?.capturedAt ?? null,
      settingsFile: settingsPath(),
    },
  }
}

/**
 * Which Gist this request is about: the one it names, else the remembered one,
 * else nothing (creates a new Gist on upload, refusal on read).
 * @param {unknown} named - the value from the request body.
 */
async function targetId(named) {
  const raw = typeof named === 'string' ? named.trim() : ''
  if (raw !== '') return parseGistId(raw)
  const settings = readSettings()
  if (settings.gistId !== null) return settings.gistId
  if (settings.oauth !== null) return discoverStoredGistId()
  return null
}

/** Now, in the timestamp shape every record here uses. */
function now() {
  return new Date().toISOString()
}

/** The recorded base, but only when it belongs to this Gist. */
function baseFor(settings, gistId) {
  return settings.base !== null && settings.base.gistId === gistId ? settings.base : null
}

/** Portable local digests used for comparison (no secret scan: nothing leaves here). */
function localDigests(includeMachine) {
  const { backup } = exportBackupWithReport({ includeMachine: includeMachine === true, scanSecrets: false })
  return digestBackup(backup)
}

/** Comparison of local snapshot and remote backup against the remembered base. */
function compareFor({ remoteBackup, ref, gistId, includeMachine, local = null }) {
  const settings = readSettings()
  const base = baseFor(settings, gistId)
  const comparison = compareSnapshots({
    local: local ?? localDigests(includeMachine),
    remote: digestBackup(remoteBackup),
    base,
  })
  comparison.remoteUpdatedAt = ref?.updatedAt ?? null
  return comparison
}

/** Paths changed on each side since the base, for a concise message. */
function sidePaths(comparison) {
  if (!comparison.baseAvailable) {
    const localOnly = Array.isArray(comparison.localOnly) ? comparison.localOnly : []
    const remoteOnly = Array.isArray(comparison.remoteOnly) ? comparison.remoteOnly : []
    const different = Array.isArray(comparison.different) ? comparison.different : []
    return {
      local: [...new Set([...localOnly, ...different])],
      remote: [...new Set([...remoteOnly, ...different])],
    }
  }
  return {
    local: [...new Set([...comparison.localChanged, ...comparison.conflicts])],
    remote: [...new Set([...comparison.remoteChanged, ...comparison.conflicts])],
  }
}

/** Refuse to overwrite remote work this machine has not reviewed. */
function assertUploadable(comparison, sameAsRemote) {
  if (sameAsRemote) return
  const sides = sidePaths(comparison)
  if (comparison.baseAvailable) {
    if (comparison.remoteChanged.length === 0 && comparison.conflicts.length === 0) return
    throw new ConfigSyncError(
      `the cloud copy has changed since the last shared baseline${sides.remote.length ? `: ${sides.remote.join(', ')}` : ''}. `
      + 'Uploading now would overwrite those changes. Sync from cloud first, or confirm the overwrite explicitly '
      + '(body.confirm: true / the "Overwrite cloud" button). Nothing was uploaded.',
      'conflict',
    )
  }
  throw new ConfigSyncError(
    `this Gist has no shared baseline with this machine and the copies differ${sides.local.length || sides.remote.length
      ? ` (local: ${sides.local.slice(0, 6).join(', ') || 'none'}; cloud: ${sides.remote.slice(0, 6).join(', ') || 'none'}${sides.local.length + sides.remote.length > 12 ? ', …' : ''})`
      : ''}. `
    + 'Uploading would overwrite the cloud copy blindly. Review it by syncing first, or confirm the overwrite explicitly. '
    + 'Nothing was uploaded.',
    'conflict',
  )
}

/** Refuse executable/dynamic configuration until the caller confirms it. */
function assertTrust(plan, provided, verb) {
  if (plan.requiresTrust !== true || provided === true) return
  const summary = plan.risks.map(entry => `${entry.path} (${entry.kinds.join(', ')})`).join(', ')
  throw new ConfigSyncError(
    `this change writes executable or dynamic configuration: ${summary}. `
    + `Review it and confirm explicitly (trustExecutable: true / the confirmation button) to ${verb}. Nothing was written.`,
    'trust-required',
  )
}

/** Whether two digest maps are exactly equal. */
function sameDigests(first, second) {
  const keys = Object.keys(first)
  if (keys.length !== Object.keys(second).length) return false
  return keys.every(key => first[key] === second[key])
}

/**
 * Serve a fresh backup as a download.
 *
 * A file download has nowhere to put the export report, so it is discarded here.
 * The export itself still drops machine-local dependency specs — the alternative
 * would be a file that breaks `pnpm install` wherever it is restored — and the
 * same report is surfaced by the upload response and by the page.
 */
function exportDownload(response, url) {
  const { backup } = exportBackupWithReport({ includeMachine: url.searchParams.get('include') === 'machine' })
  const body = `${JSON.stringify(backup, null, 2)}\n`
  const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\.\d+Z$/, 'Z')
  response.writeHead(200, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename="dsh-profile-backup-${stamp}.json"`,
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

/** Route one request. Unknown subpaths answer 404 with the same JSON shape. */
async function handleRequest(ctx, request, response) {
  try {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith(`${BASE_PATH}/`)) {
      sendJson(response, 404, { error: 'not found', code: 'notfound' })
      return
    }
    if (refuseUnadmitted(ctx, request, response)) return
    const route = url.pathname.slice(BASE_PATH.length)
    const method = request.method ?? 'GET'

    const dispatch = async () => {
    if (route === '/api/status' && method === 'GET') {
      sendJson(response, 200, statusPayload())
      return
    }
    if (route === '/api/export' && method === 'GET') {
      exportDownload(response, url)
      return
    }
    if (route === '/api/plugins' && method === 'GET') {
      sendJson(response, 200, await pluginInventory(ctx))
      return
    }
    if (route === '/api/plugins/install' && method === 'POST') {
      const body = await readJsonBody(request)
      if (body?.confirm !== true) {
        throw new ConfigSyncError('installing missing plugins requires an explicit confirmation (confirm: true)', 'invalid')
      }
      sendJson(response, 200, await installMissingPlugins(ctx))
      return
    }
    if (route === '/api/preview' && method === 'POST') {
      const body = await readJsonBody(request)
      sendJson(response, 200, { preview: planRestore(validateBackup(body?.backup)) })
      return
    }
    if (route === '/api/restore' && method === 'POST') {
      const body = await readJsonBody(request)
      if (body?.confirm !== true) {
        throw new ConfigSyncError('restoring requires an explicit confirmation', 'invalid')
      }
      const backup = validateBackup(body?.backup)
      const restorePlan = planRestore(backup)
      assertTrust(restorePlan, body?.trustExecutable === true, 'restore it')
      // Apply exactly the plan whose risks/conflicts were just checked.
      const { report } = applyRestore(backup, { plan: restorePlan })
      sendJson(response, 200, { report })
      return
    }
    if (route === '/api/undo' && method === 'POST') {
      sendJson(response, 200, { report: undoLastRestore() })
      return
    }
    if (route === '/api/file/read' && method === 'POST') {
      const body = await readJsonBody(request)
      const backup = readBackupFile(String(body?.path ?? ''))
      sendJson(response, 200, { backup, preview: planRestore(backup) })
      return
    }
    if (route === '/api/settings' && method === 'POST') {
      const body = await readJsonBody(request)
      const before = readSettings()
      const patch = {}
      if (body?.gistId !== undefined) {
        const raw = typeof body.gistId === 'string' ? body.gistId.trim() : ''
        patch.gistId = raw === '' ? null : parseGistId(raw)
      }
      if (body?.includeMachine !== undefined) patch.includeMachine = body.includeMachine === true
      if ('gistId' in patch && patch.gistId !== before.gistId) {
        // A baseline and timestamps belong to one Gist, not to the profile.
        patch.base = null
        patch.lastUpload = null
        patch.lastSync = null
      }
      const stored = writeSettings(patch)
      sendJson(response, 200, {
        cloud: {
          gistId: stored.gistId,
          includeMachine: stored.includeMachine,
          lastUpload: stored.lastUpload,
          lastSync: stored.lastSync,
          hasBase: stored.base !== null,
          baseAt: stored.base?.capturedAt ?? null,
          settingsFile: settingsPath(),
        },
      })
      return
    }
    if (route === '/api/gist/token' && method === 'POST') {
      const body = await readJsonBody(request)
      const resolved = await resolveTokenSource(body?.token)
      const account = await verifyToken(resolved.token)
      sendJson(response, 200, {
        source: resolved.source,
        login: account.login,
        scopes: account.scopes,
      })
      return
    }
    if (route === '/api/github/device/start' && method === 'POST') {
      // Returns only the local flow id, the user code, and GitHub's
      // verification URL. The device code stays on the Host.
      sendJson(response, 200, await startDeviceFlow())
      return
    }
    if (route === '/api/github/device/poll' && method === 'POST') {
      const body = await readJsonBody(request)
      sendJson(response, 200, await pollDeviceFlow(typeof body?.flowId === 'string' ? body.flowId : ''))
      return
    }
    if (route === '/api/github/disconnect' && method === 'POST') {
      const body = await readJsonBody(request)
      if (body?.confirm !== true) {
        throw new ConfigSyncError('disconnecting GitHub requires confirm: true', 'invalid')
      }
      sendJson(response, 200, disconnectGitHub())
      return
    }
    if (route === '/api/gist/upload' && method === 'POST') {
      const body = await readJsonBody(request)
      const resolved = await resolveTokenSource(body?.token)
      const settings = readSettings()
      const includeMachine = typeof body?.includeMachine === 'boolean'
        ? body.includeMachine
        : settings.includeMachine
      const { backup, dropped, droppedEntries } = exportBackupWithReport({ includeMachine })
      const content = `${JSON.stringify(backup, null, 2)}\n`
      const local = digestBackup(backup)
      const id = await targetId(body?.id)
      let ref
      let created = false
      let unchanged = false
      if (id === null) {
        ref = await createGist(resolved.token, content)
        created = true
      } else {
        // Always inspect the current remote copy before an overwrite. This is
        // the optimistic concurrency check that protects another machine's work.
        const remote = await readGist(resolved.token, id)
        const comparison = compareFor({ remoteBackup: remote.backup, ref: remote.ref, gistId: id, includeMachine, local })
        const sameAsRemote = sameDigests(local, digestBackup(remote.backup))
        if (body?.confirm !== true) assertUploadable(comparison, sameAsRemote)
        if (sameAsRemote) {
          ref = remote.ref
          unchanged = true
        } else {
          ref = await updateGist(resolved.token, id, content)
        }
      }
      const base = baseFromBackup(backup, ref.id, ref.updatedAt)
      writeSettings({
        gistId: ref.id,
        includeMachine,
        lastUpload: {
          at: now(),
          files: backup.files.length,
          bytes: Buffer.byteLength(content),
          created,
          unchanged,
          tokenSource: resolved.source,
        },
        base,
      })
      sendJson(response, 200, {
        ref,
        created,
        unchanged,
        tokenSource: resolved.source,
        bytes: Buffer.byteLength(content),
        files: backup.files.length,
        createdAt: backup.createdAt,
        backupBytes: backupBytes(backup),
        dropped,
        droppedEntries,
        comparison: compareSnapshots({ local, remote: local, base }),
      })
      return
    }
    if (route === '/api/gist/read' && method === 'POST') {
      const body = await readJsonBody(request)
      const resolved = await resolveTokenSource(body?.token)
      const id = await targetId(body?.id)
      if (id === null) throw new ConfigSyncError('no cloud backup is set up yet', 'no-cloud')
      const { ref, backup } = await readGist(resolved.token, id)
      const comparison = compareFor({
        remoteBackup: backup,
        ref,
        gistId: id,
        includeMachine: readSettings().includeMachine,
      })
      sendJson(response, 200, {
        ref,
        backup,
        preview: planRestore(backup),
        tokenSource: resolved.source,
        comparison,
      })
      return
    }
    if (route === '/api/sync' && method === 'POST') {
      const body = await readJsonBody(request)
      const resolved = await resolveTokenSource(body?.token)
      const settings = readSettings()
      const id = await targetId(body?.id)
      if (id === null) {
        throw new ConfigSyncError('there is no cloud backup yet: upload this machine first', 'no-cloud')
      }
      const { ref, backup } = await readGist(resolved.token, id)
      const local = localDigests(settings.includeMachine)
      const base = baseFor(settings, id)
      const comparison = compareSnapshots({ local, remote: digestBackup(backup), base })
      comparison.remoteUpdatedAt = ref.updatedAt ?? null
      const selection = selectSyncPaths(comparison, { confirm: body?.confirm === true })
      if (selection.blocked !== null) {
        if (selection.blocked.kind === 'conflicts') {
          throw new ConfigSyncError(
            `local and cloud both changed the same files: ${selection.blocked.paths.join(', ')}. Nothing was written. `
            + 'Confirm overwriting the local versions with the cloud copy (body.confirm: true), or upload after reviewing. You can also flush the local version to cloud.',
            'conflict',
          )
        }
        const sides = sidePaths(comparison)
        throw new ConfigSyncError(
          `this Gist has no shared baseline with this machine and the copies differ`
          + `${sides.local.length || sides.remote.length ? ` (local: ${sides.local.slice(0, 6).join(', ') || 'none'}; cloud: ${sides.remote.slice(0, 6).join(', ') || 'none'})` : ''}. `
          + 'Refusing to overwrite local files blindly. Confirm the sync explicitly (body.confirm: true) to apply the full cloud backup.',
          'conflict',
        )
      }
      const options = selection.onlyPaths === null ? {} : { onlyPaths: selection.onlyPaths }
      const restorePlan = planRestore(backup, options)
      assertTrust(restorePlan, body?.trustExecutable === true, 'sync them')
      const { report, undoDir: snapshot } = applyRestore(backup, { ...options, plan: restorePlan })
      const newBase = preserveUnresolvedDeletions(
        baseFromBackup(backup, ref.id, ref.updatedAt),
        base,
        selection.unresolvedDeletions ?? [],
      )
      writeSettings({
        gistId: ref.id,
        lastSync: {
          at: now(),
          files: report.restored,
          counts: report.counts,
          source: 'gist',
          remoteUpdatedAt: ref.updatedAt ?? null,
        },
        base: newBase,
      })
      sendJson(response, 200, { ref, report, tokenSource: resolved.source, undoDir: snapshot })
      return
    }
    sendJson(response, 404, { error: `no such route: ${route}`, code: 'notfound' })
    }
    if (SERIALIZED_ROUTES.has(`${method} ${route}`)) {
      await withProfileLock(profileRoot(), dispatch)
    } else {
      await dispatch()
    }
  } catch (error) {
    sendJson(response, statusOf(error), describeError(error))
  }
}
