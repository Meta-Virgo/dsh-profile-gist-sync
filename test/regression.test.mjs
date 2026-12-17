/**
 * Regression checks for the hardening pass: lossless CRLF handling, no-op
 * restores, transactional preflight, resumable undo, portable path validation,
 * secret scanning, and typed settings.
 */
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createReport, makeProfile, tempDir, useProfile, backupDocument } from './harness.mjs'

const { check, finish } = createReport('regression')
const backup = await import('../lib/backup.js')
const store = await import('../lib/store.js')

const home = tempDir('dpg-regression-')
const profile = makeProfile(join(home, 'profiles', 'test'))
useProfile(profile, home)

// ---- lossless lines and truly idempotent restore ------------------------
const crlf = 'plugins:\r\n  some-plugin:\r\n    enabled: true\r\n'
writeFileSync(join(profile, 'cordis.yml'), crlf)
const manifestPath = join(profile, 'package.json')
const manifestBytes = readFileSync(manifestPath)
const crlfManifest = Buffer.from(manifestBytes.toString('utf8').replace(/\n/g, '\r\n'), 'utf8')
writeFileSync(manifestPath, crlfManifest)

const exported = backup.exportBackup()
const exportedCordis = exported.files.find(file => file.path === 'cordis.yml')
check('CRLF lines survive export without losing carriage returns',
  exportedCordis?.lines.some(line => line.endsWith('\r')), JSON.stringify(exportedCordis?.lines))
check('exported line join reproduces the original CRLF bytes', exportedCordis.lines.join('\n') === crlf)

const noopPlan = backup.planRestore(exported)
check('an unchanged CRLF backup plans every file as identical',
  noopPlan.counts.changed === 0 && noopPlan.counts.identical === exported.files.length,
  JSON.stringify(noopPlan.counts))
const noop = backup.applyRestore(exported)
check('restoring an identical backup changes nothing and creates no undo snapshot',
  noop.report.restored === 0 && noop.undoDir === null && backup.undoStatus() === null,
  JSON.stringify({ restored: noop.report.restored, undoDir: noop.undoDir, undo: backup.undoStatus() }))
check('CRLF text and CRLF manifest bytes are untouched by a no-op restore',
  readFileSync(join(profile, 'cordis.yml'), 'utf8') === crlf && readFileSync(manifestPath).equals(crlfManifest))

// Restore a changed CRLF file, then undo, and verify both byte-exact sides.
writeFileSync(join(profile, 'cordis.yml'), 'plugins:\r\n  some-plugin:\r\n    enabled: false\r\n')
const planChanged = backup.planRestore(exported)
check('a semantic change is still planned as an overwrite', planChanged.files.find(file => file.path === 'cordis.yml')?.status === 'overwrite')
backup.applyRestore(exported)
check('backup CRLF content is written unchanged',
  readFileSync(join(profile, 'cordis.yml'), 'utf8') === crlf)
backup.undoLastRestore()
check('undo restores the earlier CRLF bytes',
  readFileSync(join(profile, 'cordis.yml'), 'utf8') === 'plugins:\r\n  some-plugin:\r\n    enabled: false\r\n')

// A semantically identical manifest is never rewritten just to change its EOL.
const formattedProfile = makeProfile(join(home, 'profiles', 'formatted'))
useProfile(formattedProfile, home)
const formattedManifest = readFileSync(join(formattedProfile, 'package.json'), 'utf8').replace(/\n/g, '\r\n')
writeFileSync(join(formattedProfile, 'package.json'), formattedManifest)
const sameManifestDoc = backupDocument('other', [])
sameManifestDoc.files[0].json = JSON.parse(readFileSync(join(formattedProfile, 'package.json'), 'utf8'))
const manifestPlan = backup.planRestore(sameManifestDoc)
check('a semantically equal manifest is identical despite CRLF formatting',
  manifestPlan.files[0].status === 'identical', JSON.stringify(manifestPlan.files[0]))

// ---- preflight is checked before anything is written --------------------
const tx = makeProfile(join(home, 'profiles', 'tx'))
useProfile(tx, home)
writeFileSync(join(tx, 'data', 'a.txt'), 'old-a\n')
mkdirSync(join(tx, 'data', 'blocked.txt'))
const badTarget = backupDocument('other', [
  { path: 'data/a.txt', lines: ['new-a'] },
  { path: 'data/blocked.txt', lines: ['cannot replace a directory'] },
])
let txError = null
try {
  backup.applyRestore(badTarget)
} catch (error) {
  txError = error
}
check('a target that is a directory is refused before any write',
  txError?.code === 'unsafe-path' && readFileSync(join(tx, 'data', 'a.txt'), 'utf8') === 'old-a\n',
  `${txError?.code}: ${txError?.message}`)
