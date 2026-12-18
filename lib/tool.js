/**
 * The agent-facing half of the same operations the settings page exposes: one
 * `config_backup` tool whose actions call the same backup, sync, Gist, and
 * plugin functions as the HTTP routes, so both callers share every guarantee.
 *
 * Deliberate limits:
 * - No token parameter: a token never has to enter model context or a tool
 *   call log. Uploads use DSH_GITHUB_TOKEN/GITHUB_TOKEN or a signed-in `gh`.
 * - `export` writes inside this plugin's own directory in the profile.
 * - `restore` reads a file only from inside the DSH home directory; importing an
 *   arbitrary path stays a user action on the settings page.
 * - Executable/dynamic configuration and conflicted overwrites require explicit
 *   `trustExecutable` / `confirm` arguments.
 */
import {
  applyRestore, backupBytes, collectProfileFiles, exportBackupWithReport, planRestore, profileName, profileRoot,
  profileSource, readBackupFile, undoLastRestore, undoStatus, writeExportFile,
} from './backup.js'
import { createGist, parseGistId, readGist, resolveTokenSource, updateGist } from './gist.js'
import { ConfigSyncError } from './errors.js'
import { discoverStoredGistId } from './github-oauth.js'
import { withProfileLock } from './lock.js'
import { readSettings, writeSettings } from './store.js'
import {
  baseFromBackup, compareSnapshots, digestBackup, preserveUnresolvedDeletions, selectSyncPaths,
} from './sync.js'

/** Actions this tool accepts. */
const ACTIONS = ['status', 'export', 'gist_upload', 'gist_read', 'restore', 'undo']

