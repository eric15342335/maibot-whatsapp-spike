// Offline proxy tests: config validation, credential redaction, NO_PROXY matching, and real loopback tunneling.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tls from 'node:tls'
import { WebSocket, WebSocketServer } from 'ws'
import { redact } from '../src/adapter.ts'
import { ConfigError, LIVE_ACK, loadConfig, loadProxyConfig } from '../src/config.ts'
import { listGroups } from '../src/groups.ts'
import { baileysLogger, runLive } from '../src/live.ts'
import { MaiClient } from '../src/maibot.ts'
import { main } from '../src/main.ts'
import { createWaProxyTransport, shouldBypassProxy, useProxyForBunFetch } from '../src/proxy.ts'
import { blocked } from './guard.ts'
import { A, BOT, HUMAN, baseEnv, waitFor } from './helpers.ts'

const BASE = baseEnv()

function makeLoopbackCert(): { key: string; cert: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'wa-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  const script = `
import datetime, ipaddress, sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
now = datetime.datetime.now(datetime.timezone.utc)
cert = (
    x509.CertificateBuilder()
    .subject_name(name)
    .issuer_name(name)
    .public_key(key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(now - datetime.timedelta(minutes=5))
    .not_valid_after(now + datetime.timedelta(days=1))
    .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost"), x509.IPAddress(ipaddress.IPv4Address("127.0.0.1"))]), critical=False)
    .sign(key, hashes.SHA256())
)
open(sys.argv[1], "wb").write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()))
open(sys.argv[2], "wb").write(cert.public_bytes(serialization.Encoding.PEM))
`
  execFileSync('python', ['-c', script, keyPath, certPath])
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

type ProxyLog = {
  method: string
  authority: string
  proxyAuth?: string
}

async function startHttpConnectProxy(
  opts: {
    tls?: { key: string; cert: string }
    expectedAuth?: string
    rejectStatus?: number
    dropMidHandshake?: boolean
    hang?: boolean
  } = {},
) {
  const requests: ProxyLog[] = []
  const sockets = new Set<net.Socket>()
  const handleConnection = (client: net.Socket) => {
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    if (opts.hang) return
    let buf = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end === -1) return
      client.off('data', onData)
      if (opts.dropMidHandshake) {
        client.destroy()
        return
      }
      const head = buf.subarray(0, end).toString('latin1')
      const rest = buf.subarray(end + 4)
      const [reqLine = '', ...headerLines] = head.split('\r\n')
      const [method = '', target = ''] = reqLine.split(' ')
      const headers = new Map<string, string>()
      for (const line of headerLines) {
        const idx = line.indexOf(':')
        if (idx > 0) headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim())
      }
      const proxyAuth = headers.get('proxy-authorization')
      requests.push({ method, authority: target, proxyAuth })
      if (opts.rejectStatus) {
        client.end(`HTTP/1.1 ${opts.rejectStatus} Rejected\r\nContent-Length: 0\r\n\r\n`)
        return
      }
      if (opts.expectedAuth && proxyAuth !== opts.expectedAuth) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')
        return
      }
      if (method === 'CONNECT') {
        const lastColon = target.lastIndexOf(':')
        const host = target.slice(0, lastColon).replace(/^\[|\]$/g, '')
        const port = Number(target.slice(lastColon + 1))
        const upstream = net.connect({ host, port }, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (rest.length > 0) upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        upstream.on('error', () => client.destroy())
        client.on('error', () => upstream.destroy())
        return
      }
      client.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n')
    }
    client.on('data', onData)
  }

  const server = opts.tls
    ? tls.createServer({ key: opts.tls.key, cert: opts.tls.cert }, handleConnection)
    : net.createServer(handleConnection)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    requests,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

// 1. Config validation and precedence

test('proxy config: unset defaults to direct; WA_PROXY and standard env vars follow clear precedence', () => {
  assert.deepEqual(loadConfig(BASE).proxy, { noProxy: [] })
  assert.deepEqual(loadProxyConfig({ WA_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', HTTP_PROXY: '' }), { noProxy: [] })

  for (const url of [
    'http://127.0.0.1:12345',
    'https://127.0.0.1:12345',
    'http://user:pass@127.0.0.1:12345',
    'http://user:my%20pass@127.0.0.1:12345',
    'http://[::1]:12345',
    'http://proxy.local',
    'https://proxy.local/',
  ]) {
    const p = loadConfig({ ...BASE, WA_PROXY: url }).proxy
    assert.equal(p.httpsProxy, url)
    assert.equal(p.httpProxy, url)
  }

  const override = loadProxyConfig({
    WA_PROXY: 'http://127.0.0.1:1080',
    HTTPS_PROXY: 'http://127.0.0.1:9999',
    HTTP_PROXY: 'http://127.0.0.1:8888',
    ALL_PROXY: 'http://127.0.0.1:7777',
    NO_PROXY: ' localhost , .Internal.Local , 127.0.0.1 ',
  })
  assert.equal(override.httpsProxy, 'http://127.0.0.1:1080')
  assert.equal(override.httpProxy, 'http://127.0.0.1:1080')
  assert.deepEqual(override.noProxy, ['localhost', '.internal.local', '127.0.0.1'])

  const std = loadProxyConfig({
    HTTPS_PROXY: 'http://127.0.0.1:12345',
    https_proxy: 'http://127.0.0.1:11111',
    HTTP_PROXY: 'http://127.0.0.1:12346',
    ALL_PROXY: 'http://127.0.0.1:1080',
  })
  assert.equal(std.httpsProxy, 'http://127.0.0.1:12345')
  assert.equal(std.httpProxy, 'http://127.0.0.1:12346')

  const fallback = loadProxyConfig({ all_proxy: 'http://127.0.0.1:1080', no_proxy: 'example.com' })
  assert.equal(fallback.httpsProxy, 'http://127.0.0.1:1080')
  assert.equal(fallback.httpProxy, 'http://127.0.0.1:1080')
  assert.deepEqual(fallback.noProxy, ['example.com'])
})

test('proxy config: invalid URLs, schemes, ports, paths, or credentials fail naming only the var', () => {
  const secretUser = 'proxyuser99'
  const secretPass = 'supersecretpassword'
  const badCases: [Record<string, string>, string][] = [
    [{ WA_PROXY: 'not-a-url' }, 'WA_PROXY'],
    [{ WA_PROXY: '   ' }, 'WA_PROXY'],
    [{ WA_PROXY: `socks4://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'WA_PROXY'],
    [{ WA_PROXY: `ftp://${secretUser}:${secretPass}@127.0.0.1:21` }, 'WA_PROXY'],
    [{ WA_PROXY: `ws://${secretUser}:${secretPass}@127.0.0.1:8080` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:0` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:70000` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:12345/secret-path` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:12345?token=abc` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:12345#frag` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:12345\r\nX-Test: 1` }, 'WA_PROXY'],
    [{ WA_PROXY: `socks5://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'WA_PROXY'],
    [{ WA_PROXY: `socks5h://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}%3Aextra:${secretPass}@127.0.0.1:12345` }, 'WA_PROXY'],
    [{ WA_PROXY: `http://${secretUser}:${secretPass}%0a@127.0.0.1:12345` }, 'WA_PROXY'],
    [{ HTTPS_PROXY: `socks4://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'HTTPS_PROXY'],
    [{ https_proxy: `bad://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'https_proxy'],
    [{ ALL_PROXY: `ftp://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'ALL_PROXY'],
    [{ HTTP_PROXY: `ws://${secretUser}:${secretPass}@127.0.0.1:1080` }, 'HTTP_PROXY'],
  ]
  for (const [env, varName] of badCases) {
    assert.throws(
      () => loadConfig({ ...BASE, ...env }),
      (e: unknown) => {
        assert.ok(e instanceof ConfigError)
        assert.ok(e.message.includes(varName), `${varName} missing from ${e.message}`)
        for (const secret of [secretUser, secretPass, 'secret-path', '127.0.0.1', 'socks', 'ftp'])
          assert.ok(!e.message.includes(secret), `leaked ${secret} in ${e.message}`)
        return true
      },
    )
  }
})

test('main --list-groups rejects invalid proxy config with exit code 78 without leaking credentials', async () => {
  const origWrite = process.stderr.write
  const lines: string[] = []
  process.stderr.write = ((s: string) => {
    lines.push(String(s))
    return true
  }) as typeof process.stderr.write
  try {
    const code = await main(['--list-groups'], {
      ...BASE,
      WA_LIVE_ACK: LIVE_ACK,
      WA_PROXY: 'socks4://alice:topsecretpass@127.0.0.1:1080',
    })
    assert.equal(code, 78)
  } finally {
    process.stderr.write = origWrite
  }
  const out = lines.join('')
  assert.match(out, /config-invalid/)
  assert.match(out, /WA_PROXY/)
  assert.ok(!out.includes('alice'))
  assert.ok(!out.includes('topsecretpass'))
})

test('on Node, main refuses a valid proxy with exit code 78, because Baileys fetch requests would skip it', async () => {
  assert.equal(process.versions.bun, undefined, 'this test must run on Node')
  const origWrite = process.stderr.write
  const lines: string[] = []
  process.stderr.write = ((s: string) => {
    lines.push(String(s))
    return true
  }) as typeof process.stderr.write
  const proxy = { WA_PROXY: 'http://alice:topsecretpass@127.0.0.1:12345' }
  try {
    assert.equal(await main(['--live'], { ...BASE, WA_LIVE_ACK: LIVE_ACK, ...proxy }), 78)
    assert.equal(
      await main(['--list-groups'], { WA_BOT_JID: BOT, WA_AUTH_DIR: '/srv/wa/auth', WA_LIVE_ACK: LIVE_ACK, ...proxy }),
      78,
    )
  } finally {
    process.stderr.write = origWrite
  }
  const out = lines.join('')
  assert.equal(out.match(/"event":"config-invalid".*needs Bun/g)?.length, 2, out)
  assert.ok(!out.includes('alice') && !out.includes('topsecretpass'), out)
})

test('on Bun, fetch gets the proxy through HTTPS_PROXY, HTTP_PROXY and NO_PROXY; Node is untouched', () => {
  const proxyUrl = 'http://alice:topsecretpass@127.0.0.1:12345'
  const cfg = loadProxyConfig({
    WA_PROXY: proxyUrl,
    NO_PROXY: 'media.local,.corp.example,10.0.0.0/8,a.test b.test',
  })

  // On Node, the environment stays unchanged.
  const nodeEnv: NodeJS.ProcessEnv = { WA_PROXY: proxyUrl }
  useProxyForBunFetch(cfg, nodeEnv, false)
  assert.deepEqual(nodeEnv, { WA_PROXY: proxyUrl })

  // Bun: set the variables Bun's fetch reads, replacing any other proxy values so Bun cannot pick a different proxy
  // than the agents. Loopback is not added: a media URL from a message must not reach local services directly.
  // Entries with spaces or a CIDR range match nothing in shouldBypassProxy, but Bun would honor them, so they go.
  const bunEnv: NodeJS.ProcessEnv = {
    WA_PROXY: proxyUrl,
    HTTPS_PROXY: 'http://127.0.0.1:5',
    HTTP_PROXY: 'http://127.0.0.1:6',
    https_proxy: 'http://127.0.0.1:1',
    http_proxy: 'http://127.0.0.1:2',
    ALL_PROXY: 'http://127.0.0.1:3',
    all_proxy: 'http://127.0.0.1:4',
    no_proxy: 'stale.example',
  }
  useProxyForBunFetch(cfg, bunEnv, true)
  assert.deepEqual(bunEnv, {
    WA_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl + '/',
    HTTP_PROXY: proxyUrl + '/',
    NO_PROXY: 'media.local,.corp.example',
  })

  // An https-only proxy leaves plain http requests without a proxy, as the adapter's own transport does.
  const httpsOnly: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://127.0.0.1:12345', HTTP_PROXY: '', NO_PROXY: '' }
  useProxyForBunFetch(loadProxyConfig(httpsOnly), httpsOnly, true)
  assert.deepEqual(httpsOnly, { HTTPS_PROXY: 'http://127.0.0.1:12345/' })

  // URLs are exported in normalized form: case-insensitive schemes, and the scheme-relative form new URL accepts.
  for (const [raw, href] of [
    ['HTTP://127.0.0.1:12345', 'http://127.0.0.1:12345/'],
    ['http:proxy.example:8080', 'http://proxy.example:8080/'],
  ]) {
    const env: NodeJS.ProcessEnv = { WA_PROXY: raw }
    useProxyForBunFetch(loadProxyConfig(env), env, true)
    assert.equal(env.HTTPS_PROXY, href)
  }

  // No proxy configured: nothing to hand over.
  const direct: NodeJS.ProcessEnv = {}
  useProxyForBunFetch(loadProxyConfig(direct), direct, true)
  assert.deepEqual(direct, {})
})

// Real Bun in a child process: Bun's own fetch and the default runtime detection. test/guard.ts does not cover the
// child, so it only gets loopback addresses: even if the SOCKS refusal broke, its WhatsApp socket could only reach
// a dead loopback port, and no fetch runs before a WhatsApp login.
const REPO = fileURLToPath(new URL('..', import.meta.url))
const hasBun = spawnSync('bun', ['--version']).status === 0
const runBun = (args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; out: string }>(resolve => {
    const childEnv = { PATH: process.env.PATH, HOME: process.env.HOME, ...env }
    execFile('bun', args, { cwd: REPO, env: childEnv, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0
      resolve({ code, out: stdout + stderr })
    })
  })

test(
  'real Bun: fetch downloads and uploads go through WA_PROXY, NO_PROXY hosts go direct, SOCKS makes main exit 78',
  { skip: hasBun && process.platform !== 'win32' ? false : 'needs bun on a POSIX host' },
  async t => {
    const seen: string[] = []
    const proxy = net.createServer(sock => {
      sock.once('data', d => {
        seen.push(d.toString('latin1').split('\r\n')[0]!)
        sock.destroy()
      })
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    t.after(() => proxy.close())
    // A closed loopback port: a direct request is refused, a proxied one shows up as CONNECT at the proxy.
    const closed = net.createServer()
    await new Promise<void>(r => closed.listen(0, '127.0.0.1', r))
    const target = (closed.address() as net.AddressInfo).port
    await new Promise<void>(r => closed.close(() => r()))

    const dir = mkdtempSync(join(tmpdir(), 'wa-bun-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'fetch.ts')
    writeFileSync(
      script,
      `import { loadProxyConfig } from ${JSON.stringify(join(REPO, 'src/config.ts'))}
import { useProxyForBunFetch } from ${JSON.stringify(join(REPO, 'src/proxy.ts'))}
useProxyForBunFetch(loadProxyConfig(process.env), process.env)
const base = 'https://127.0.0.1:${target}'
const settle = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => String(e?.code ?? e))
console.log(await settle(fetch(base + '/media')))
console.log(await settle(fetch(base + '/upload', { method: 'POST', body: new Blob(['x']).stream(), duplex: 'half' } as any)))
`,
    )
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`

    const viaProxy = await runBun([script], { WA_PROXY: proxyUrl })
    assert.equal(viaProxy.code, 0, viaProxy.out)
    assert.deepEqual(seen, [`CONNECT 127.0.0.1:${target} HTTP/1.1`, `CONNECT 127.0.0.1:${target} HTTP/1.1`])

    const bypass = await runBun([script], { WA_PROXY: proxyUrl, NO_PROXY: '127.0.0.1' })
    assert.equal(bypass.code, 0, bypass.out)
    assert.match(bypass.out, /ECONNREFUSED/, 'the direct request reaches the closed port')
    assert.equal(seen.length, 2, 'NO_PROXY host did not go through the proxy')

    const socks = 'socks5://alice:topsecretpass@127.0.0.1:1080'
    for (const [args, env] of [
      [['src/main.ts', '--live'], { ...BASE, WA_LIVE_ACK: LIVE_ACK, WA_PROXY: socks }],
      [
        ['src/main.ts', '--list-groups'],
        { WA_BOT_JID: BOT, WA_AUTH_DIR: '/srv/wa/auth', WA_LIVE_ACK: LIVE_ACK, WA_PROXY: socks },
      ],
    ] as const) {
      const r = await runBun([...args], env)
      assert.equal(r.code, 78, `${args.join(' ')}: ${r.out}`)
      assert.match(r.out, /config-invalid.*WA_PROXY/)
      assert.ok(!r.out.includes('alice') && !r.out.includes('topsecretpass'), r.out)
    }
  },
)

// 2. Redaction and NO_PROXY matching

test('redact masks proxy URL credentials and auth headers while keeping JID and digit redaction', () => {
  assert.equal(
    redact('connect ECONNREFUSED http://alice:supersecret@127.0.0.1:12345'),
    'connect ECONNREFUSED http://#@127.0.0.1:12345',
  )
  assert.equal(
    redact('proxy error socks5://u:p@ss!@proxy.internal:1080 failed'),
    'proxy error socks5://#@proxy.internal:1080 failed',
  )
  assert.equal(
    redact('header Proxy-Authorization: Basic dXNlcjpwYXNz rejected'),
    'header Proxy-Authorization: Basic # rejected',
  )
  assert.equal(redact('Authorization: Bearer tok_secret_value'), 'Authorization: Bearer #')
  assert.equal(redact('authorization: raw-maibot-token'), 'authorization: #')
  assert.equal(
    redact('Proxy-Authorization: Digest username="alice", response="deadbeef"'),
    'Proxy-Authorization: Digest #',
  )
  assert.equal(redact('{"proxy-authorization":"Basic dXNlcjpwYXNz"}'), '{"proxy-authorization":"Basic #"}')
  const logged: Record<string, unknown>[] = []
  const bl = baileysLogger((event, f) => logged.push({ event, ...f }))
  bl.error(new Error('tunnel failed via https://bob:mysecretpass@127.0.0.1:8443 for 111@s.whatsapp.net'))
  const dump = JSON.stringify(logged)
  assert.ok(!dump.includes('bob'))
  assert.ok(!dump.includes('mysecretpass'))
  assert.ok(!dump.includes('111@s.whatsapp.net'))
})

test('shouldBypassProxy matches exact hosts, subdomains, ports, wildcards and IPv6', () => {
  assert.equal(shouldBypassProxy('web.whatsapp.com', 443, []), false)
  assert.equal(shouldBypassProxy('web.whatsapp.com', 443, ['*']), true)
  assert.equal(shouldBypassProxy('web.whatsapp.com', 443, ['web.whatsapp.com']), true)
  assert.equal(shouldBypassProxy('WEB.WHATSAPP.COM', 443, ['whatsapp.com']), true)
  assert.equal(shouldBypassProxy('web.whatsapp.com', 443, ['.whatsapp.com']), true)
  assert.equal(shouldBypassProxy('web.whatsapp.com', 443, ['*.whatsapp.com']), true)
  assert.equal(shouldBypassProxy('notwhatsapp.com', 443, ['whatsapp.com']), false)
  assert.equal(shouldBypassProxy('notwhatsapp.com', 443, ['.whatsapp.com']), false)
  assert.equal(shouldBypassProxy('192.168.10.1', 443, ['10.1']), false)
  assert.equal(shouldBypassProxy('127.0.0.1', 443, ['.1']), false)
  assert.equal(shouldBypassProxy('foo.127.0.0.1', 443, ['127.0.0.1']), false)
  assert.equal(shouldBypassProxy('127.0.0.1', 8001, ['127.0.0.1:8001']), true)
  assert.equal(shouldBypassProxy('127.0.0.1', 8002, ['127.0.0.1:8001']), false)
  assert.equal(shouldBypassProxy('::1', 8001, ['[::1]:8001']), true)
  assert.equal(shouldBypassProxy('::1', 8001, ['[::1]']), true)
  assert.equal(shouldBypassProxy('::1', 8001, ['[0:0:0:0:0:0:0:1]']), true)
})

// 3. Real loopback tunneling: HTTP CONNECT, HTTPS CONNECT, failure handling

test('loopback HTTP CONNECT proxy tunnels WebSocket (agent) and https.request (fetchAgent)', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)

  const httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`https:${req.method}:${req.url}`)
  })
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws/chat' })
  wss.on('connection', ws => {
    ws.on('message', data => ws.send(`echo:${data.toString()}`))
  })
  httpsServer.listen(0, '127.0.0.1')
  await once(httpsServer, 'listening')
  const tlsPort = (httpsServer.address() as net.AddressInfo).port
  t.after(async () => {
    wss.close()
    await new Promise<void>(r => httpsServer.close(() => r()))
  })

  const expectedAuth = 'Basic ' + Buffer.from('user@corp:p:ass').toString('base64')
  const proxy = await startHttpConnectProxy({ expectedAuth })
  t.after(proxy.close)

  const proxyUrl = `http://user%40corp:p%3Aass@127.0.0.1:${proxy.port}`
  const transport = createWaProxyTransport(loadProxyConfig({ WA_PROXY: proxyUrl }), { tls: { ca: certs.cert } })
  assert.ok(transport)
  t.after(() => transport.destroy())

  // WebSocket over wss:// via agent
  const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/ws/chat`, { agent: transport.agent, ca: certs.cert })
  await once(ws, 'open')
  ws.send('ping-wa')
  const [msg] = await once(ws, 'message')
  assert.equal(msg.toString(), 'echo:ping-wa')
  ws.close()
  await once(ws, 'close')

  // Node https.request via fetchAgent (as Baileys uploadWithNodeHttp uses)
  const uploadBody = await new Promise<string>((resolve, reject) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: tlsPort,
        path: '/mms/image',
        method: 'POST',
        agent: transport.fetchAgent,
        ca: certs.cert,
      },
      res => {
        let data = ''
        res.on('data', c => {
          data += c
        })
        res.on('end', () => resolve(data))
      },
    )
    req.on('error', reject)
    req.end('payload')
  })
  assert.equal(uploadBody, 'https:POST:/mms/image')

  assert.equal(proxy.requests.length, 2)
  assert.equal(proxy.requests[0]!.method, 'CONNECT')
  assert.equal(proxy.requests[0]!.authority, `127.0.0.1:${tlsPort}`)
  assert.equal(proxy.requests[0]!.proxyAuth, expectedAuth)
  assert.equal(blocked.length, 0)
})

test('loopback HTTPS proxy (TLS to proxy + CONNECT) tunnels WebSocket', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)

  const httpsServer = https.createServer({ key: certs.key, cert: certs.cert })
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws/chat' })
  wss.on('connection', ws => {
    ws.on('message', d => ws.send(`tls-proxy:${d.toString()}`))
  })
  httpsServer.listen(0, '127.0.0.1')
  await once(httpsServer, 'listening')
  const tlsPort = (httpsServer.address() as net.AddressInfo).port
  t.after(async () => {
    wss.close()
    await new Promise<void>(r => httpsServer.close(() => r()))
  })

  const proxy = await startHttpConnectProxy({ tls: { key: certs.key, cert: certs.cert } })
  t.after(proxy.close)

  const transport = createWaProxyTransport(loadProxyConfig({ WA_PROXY: `https://127.0.0.1:${proxy.port}` }), {
    tls: { ca: certs.cert },
    proxyTls: { ca: certs.cert },
  })
  assert.ok(transport)
  t.after(() => transport.destroy())

  const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/ws/chat`, { agent: transport.agent, ca: certs.cert })
  await once(ws, 'open')
  ws.send('hi')
  const [reply] = await once(ws, 'message')
  assert.equal(reply.toString(), 'tls-proxy:hi')
  ws.close()
  await once(ws, 'close')
  assert.equal(proxy.requests.length, 1)
  assert.equal(blocked.length, 0)
})

test('proxy failure handling: rejected CONNECT, dropped socket, and timeout never leak credentials', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)
  const secretUser = 'secretuser'
  const secretPass = 'secretpass'

  const rejectProxy = await startHttpConnectProxy({ rejectStatus: 502 })
  t.after(rejectProxy.close)
  const tReject = createWaProxyTransport(
    loadProxyConfig({ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:${rejectProxy.port}` }),
  )!
  t.after(() => tReject.destroy())
  const ws1 = new WebSocket('wss://127.0.0.1:443/ws/chat', { agent: tReject.agent })
  const [err1] = (await once(ws1, 'error')) as [Error]
  assert.match(err1.message, /502/)
  assert.ok(!err1.message.includes(secretUser) && !err1.message.includes(secretPass))

  const dropProxy = await startHttpConnectProxy({ dropMidHandshake: true })
  t.after(dropProxy.close)
  const tDrop = createWaProxyTransport(
    loadProxyConfig({ WA_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:${dropProxy.port}` }),
  )!
  t.after(() => tDrop.destroy())
  const ws2 = new WebSocket('wss://127.0.0.1:443/ws/chat', { agent: tDrop.agent })
  const [err2] = (await once(ws2, 'error')) as [Error]
  assert.ok(!err2.message.includes(secretUser) && !err2.message.includes(secretPass))

  const hangProxy = await startHttpConnectProxy({ hang: true })
  t.after(hangProxy.close)
  const tHang = createWaProxyTransport(loadProxyConfig({ WA_PROXY: `http://127.0.0.1:${hangProxy.port}` }), {
    handshakeTimeoutMs: 80,
  })!
  t.after(() => tHang.destroy())
  const ws4 = new WebSocket('wss://127.0.0.1:443/ws/chat', { agent: tHang.agent })
  try {
    const [err4] = (await once(ws4, 'error', { signal: AbortSignal.timeout(2000) })) as [Error]
    assert.match(err4.message, /timed out/i)
  } finally {
    ws4.terminate()
  }
  assert.equal(blocked.length, 0)
})

test('NO_PROXY bypasses the proxy end to end for WebSocket; destroy aborts stalled handshakes', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)

  const httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, (_req, res) => {
    res.writeHead(200)
    res.end('direct-origin')
  })
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws/chat' })
  wss.on('connection', ws => {
    ws.on('message', d => ws.send(`direct:${d.toString()}`))
  })
  httpsServer.listen(0, '127.0.0.1')
  await once(httpsServer, 'listening')
  const tlsPort = (httpsServer.address() as net.AddressInfo).port
  t.after(async () => {
    wss.close()
    await new Promise<void>(r => httpsServer.close(() => r()))
  })

  const rejectProxy = await startHttpConnectProxy({ rejectStatus: 500 })
  t.after(rejectProxy.close)
  const bypassed = createWaProxyTransport(
    loadProxyConfig({ WA_PROXY: `http://127.0.0.1:${rejectProxy.port}`, NO_PROXY: '127.0.0.1' }),
    { tls: { ca: certs.cert } },
  )!
  t.after(() => bypassed.destroy())

  const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/ws/chat`, { agent: bypassed.agent, ca: certs.cert })
  try {
    await once(ws, 'open')
    ws.send('ok')
    const [reply] = await once(ws, 'message')
    assert.equal(reply.toString(), 'direct:ok')
  } finally {
    ws.terminate()
  }
  assert.equal(rejectProxy.requests.length, 0, 'NO_PROXY must bypass proxy completely')

  // destroy() immediately aborts a stalled handshake without waiting for the 20 s timeout.
  const hangProxy = await startHttpConnectProxy({ hang: true })
  t.after(hangProxy.close)
  const stalled = createWaProxyTransport(loadProxyConfig({ WA_PROXY: `http://127.0.0.1:${hangProxy.port}` }), {
    handshakeTimeoutMs: 15_000,
  })!
  const wsStall = new WebSocket(`wss://127.0.0.1:${tlsPort}/ws/chat`, { agent: stalled.agent, ca: certs.cert })
  setTimeout(() => stalled.destroy(), 30)
  try {
    const [err] = (await once(wsStall, 'error', { signal: AbortSignal.timeout(2000) })) as [Error]
    assert.match(err.message, /destroyed/i)
  } finally {
    wsStall.terminate()
  }
  assert.equal(blocked.length, 0)
})

