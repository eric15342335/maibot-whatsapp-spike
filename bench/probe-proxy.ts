// Does each WhatsApp transport path really go through WA_PROXY on this runtime?
// A loopback proxy records the first request line of every connection and closes it. Targets use the reserved
// .invalid TLD, so a path that skips the proxy fails DNS instead of reaching the network. Run with --network none.
// The proxy settings go through useProxyForBunFetch first, as main.ts does at startup.
import https from 'node:https'
import net from 'node:net'
import { WebSocket } from 'ws'
import { loadProxyConfig } from '../src/config.ts'
import { createWaProxyTransport, useProxyForBunFetch } from '../src/proxy.ts'

const seen: string[] = []
const proxy = net.createServer(sock => {
  sock.once('data', d => {
    seen.push(d.toString('latin1').split('\r\n')[0]!)
    sock.destroy()
  })
})
await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
const port = (proxy.address() as net.AddressInfo).port
const cfg = loadProxyConfig({ WA_PROXY: `http://127.0.0.1:${port}` })
useProxyForBunFetch(cfg, process.env)
const t = createWaProxyTransport(cfg, { handshakeTimeoutMs: 2000 })!

const settle = (p: Promise<unknown>) =>
  Promise.race([p, new Promise(r => setTimeout(() => r('timeout'), 3000))]).then(
    v => String(v),
    e => `error: ${String(e?.code ?? e?.message ?? e)}`,
  )

const result: Record<string, { outcome: string; viaProxy: boolean }> = {}
async function probe(name: string, host: string, run: () => Promise<unknown>) {
  const before = seen.length
  const outcome = await settle(run())
  result[name] = { outcome, viaProxy: seen.slice(before).some(l => l.includes(host)) }
}

await probe('ws agent (Baileys WhatsApp socket)', 'ws.invalid', () => {
  const ws = new WebSocket('wss://ws.invalid/ws/chat', { agent: t.agent })
  return new Promise((_, rej) => ws.on('error', rej))
})
await probe('https.request fetchAgent (Baileys uploads on Node)', 'up.invalid', () => {
  return new Promise((_, rej) => {
    const req = https.request({ hostname: 'up.invalid', path: '/mms', method: 'POST', agent: t.fetchAgent })
    req.on('error', rej)
    req.end('x')
  })
})
await probe('fetch dispatcher (Baileys media, history, app state)', 'dl.invalid', () =>
  fetch('https://dl.invalid/blob', { dispatcher: t.dispatcher } as unknown as RequestInit),
)
// On runtimes other than Node, Baileys uploads with a plain fetch and no dispatcher (messages-media.js:595-641).
await probe('fetch without dispatcher (Baileys uploads on Bun)', 'up2.invalid', () =>
  fetch('https://up2.invalid/mms', { method: 'POST', body: 'x' }),
)
t.destroy()
proxy.close()
console.log(
  JSON.stringify(
    { runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`, result },
    null,
    1,
  ),
)