/** Tool definition handed to the host's tool registry. */
const DEFINITION = {
  name: 'config_backup',
  description: [
    "Upload, download, and restore this DSH profile's configuration — the same backup the Config backup settings page writes.",
    'Actions: status (what a backup would carry and how it compares), export (write a backup JSON into the DSH home),',
    'gist_upload (back up to an unlisted GitHub Gist), gist_read (download a backup from a Gist and report what restoring would change),',
    'restore (apply a backup from a Gist or from a file inside the DSH home), undo (revert the last restore).',
    'Uses DSH_GITHUB_TOKEN/GITHUB_TOKEN or a signed-in gh CLI; tokens are never accepted as tool arguments.',
    'Three-way comparison tracks local and cloud changes since the last shared baseline; conflicting overwrites need confirm: true.',
    'Executable files, suppliers code, and YAML with !!js need trustExecutable: true after reviewing the plan.',
    'Installed plugins and their dependencies are never part of a backup: after a restore that adds plugins, review and install them from the plugins page and restart DSH.',
  ].join(' '),
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ACTIONS, description: 'What to do.' },
      gistId: {
        type: 'string',
        description: 'Gist id or gist.github.com link. Omit to use the Gist this profile remembers, or, on the first gist_upload, to create one.',
      },
      path: {
        type: 'string',
        description: 'export: optional file name inside the export folder. gist_read/restore: a backup file path inside the DSH home directory. Ignored otherwise.',
      },
      includeMachine: {
        type: 'boolean',
        description: "Also carry this machine's local usage counters (data/usage.json). Default false.",
      },
      apply: {
        type: 'boolean',
        description: 'For gist_read and restore: write the changes. Without it they only report the plan.',
      },
      confirm: {
        type: 'boolean',
        description: 'Explicitly allow overwriting the remote copy on gist_upload, or overwriting local conflicts on a Gist restore after reviewing the plan.',
      },
      trustExecutable: {
        type: 'boolean',
        description: 'Explicitly allow applying executable/dynamic configuration (JS/TS/shell/suppliers/!!js YAML) listed in the plan.',
      },
    },
    required: ['action'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: { type: 'string', description: 'Human-readable result.' },
      },
      required: ['summary'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
  },
  async execute(args) {
    return withProfileLock(profileRoot(), async () => {
    const action = String(args?.action ?? '')
    if (!ACTIONS.includes(action)) throw new ConfigSyncError(`unknown action: ${action}`, 'invalid')
    const includeMachine = args?.includeMachine === true
    if (action === 'status') return { summary: statusText() }
    if (action === 'export') {
      const { backup } = exportBackupWithReport({ includeMachine })
      const target = writeExportFile(backup, args?.path === undefined ? undefined : String(args.path))
      return { summary: `Wrote ${backup.files.length} files to ${target}. Read it from there; the backup body is not echoed here.` }
    }
    if (action === 'gist_upload') {
      const resolved = await resolveTokenSource()
      const settings = readSettings()
      const machineChoice = typeof args?.includeMachine === 'boolean' ? args.includeMachine : settings.includeMachine === true
      const { backup, dropped, droppedEntries } = exportBackupWithReport({ includeMachine: machineChoice })
      const content = `${JSON.stringify(backup, null, 2)}\n`
      const local = digestBackup(backup)
      const rawId = args?.gistId === undefined ? '' : String(args.gistId).trim()
      let id = rawId === '' ? settings.gistId : parseGistId(rawId)
      if (id === null && rawId === '' && settings.oauth !== null) id = await discoverStoredGistId()
      let ref
      let created = false
      let unchanged = false
      if (id === null) {
        ref = await createGist(resolved.token, content)
        created = true
      } else {
        const remote = await readGist(resolved.token, id)
        const base = settings.base !== null && settings.base.gistId === id ? settings.base : null
        const comparison = compareSnapshots({ local, remote: digestBackup(remote.backup), base })
        const same = sameDigests(local, digestBackup(remote.backup))
        if (!same && args?.confirm !== true) {
          const remoteChanged = comparison.baseAvailable
            ? [...new Set([...comparison.remoteChanged, ...comparison.conflicts])]
            : [...new Set([...comparison.remoteOnly, ...comparison.different])]
          if (remoteChanged.length > 0 || !comparison.baseAvailable) {
            throw new ConfigSyncError(
              `the cloud copy differs from this machine and overwriting it needs explicit confirmation. `
              + `${remoteChanged.length ? `Changed on cloud: ${remoteChanged.join(', ')}. ` : ''}`
              + 'Sync/read it first, or call gist_upload with confirm: true to overwrite the cloud copy.',
              'conflict',
            )
          }
        }
        if (same) {
          ref = remote.ref
          unchanged = true
        } else {
          ref = await updateGist(resolved.token, id, content)
        }
      }
      writeSettings({
        gistId: ref.id,
        includeMachine: machineChoice,
        lastUpload: {
          at: new Date().toISOString(),
          files: backup.files.length,
          bytes: Buffer.byteLength(content),
          created,
          unchanged,
          tokenSource: resolved.source,
        },
        base: baseFromBackup(backup, ref.id, ref.updatedAt),
      })
      return {
        summary: [
          unchanged
            ? `The cloud copy already matches this machine (${backup.files.length} files); nothing was overwritten.`
            : `${id === null ? 'Created' : 'Updated'} an unlisted Gist with ${backup.files.length} files (${Buffer.byteLength(content)} bytes).`,
          `id: ${ref.id}`,
          `link: ${ref.htmlUrl}`,
          `token source: ${resolved.source}.`,
          droppedEntries === 0
            ? 'No dependency was left out: everything in the manifest survives the move.'
            : `Left out ${droppedEntries} machine-local ${droppedEntries === 1 ? 'dependency' : 'dependencies'}: ${dropped.map(entry => `${entry.name} (${entry.spec})`).join(', ')}. A restore elsewhere keeps whatever it already has for them.`,
          'Note: an unlisted Gist is not private — anyone with the link can read it, so do not post it publicly.',
        ].join('\n'),
      }
    }
    if (action === 'gist_read' || action === 'restore') {
      const rawId = args?.gistId === undefined ? '' : String(args.gistId).trim()
      const rawPath = args?.path === undefined ? '' : String(args.path).trim()
      let backup
      let origin
      const remembered = readSettings()
      if (rawId !== '' || (rawPath === '' && (remembered.gistId !== null || remembered.oauth !== null))) {
        // An explicit id wins; otherwise the remembered cloud copy is used.
        const resolved = await resolveTokenSource()
        let target = rawId === '' ? remembered.gistId : parseGistId(rawId)
        if (target === null && rawId === '' && remembered.oauth !== null) target = await discoverStoredGistId()
        if (target === null) throw new ConfigSyncError('gistId or path is required for this action', 'invalid')
        const read = await readGist(resolved.token, target)
        backup = read.backup
        origin = `Gist ${read.ref.id}`
        if (args?.apply === true) {
          const settings = readSettings()
          const machineChoice = args?.includeMachine === undefined ? settings.includeMachine : includeMachine
          const localBackup = exportBackupWithReport({ includeMachine: machineChoice, scanSecrets: false }).backup
          const base = settings.base !== null && settings.base.gistId === read.ref.id ? settings.base : null
          const comparison = compareSnapshots({ local: digestBackup(localBackup), remote: digestBackup(backup), base })
          const selection = selectSyncPaths(comparison, { confirm: args?.confirm === true })
          if (selection.blocked !== null) {
            const paths = selection.blocked.kind === 'conflicts'
              ? selection.blocked.paths
              : [...new Set([...comparison.different, ...comparison.localOnly, ...comparison.remoteOnly])]
            throw new ConfigSyncError(
              `the cloud copy and this machine need an explicit overwrite decision${paths.length ? ` (${paths.slice(0, 12).join(', ')})` : ''}. `
              + 'Read the plan first (apply: false), then pass confirm: true to apply the cloud copy over conflicting local files.',
              'conflict',
            )
          }
          const options = selection.onlyPaths === null ? {} : { onlyPaths: selection.onlyPaths }
          const plan = planRestore(backup, options)
          assertToolTrust(plan, args)
          const { report } = applyRestore(backup, { ...options, plan })
          const newBase = preserveUnresolvedDeletions(
            baseFromBackup(backup, read.ref.id, read.ref.updatedAt),
            base,
            selection.unresolvedDeletions ?? [],
          )
          writeSettings({
            gistId: read.ref.id,
            includeMachine: machineChoice,
            lastSync: {
              at: new Date().toISOString(),
              files: report.restored,
              counts: report.counts,
              source: 'gist',
              remoteUpdatedAt: read.ref.updatedAt ?? null,
            },
            base: newBase,
          })
          return {
            summary: [
              `Restored ${report.restored} changed file(s) from ${origin} (${report.counts.identical} already identical).`,
              report.dropped.length === 0
                ? 'Nothing in the backup was skipped.'
                : `Skipped, never written here: ${report.dropped.map(entry => `${entry.path} [${entry.code}]`).join(', ')}.`,
              report.manifest === null || (report.manifest.dependenciesAdded.length === 0 && report.manifest.bundlesAdded.length === 0)
                ? 'No new plugins are required by this backup.'
                : `Plugins added by this backup: ${[...report.manifest.dependenciesAdded, ...report.manifest.bundlesAdded].join(', ')} — review and install them from the plugins page.`,
              report.undoDir === null ? 'No files changed.' : `Undo snapshot: ${report.undoDir} (use action "undo" to revert).`,
              report.restored > 0 ? 'Restart DSH to activate the restored configuration.' : '',
            ].filter(Boolean).join('\n'),
          }
        }
      } else if (rawPath !== '') {
        backup = readBackupFile(rawPath)
        origin = rawPath
      } else {
        throw new ConfigSyncError('gistId or path is required for this action', 'invalid')
      }
      const plan = planRestore(backup)
      if (args?.apply !== true) return { summary: `${planText(plan, origin)}\nNothing was written: pass apply: true to restore${plan.requiresTrust ? ' and trustExecutable: true to allow its executable/dynamic files' : ''}.` }
      assertToolTrust(plan, args)
      const { report } = applyRestore(backup, { plan })
      return {
        summary: [
          `Restored ${report.restored} changed file(s) from ${origin} (${report.counts.identical} already identical).`,
          report.dropped.length === 0
            ? 'Nothing in the backup was skipped.'
            : `Skipped, never written here: ${report.dropped.map(entry => `${entry.path} [${entry.code}]`).join(', ')}.`,
          report.manifest === null || (report.manifest.dependenciesAdded.length === 0 && report.manifest.bundlesAdded.length === 0)
            ? 'No new plugins are required by this backup.'
            : `Plugins added by this backup: ${[...report.manifest.dependenciesAdded, ...report.manifest.bundlesAdded].join(', ')} — review and install them from the plugins page.`,
          report.undoDir === null ? 'No files changed.' : `Undo snapshot: ${report.undoDir} (use action "undo" to revert).`,
          report.restored > 0 ? 'Restart DSH to activate the restored configuration.' : '',
        ].filter(Boolean).join('\n'),
      }
    }
    const report = undoLastRestore()
    return { summary: `Reverted ${report.reverted} files from the undo snapshot ${report.stamp}. Restart DSH to activate.` }
    })
  },
}

