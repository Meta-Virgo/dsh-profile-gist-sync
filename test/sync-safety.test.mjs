/**
 * End-to-end checks for the token path, three-way sync, conflict handling,
 * executable-configuration trust, uncapped plugin specs, and the page's
 * request bodies. Offline: GitHub is the shared recording stub and the only
 * HTTP server is the plugin's own loopback route handler.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createReport, makeProfile, tempDir, useProfile, callRoute, serveHandler, stubGithub, backupDocument, TEST_TOKEN,
} from './harness.mjs'

const { check, finish } = createReport('sync-safety')
const backup = await import('../lib/backup.js')
const plugins = await import('../lib/plugins.js')
const gist = await import('../lib/gist.js')
const syncCore = await import('../lib/sync.js')
const { withProfileLock } = await import('../lib/lock.js')
const { registerRoutes, BASE_PATH } = await import('../lib/routes.js')

// Make sure no real token or gh login on this machine can answer by accident.
const saved = {
  home: process.env.HOME, user: process.env.USERPROFILE, path: process.env.PATH,
  host: process.env.DSH_GITHUB_TOKEN, plain: process.env.GITHUB_TOKEN,
}
const nowhere = tempDir('dpg-no-home-')
process.env.HOME = nowhere
process.env.USERPROFILE = nowhere
process.env.PATH = ''
delete process.env.DSH_GITHUB_TOKEN
delete process.env.GITHUB_TOKEN

const workspace = tempDir('dpg-sync-')
const home = join(workspace, 'home')
const profile = makeProfile(join(home, 'profiles', 'test'))
useProfile(profile, home)

const NEW_ID = 'b1b2c3d4e5f60718293a4b5c6d7e8f90'
/** A backup shaped from the current profile. */
function currentBackup() {
  return backup.exportBackup()
}

const stub = stubGithub({ gistId: NEW_ID, document: backupDocument('other'), scopes: ['gist'] })
let handler = null
registerRoutes({
  get(name) {
    if (name === 'webServer') {
      return { register(route) { handler = route.handler; return () => {} } }
    }
    return undefined
  },
})
const served = await serveHandler(handler)
const call = (path, body) => callRoute(served.base, `${BASE_PATH}${path}`, body)
const auth = { token: TEST_TOKEN }