check('the failed preflight left no undo snapshot behind',
  backup.undoStatus() === null && !existsSync(join(tx, '.dsh-config-sync', 'undo')),
  JSON.stringify(backup.undoStatus()))

// ---- undo is resumable after a partial failure --------------------------
const undoProfile = makeProfile(join(home, 'profiles', 'undo'))
useProfile(undoProfile, home)
writeFileSync(join(undoProfile, 'data', 'a.txt'), 'old-a\n')
writeFileSync(join(undoProfile, 'data', 'b.txt'), 'old-b\n')
const undoDoc = backupDocument('other', [
  { path: 'data/a.txt', lines: ['new-a'] },
  { path: 'data/b.txt', lines: ['new-b'] },
])
const applied = backup.applyRestore(undoDoc)
check('two changed files are written and counted', applied.report.restored === 2 && backup.undoStatus()?.files === 2,
  JSON.stringify({ restored: applied.report.restored, undo: backup.undoStatus() }))

// Reverse order reverts b first, then fails on a's deliberately missing snapshot.
unlinkSync(join(applied.undoDir, 'files', 'data', 'a.txt'))
let undoFailure = null
try {
  backup.undoLastRestore()
} catch (error) {
  undoFailure = error
}
check('a partial undo is reported instead of claiming success',
  undoFailure?.code === 'undo-partial', `${undoFailure?.code}: ${undoFailure?.message}`)
check('files already reverted in the failed attempt stay reverted',
  readFileSync(join(undoProfile, 'data', 'b.txt'), 'utf8') === 'old-b\n'
  && readFileSync(join(undoProfile, 'data', 'a.txt'), 'utf8') === 'new-a',
  JSON.stringify({ a: readFileSync(join(undoProfile, 'data', 'a.txt'), 'utf8'), b: readFileSync(join(undoProfile, 'data', 'b.txt'), 'utf8') }))
check('the unfinished snapshot stays offered with only its remaining entry',
  backup.undoStatus() !== null && backup.undoStatus().files === 1, JSON.stringify(backup.undoStatus()))

// Put the missing original bytes back (the journal still holds their hash),
// then retry: only the remaining file is reverted and the snapshot is removed.
writeFileSync(join(applied.undoDir, 'files', 'data', 'a.txt'), 'old-a\n')
const retried = backup.undoLastRestore()
check('retrying undo finishes the remaining file',
  retried.reverted === 1 && readFileSync(join(undoProfile, 'data', 'a.txt'), 'utf8') === 'old-a\n',
  JSON.stringify(retried))
check('the snapshot is removed only after the retry completes',
  backup.undoStatus() === null && !existsSync(applied.undoDir))

// ---- unusable newer snapshot directories never block an older good one ---
const undoProfile2 = makeProfile(join(home, 'profiles', 'undo2'))
useProfile(undoProfile2, home)
const good = backup.applyRestore(backupDocument('other', [{ path: 'data/note.json', lines: ['{"hello":"changed"}'] }]))
const undoRoot = join(undoProfile2, '.dsh-config-sync', 'undo')
mkdirSync(join(undoRoot, 'zzzz-broken'), { recursive: true })
writeFileSync(join(undoRoot, 'zzzz-broken', 'manifest.json'), '{not json')
mkdirSync(join(undoRoot, 'zzzz-prepared'), { recursive: true })
writeFileSync(join(undoRoot, 'zzzz-prepared', 'manifest.json'), JSON.stringify({
  createdAt: new Date().toISOString(),
  entries: [{ path: 'data/note.json', existed: true, state: 'prepared' }],
}))
check('a broken or never-applied newer directory is skipped when choosing undo',
  backup.undoStatus()?.stamp === good.undoDir.split(/[\\/]/).pop(), JSON.stringify(backup.undoStatus()))
const olderUndo = backup.undoLastRestore()
check('the older valid snapshot still reverts normally', olderUndo.reverted >= 1)