/** Refuse executable/dynamic configuration until the caller confirms it. */
function assertToolTrust(plan, args) {
  if (plan.requiresTrust !== true || args?.trustExecutable === true) return
  const summary = plan.risks.map(entry => `${entry.path} (${entry.kinds.join(', ')})`).join(', ')
  throw new ConfigSyncError(
    `this restore writes executable or dynamic configuration: ${summary}. `
    + 'Review the plan with apply: false, then pass trustExecutable: true explicitly. Nothing was written.',
    'trust-required',
  )
}

/** Whether two digest maps are exactly equal. */
function sameDigests(first, second) {
  const keys = Object.keys(first)
  if (keys.length !== Object.keys(second).length) return false
  return keys.every(key => first[key] === second[key])
}

/** Profile summary as text. */
function statusText() {
  const root = profileRoot()
  const { backup, dropped } = exportBackupWithReport({})
  const undo = undoStatus()
  const settings = readSettings()
  return [
    `Profile ${profileName()} at ${root} (found via ${profileSource()}).`,
    `${backup.files.length} files, ${backupBytes(backup)} bytes, ${collectProfileFiles(root).excluded.length} excluded.`,
    dropped.length === 0
      ? 'No machine-local dependency would be left out of an upload.'
      : `An upload would leave out ${dropped.length} machine-local ${dropped.length === 1 ? 'dependency' : 'dependencies'}: ${dropped.map(entry => `${entry.name} (${entry.spec})`).join(', ')}.`,
    settings.gistId === null ? 'No cloud copy yet; gist_upload creates one.' : `Cloud copy: Gist ${settings.gistId}${settings.base === null ? ' (no shared baseline yet)' : ' (baseline recorded)'}.`,
    settings.lastUpload === null ? 'Never uploaded.' : `Last upload ${settings.lastUpload.at} (${settings.lastUpload.files} files).`,
    settings.lastSync === null ? 'Never synced here.' : `Last sync ${settings.lastSync.at} (${settings.lastSync.files} files).`,
    undo === null ? 'No restore to undo.' : `A restore from ${undo.stamp} can still be undone.`,
    'Plugins are never part of a backup. After a restore, review and install what the manifest names and restart DSH.',
  ].join('\n')
}