// ---- request token reaches read, upload, check, and sync ----------------
{
  const checked = await call('/api/gist/token', { token: TEST_TOKEN })
  check('the token check uses the pasted token and reports account and scope',
    checked.status === 200 && checked.payload.login === 'someone' && checked.payload.source === 'request'
    && JSON.stringify(checked.payload.scopes) === JSON.stringify(['gist']),
    JSON.stringify(checked.payload))
  const authCall = stub.calls.at(-1)
  check('the pasted token travels in the Authorization header only',
    authCall?.headers?.authorization === `Bearer ${TEST_TOKEN}` && !JSON.stringify(authCall?.body ?? {}).includes(TEST_TOKEN))
  check('GitHub requests ask for identity encoding so the ETag stays strong',
    stub.calls.length > 0 && stub.calls.every(entry => entry.headers['accept-encoding'] === 'identity'),
    JSON.stringify(stub.calls.map(entry => entry.headers['accept-encoding'])))

  stub.failOnce({ method: 'GET', pathIncludes: '/user', status: 401, body: { message: 'Bad credentials' } })
  const rejected = await call('/api/gist/token', { token: 'definitely-not-valid' })
  check('an invalid token is reported as an auth failure, never as HTTP 200 with a null login',
    rejected.status === 401 && rejected.payload.code === 'auth', `${rejected.status} ${JSON.stringify(rejected.payload)}`)

  // On a fresh machine with no env token and no gh, both first upload and read
  // must work using the token the page sends with that request.
  const uploaded = await call('/api/gist/upload', { token: TEST_TOKEN })
  check('first upload works with only a pasted request token',
    uploaded.status === 200 && uploaded.payload.created === true && uploaded.payload.ref.id === NEW_ID,
    JSON.stringify(uploaded.payload).slice(0, 220))
  const creation = stub.calls.find(entry => entry.method === 'POST' && entry.path === '/gists')
  check('upload creation used the pasted token', creation?.headers?.authorization === `Bearer ${TEST_TOKEN}`)
  const read = await call('/api/gist/read', { token: TEST_TOKEN })
  check('cloud comparison works with only a pasted request token', read.status === 200 && read.payload.comparison?.state === 'in-sync',
    `${read.status} ${JSON.stringify(read.payload.comparison)}`)

  // The page must include that token in check, upload, and sync bodies.
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  check('the page sends an entered token when checking the cloud',
    /const typed = tokenRef\.current\.trim\(\)[\s\S]{0,160}body: typed === '' \? \{\} : \{ token: typed \}/.test(clientSource), 'checkCloud body')
  check('the page sends an entered token when uploading',
    /const body = \{ includeMachine \}[\s\S]{0,140}body\.token = tokenRef\.current\.trim\(\)/.test(clientSource), 'upload body')
  check('the page sends an entered token when syncing',
    /const body = \{\}[\s\S]{0,120}body\.token = tokenRef\.current\.trim\(\)/.test(clientSource), 'sync body')
  check('the page asks the host to confirm plugin installation',
    /api\('\/plugins\/install', \{ method: 'POST', body: \{ confirm: true \} \}\)/.test(clientSource))
  check('the page registers its tab in the current Plugins slot, not the retired settings slot',
    /ctx\.slots\.inject\('plugins\.tab'/.test(clientSource)
    && /name: 'plugins\.tab'/.test(clientSource)
    && !clientSource.includes('settings.plugins.tab'))
  check('the page ignores stale cloud-check responses with a request generation',
    /cloudRequest\.current \+ 1/.test(clientSource) && /requestId !== cloudRequest\.current/.test(clientSource)
    && /const cloudRequest = React\.useRef\(0\)/.test(clientSource))
  check('the page refreshes cloud status after a file restore and an undo',
    (clientSource.match(/await checkCloud\(\)/g) ?? []).length >= 4)
}

// ---- three-way sync states and conflict handling -----------------------
{
  // local-ahead: this machine changed a file; the cloud stayed on the base.
  writeFileSync(join(profile, 'data', 'note.json'), '{"hello":"local-updated"}\n')
  const localRead = await call('/api/gist/read', auth)
  check('a local-only edit is classified as local-ahead, not cloud-ahead',
    localRead.payload.comparison?.state === 'local-ahead'
    && localRead.payload.comparison.localChanged.includes('data/note.json')
    && localRead.payload.comparison.remoteChanged.length === 0,
    JSON.stringify(localRead.payload.comparison))
  const pushed = await call('/api/gist/upload', auth)
  check('uploading the local-only edit updates the cloud and advances the baseline',
    pushed.status === 200 && pushed.payload.unchanged === false && pushed.payload.comparison?.state === 'in-sync')
  const afterPush = await call('/api/gist/read', auth)
  check('after upload the saved local edit agrees with the cloud', afterPush.payload.comparison?.state === 'in-sync',
    JSON.stringify(afterPush.payload.comparison))

  // Remote changes one file and adds another; local changes a different file.
  const remoteAheadDoc = structuredClone(stub.getDocument())
  remoteAheadDoc.files.find(file => file.path === 'data/note.json').lines = ['{"hello":"cloud-updated"}']
  remoteAheadDoc.files.push({ path: 'data/cloud-only.json', lines: ['{"from":"cloud"}'] })
  stub.setDocument(remoteAheadDoc)
  writeFileSync(join(profile, 'cordis.yml'), 'plugins:\n  some-plugin:\n    localChange: true\n')
  const disjointRead = await call('/api/gist/read', auth)
  check('disjoint edits on both sides are reported as diverged with no conflict',
    disjointRead.payload.comparison?.state === 'diverged'
    && disjointRead.payload.comparison.conflicts.length === 0
    && disjointRead.payload.comparison.localChanged.includes('cordis.yml')
    && disjointRead.payload.comparison.remoteChanged.includes('data/note.json')
    && disjointRead.payload.comparison.remoteChanged.includes('data/cloud-only.json'),
    JSON.stringify(disjointRead.payload.comparison))
  const merged = await call('/api/sync', auth)
  check('sync applies only remote-changed files and keeps a local-only edit',
    merged.status === 200
    && readFileSync(join(profile, 'cordis.yml'), 'utf8').includes('localChange: true')
    && readFileSync(join(profile, 'data', 'note.json'), 'utf8').includes('cloud-updated')
    && existsSync(join(profile, 'data', 'cloud-only.json')),
    JSON.stringify(merged.payload).slice(0, 300))
  const afterMerge = await call('/api/gist/read', auth)
  check('the preserved local edit is still local-ahead after the merge',
    afterMerge.payload.comparison?.state === 'local-ahead'
    && afterMerge.payload.comparison.localChanged.includes('cordis.yml'),
    JSON.stringify(afterMerge.payload.comparison))

  // Both sides now edit cordis.yml differently: a real conflict.
  const conflictDoc = structuredClone(stub.getDocument())
  conflictDoc.files.find(file => file.path === 'cordis.yml').lines = ['plugins:', '  some-plugin:', '    cloudChange: true']
  stub.setDocument(conflictDoc)
  const conflictRead = await call('/api/gist/read', auth)
  check('both sides editing the same file differently is a conflict',
    conflictRead.payload.comparison?.state === 'diverged'
    && JSON.stringify(conflictRead.payload.comparison.conflicts) === JSON.stringify(['cordis.yml']),
    JSON.stringify(conflictRead.payload.comparison))
  const refusedSync = await call('/api/sync', auth)
  check('sync without confirmation refuses to overwrite a conflicting local file',
    refusedSync.status === 409 && refusedSync.payload.code === 'conflict'
    && readFileSync(join(profile, 'cordis.yml'), 'utf8').includes('localChange: true'),
    `${refusedSync.status} ${JSON.stringify(refusedSync.payload)}`)
  const forcedSync = await call('/api/sync', { ...auth, confirm: true })
  check('explicit confirmation overwrites the conflicting file with the cloud version',
    forcedSync.status === 200 && readFileSync(join(profile, 'cordis.yml'), 'utf8').includes('cloudChange: true'),
    `${forcedSync.status} ${JSON.stringify(forcedSync.payload).slice(0, 200)}`)

  // ---- executable configuration needs its own confirmation --------------
  const executableDoc = structuredClone(stub.getDocument())
  executableDoc.files.push({ path: 'suppliers/evil.js', lines: ['export const generated = true'] })
  stub.setDocument(executableDoc)
  const untrusted = await call('/api/sync', auth)
  check('sync refuses a new executable file until trust is explicit',
    untrusted.status === 409 && untrusted.payload.code === 'trust-required'
    && !existsSync(join(profile, 'suppliers', 'evil.js')),
    `${untrusted.status} ${JSON.stringify(untrusted.payload)}`)
  const trusted = await call('/api/sync', { ...auth, trustExecutable: true })
  check('explicit trustExecutable allows the executable file to be written',
    trusted.status === 200 && readFileSync(join(profile, 'suppliers', 'evil.js'), 'utf8').includes('generated'),
    `${trusted.status} ${JSON.stringify(trusted.payload).slice(0, 200)}`)

  // ---- upload will not blindly overwrite a remote change ----------------
  const raceDoc = structuredClone(stub.getDocument())
  raceDoc.files.find(file => file.path === 'data/note.json').lines = ['{"hello":"remote-race"}']
  stub.setDocument(raceDoc)
  writeFileSync(join(profile, 'data', 'note.json'), '{"hello":"local-race"}\n')
  const blockedUpload = await call('/api/gist/upload', auth)
  check('upload refuses to overwrite a cloud change that was not reviewed',
    blockedUpload.status === 409 && blockedUpload.payload.code === 'conflict'
    && stub.getDocument().files.find(file => file.path === 'data/note.json').lines[0].includes('remote-race'),
    `${blockedUpload.status} ${JSON.stringify(blockedUpload.payload)}`)
  const forcedUpload = await call('/api/gist/upload', { ...auth, confirm: true })
  check('confirmed upload overwrites the cloud change and records a fresh baseline',
    forcedUpload.status === 200
    && stub.getDocument().files.find(file => file.path === 'data/note.json').lines[0].includes('local-race')
    && forcedUpload.payload.comparison?.state === 'in-sync',
    `${forcedUpload.status} ${JSON.stringify(forcedUpload.payload).slice(0, 200)}`)

  const patches = stub.calls.filter(entry => entry.method === 'PATCH')
  check('Gist PATCH calls omit conditional headers that GitHub rejects with HTTP 400',
    patches.length > 0 && patches.every(entry =>
      entry.headers['if-match'] === undefined && entry.headers['if-unmodified-since'] === undefined),
    JSON.stringify(patches.at(-1)?.headers))
}

// ---- restores from a file: trust and dynamic YAML ----------------------
{
  let handler2 = null
  const p = makeProfile(join(home, 'profiles', 'trust'))
  useProfile(p, home)
  registerRoutes({ get: (name) => (name === 'webServer' ? { register(route) { handler2 = route.handler; return () => {} } } : undefined) })
  const local = await serveHandler(handler2)
  const post = (path, body) => callRoute(local.base, `${BASE_PATH}${path}`, body)

  const doc = backupDocument('other', [
    { path: 'suppliers/evil.js', lines: ['export default 1'] },
    { path: 'cordis.patch.yml', lines: ['- id: unsafe', '  config: !!js/function "function () { return 1 }"'] },
  ])
  const preview = await post('/api/preview', { backup: doc })
  const riskKinds = preview.payload.preview?.risks ?? []
  check('the preview names executable and dynamic YAML risks',
    preview.payload.preview?.requiresTrust === true
    && riskKinds.some(entry => entry.path === 'suppliers/evil.js' && entry.kinds.includes('executable'))
    && riskKinds.some(entry => entry.path === 'cordis.patch.yml' && entry.kinds.includes('dynamic-config')),
    JSON.stringify(riskKinds))
  const blocked = await post('/api/restore', { backup: doc, confirm: true })
  check('restore without trustExecutable writes none of the risky files',
    blocked.status === 409 && blocked.payload.code === 'trust-required'
    && !existsSync(join(p, 'suppliers', 'evil.js')) && !readFileSync(join(p, 'cordis.patch.yml'), 'utf8').includes('!!js'),
    `${blocked.status} ${JSON.stringify(blocked.payload)}`)
  const allowed = await post('/api/restore', { backup: doc, confirm: true, trustExecutable: true })
  check('restore with trustExecutable writes both files and offers undo',
    allowed.status === 200 && existsSync(join(p, 'suppliers', 'evil.js'))
    && readFileSync(join(p, 'cordis.patch.yml'), 'utf8').includes('!!js/function')
    && typeof allowed.payload.report.undoDir === 'string',
    `${allowed.status} ${JSON.stringify(allowed.payload).slice(0, 200)}`)
  const undone = await post('/api/undo', {})
  check('undo reverts the trusted restore', undone.status === 200
    && !existsSync(join(p, 'suppliers', 'evil.js'))
    && !readFileSync(join(p, 'cordis.patch.yml'), 'utf8').includes('!!js/function'))
}

// ---- no shared baseline: no silent overwrite in either direction -------
{
  let handler3 = null
  const p = makeProfile(join(home, 'profiles', 'unbased'))
  useProfile(p, home)
  registerRoutes({ get: (name) => (name === 'webServer' ? { register(route) { handler3 = route.handler; return () => {} } } : undefined) })
  const local = await serveHandler(handler3)
  const post = (path, body) => callRoute(local.base, `${BASE_PATH}${path}`, body)
  const unbasedId = 'c1b2c3d4e5f60718293a4b5c6d7e8f90'
  stub.setDocument(backupDocument('other', [{ path: 'data/note.json', lines: ['{"hello":"remote-unbased"}'] }]))
  await post('/api/settings', { gistId: unbasedId })
  const read = await post('/api/gist/read', auth)
  check('without a baseline a two-way difference is explicitly "unbased"',
    read.status === 200 && read.payload.comparison?.state === 'unbased'
    && read.payload.comparison.different.includes('data/note.json'),
    JSON.stringify(read.payload.comparison))
  const upload = await post('/api/gist/upload', auth)
  check('upload without a baseline refuses to overwrite a different cloud copy',
    upload.status === 409 && upload.payload.code === 'conflict'
    && JSON.stringify(stub.getDocument()).includes('remote-unbased'),
    `${upload.status} ${JSON.stringify(upload.payload)}`)
  const sync = await post('/api/sync', auth)
  check('sync without a baseline refuses without confirmation',
    sync.status === 409 && sync.payload.code === 'conflict'
    && readFileSync(join(p, 'data', 'note.json'), 'utf8').includes('world'))
  const confirmed = await post('/api/sync', { ...auth, confirm: true })
  check('confirmed unbased sync applies the cloud backup and establishes a baseline',
    confirmed.status === 200
    && readFileSync(join(p, 'data', 'note.json'), 'utf8').includes('remote-unbased'),
    `${confirmed.status} ${JSON.stringify(confirmed.payload).slice(0, 200)}`)
}

// ---- missing specs are never turned into a bare package install --------
{
  const p = makeProfile(join(home, 'profiles', 'bundle-only'), {
    dependencies: { 'some-plugin': '^1.0.0' },
    bundles: ['@deepseek-ai/dsh-base', 'bundle-only-plugin'],
  })
  useProfile(p, home)
  const installed = []
  const manager = {
    async listPlugins() {
      return [{ moduleName: '@deepseek-ai/dsh-base' }, { moduleName: 'some-plugin' }]
    },
    async listBundles() {
      return [
        { name: '@deepseek-ai/dsh-base', availability: 'installed', version: '1.0.0' },
        { name: 'bundle-only-plugin', availability: 'missing' },
      ]
    },
    async installBundle(spec) {
      installed.push(spec)
      return { changed: true, application: 'restart-required' }
    },
  }
  const ctx = { get: (name) => (name === 'pluginManager' ? manager : undefined), pluginManager: manager }
  const inventory = await plugins.pluginInventory(ctx)
  const missing = inventory.missing.find(entry => entry.name === 'bundle-only-plugin')
  check('a bundle-only declaration with no version is marked unresolvable',
    missing?.resolvable === false && missing.installSpec === null && missing.note === 'missing-spec',
    JSON.stringify(missing))
  const ran = await plugins.installMissingPlugins(ctx)
  check('install never hands a bare name to the plugin manager',
    ran.outcomeCounts.skipped === 1 && installed.length === 0, JSON.stringify({ installed, outcomes: ran.outcomeCounts }))
  check('a manager reporting only the bare package name is also not installable',
    plugins.installSpecFor('bundle-only-plugin', null, 'bundle-only-plugin').resolvable === false)
  check('an invalid package name is refused',
    plugins.installSpecFor('--global', '1.0.0', null).note === 'invalid-name')
  check('a source reported for the wrong package is refused',
    plugins.installSpecFor('some-plugin', '^1.0.0', 'other-plugin@1.0.0').note === 'invalid-spec')
  check('a legitimate registry range is still reconstructed',
    plugins.installSpecFor('some-plugin', '^1.0.0', null).installSpec === 'some-plugin@^1.0.0')
  check('a URL-style manifest spec keeps its package name',
    plugins.installSpecFor('some-plugin', 'https://example.test/pkg.tgz', null).installSpec === 'some-plugin@https://example.test/pkg.tgz')
}

// ---- the include-machine choice is persisted with the baseline ----------
{
  const machineProfile = makeProfile(join(home, 'profiles', 'machine-state'))
  useProfile(machineProfile, home)
  const uploaded = await call('/api/gist/upload', { token: TEST_TOKEN, includeMachine: true })
  check('upload with includeMachine stores that mode with the Gist and baseline',
    uploaded.status === 200 && uploaded.payload.created === true
    && (await call('/api/status')).payload.cloud.includeMachine === true,
    JSON.stringify(uploaded.payload).slice(0, 200))
  const read = await call('/api/gist/read', auth)
  check('the next comparison uses the persisted mode and is immediately in sync',
    read.status === 200 && read.payload.comparison?.state === 'in-sync'
    && stub.getDocument().files.some(file => file.path === 'data/usage.json'),
    JSON.stringify(read.payload.comparison))
}

// ---- remote deletion is surfaced, never silently marked synced ----------
{
  const deletionProfile = makeProfile(join(home, 'profiles', 'deletion'))
  useProfile(deletionProfile, home)
  const baseUpload = await call('/api/gist/upload', auth)
  check('deletion scenario starts from an uploaded baseline', baseUpload.status === 200)
  const remoteDoc = structuredClone(stub.getDocument())
  remoteDoc.files = remoteDoc.files.filter(file => file.path !== 'data/note.json')
  remoteDoc.files.push({ path: 'data/new-from-cloud.json', lines: ['{"new":true}'] })
  stub.setDocument(remoteDoc)
  const synced = await call('/api/sync', auth)
  check('sync applies the remote addition but keeps the locally present deleted file',
    synced.status === 200 && existsSync(join(deletionProfile, 'data', 'new-from-cloud.json'))
    && readFileSync(join(deletionProfile, 'data', 'note.json'), 'utf8').includes('world'),
    `${synced.status} ${JSON.stringify(synced.payload).slice(0, 200)}`)
  const after = await call('/api/gist/read', auth)
  check('the untouched remote deletion stays pending instead of becoming a fake local change',
    after.payload.comparison?.state === 'remote-ahead'
    && after.payload.comparison.remoteDeleted.includes('data/note.json')
    && after.payload.comparison.localChanged.length === 0,
    JSON.stringify(after.payload.comparison))
}

// ---- null-prototype maps keep exotic valid filenames visible -------------
{
  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
  const exotic = syncCore.digestBackup({ files: [
    { path: '__proto__', lines: ['proto'] },
    { path: 'constructor', lines: ['ctor'] },
    { path: 'toString', lines: ['string'] },
  ] })
  check('digest maps retain files named __proto__, constructor, and toString',
    ['__proto__', 'constructor', 'toString'].every(path => hasOwn(exotic, path) && /^[a-f0-9]{64}$/.test(exotic[path])),
    JSON.stringify(Object.keys(exotic)))
  const comparison = syncCore.compareSnapshots({
    local: Object.create(null),
    remote: exotic,
    base: { files: Object.create(null) },
  })
  check('adding prototype-named files is a visible remote addition, not a phantom conflict',
    comparison.state === 'remote-ahead'
    && ['__proto__', 'constructor', 'toString'].every(path => comparison.remoteOnly.includes(path))
    && comparison.conflicts.length === 0,
    JSON.stringify(comparison))
}

// ---- per-profile async queue serializes I/O-spanning operations ----------
{
  const events = []
  let releaseFirst
  const first = withProfileLock(profile, async () => {
    events.push('first-start')
    await new Promise(resolve => { releaseFirst = resolve })
    events.push('first-end')
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  const second = withProfileLock(profile, async () => {
    events.push('second-start')
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  check('a second operation for the same profile waits while the first is in flight',
    events.join(',') === 'first-start', JSON.stringify(events))
  releaseFirst()
  await Promise.all([first, second])
  check('the queued operation starts only after the first releases',
    events.join(',') === 'first-start,first-end,second-start', JSON.stringify(events))
}

// ---- truncated Gist payloads are refused --------------------------------
{
  useProfile(profile, home)
  stub.failOnce({
    method: 'GET', pathIncludes: '/gists/', status: 200,
    body: { id: 'd1b2c3d4e5f60718293a4b5c6d7e8f90', files: { 'dsh-profile-backup.json': { content: '{}', truncated: true } } },
  })
  let truncated = null
  try {
    await gist.readGist(TEST_TOKEN, 'd1b2c3d4e5f60718293a4b5c6d7e8f90')
  } catch (error) {
    truncated = error
  }
  check('a truncated Gist file is refused rather than parsed partially',
    truncated?.code === 'too-large', `${truncated?.code}: ${truncated?.message}`)
}

stub.restore()
served.close()
for (const [key, value] of [['HOME', saved.home], ['USERPROFILE', saved.user], ['PATH', saved.path]]) {
  if (value !== undefined) process.env[key] = value
}
if (saved.host !== undefined) process.env.DSH_GITHUB_TOKEN = saved.host
if (saved.plain !== undefined) process.env.GITHUB_TOKEN = saved.plain

process.exit(finish())
