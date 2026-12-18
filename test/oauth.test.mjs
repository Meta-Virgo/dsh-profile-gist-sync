/**
 * GitHub Device Flow authorization and local token storage. Everything is
 * offline: github.com's device endpoints are simulated by the shared stub and
 * the plugin routes run on their own loopback server.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  backupDocument, callRoute, createReport, makeProfile, serveHandler, stubGithub, tempDir, TEST_TOKEN, useProfile,
} from './harness.mjs'

const { check, finish } = createReport('oauth')
const backup = await import('../lib/backup.js')
const store = await import('../lib/store.js')
const gist = await import('../lib/gist.js')
const oauth = await import('../lib/github-oauth.js')
const { registerRoutes, BASE_PATH } = await import('../lib/routes.js')

const saved = {
  path: process.env.PATH, host: process.env.DSH_GITHUB_TOKEN, plain: process.env.GITHUB_TOKEN,
  home: process.env.HOME, user: process.env.USERPROFILE,
}
const nowhere = tempDir('dpg-oauth-no-home-')
process.env.PATH = ''
process.env.HOME = nowhere
process.env.USERPROFILE = nowhere
delete process.env.DSH_GITHUB_TOKEN
delete process.env.GITHUB_TOKEN

const workspace = tempDir('dpg-oauth-')
const home = join(workspace, 'home')
const profile = makeProfile(join(home, 'profiles', 'test'))
useProfile(profile, home)
const GIST = 'e1b2c3d4e5f60718293a4b5c6d7e8f90'
const stub = stubGithub({
  gistId: GIST,
  document: backupDocument('other', [{ path: 'data/note.json', lines: ['{"from":"cloud"}'] }]),
  scopes: ['gist'],
  login: 'Meta-Virgo',
})

let handler = null
registerRoutes({
  get(name) {
    if (name === 'webServer') return { register(route) { handler = route.handler; return () => {} } }
    return undefined
  },
})
const served = await serveHandler(handler)
const post = (path, body = {}) => callRoute(served.base, `${BASE_PATH}${path}`, body)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const tokenCalls = () => stub.calls.filter(entry => entry.url === 'https://github.com/login/oauth/access_token')
const settingsFile = join(profile, '.dsh-config-sync', 'settings.json')

// ---- first open: no stored credential and no token in status ------------
{
  const status = await callRoute(served.base, `${BASE_PATH}/api/status`)
  check('a new installation reports GitHub as not connected without leaking any credential',
    status.status === 200 && status.payload.github?.connected === false && status.payload.github?.login === null
    && !JSON.stringify(status.payload).includes('accessToken') && !existsSync(settingsFile),
    JSON.stringify(status.payload.github))
  check('no pending device flow exists before one is started', oauth.pendingFlowCount() === 0)
}

// ---- start, throttle, pending, complete ---------------------------------
{
  const start = await post('/api/github/device/start')
  check('starting authorization returns a user code and GitHub verification URL',
    start.status === 200 && /^[a-f0-9]{48}$/.test(start.payload.flowId)
    && start.payload.userCode === 'ABCD-EFGH' && start.payload.verificationUri === 'https://github.com/login/device'
    && start.payload.interval === 1 && start.payload.expiresIn === 900,
    JSON.stringify(start.payload))
  check('the browser payload never contains the device code or an access token',
    !JSON.stringify(start.payload).includes('stub-device-code') && !JSON.stringify(start.payload).includes(TEST_TOKEN))
  const deviceCall = stub.calls.find(entry => entry.url === 'https://github.com/login/device/code')
  check('device-code request asks only for gist scope with the plugin OAuth app client id',
    deviceCall?.body?.client_id === 'Ov23ctzytZwBSgsgxPD4' && deviceCall?.body?.scope === 'gist'
    && deviceCall?.headers?.accept === 'application/json')
  const firstPoll = await post('/api/github/device/poll', { flowId: start.payload.flowId })
  check('polling immediately is rate-limited locally and does not touch GitHub',
    firstPoll.status === 200 && firstPoll.payload.status === 'pending' && tokenCalls().length === 0,
    JSON.stringify(firstPoll.payload))
  await sleep(1100)
  const secondPoll = await post('/api/github/device/poll', { flowId: start.payload.flowId })
  check('GitHub authorization_pending remains a normal pending status',
    secondPoll.status === 200 && secondPoll.payload.status === 'pending' && tokenCalls().length === 1,
    JSON.stringify({ poll: secondPoll.payload, calls: tokenCalls().length }))

  stub.oauth.approve()
  await sleep(1100)
  const completed = await post('/api/github/device/poll', { flowId: start.payload.flowId })
  check('approving on GitHub completes the flow and returns the bound account',
    completed.status === 200 && completed.payload.status === 'complete'
    && completed.payload.login === 'Meta-Virgo' && JSON.stringify(completed.payload.scopes) === JSON.stringify(['gist'])
    && completed.payload.gistId === GIST && completed.payload.discoveredGist === true,
    JSON.stringify(completed.payload))
  check('the issued access token is never part of the browser response',
    !JSON.stringify(completed.payload).includes(TEST_TOKEN) && !JSON.stringify(completed.payload).includes('accessToken'),
    JSON.stringify(completed.payload))
  const stored = store.readSettings().oauth
  check('the verified access token is stored privately in the hidden profile settings',
    stored?.accessToken === TEST_TOKEN && stored?.login === 'Meta-Virgo' && stored?.scopes?.includes('gist'),
    JSON.stringify({ login: stored?.login, scopes: stored?.scopes, tokenLength: stored?.accessToken?.length }))
  check('the connected account\'s existing profile backup Gist is discovered and remembered automatically',
    store.readSettings().gistId === GIST, String(store.readSettings().gistId))
  store.writeSettings({ gistId: null, base: null })
  const rediscovered = await post('/api/gist/read')
  check('a profile that already had a stored OAuth token rediscovers its Gist on the next cloud check',
    rediscovered.status === 200 && rediscovered.payload.ref?.id === GIST && store.readSettings().gistId === GIST,
    `${rediscovered.status} ${JSON.stringify(rediscovered.payload).slice(0, 160)}`)
  const listCall = stub.calls.find(entry => entry.method === 'GET' && entry.path.startsWith('/gists?'))
  check('Gist discovery lists only the authenticated account with the stored OAuth token',
    listCall?.headers?.authorization === `Bearer ${TEST_TOKEN}` && listCall?.path.includes('per_page=100'),
    JSON.stringify(listCall?.path))
  if (process.platform !== 'win32') {
    check('the stored OAuth file is owner-only on POSIX',
      (statSync(settingsFile).mode & 0o777) === 0o600, String(statSync(settingsFile).mode & 0o777))
  }
  check('the completed flow cannot be polled again', (await post('/api/github/device/poll', { flowId: start.payload.flowId })).payload.status === 'expired')
  const status = await callRoute(served.base, `${BASE_PATH}/api/status`)
  check('status reports only the connected account, never the token',
    status.payload.github?.connected === true && status.payload.github?.login === 'Meta-Virgo'
    && !JSON.stringify(status.payload).includes(TEST_TOKEN) && !JSON.stringify(status.payload).includes(stored.accessToken))
}

// ---- stored token is used automatically by ordinary Host operations -----
{
  const resolved = await gist.resolveTokenSource(undefined)
  check('token resolution prefers the stored GitHub authorization without env or gh',
    resolved.source === 'oauth' && resolved.token === TEST_TOKEN, resolved.source)
  const settingsResult = await post('/api/settings', { gistId: GIST })
  check('saving the Gist id keeps the connected GitHub account', settingsResult.status === 200
    && store.readSettings().oauth?.login === 'Meta-Virgo')
  const before = stub.calls.length
  const read = await post('/api/gist/read')
  check('cloud comparison works with no pasted token and no login helper',
    read.status === 200 && read.payload.tokenSource === 'oauth' && read.payload.comparison?.different.includes('data/note.json'),
    `${read.status} ${JSON.stringify(read.payload).slice(0, 180)}`)
  const userCall = stub.calls.slice(before).find(entry => entry.path.endsWith('/user'))
  check('the Get started call does not even need a user lookup; authorization is attached only to API calls',
    userCall === undefined, JSON.stringify(userCall ?? null))
  const readCall = stub.calls.slice(before).find(entry => entry.method === 'GET' && entry.url.includes('/gists/'))
  check('the stored access token travels in the Authorization header for the Gist read',
    readCall?.headers?.authorization === `Bearer ${TEST_TOKEN}`)
  const exported = backup.exportBackupWithReport()
  check('the stored OAuth credential never enters a backup document',
    !JSON.stringify(exported.backup).includes(TEST_TOKEN)
    && !exported.backup.files.some(file => file.path.includes('.dsh-config-sync'))
    && backup.collectProfileFiles(profile).excluded.some(entry => entry.code === 'hidden-dir' && entry.path.includes('.dsh-config-sync')))
}

// ---- denied authorization, expiry, and disconnect -----------------------
{
  const deniedStart = await post('/api/github/device/start')
  // A second start for the same profile is allowed; use only the new flow.
  await sleep(1100)
  stub.oauth.deny()
  const denied = await post('/api/github/device/poll', { flowId: deniedStart.payload.flowId })
  check('denying access on GitHub reports denied instead of publishing or overwriting the account',
    denied.status === 200 && denied.payload.status === 'denied' && store.readSettings().oauth?.login === 'Meta-Virgo',
    JSON.stringify(denied.payload))
  const bogus = await post('/api/github/device/poll', { flowId: 'not-a-real-flow' })
  check('an unknown or cross-profile flow id is treated as expired', bogus.status === 200 && bogus.payload.status === 'expired')
  const notConfirmed = await post('/api/github/disconnect')
  check('disconnect requires explicit confirmation', notConfirmed.status === 400 && store.readSettings().oauth !== null)
  const disconnected = await post('/api/github/disconnect', { confirm: true })
  check('confirmed disconnect removes only the local stored authorization',
    disconnected.status === 200 && disconnected.payload.connected === false && store.readSettings().oauth === null)
  let missing = null
  try { await gist.resolveTokenSource(undefined) } catch (error) { missing = error }
  check('after disconnect a missing token is an auth error pointing to Connect GitHub',
    missing?.code === 'auth' && missing.message.includes('连接 GitHub'), missing?.message)
  const deniedRead = await post('/api/gist/read')
  check('after disconnect cloud access asks the page for authorization again', deniedRead.status === 401 && deniedRead.payload.code === 'auth')
}

// ---- client page has a connect dialog and no PAT instructions up front ---
{
  stub.oauth.hasGist = false
  const none = await gist.listBackupGists(TEST_TOKEN)
  stub.oauth.hasGist = true
  check('an account with no plugin backup Gist produces an empty discovery list',
    Array.isArray(none) && none.length === 0, JSON.stringify(none))
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  check('the page contains a GitHub connect dialog that calls the device flow',
    source.includes('/github/device/start') && source.includes('/github/device/poll')
    && source.includes('githubConnectButton') && source.includes('githubDeviceCodeLabel'))
  check('the connect dialog opens GitHub verification in a new browser window',
    /window\.open\(/.test(source) && /verificationUri/.test(source))
  check('GitHub verification opens synchronously before awaiting the host device-code request',
    /const startGitHubConnect = async[\s\S]{0,1400}window\.open\(GITHUB_DEVICE_URL, '_blank', 'noopener,noreferrer'\)[\s\S]{0,500}await api\('\/github\/device\/start'/.test(source)
    && !source.includes("window.open('', '_blank')")
    && !source.includes('popup.location.href'))
  check('a fresh page probes the remaining token sources and opens the dialog automatically when none answer',
    /payload\.github\?\.connected !== true[\s\S]{0,450}\/gist\/token[\s\S]{0,240}setAuthRequired\(true\)/.test(source))
  check('the ordinary-user dialog explains GitHub authorization and automatic continuation instead of PAT steps',
    /githubConnectBody: '[^']*GitHub[^']*授权/.test(source) && /githubConnectBody: 'Sync|githubConnectBody: 'Sync|githubConnectBody: 'Syncing/.test(source))
}

stub.restore()
served.close()
for (const [key, value] of [['PATH', saved.path], ['HOME', saved.home], ['USERPROFILE', saved.user]]) {
  if (value !== undefined) process.env[key] = value
}
if (saved.host !== undefined) process.env.DSH_GITHUB_TOKEN = saved.host
if (saved.plain !== undefined) process.env.GITHUB_TOKEN = saved.plain
process.exit(finish())