/** Restore plan as text, so the model sees exactly what would change. */
function planText(plan, origin) {
  const lines = [
    `Backup from ${origin}: profile ${plan.sourceProfile}, created ${plan.createdAt}.`,
    `Restoring it would add ${plan.counts.add}, overwrite ${plan.counts.overwrite}, merge ${plan.counts.merge}, and leave ${plan.counts.identical} unchanged.`,
    `Changed files: ${plan.files.filter(file => file.status !== 'identical').map(file => `${file.path} (${file.status})`).join(', ') || 'none'}`,
  ]
  if (plan.manifest !== null && plan.manifest.dependenciesAdded.length > 0) {
    lines.push(`Dependencies this backup adds: ${plan.manifest.dependenciesAdded.join(', ')} — they need a plugin install afterwards.`)
  }
  if (plan.risks.length > 0) {
    lines.push(`Executable/dynamic configuration requiring trustExecutable: ${plan.risks.map(entry => `${entry.path} (${entry.kinds.join(', ')})`).join(', ')}.`)
  }
  if (plan.dropped.length > 0) {
    lines.push(`Ignored (never written here): ${plan.dropped.map(entry => `${entry.path} [${entry.code}]`).join(', ')}.`)
  }
  if (plan.droppedEntries > 0) lines.push(`${plan.droppedEntries} excluded entries were ignored.`)
  return lines.join('\n')
}

/** Register the tool; the returned disposer unregisters it. */
export function registerTool(ctx) {
  const tools = ctx.get('tools')
  if (tools === undefined || tools === null) return () => {}
  return tools.register(DEFINITION)
}
