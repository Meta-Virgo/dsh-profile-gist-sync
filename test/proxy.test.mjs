/**
 * Offline checks for GitHub transport proxy discovery. No external network is
 * used: successful end-to-end proxying is exercised manually against a local
 * CONNECT tunnel; here we verify env/system parsing, NO_PROXY, fallback fetch,
 * and that a configured proxy is actually contacted.
 */
import http from 'node:http'
import { createReport } from './harness.mjs'

const { check, finish } = createReport('proxy')
const proxy = await import('../lib/proxy-fetch.js')

const ENV_NAMES = [...proxy.ENV_PROXY_NAMES, 'NO_PROXY', 'no_proxy']
const saved = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]))
const clear = () => {
  for (const name of ENV_NAMES) delete process.env[name]
  proxy.clearProxyCache()
}
const restore = () => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  proxy.clearProxyCache()
}

clear()
process.env.HTTPS_PROXY = '127.0.0.1:7890'
check('a proxy without a scheme is normalized to an HTTP proxy URL',
  proxy.resolveHttpsProxy() === 'http://127.0.0.1:7890', proxy.resolveHttpsProxy())
// Windows environment names are case-insensitive, so test the documented
// order with two distinct variables instead of upper/lower duplicates.
process.env.HTTPS_PROXY = 'socks5://127.0.0.1:1080'
process.env.ALL_PROXY = 'http://127.0.0.1:7891'
check('a SOCKS-only endpoint is not misused as an HTTP CONNECT proxy',
  proxy.resolveHttpsProxy() === 'http://127.0.0.1:7891', String(proxy.resolveHttpsProxy()))
process.env.HTTPS_PROXY = 'http://127.0.0.1:7891'
delete process.env.ALL_PROXY
process.env.NO_PROXY = 'localhost, .github.com'
check('NO_PROXY excludes github.com and its API subdomain',
  proxy.resolveHttpsProxy('https://api.github.com') === null && proxy.resolveHttpsProxy('https://github.com') === null)
check('NO_PROXY entries do not exclude other hosts',
  proxy.resolveHttpsProxy('https://example.test') === 'http://127.0.0.1:7891')
delete process.env.NO_PROXY
process.env.NO_PROXY = '*'
check('wildcard NO_PROXY bypasses every proxy', proxy.resolveHttpsProxy() === null)

const windowsOutput = [
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  '    ProxyEnable    REG_DWORD    0x1',
  '    ProxyServer    REG_SZ    https=127.0.0.1:7897;http=127.0.0.1:7896',
  '',
].join('\r\n')
check('Windows per-user HTTPS system proxy entries are parsed',
  proxy.parseWindowsProxyOutput(windowsOutput) === 'http://127.0.0.1:7897',
  String(proxy.parseWindowsProxyOutput(windowsOutput)))
check('a Windows http= fallback is supported when https= is absent',
  proxy.parseWindowsProxyOutput(windowsOutput.replace('https=127.0.0.1:7897;', '')) === 'http://127.0.0.1:7896')
check('Windows ProxyEnable=0 disables system proxy discovery',
  proxy.parseWindowsProxyOutput(windowsOutput.replace('0x1', '0x0')) === null)
check('a malformed Windows ProxyServer value is ignored',
  proxy.parseWindowsProxyOutput(windowsOutput.replace(/ProxyServer.*/, 'ProxyServer    REG_SZ    ')) === null)

// ---- without a proxy githubFetch still goes through the stubbed fetch ------
clear()
process.env.NO_PROXY = '*'
const realFetch = globalThis.fetch
let usedFetch = false
globalThis.fetch = async () => {
  usedFetch = true
  return new Response('stubbed', { status: 200 })
}
const direct = await proxy.githubFetch('https://api.github.com/rate_limit')
check('when no proxy applies the ordinary fetch path (and its stubs) is used unchanged',
  usedFetch && direct.status === 200 && (await direct.text()) === 'stubbed')
globalThis.fetch = realFetch

// ---- a configured proxy is really contacted --------------------------------
clear()
let connects = 0
const fakeProxy = http.createServer((_request, response) => response.writeHead(405).end())
fakeProxy.on('connect', (_request, socket) => {
  connects += 1
  socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
})
await new Promise(resolve => fakeProxy.listen(0, '127.0.0.1', resolve))
process.env.HTTPS_PROXY = `http://127.0.0.1:${fakeProxy.address().port}`
let failure = null
try {
  await proxy.githubFetch('https://api.github.com/rate_limit', { signal: AbortSignal.timeout(4000) })
} catch (error) {
  failure = error
}
check('HTTPS requests tunnel through the selected HTTP proxy and surface its refusal',
  connects === 1 && /CONNECT failed with HTTP 403/.test(String(failure?.message)), `${connects} ${failure?.message}`)
await new Promise(resolve => fakeProxy.close(resolve))

restore()
process.exit(finish())