test('an oversized CONNECT response fails the tunnel', async t => {
  // Oversized single-chunk CONNECT response (>16 KiB) must be rejected.
  const hugeProxy = net.createServer(client => {
    client.once('data', () => {
      client.end(`HTTP/1.1 200 OK\r\nX-Pad: ${'a'.repeat(17_000)}\r\n\r\n`)
    })
  })
  hugeProxy.listen(0, '127.0.0.1')
  await once(hugeProxy, 'listening')
  const hugePort = (hugeProxy.address() as net.AddressInfo).port
  t.after(async () => {
    await new Promise<void>(r => hugeProxy.close(() => r()))
  })
  const tHuge = createWaProxyTransport(loadProxyConfig({ WA_PROXY: `http://127.0.0.1:${hugePort}` }))!
  t.after(() => tHuge.destroy())
  const wsHuge = new WebSocket('wss://127.0.0.1:443/ws/chat', { agent: tHuge.agent })
  try {
    const [err] = (await once(wsHuge, 'error', { signal: AbortSignal.timeout(2000) })) as [Error]
    assert.match(err.message, /too large/i)
  } finally {
    wsHuge.terminate()
  }
  assert.equal(blocked.length, 0)
})

// 4. Wiring in runLive, listGroups, and MaiClient isolation