// ---- undo never overwrites or deletes newer user edits ------------------
{
  const guardProfile = makeProfile(join(home, 'profiles', 'guard'))
  useProfile(guardProfile, home)
  const target = join(guardProfile, 'data', 'c.txt')
  writeFileSync(target, 'old-guard\n')
  backup.applyRestore(backupDocument('other', [{ path: 'data/c.txt', lines: ['new-guard'] }]))
  check('the guard setup wrote the restored content', readFileSync(target, 'utf8') === 'new-guard')
  writeFileSync(target, 'user-edit-after-restore\n')
  let conflict = null
  try {
    backup.undoLastRestore()
  } catch (error) {
    conflict = error
  }
  check('undo refuses to overwrite a file edited after the restore',
    conflict?.code === 'undo-conflict' && readFileSync(target, 'utf8') === 'user-edit-after-restore\n',
    `${conflict?.code}: ${conflict?.message}`)
  check('the protected snapshot remains available after the refusal',
    backup.undoStatus() !== null && backup.undoStatus().files === 1, JSON.stringify(backup.undoStatus()))
  // Put the post-image back; the original bytes are still safely in the journal.
  writeFileSync(target, 'new-guard')
  const finished = backup.undoLastRestore()
  check('once the target matches the journal again, undo completes',
    finished.reverted === 1 && readFileSync(target, 'utf8') === 'old-guard\n' && backup.undoStatus() === null)
}
{
  const addGuardProfile = makeProfile(join(home, 'profiles', 'guard-added'))
  useProfile(addGuardProfile, home)
  const added = join(addGuardProfile, 'data', 'user-new.txt')
  backup.applyRestore(backupDocument('other', [{ path: 'data/user-new.txt', lines: ['restored'] }]))
  writeFileSync(added, 'user-changed-it')
  let conflict = null
  try {
    backup.undoLastRestore()
  } catch (error) {
    conflict = error
  }
  check('undo refuses to delete an added file the user later changed',
    conflict?.code === 'undo-conflict' && readFileSync(added, 'utf8') === 'user-changed-it',
    `${conflict?.code}: ${conflict?.message}`)
  // If the user removes their file themselves, undo can settle with nothing to delete.
  unlinkSync(added)
  const settled = backup.undoLastRestore()
  check('an already-removed added file needs no deletion on undo',
    settled.reverted === 0 && !existsSync(added) && backup.undoStatus() === null, JSON.stringify(settled))
}
{
  const legacyProfile = makeProfile(join(home, 'profiles', 'legacy-undo'))
  useProfile(legacyProfile, home)
  const target = join(legacyProfile, 'data', 'legacy.txt')
  writeFileSync(target, 'before-legacy\n')
  const appliedLegacy = backup.applyRestore(backupDocument('other', [{ path: 'data/legacy.txt', lines: ['after-legacy'] }]))
  const manifestPath = join(appliedLegacy.undoDir, 'manifest.json')
  const journal = JSON.parse(readFileSync(manifestPath, 'utf8'))
  for (const entry of journal.entries) delete entry.resultSha256
  writeFileSync(manifestPath, JSON.stringify(journal, null, 2))
  let legacyRefusal = null
  try {
    backup.undoLastRestore()
  } catch (error) {
    legacyRefusal = error
  }
  check('a legacy snapshot without post-image hashes is not applied blindly',
    legacyRefusal?.code === 'undo-conflict' && readFileSync(target, 'utf8') === 'after-legacy'
    && backup.undoStatus() !== null,
    `${legacyRefusal?.code}: ${legacyRefusal?.message}`)
}

