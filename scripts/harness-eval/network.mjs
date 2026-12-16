import { createServer } from 'node:http'
import { createServer as tcp, connect } from 'node:net'

// The only route out of the private network namespace. Never log URLs, credentials or traffic.
const hosts = new Set([
  'chatgpt.com',
  'auth.openai.com',
  'api.openai.com',
  'api.anthropic.com',
  'claude.ai',
  'platform.claude.com',
  'console.anthropic.com',
  'oauth2.googleapis.com',
  // Antigravity 1.5.32 print mode needs both. Telemetry (play.googleapis.com) and avatars
  // (lh3.googleusercontent.com) stay blocked.
  'www.googleapis.com',
  'aicode.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
  'antigravity-pa.googleapis.com',
  'antigravity.googleapis.com',
])
function relay(client, upstream) {
  client.on('error', () => upstream.destroy()).on('close', () => upstream.destroy())
  upstream.on('error', () => client.destroy()).on('close', () => client.destroy())
  client.pipe(upstream).pipe(client)
}
// onDenied receives only the host name of a refused CONNECT, for diagnosing a runtime that needs another host.
export async function gateway(socket, onDenied = () => {}) {
  const server = createServer((_, res) => res.writeHead(403).end())
  server.on('connect', (req, client, head) => {
    const host = req.url.split(':')[0]
    if (!hosts.has(host) || req.url !== host + ':443') {
      onDenied(host)
      return client.destroy()
    }
    const upstream = connect(443, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      relay(client, upstream)
    })
    client.on('error', () => upstream.destroy()).on('close', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
  })
  await new Promise((resolve) => server.listen(socket, resolve))
  return server
}
export async function bridge(socket) {
  const server = tcp((client) => relay(client, connect(socket)))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  const proxy = 'http://127.0.0.1:' + server.address().port
  return {
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  }
}
