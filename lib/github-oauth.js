/**
 * GitHub OAuth Device Flow for ordinary users.
 *
 * The public OAuth App client id is not a secret. No client secret is needed:
 * the plugin requests a short-lived device code, opens GitHub's verification
 * page, polls the token endpoint at GitHub's interval, and stores the issued
 * user token in the profile's hidden settings file (never in a backup).
 *
 * The browser-facing routes only receive a random local flow id and the
 * human-readable user code; the device code and access token stay on the host.
 */
import { randomBytes } from 'node:crypto'
import { profileRoot } from './backup.js'
import { ConfigSyncError } from './errors.js'
import { listBackupGists, verifyToken } from './gist.js'
import { githubFetch, resolveHttpsProxy } from './proxy-fetch.js'
import { readSettings, writeSettings } from './store.js'

/** Public client id of the "DSH Profile Sync" OAuth App owned by Meta-Virgo. */
export const GITHUB_OAUTH_CLIENT_ID = 'Ov23ctzytZwBSgsgxPD4'
const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const REQUEST_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 16 * 1024
const MAX_PENDING_FLOWS = 16
const DEVICE_SCOPE = 'gist'

/** @type {Map<string, { profile: string, deviceCode: string, expiresAt: number, interval: number, nextPollAt: number }>} */
const flows = new Map()

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

async function readTextLimited(response, limit) {
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        try { await reader.cancel() } catch { /* already closed */ }
        throw new ConfigSyncError('the GitHub authorization response is too large', 'invalid')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function postForm(url, form, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const effective = signal === undefined
    ? timeout
    : typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
  let response
  try {
    response = await githubFetch(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'dsh-profile-gist-sync',
      },
      body: new URLSearchParams(form).toString(),
      signal: effective,
      redirect: 'error',
    })
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new ConfigSyncError('GitHub authorization timed out', 'timeout')
    }
    const code = error?.cause?.code ?? error?.code
    if (typeof code === 'string') {
      let proxied = null
      try {
        const resolvedProxy = resolveHttpsProxy(url)
        if (resolvedProxy !== null) proxied = new URL(resolvedProxy).host
      } catch { /* diagnostics only */ }
      throw new ConfigSyncError(
        `GitHub authorization is unreachable (${code}${proxied === null ? '' : ` via proxy ${proxied}`})`,
        'network',
      )
    }
    throw new ConfigSyncError(`GitHub authorization is unreachable: ${messageOf(error)}`, 'network')
  }
  let text
  try {
    text = await readTextLimited(response, MAX_RESPONSE_BYTES)
  } catch (error) {
    if (error instanceof ConfigSyncError) throw error
    throw new ConfigSyncError(`the GitHub authorization response could not be read: ${messageOf(error)}`, 'network')
  }
  try {
    return { status: response.status, json: JSON.parse(text) }
  } catch {
    throw new ConfigSyncError('GitHub authorization returned an unreadable response', 'invalid')
  }
}

function cleanupFlows(now = Date.now()) {
  for (const [id, flow] of flows) {
    if (flow.expiresAt <= now) flows.delete(id)
  }
  while (flows.size >= MAX_PENDING_FLOWS) {
    const oldest = flows.keys().next().value
    if (oldest === undefined) break
    flows.delete(oldest)
  }
}