// ---- interrupted / write-ahead journals are recoverable ------------------
{
  const crashProfile = makeProfile(join(home, 'profiles', 'crash'))
  useProfile(crashProfile, home)
  const target = join(crashProfile, 'data', 'crash.txt')
  writeFileSync(target, 'before-crash\n')
  const appliedCrash = backup.applyRestore(backupDocument('other', [{ path: 'data/crash.txt', lines: ['after-crash'] }]))
  const manifestPath = join(appliedCrash.undoDir, 'manifest.json')
  const journal = JSON.parse(readFileSync(manifestPath, 'utf8'))
  journal.entries[0].state = 'applying'
  journal.status = 'applying'
  writeFileSync(manifestPath, JSON.stringify(journal, null, 2))
  check('the journal records the post-image hash for the guard',
    typeof journal.entries[0].resultSha256 === 'string' && journal.entries[0].resultSha256.length === 64)
  check('an interrupted applying entry still appears in undo status', backup.undoStatus()?.files === 1)
  const crashedUndo = backup.undoLastRestore()
  check('an applying entry whose target has the post-image hash is still reverted',
    crashedUndo.reverted === 1 && readFileSync(target, 'utf8') === 'before-crash\n' && backup.undoStatus() === null)
}
{
  const untouchedProfile = makeProfile(join(home, 'profiles', 'crash-untouched'))
  useProfile(untouchedProfile, home)
  const target = join(untouchedProfile, 'data', 'untouched.txt')
  writeFileSync(target, 'original\n')
  const appliedCrash = backup.applyRestore(backupDocument('other', [{ path: 'data/untouched.txt', lines: ['restored'] }]))
  const manifestPath = join(appliedCrash.undoDir, 'manifest.json')
  // Simulate a crash after the intent was journaled but before rename happened:
  // the target is back to its original bytes while state is still `applying`.
  writeFileSync(target, 'original\n')
  const journal = JSON.parse(readFileSync(manifestPath, 'utf8'))
  journal.entries[0].state = 'applying'
  writeFileSync(manifestPath, JSON.stringify(journal, null, 2))
  const settled = backup.undoLastRestore()
  check('an applying entry whose target is still the original is treated as not applied',
    settled.reverted === 0 && readFileSync(target, 'utf8') === 'original\n' && backup.undoStatus() === null,
    JSON.stringify(settled))
}

// ---- a confirmed plan is applied as approved, not re-derived silently ----
{
  const planProfile = makeProfile(join(home, 'profiles', 'plan-toctou'))
  useProfile(planProfile, home)
  const existing = join(planProfile, 'data', 'raced.txt')
  writeFileSync(existing, 'old\n')
  const doc = backupDocument('other', [{ path: 'data/raced.txt', lines: ['restored-by-plan'] }])
  const approved = backup.planRestore(doc)
  // External editor writes between the approval preview and apply.
  writeFileSync(existing, 'external-edit\n')
  let race = null
  try {
    backup.applyRestore(doc, { plan: approved })
  } catch (error) {
    race = error
  }
  check('applying a stale plan is refused instead of overwriting the new bytes',
    race?.code === 'conflict' && readFileSync(existing, 'utf8') === 'external-edit\n', `${race?.code}: ${race?.message}`)
  const addDoc = backupDocument('other', [{ path: 'data/appeared.txt', lines: ['from-backup'] }])
  const approvedAdd = backup.planRestore(addDoc)
  const appeared = join(planProfile, 'data', 'appeared.txt')
  writeFileSync(appeared, 'external-create\n')
  let appearedRace = null
  try {
    backup.applyRestore(addDoc, { plan: approvedAdd })
  } catch (error) {
    appearedRace = error
  }
  check('a file that appeared after an add plan is not overwritten',
    appearedRace?.code === 'conflict' && readFileSync(appeared, 'utf8') === 'external-create\n',
    `${appearedRace?.code}: ${appearedRace?.message}`)
}

// ---- path validation: portable, unambiguous, no aliases ----------------
const refusePath = (label, extra, expected = 'unsafe-path') => {
  let error = null
  try {
    backup.validateBackup(backupDocument('test', extra))
  } catch (caught) {
    error = caught
  }
  check(label, error?.code === expected, `${error?.code}: ${error?.message}`)
}
refusePath('an NTFS alternate data stream is refused', [{ path: 'data/note.json:stream', lines: ['x'] }])
refusePath('a Windows device name is refused', [{ path: 'data/CON.txt', lines: ['x'] }])
refusePath('a trailing-dot segment is refused', [{ path: 'data/trailing.', lines: ['x'] }])
refusePath('a trailing-space segment is refused', [{ path: 'data/trailing ', lines: ['x'] }])
refusePath('a NUL byte in a path is refused', [{ path: 'data/bad\u0000name', lines: ['x'] }])
refusePath('a backslash traversal is normalized and refused', [{ path: 'data\\..\\outside.txt', lines: ['x'] }])
refusePath('case-folded duplicate paths are refused',
  [{ path: 'Cordis.yml', lines: ['a'] }, { path: 'cordis.yml', lines: ['b'] }], 'invalid')
refusePath('a file/prefix path collision is refused',
  [{ path: 'data/x', lines: ['a'] }, { path: 'data/x/y', lines: ['b'] }], 'invalid')