test('runLive and listGroups pass proxy agent and fetchAgent when configured and omit them when unset', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)

  const httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, (_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws/chat' })
  httpsServer.listen(0, '127.0.0.1')
  await once(httpsServer, 'listening')
  const tlsPort = (httpsServer.address() as net.AddressInfo).port
  t.after(async () => {
    wss.close()
    await new Promise<void>(r => httpsServer.close(() => r()))
  })

  const proxy = await startHttpConnectProxy()
  t.after(proxy.close)
  const dir = mkdtempSync(join(tmpdir(), 'wa-proxy-live-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // runLive with proxy
  const liveOpts: Record<string, any>[] = []
  const liveCfg = loadConfig({
    ...BASE,
    WA_AUTH_DIR: join(dir, 'auth1'),
    WA_STATE_DIR: join(dir, 'state1'),
    WA_PROXY: `http://127.0.0.1:${proxy.port}`,
  })
  const handle = await runLive(
    liveCfg,
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: o => {
        liveOpts.push(o)
        return {
          ev: new EventEmitter(),
          user: { id: BOT },
          groupMetadata: async (g: string) => ({ subject: g, participants: [{ id: BOT }, { id: HUMAN }] }),
          sendMessage: async () => undefined,
          end() {},
        } as any
      },
      maiClient: () => ({ connected: true, start() {}, stop: async () => {}, send: async () => {} }),
    },
    () => {},
  )
  try {
    assert.ok(liveOpts[0]!.agent instanceof https.Agent)
    assert.ok(liveOpts[0]!.fetchAgent instanceof https.Agent)

    // Verify the passed agent actually tunnels through the loopback proxy
    const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/ws/chat`, {
      agent: liveOpts[0]!.agent,
      ca: certs.cert,
    })
    try {
      await once(ws, 'open')
    } finally {
      ws.terminate()
    }
    assert.equal(proxy.requests.length, 1)
  } finally {
    await handle.stop()
  }

  // runLive without a proxy omits agent and fetchAgent.
  const directOpts: Record<string, any>[] = []
  const directHandle = await runLive(
    loadConfig({ ...BASE, WA_AUTH_DIR: join(dir, 'auth2'), WA_STATE_DIR: join(dir, 'state2') }),
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: o => {
        directOpts.push(o)
        return {
          ev: new EventEmitter(),
          user: { id: BOT },
          groupMetadata: async (g: string) => ({ subject: g, participants: [{ id: BOT }] }),
          sendMessage: async () => undefined,
          end() {},
        } as any
      },
      maiClient: () => ({ connected: true, start() {}, stop: async () => {}, send: async () => {} }),
    },
    () => {},
  )
  assert.equal(directOpts[0]!.agent, undefined)
  assert.equal(directOpts[0]!.fetchAgent, undefined)
  await directHandle.stop()

  // listGroups with a proxy passes agent and fetchAgent.
  const groupOpts: Record<string, any>[] = []
  const sock = {
    ev: new EventEmitter(),
    user: { id: BOT },
    authState: { creds: { registered: true } },
    groupFetchAllParticipating: async () => ({ [A]: { subject: 'Alpha', participants: [1] } }),
    end() {},
  }
  const done = listGroups(
    {
      botJid: BOT,
      authDir: join(dir, 'auth3'),
      proxy: loadProxyConfig({ WA_PROXY: `http://127.0.0.1:${proxy.port}` }),
    },
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: o => {
        groupOpts.push(o)
        return sock
      },
    },
    () => {},
    () => {},
  )
  await waitFor(() => groupOpts.length === 1)
  assert.ok(groupOpts[0]!.agent instanceof https.Agent)
  assert.ok(groupOpts[0]!.fetchAgent instanceof https.Agent)
  const wsGroup = new WebSocket(`wss://127.0.0.1:${tlsPort}/ws/chat`, {
    agent: groupOpts[0]!.agent,
    ca: certs.cert,
  })
  await once(wsGroup, 'open')
  wsGroup.close()
  await once(wsGroup, 'close')
  assert.equal(proxy.requests.length, 2)
  sock.ev.emit('connection.update', { connection: 'open' })
  assert.equal(await done, 0)
  assert.equal(blocked.length, 0)
})

