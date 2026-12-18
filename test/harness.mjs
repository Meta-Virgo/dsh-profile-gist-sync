/**
 * Shared pieces for this plugin's checks.
 *
 * Everything here is deliberately offline and disposable: every profile is a
 * temporary directory built from scratch, and the only network traffic any check
 * produces is what a stub in that check answers. No check reads a real DSH
 * profile, and none of them carries a real Gist id or path.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One check, one line of output; failures accumulate instead of throwing. */
export function createReport(name) {
  const state = { failures: 0, passed: 0 }
  const check = (label, ok, detail) => {
    if (ok === true) state.passed += 1
    else state.failures += 1
    const suffix = ok === true || detail === undefined ? '' : ` -- ${detail}`
    console.log(`${ok === true ? 'ok  ' : 'FAIL'} ${label}${suffix}`)
  }
  const finish = () => {
    console.log(state.failures === 0
      ? `\n${name}: ALL CHECKS PASSED (${state.passed})`
      : `\n${name}: ${state.failures} CHECK(S) FAILED, ${state.passed} passed`)
    return state.failures === 0 ? 0 : 1
  }
  return { check, finish, state }
}

/** A temporary directory that is removed when the process exits. */
export function tempDir(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  process.on('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Best effort: a failed cleanup must not change a check's verdict.
    }
  })
  return directory
}

/**
 * A profile with the shape the exporter reads: a manifest, a patch layer, a
 * profile config, npm settings, `data/*.json`, and a `suppliers/` tree — plus a
 * credential store and a binary file, which must be dropped rather than carried.
 *
 * `dependencies` and `bundles`, when given, replace the manifest's own; that is
 * how a check builds the profile the publisher's machine actually has — this
 * plugin installed by path into a local checkout.
 */