check('a normal backslash path normalizes to forward slashes', backup.normalizeBackupPath('data\\note.json') === 'data/note.json')

// ---- secret scanning blocks export and drops unsafe imports ------------
const secretProfile = makeProfile(join(home, 'profiles', 'secret'))
useProfile(secretProfile, home)
const fakeToken = `ghp_${'A'.repeat(36)}`
writeFileSync(join(secretProfile, 'data', 'leak.yml'), `token: ${fakeToken}\n`)
let secretError = null
try {
  backup.exportBackup()
} catch (error) {
  secretError = error
}
check('a high-confidence GitHub token blocks export', secretError?.code === 'secret', `${secretError?.code}: ${secretError?.message}`)
check('the error names path and kind without echoing the secret value',
  secretError?.message.includes('data/leak.yml') && secretError.message.includes('github-token')
  && !secretError.message.includes(fakeToken), secretError?.message)
rmSync(join(secretProfile, 'data', 'leak.yml'))

writeFileSync(join(secretProfile, '.npmrc'), '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n')
let envRefAllowed = true
try {
  backup.exportBackup()
} catch (error) {
  envRefAllowed = error
}
check('an npm auth token that only references an environment variable is allowed', envRefAllowed === true, String(envRefAllowed))
check('an inline npm auth token is detected',
  backup.scanTextForSecrets(`//registry.npmjs.org/:_authToken=${'a'.repeat(20)}\n`).some(hit => hit.kind === 'npm-auth'))
check('an inline API key is detected', backup.scanTextForSecrets(`key = sk-proj-${'a'.repeat(24)}`).some(hit => hit.kind === 'api-key'))
check('an inline credential assignment is detected', backup.scanTextForSecrets('API_KEY=Abcdef1234567890').some(hit => hit.kind === 'credential-assignment'))
check('JSON and YAML password assignments are detected',
  backup.scanTextForSecrets('{"password":"supersecretvalue123"}').some(hit => hit.kind === 'credential-assignment')
  && backup.scanTextForSecrets('password: supersecretvalue123').some(hit => hit.kind === 'credential-assignment'))
check('a maxTokens config field and environment references are not flagged',
  backup.scanTextForSecrets('maxTokens: 48000\ntoken: process.env.TOKEN\nauthToken: ${AUTH_TOKEN}\n').length === 0,
  JSON.stringify(backup.scanTextForSecrets('maxTokens: 48000\ntoken: process.env.TOKEN\nauthToken: ${AUTH_TOKEN}\n')))
check('a placeholder assignment is not flagged', backup.scanTextForSecrets('API_KEY=changeme\n').length === 0)

writeFileSync(join(secretProfile, '.env'), 'API_PASSWORD=supersecretvalue123\n')
check('.env is excluded as a credential file, not uploaded',
  backup.collectProfileFiles(secretProfile).excluded.some(entry => entry.path === '.env' && entry.code === 'credential'))
const incomingEnv = backup.validateBackup(backupDocument('other', [{ path: '.env', lines: ['SECRET=value'] }]))
check('an incoming .env is dropped with a credential code',
  incomingEnv.dropped.some(entry => entry.path === '.env' && entry.code === 'credential') && !incomingEnv.files.some(file => file.path === '.env'))
const incomingTokenFile = backup.validateBackup(backupDocument('other', [{ path: 'data/token.txt', lines: [`x ${fakeToken}`] }]))
check('an incoming file carrying a token is dropped without writing it',
  incomingTokenFile.dropped.some(entry => entry.path === 'data/token.txt' && entry.code === 'secret')
  && !incomingTokenFile.files.some(file => file.path === 'data/token.txt'))
let packageSecret = null
try {
  const doc = backupDocument('other', [])
  doc.files[0].json.description = fakeToken
  backup.validateBackup(doc)
} catch (error) {
  packageSecret = error
}
check('a secret inside package.json refuses the whole document',
  packageSecret?.code === 'secret' && !packageSecret.message.includes(fakeToken), `${packageSecret?.code}: ${packageSecret?.message}`)