test('MaiClient connects directly to loopback even when proxy env vars are set', async t => {
  const proxy = await startHttpConnectProxy({ rejectStatus: 500 })
  t.after(proxy.close)

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  const port = (wss.address() as net.AddressInfo).port
  wss.on('connection', ws => {
    ws.on('message', d => ws.send(d))
  })
  t.after(() => wss.close())

  const saved = {
    WA_PROXY: process.env.WA_PROXY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
  }
  const proxyUrl = `http://127.0.0.1:${proxy.port}`
  process.env.WA_PROXY = proxyUrl
  process.env.HTTP_PROXY = proxyUrl
  process.env.HTTPS_PROXY = proxyUrl
  process.env.ALL_PROXY = proxyUrl
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const received: string[] = []
  const client = new MaiClient({
    url: `ws://127.0.0.1:${port}/maim/${'a'.repeat(32)}/ws`,
    token: 'synthetic-token',
    onFrame: d => received.push(d.toString()),
  })
  client.start()
  t.after(() => client.stop())
  await waitFor(() => client.connected)
  await client.send({ ok: true })
  await waitFor(() => received.length === 1)
  assert.deepEqual(received, ['{"ok":true}'])
  assert.equal(proxy.requests.length, 0, 'MaiBot loopback traffic must never hit the outbound proxy')
  assert.equal(blocked.length, 0)
})
