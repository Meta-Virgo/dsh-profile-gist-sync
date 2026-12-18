/**
 * Proxy-aware HTTPS requests for GitHub.
 *
 * DSH Desktop's Host process uses Node's fetch, which ignores Windows' system
 * proxy (and HTTPS_PROXY unless Node was started with extra flags). A user
 * whose browser opens GitHub through a proxy can therefore see OAuth fail
 * with UND_ERR_CONNECT_TIMEOUT. When a proxy is discoverable we tunnel through
 * it with Node's built-in http/https/tls modules instead; otherwise the
 * ordinary global fetch (and the offline test stub) is used unchanged.
 */
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { ConfigSyncError } from './errors.js'

export const ENV_PROXY_NAMES = [
  'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy',
]
const WINDOWS_INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const PROXY_TIMEOUT_MS = 15_000
const MAX_PROXIED_RESPONSE_BYTES = 4 * 1024 * 1024
let windowsProxyCache = null

function normalizedProxy(value) {
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (text === '') return null
  if (!text.includes('://')) text = `http://${text}`
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  // SOCKS/PAC endpoints are not HTTP CONNECT proxies and are deliberately not
  // guessed at. HTTP and HTTPS proxies are both supported (CONNECT tunnel).
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.hostname === '') return null
  return url.toString().replace(/\/$/, '')
}

/** Whether NO_PROXY/no_proxy excludes this target host. */
export function isProxyBypassed(targetUrl, env = process.env) {
  const raw = env.NO_PROXY ?? env.no_proxy ?? ''
  if (typeof raw !== 'string' || raw.trim() === '') return false
  let targetHost
  try {
    targetHost = new URL(targetUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  for (const rawEntry of raw.split(',')) {
    let entry = rawEntry.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    // NO_PROXY entries may carry a port; host matching is enough here.
    if (!entry.startsWith('[') && entry.includes(':')) entry = entry.slice(0, entry.lastIndexOf(':'))
    if (entry.startsWith('.')) {
      if (targetHost === entry.slice(1) || targetHost.endsWith(entry)) return true
    } else if (targetHost === entry || targetHost.endsWith(`.${entry}`)) {
      return true
    }
  }
  return false
}

/**
 * Parse `reg query ...\Internet Settings` output. Exported for offline checks
 * of the Windows system-proxy path without touching the real registry.
 */
export function parseWindowsProxyOutput(output) {
  if (typeof output !== 'string') return null
  const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output)
  if (enabled === null || Number.parseInt(enabled[1], 16) === 0) return null
  const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(output)
  if (server === null) return null
  const raw = server[1].trim()
  let candidate = raw
  if (raw.includes('=')) {
    const entries = {}
    for (const part of raw.split(';')) {
      const at = part.indexOf('=')
      if (at <= 0) continue
      entries[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim()
    }
    candidate = entries.https ?? entries.http ?? ''
  }
  return normalizedProxy(candidate)
}

function windowsSystemProxy() {
  if (process.platform !== 'win32') return null
  if (windowsProxyCache !== null && Date.now() < windowsProxyCache.expires) return windowsProxyCache.value
  let value = null
  try {
    const output = execFileSync('reg', ['query', WINDOWS_INTERNET_SETTINGS], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    value = parseWindowsProxyOutput(output)
  } catch {
    value = null
  }
  windowsProxyCache = { value, expires: Date.now() + 30_000 }
  return value
}

/** Clear the short-lived registry cache (tests). */
export function clearProxyCache() {
  windowsProxyCache = null
}

/**
 * Resolve the HTTPS proxy for a target: explicit environment variables first
 * (including NO_PROXY), then the current Windows user's system proxy.
 */
export function resolveHttpsProxy(targetUrl = 'https://github.com') {
  const env = process.env
  if (isProxyBypassed(targetUrl, env)) return null
  for (const name of ENV_PROXY_NAMES) {
    const value = normalizedProxy(env[name])
    if (value !== null) return value
  }
  return windowsSystemProxy()
}

function abortError() {
  if (typeof DOMException === 'function') return new DOMException('This operation was aborted', 'AbortError')
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}

function openTunnel(proxy, target, signal) {
  return new Promise((resolve, reject) => {
    const proxyUrl = new URL(proxy)
    const secureProxy = proxyUrl.protocol === 'https:'
    const transport = secureProxy ? https : http
    const targetPort = target.port === '' ? '443' : target.port
    const headers = { Host: `${target.hostname}:${targetPort}` }
    if (proxyUrl.username !== '' || proxyUrl.password !== '') {
      const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
    }
    let settled = false
    const request = transport.request({
      hostname: proxyUrl.hostname,
      port: proxyUrl.port === '' ? (secureProxy ? 443 : 80) : Number(proxyUrl.port),
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers,
      timeout: PROXY_TIMEOUT_MS,
    })
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      request.removeAllListeners('timeout')
      request.setTimeout(0)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      request.destroy()
      reject(error)
    }
    const onAbort = () => fail(abortError())
    if (signal?.aborted === true) {
      fail(abortError())
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.once('timeout', () => fail(Object.assign(new Error('proxy connection timed out'), { code: 'ETIMEDOUT' })))
    request.once('error', fail)
    request.once('connect', (response, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      if (response.statusCode !== 200) {
        socket.destroy()
        fail(new Error(`proxy CONNECT failed with HTTP ${response.statusCode}`))
        return
      }
      settled = true
      cleanup()
      if (head !== undefined && head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    request.end()
  })
}

function wrapTunnel(tunnel, target, signal) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      socket: tunnel,
      servername: target.hostname,
      ALPNProtocols: ['http/1.1'],
    })
    let settled = false
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onAbort = () => fail(abortError())
    if (signal?.aborted === true) {
      fail(abortError())
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('error', fail)
    socket.once('secureConnect', () => {
      if (settled) return
      settled = true
      cleanup()
      socket.removeListener('error', fail)
      resolve(socket)
    })
  })
}

function responseHeaders(raw) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else if (value !== undefined) {
      headers.append(name, String(value))
    }
  }
  return headers
}