// ---- local-only dependencies in other dependency fields are dropped -----
const depProfile = makeProfile(join(home, 'profiles', 'deps'), {
  dependencies: { 'plain-dep': '^1.0.0' },
})
useProfile(depProfile, home)
const manifest = JSON.parse(readFileSync(join(depProfile, 'package.json'), 'utf8'))
manifest.optionalDependencies = { 'optional-local': 'link:../missing-local', 'optional-plain': '^2.0.0' }
manifest.devDependencies = { 'dev-local': 'file:./tools/local' }
writeFileSync(join(depProfile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
const depExport = backup.exportBackupWithReport()
const depJson = depExport.backup.files.find(file => file.path === 'package.json').json
check('machine-local specs are stripped from optional and dev dependencies too',
  depJson.optionalDependencies['optional-local'] === undefined && depJson.optionalDependencies['optional-plain'] === '^2.0.0'
  && depJson.devDependencies?.['dev-local'] === undefined,
  JSON.stringify({ optional: depJson.optionalDependencies, dev: depJson.devDependencies }))
check('every stripped dependency field entry is reported',
  depExport.dropped.some(entry => entry.name === 'optional-local' && entry.field === 'optionalDependencies')
  && depExport.dropped.some(entry => entry.name === 'dev-local' && entry.field === 'devDependencies'),
  JSON.stringify(depExport.dropped))

// ---- repair leftovers and manual copies never upload --------------------
{
  const copyProfile = makeProfile(join(home, 'profiles', 'copies'))
  useProfile(copyProfile, home)
  writeFileSync(join(copyProfile, 'cordis.yml.before-restore-20260101'), 'old: config\n')
  writeFileSync(join(copyProfile, 'cordis.patch.yml.bak-123'), 'old: patch\n')
  writeFileSync(join(copyProfile, 'package.json.orig'), '{}\n')
  const exclusions = backup.collectProfileFiles(copyProfile).excluded
  check('before-restore, bak-, and orig copies are reported as backup copies',
    ['cordis.yml.before-restore-20260101', 'cordis.patch.yml.bak-123', 'package.json.orig']
      .every(path => exclusions.some(entry => entry.path === path && entry.code === 'backup-copy')),
    JSON.stringify(exclusions.filter(entry => entry.code === 'backup-copy')))
  const copiesExport = backup.exportBackup()
  check('manual backup copies never enter the document',
    !copiesExport.files.some(file => /before-restore|\.bak-|\.orig$/.test(file.path)),
    copiesExport.files.map(file => file.path).join(', '))
}

// ---- settings are validated and scoped to their Gist --------------------
const storeProfile = makeProfile(join(home, 'profiles', 'store'))
useProfile(storeProfile, home)
store.writeSettings({ gistId: 'https://gist.github.com/not-a-bare-id' })
check('a non-id Gist setting is rejected instead of being trusted later', store.readSettings().gistId === null)
const hash = 'a'.repeat(64)
store.writeSettings({
  gistId: 'abc123',
  base: { gistId: 'abc123', capturedAt: '2026-01-01T00:00:00.000Z', updatedAt: null, files: { 'data/note.json': hash } },
})
check('a well-formed baseline is remembered', store.readSettings().base?.files['data/note.json'] === hash)
store.writeSettings({ base: { gistId: 'different', files: { 'data/note.json': hash } } })
check('a baseline for a different Gist is discarded', store.readSettings().base === null)
store.writeSettings({ gistId: 'abc123', base: { gistId: 'abc123', files: { 'data/note.json': hash } } })
{
  const protoFiles = Object.create(null)
  protoFiles['__proto__'] = hash
  store.writeSettings({ gistId: 'proto123', base: { gistId: 'proto123', files: protoFiles } })
  const saved = store.readSettings()
  check('a baseline can remember a root file named __proto__',
    Object.prototype.hasOwnProperty.call(saved.base?.files ?? {}, '__proto__') && saved.base.files['__proto__'] === hash,
    JSON.stringify(saved.base?.files))
  store.writeSettings({ gistId: 'abc123', base: { gistId: 'abc123', files: { 'data/note.json': hash } } })
}
store.writeSettings({ gistId: 'other999' })
check('switching Gist clears the old baseline', store.readSettings().gistId === 'other999' && store.readSettings().base === null)
const settingsFile = join(storeProfile, '.dsh-config-sync', 'settings.json')
check('settings are stored with owner-only permissions on POSIX systems',
  process.platform === 'win32' || (lstatSync(settingsFile).mode & 0o777) === 0o600,
  process.platform === 'win32' ? 'Windows ACLs apply' : String(lstatSync(settingsFile).mode & 0o777))

process.exit(finish())
