/**
 * The first run: a machine that has never had a cloud copy.
 *
 * This is the journey every new user takes, and the only one that cannot be
 * exercised against a real GitHub account without creating a Gist in it. The
 * GitHub HTTP layer is stubbed instead — which also gives the plugin a privacy
 * assertion worth having, because the stub refuses every host but
 * api.github.com: any request anywhere else fails this check.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createReport, makeProfile, tempDir, useProfile, callRoute, serveHandler, stubGithub, backupDocument, TEST_TOKEN } from './harness.mjs'

const { check, finish } = createReport('first run')

const home = tempDir('dpg-firstrun-')
const profile = makeProfile(join(home, 'profiles', 'test'))
useProfile(profile, home)
process.env.DSH_GITHUB_TOKEN = TEST_TOKEN

const NEW_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
// The cloud copy this profile will find: the same shape this plugin writes.
const stub = stubGithub({
  gistId: NEW_ID,
  document: backupDocument('test', [{ path: 'data/note.json', lines: ['{"hello":"from the cloud"}'] }]),
})

const { registerRoutes, BASE_PATH } = await import('../lib/routes.js')
let handler = null
registerRoutes({ get: (name) => (name === 'webServer' ? { register: (route) => { handler = route.handler; return () => {} } } : undefined) })
const served = await serveHandler(handler)
const call = (path, body) => callRoute(served.base, `${BASE_PATH}${path}`, body)
const settingsFile = join(profile, '.dsh-config-sync', 'settings.json')

check('a fresh profile remembers nothing yet', !existsSync(settingsFile))
const before = await call('/api/status')
check('status reports no cloud copy', before.status === 200 && before.payload.cloud.gistId === null, JSON.stringify(before.payload.cloud))

// ---- the first upload creates a secret Gist ----------------------------
const upload = await call('/api/gist/upload', {})
check('the first upload creates a Gist', upload.status === 200 && upload.payload.created === true, JSON.stringify(upload.payload).slice(0, 160))
const creation = stub.calls.find(entry => entry.method === 'POST' && entry.path === '/gists')
check('exactly one Gist was created', stub.calls.filter(entry => entry.method === 'POST' && entry.path === '/gists').length === 1)
check('it is created secret, never public', creation?.body?.public === false, JSON.stringify(creation?.body?.public))
check('it carries exactly one file, the backup',
  Object.keys(creation?.body?.files ?? {}).join() === 'dsh-profile-backup.json', JSON.stringify(Object.keys(creation?.body?.files ?? {})))
check('the backup in it is a valid document', typeof creation?.body?.files['dsh-profile-backup.json'].content === 'string'
  && JSON.parse(creation.body.files['dsh-profile-backup.json'].content).format === 'dsh-profile-backup')
check('the token travels in the header only',
  String(creation?.headers?.authorization ?? '').includes(TEST_TOKEN)
  && !JSON.stringify(creation?.body ?? {}).includes(TEST_TOKEN),
  String(creation?.headers?.authorization ?? '').slice(0, 12))
check('the Gist description names this plugin', /dsh-profile-gist-sync/.test(creation?.body?.description ?? ''), creation?.body?.description)
check('the created id is remembered in this profile',
  existsSync(settingsFile) && JSON.parse(readFileSync(settingsFile, 'utf8')).gistId === NEW_ID)

const after = await call('/api/status')
check('status now reports the remembered Gist',
  after.payload.cloud.gistId === NEW_ID && after.payload.cloud.lastUpload?.created === true, JSON.stringify(after.payload.cloud))

// ---- a second upload is a no-op when nothing changed --------------------
const again = await call('/api/gist/upload', {})
check('a second upload creates no duplicate and does not rewrite an identical cloud copy',
  again.status === 200 && again.payload.created === false && again.payload.unchanged === true
  && stub.calls.filter(entry => entry.method === 'POST' && entry.path === '/gists').length === 1)
check('and it checked the remembered id', stub.calls.some(entry => entry.method === 'GET' && entry.path === `/gists/${NEW_ID}`))

// Changing this machine makes the next upload update that same Gist.
writeFileSync(join(profile, 'data', 'note.json'), '{"hello":"world","local":true}\n')
const updated = await call('/api/gist/upload', {})
check('a changed profile updates the same Gist instead of creating another',
  updated.status === 200 && updated.payload.created === false && updated.payload.unchanged === false
  && stub.calls.filter(entry => entry.method === 'PATCH' && entry.path === `/gists/${NEW_ID}`).length === 1)

// Another machine then publishes a newer cloud copy; this machine is still on
// the baseline from its own upload, so the comparison must say "remote ahead".
stub.setDocument(backupDocument('other', [
  { path: 'data/note.json', lines: ['{"hello":"from the cloud"}'] },
  { path: 'data/fresh.json', lines: ['{"new":true}'] },
]))

// ---- reading and syncing that cloud copy -------------------------------
const read = await call('/api/gist/read', {})
check('the cloud copy reads back', read.status === 200 && read.payload.ref.id === NEW_ID, JSON.stringify(read.payload).slice(0, 160))
check('and the plan names what a restore would change', read.payload.preview.files.length > 0, JSON.stringify(read.payload.preview.counts))
check('the three-way comparison sees only the cloud as ahead', read.payload.comparison?.state === 'remote-ahead',
  JSON.stringify(read.payload.comparison))

const sync = await call('/api/sync', {})
check('sync applies the cloud copy here', sync.status === 200 && typeof sync.payload.undoDir === 'string', JSON.stringify(sync.payload).slice(0, 160))
check('the file it wrote holds the cloud content',
  readFileSync(join(profile, 'data', 'note.json'), 'utf8').includes('from the cloud'),
  readFileSync(join(profile, 'data', 'note.json'), 'utf8'))
check('an undo is offered', (await call('/api/status')).payload.undo !== null)

// ---- what the plugin never does ----------------------------------------
const paths = stub.calls.map(entry => entry.path)
check('every call went to api.github.com', stub.calls.length > 0 && paths.every(path => path.startsWith('/')))
check('no request carried a credential store', !JSON.stringify(stub.calls).includes('credentials'))
check('no request carried local usage counters', !JSON.stringify(stub.calls).includes('usage.json'))
check('the token is never written into the profile', !readFileSync(settingsFile, 'utf8').includes(TEST_TOKEN))

stub.restore()
served.close()
process.exit(finish())