/** Start a device authorization; returns only browser-safe fields. */
export async function startDeviceFlow(signal) {
  const profile = profileRoot()
  const response = await postForm(DEVICE_CODE_URL, {
    client_id: GITHUB_OAUTH_CLIENT_ID,
    scope: DEVICE_SCOPE,
  }, signal)
  const data = response.json
  if (
    response.status < 200 || response.status >= 300
    || typeof data?.device_code !== 'string' || data.device_code === ''
    || typeof data?.user_code !== 'string' || data.user_code === ''
    || typeof data?.verification_uri !== 'string' || !data.verification_uri.startsWith('https://github.com/')
  ) {
    const detail = typeof data?.error_description === 'string'
      ? data.error_description
      : typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`
    throw new ConfigSyncError(`GitHub authorization could not start: ${detail}`, 'auth')
  }
  cleanupFlows()
  const now = Date.now()
  const expiresIn = Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0
    ? Math.min(Number(data.expires_in), 3600)
    : 900
  const interval = Number.isFinite(Number(data.interval)) && Number(data.interval) > 0
    ? Math.max(1, Math.min(Number(data.interval), 60))
    : 5
  const flowId = randomBytes(24).toString('hex')
  flows.set(flowId, {
    profile,
    deviceCode: data.device_code,
    expiresAt: now + expiresIn * 1000,
    interval,
    nextPollAt: now + interval * 1000,
  })
  return {
    flowId,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn,
    interval,
  }
}

/**
 * Poll one local flow. GitHub's authorization_pending is a normal status, not
 * an error. On success the verified token is stored locally and never sent
 * back to the browser.
 */
export async function pollDeviceFlow(flowId, signal) {
  if (typeof flowId !== 'string' || !/^[a-f0-9]{48}$/.test(flowId)) {
    return { status: 'expired' }
  }
  cleanupFlows()
  const flow = flows.get(flowId)
  if (flow === undefined || flow.profile !== profileRoot()) return { status: 'expired' }
  const now = Date.now()
  if (now >= flow.expiresAt) {
    flows.delete(flowId)
    return { status: 'expired' }
  }
  // Polling faster than GitHub's interval never reaches GitHub; the page keeps
  // its own timer, this is protection against refreshes/retries.
  if (now < flow.nextPollAt) return { status: 'pending', interval: flow.interval }
  flow.nextPollAt = now + flow.interval * 1000
  const response = await postForm(ACCESS_TOKEN_URL, {
    client_id: GITHUB_OAUTH_CLIENT_ID,
    device_code: flow.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  }, signal)
  const data = response.json
  if (typeof data?.error === 'string' && data.error !== '') {
    if (data.error === 'authorization_pending') return { status: 'pending', interval: flow.interval }
    if (data.error === 'slow_down') {
      flow.interval = Math.min(60, flow.interval + 5)
      return { status: 'slow_down', interval: flow.interval }
    }
    if (data.error === 'access_denied') {
      flows.delete(flowId)
      return { status: 'denied' }
    }
    if (data.error === 'expired_token') {
      flows.delete(flowId)
      return { status: 'expired' }
    }
    throw new ConfigSyncError(
      `GitHub authorization failed: ${typeof data.error_description === 'string' ? data.error_description : data.error}`,
      'auth',
    )
  }
  if (typeof data?.access_token !== 'string' || data.access_token.length < 16) {
    throw new ConfigSyncError('GitHub authorization returned no usable token', 'auth')
  }
  flows.delete(flowId)
  let login = null
  let scopes = typeof data.scope === 'string'
    ? data.scope.split(/[\s,]+/).map(scope => scope.trim()).filter(Boolean)
    : []
  try {
    const account = await verifyToken(data.access_token, signal)
    login = account.login
    if (Array.isArray(account.scopes)) scopes = account.scopes
  } catch {
    // A valid token can still be stored if the profile lookup is temporarily
    // unavailable; the next authenticated request uses GitHub's answer.
  }
  const record = {
    accessToken: data.access_token,
    tokenType: typeof data.token_type === 'string' && data.token_type !== '' ? data.token_type : 'bearer',
    login: typeof login === 'string' && login !== '' ? login : null,
    scopes: Array.isArray(scopes) ? scopes : [],
    obtainedAt: new Date().toISOString(),
  }
  const hadGistId = readSettings().gistId !== null
  writeSettings({ oauth: record })
  let gistId = null
  let discoveredGist = false
  try {
    gistId = await discoverStoredGistId(signal)
    discoveredGist = !hadGistId && gistId !== null
  } catch {
    // Authorization is still valid even if listing Gists is temporarily
    // unavailable; the next check retries discovery from the stored token.
    gistId = readSettings().gistId
  }
  return {
    status: 'complete',
    login: record.login,
    scopes: record.scopes,
    connectedAt: record.obtainedAt,
    gistId,
    discoveredGist,
  }
}

/**
 * When this profile has no remembered Gist id but does have a stored OAuth
 * authorization, ask GitHub for the newest profile backup owned by that
 * account. Existing explicit ids are never replaced. Safe to call on every
 * cloud check: a profile with an id returns immediately without network I/O.
 */
export async function discoverStoredGistId(signal) {
  const before = readSettings()
  if (before.gistId !== null || before.oauth === null) return before.gistId
  const backups = await listBackupGists(before.oauth.accessToken, signal)
  if (backups.length === 0) return null
  const after = readSettings()
  if (after.gistId !== null) return after.gistId
  if (after.oauth === null || after.oauth.accessToken !== before.oauth.accessToken) return null
  writeSettings({ gistId: backups[0].id })
  return backups[0].id
}

/** Remove locally stored OAuth credential and any pending flow for this profile. */
export function disconnectGitHub() {
  const profile = profileRoot()
  for (const [id, flow] of flows) {
    if (flow.profile === profile) flows.delete(id)
  }
  if (readSettings().oauth !== null) writeSettings({ oauth: null })
  return { connected: false }
}

/** For diagnostics/tests only: never returns token or device code. */
export function pendingFlowCount() {
  cleanupFlows()
  return [...flows.values()].filter(flow => flow.profile === profileRoot()).length
}