function requestOverTunnel(target, socket, init, signal) {
  return new Promise((resolve, reject) => {
    const method = typeof init.method === 'string' ? init.method.toUpperCase() : 'GET'
    const headers = { ...(init.headers ?? {}) }
    let body = null
    if (typeof init.body === 'string') body = Buffer.from(init.body, 'utf8')
    else if (init.body instanceof Uint8Array) body = Buffer.from(init.body)
    else if (init.body !== undefined && init.body !== null) {
      reject(new ConfigSyncError('unsupported request body for GitHub', 'invalid'))
      return
    }
    if (body !== null && !Object.keys(headers).some(name => name.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(body.length)
    }
    let settled = false
    let request
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      try { request?.destroy() } catch { /* already gone */ }
      socket.destroy()
      reject(error)
    }
    const onAbort = () => fail(abortError())
    if (signal?.aborted === true) {
      fail(abortError())
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // The TLS socket is already negotiated; `https.request` accepts that
      // existing socket through createConnection, so no external proxy agent
      // dependency is needed.
      request = https.request({
        hostname: target.hostname,
        port: target.port === '' ? 443 : Number(target.port),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        agent: false,
        createConnection: () => socket,
      }, (response) => {
        const chunks = []
        let total = 0
        response.on('data', (chunk) => {
          total += chunk.length
          if (total > MAX_PROXIED_RESPONSE_BYTES) {
            fail(new ConfigSyncError('the GitHub response is too large', 'invalid'))
            return
          }
          chunks.push(chunk)
        })
        response.once('error', fail)
        response.once('end', () => {
          if (settled) return
          settled = true
          cleanup()
          const status = response.statusCode ?? 502
          if (init.redirect === 'error' && status >= 300 && status < 400) {
            reject(new ConfigSyncError('GitHub returned an unexpected redirect', 'network'))
            return
          }
          resolve(new Response(Buffer.concat(chunks), {
            status,
            statusText: response.statusMessage ?? '',
            headers: responseHeaders(response.headers),
          }))
        })
      })
      request.once('error', fail)
      if (body !== null) request.write(body)
      request.end()
    } catch (error) {
      fail(error)
    }
  })
}

async function requestThroughProxy(url, init, proxy) {
  const target = new URL(url)
  if (target.protocol !== 'https:') throw new ConfigSyncError('only HTTPS GitHub endpoints are supported', 'invalid')
  if (typeof init.signal === 'object' && init.signal?.aborted === true) throw abortError()
  const tunnel = await openTunnel(proxy, target, init.signal)
  const socket = await wrapTunnel(tunnel, target, init.signal)
  return requestOverTunnel(target, socket, init, init.signal)
}

/**
 * Drop-in fetch replacement: uses the global fetch when no proxy applies, so
 * offline checks can stub it; otherwise tunnels HTTPS through the proxy.
 */
export async function githubFetch(url, init = {}) {
  const proxy = resolveHttpsProxy(url)
  if (proxy === null) return fetch(url, init)
  return requestThroughProxy(url, init, proxy)
}