export function makeProfile(root, { dependencies = null, bundles = null } = {}) {
  mkdirSync(join(root, 'data', 'auths'), { recursive: true })
  mkdirSync(join(root, 'suppliers'), { recursive: true })
  mkdirSync(join(root, 'node_modules', 'some-dep'), { recursive: true })
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: dependencies ?? { 'some-plugin': '1.2.3' },
    dsh: { profile: { bundles: bundles ?? ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`)
  writeFileSync(join(root, 'cordis.patch.yml'), '- insert:\n    - id: local-row\n      name: some-plugin\n')
  writeFileSync(join(root, 'cordis.yml'), 'plugins:\n  some-plugin: {}\n')
  writeFileSync(join(root, '.npmrc'), 'registry=https://registry.example/\n')
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n')
  writeFileSync(join(root, 'data', 'note.json'), '{"hello":"world"}\n')
  writeFileSync(join(root, 'data', 'usage.json'), '{"turns":3}\n')
  writeFileSync(join(root, 'data', 'auths', 'credentials.sqlite'), Buffer.from([0, 1, 2, 3, 0, 255]))
  writeFileSync(join(root, 'suppliers', 'one.js'), 'export const one = 1\n')
  writeFileSync(join(root, 'node_modules', 'some-dep', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  return root
}

/** Point the plugin at a profile without touching the ambient environment. */
export function useProfile(root, home) {
  process.env.DSH_PROFILE_DIR = root
  if (home !== undefined) process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
}

/** An HTTP request against a route handler, with a JSON body when given. */
export async function callRoute(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = text
  }
  return { status: response.status, payload }
}

/** A backup document v0.2, as this plugin and the plugin market both write it. */
export function backupDocument(profile = 'test', extraFiles = []) {
  return {
    format: 'dsh-profile-backup',
    version: 0.2,
    createdAt: '2026-01-01T00:00:00.000Z',
    profile,
    files: [
      { path: 'package.json', json: { name: 'dsh-profile-test', dsh: { profile: { bundles: [] } } } },
      ...extraFiles,
    ],
  }
}

/**
 * Replace the GitHub HTTP layer with a recording stub.
 *
 * Anything that is not GitHub is either this check's own loopback server (which
 * is passed through) or a host the plugin has no business contacting (which
 * throws) — so a green run is also the plugin's privacy contract: nothing but
 * api.github.com was reached. Returns the call log and a restore function.
 */
export function stubGithub({ gistId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90', document = null, scopes = null, login = 'someone', hasGist = true } = {}) {
  const calls = []
  let current = document ?? backupDocument()
  let revision = 1
  const etag = () => `"stub-revision-${revision}"`
  const hooks = { beforePatch: null }
  const faults = []
  const oauth = {
    started: 0,
    approved: false,
    denied: false,
    hasGist,
    approve() { this.approved = true; this.denied = false },
    deny() { this.denied = true; this.approved = false },
  }
  const real = globalThis.fetch
  const reply = (status, payload, extraHeaders = {}) => new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input)
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) return real(input, init)
    const oauthDevice = url === 'https://github.com/login/device/code'
    const oauthToken = url === 'https://github.com/login/oauth/access_token'
    if (!url.startsWith('https://api.github.com/') && !oauthDevice && !oauthToken) {
      throw new Error(`a request went to ${url}; only GitHub's API and Device Flow endpoints are allowed`)
    }
    const method = (init.method ?? 'GET').toUpperCase()
    // Header names are case-insensitive on the wire; record them lowercased so a
    // check can look one up without guessing how the caller spelled it.
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]))
    const rawBody = typeof init.body === 'string' ? init.body : null
    const body = rawBody === null
      ? null
      : headers['content-type']?.startsWith('application/x-www-form-urlencoded')
        ? Object.fromEntries(new URLSearchParams(rawBody))
        : JSON.parse(rawBody)
    calls.push({ method, path: url.replace('https://api.github.com', ''), url, body, headers })
    const faultAt = faults.findIndex(fault => (fault.method === undefined || fault.method === method)
      && url.includes(fault.pathIncludes ?? ''))
    if (faultAt >= 0) {
      const [fault] = faults.splice(faultAt, 1)
      return reply(fault.status ?? 500, fault.body ?? { message: 'stub failure' }, fault.headers ?? {})
    }
    if (method === 'POST' && oauthDevice) {
      oauth.started += 1
      if (body?.client_id !== 'Ov23ctzytZwBSgsgxPD4' || body?.scope !== 'gist') {
        return reply(400, { error: 'incorrect_client_credentials' })
      }
      return reply(200, {
        device_code: 'stub-device-code-never-sent-to-browser',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 1,
      })
    }
    if (method === 'POST' && oauthToken) {
      if (
        body?.client_id !== 'Ov23ctzytZwBSgsgxPD4'
        || body?.device_code !== 'stub-device-code-never-sent-to-browser'
        || body?.grant_type !== 'urn:ietf:params:oauth:grant-type:device_code'
      ) {
        return reply(400, { error: 'invalid_grant', error_description: 'stub device flow mismatch' })
      }
      if (oauth.denied) return reply(200, { error: 'access_denied' })
      if (!oauth.approved) return reply(200, { error: 'authorization_pending' })
      return reply(200, { access_token: TEST_TOKEN, token_type: 'bearer', scope: 'gist' })
    }
    if (method === 'POST' && url.endsWith('/gists')) {
      const content = body?.files?.['dsh-profile-backup.json']?.content
      if (typeof content === 'string') {
        try { current = JSON.parse(content) } catch { /* leave current as-is */ }
      }
      revision += 1
      return reply(201, { id: gistId, html_url: `https://gist.github.com/${gistId}`, updated_at: '2026-01-01T00:00:01Z', files: { 'dsh-profile-backup.json': {} } }, { etag: etag() })
    }
    if (method === 'PATCH' && url.includes('/gists/')) {
      if (headers['if-match'] !== undefined || headers['if-unmodified-since'] !== undefined) {
        return reply(400, {
          message: 'Bad Request',
          errors: ['Conditional request headers are not allowed in unsafe requests unless supported by the endpoint'],
        })
      }
      if (typeof hooks.beforePatch === 'function') {
        const hook = hooks.beforePatch
        hooks.beforePatch = null
        hook()
      }
      const content = body?.files?.['dsh-profile-backup.json']?.content
      if (typeof content === 'string') {
        try { current = JSON.parse(content) } catch { /* leave current as-is */ }
      }
      revision += 1
      return reply(200, { id: gistId, html_url: `https://gist.github.com/${gistId}`, updated_at: '2026-01-01T00:00:02Z', files: { 'dsh-profile-backup.json': {} } }, { etag: etag() })
    }
    if (method === 'GET' && url.includes('/gists/')) {
      return reply(200, {
        id: gistId,
        html_url: `https://gist.github.com/${gistId}`,
        updated_at: '2026-01-01T00:00:02Z',
        files: { 'dsh-profile-backup.json': { content: JSON.stringify(current) } },
      }, { etag: etag() })
    }
    if (method === 'GET' && url.startsWith('https://api.github.com/gists?')) {
      return reply(200, oauth.hasGist ? [{
        id: gistId,
        html_url: `https://gist.github.com/${gistId}`,
        description: 'DSH desktop profile backup (plugins + config, no credentials.sqlite / usage.json)',
        updated_at: '2026-01-01T00:00:02Z',
        created_at: '2026-01-01T00:00:00Z',
        files: { 'dsh-profile-backup.json': {} },
      }] : [])
    }
    if (method === 'GET' && url.endsWith('/user')) {
      return reply(200, { login }, scopes === null ? {} : { 'x-oauth-scopes': scopes.join(', ') })
    }
    return reply(404, { message: `not stubbed: ${method} ${url}` })
  }
  return {
    calls,
    hooks,
    oauth,
    restore: () => { globalThis.fetch = real },
    setDocument(value) { current = value; revision += 1 },
    getDocument() { return current },
    /** Make the next matching GitHub call answer with a chosen failure. */
    failOnce({ method, pathIncludes, status = 500, body = { message: 'stub failure' }, headers = {} }) {
      faults.push({ method, pathIncludes, status, body, headers })
    },
  }
}

/** The pinned token a stubbed call must carry. */
export const TEST_TOKEN = 'gho_test_token_not_a_real_one'

/** Serve one registered route handler on an ephemeral loopback port. */
export async function serveHandler(handler) {
  const { createServer } = await import('node:http')
  const server = createServer((request, response) => handler(request, response))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
  }
}
