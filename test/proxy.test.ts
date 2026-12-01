// Offline proxy tests: config validation, credential redaction, NO_PROXY matching, and real loopback tunneling.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tls from 'node:tls'
import { fetchLatestWaWebVersion } from 'baileys'
import { WebSocket, WebSocketServer } from 'ws'
import { redact } from '../src/adapter.ts'
import { ConfigError, LIVE_ACK, loadConfig, loadProxyConfig } from '../src/config.ts'
import { listGroups } from '../src/groups.ts'
import { baileysLogger, runLive } from '../src/live.ts'
import { MaiClient } from '../src/maibot.ts'
import { main } from '../src/main.ts'
import { createWaProxyTransport, shouldBypassProxy, useProxyForBunFetch } from '../src/proxy.ts'
import { blocked } from './guard.ts'
import { A, BOT, HUMAN, waitFor } from './helpers.ts'

const BASE = {
  WA_BOT_JID: BOT,
  WA_GROUPS: A,
  MAIBOT_URL: `ws://127.0.0.1:8001/maim/${'a'.repeat(32)}/ws`,
  MAIBOT_TOKEN: 'synthetic-token-1',
  WA_AUTH_DIR: '/srv/wa/auth',
  WA_STATE_DIR: '/srv/wa/state',
}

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
    allowPlainHttp?: boolean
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
      if (opts.allowPlainHttp) {
        const u = new URL(target)
        const upstreamReq = http.request(
          {
            hostname: u.hostname,
            port: Number(u.port || 80),
            path: `${u.pathname}${u.search}`,
            method,
            headers: { host: u.host },
          },
          upstreamRes => {
            const chunks: Buffer[] = []
            upstreamRes.on('data', c => chunks.push(c as Buffer))
            upstreamRes.on('end', () => {
              const body = Buffer.concat(chunks)
              client.end(
                `HTTP/1.1 ${upstreamRes.statusCode ?? 200} OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n` +
                  body.toString('utf8'),
              )
            })
          },
        )
        upstreamReq.on('error', () => client.destroy())
        upstreamReq.end(rest)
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

type Socks5Log = {
  atyp: number
  host: string
  port: number
  user?: string
  pass?: string
}

function readExact(sock: net.Socket, n: number, stash: { buf: Buffer }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (stash.buf.length >= n) {
        const out = stash.buf.subarray(0, n)
        stash.buf = stash.buf.subarray(n)
        cleanup()
        resolve(out)
      }
    }
    const onData = (chunk: Buffer) => {
      stash.buf = Buffer.concat([stash.buf, chunk])
      check()
    }
    const onErr = (e: Error) => {
      cleanup()
      reject(e)
    }
    const onEnd = () => {
      cleanup()
      reject(new Error('eof'))
    }
    const cleanup = () => {
      sock.off('data', onData)
      sock.off('error', onErr)
      sock.off('close', onEnd)
    }
    sock.on('data', onData)
    sock.on('error', onErr)
    sock.on('close', onEnd)
    check()
  })
}

async function startSocks5Proxy(
  opts: {
    username?: string
    password?: string
    rejectCode?: number
    dropMidHandshake?: boolean
  } = {},
) {
  const requests: Socks5Log[] = []
  const sockets = new Set<net.Socket>()
  const needAuth = opts.username !== undefined || opts.password !== undefined

  const server = net.createServer(client => {
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    ;(async () => {
      const stash = { buf: Buffer.alloc(0) }
      const head = await readExact(client, 2, stash)
      if (head[0] !== 0x05) return client.destroy()
      const methods = await readExact(client, head[1]!, stash)
      if (opts.dropMidHandshake) return client.destroy()
      if (needAuth) {
        if (!methods.includes(0x02)) {
          client.end(Buffer.from([0x05, 0xff]))
          return
        }
        client.write(Buffer.from([0x05, 0x02]))
        const authHead = await readExact(client, 2, stash)
        const user = (await readExact(client, authHead[1]!, stash)).toString('utf8')
        const passLen = (await readExact(client, 1, stash))[0]!
        const pass = (await readExact(client, passLen, stash)).toString('utf8')
        if (user !== (opts.username ?? '') || pass !== (opts.password ?? '')) {
          client.end(Buffer.from([0x01, 0x01]))
          return
        }
        client.write(Buffer.from([0x01, 0x00]))
        const reqHead = await readExact(client, 4, stash)
        const atyp = reqHead[3]!
        const { host, port } = await parseTarget(client, atyp, stash)
        requests.push({ atyp, host, port, user, pass })
        await finishSocksConnect(client, host, port, stash, opts.rejectCode)
      } else {
        client.write(Buffer.from([0x05, 0x00]))
        const reqHead = await readExact(client, 4, stash)
        const atyp = reqHead[3]!
        const { host, port } = await parseTarget(client, atyp, stash)
        requests.push({ atyp, host, port })
        await finishSocksConnect(client, host, port, stash, opts.rejectCode)
      }
    })().catch(() => client.destroy())
  })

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

async function parseTarget(
  client: net.Socket,
  atyp: number,
  stash: { buf: Buffer },
): Promise<{ host: string; port: number }> {
  let host = ''
  if (atyp === 0x01) {
    const b = await readExact(client, 4, stash)
    host = `${b[0]}.${b[1]}.${b[2]}.${b[3]}`
  } else if (atyp === 0x03) {
    const len = (await readExact(client, 1, stash))[0]!
    host = (await readExact(client, len, stash)).toString('ascii')
  } else {
    throw new Error(`unexpected atyp ${atyp}`)
  }
  const portBuf = await readExact(client, 2, stash)
  return { host, port: portBuf.readUInt16BE(0) }
}

async function finishSocksConnect(
  client: net.Socket,
  host: string,
  port: number,
  stash: { buf: Buffer },
  rejectCode?: number,
) {
  if (rejectCode !== undefined) {
    client.end(Buffer.from([0x05, rejectCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
    return
  }
  const connectHost = host === 'localhost' ? '127.0.0.1' : host
  const upstream = net.connect({ host: connectHost, port }, () => {
    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
    if (stash.buf.length > 0) upstream.write(stash.buf)
    client.pipe(upstream)
    upstream.pipe(client)
  })
  upstream.on('error', () => client.destroy())
  client.on('error', () => upstream.destroy())
}

// 1. Config validation and precedence

test('proxy config: unset defaults to direct; WA_PROXY and standard env vars follow clear precedence', () => {
  assert.deepEqual(loadConfig(BASE).proxy, { noProxy: [] })
  assert.deepEqual(loadProxyConfig({ WA_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', HTTP_PROXY: '' }), { noProxy: [] })

  for (const url of [
    'http://127.0.0.1:12345',
    'https://127.0.0.1:12345',
    'socks5://127.0.0.1:12345',
    'socks5h://127.0.0.1:12345',
    'http://user:pass@127.0.0.1:12345',
    'http://user:my%20pass@127.0.0.1:12345',
    'socks5://u%40corp:p%3Ass@127.0.0.1:1080',
    'http://[::1]:12345',
    'http://proxy.local',
    'https://proxy.local/',
    'socks5://proxy.local',
  ]) {
    const p = loadConfig({ ...BASE, WA_PROXY: url }).proxy
    assert.equal(p.httpsProxy, url)
    assert.equal(p.httpProxy, url)
  }

  const override = loadProxyConfig({
    WA_PROXY: 'socks5://127.0.0.1:1080',
    HTTPS_PROXY: 'http://127.0.0.1:9999',
    HTTP_PROXY: 'http://127.0.0.1:8888',
    ALL_PROXY: 'http://127.0.0.1:7777',
    NO_PROXY: ' localhost , .Internal.Local , 127.0.0.1 ',
  })
  assert.equal(override.httpsProxy, 'socks5://127.0.0.1:1080')
  assert.equal(override.httpProxy, 'socks5://127.0.0.1:1080')
  assert.deepEqual(override.noProxy, ['localhost', '.internal.local', '127.0.0.1'])

  const std = loadProxyConfig({
    HTTPS_PROXY: 'http://127.0.0.1:12345',
    https_proxy: 'http://127.0.0.1:11111',
    HTTP_PROXY: 'http://127.0.0.1:12346',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
  })
  assert.equal(std.httpsProxy, 'http://127.0.0.1:12345')
  assert.equal(std.httpProxy, 'http://127.0.0.1:12346')

  const fallback = loadProxyConfig({ all_proxy: 'socks5h://127.0.0.1:1080', no_proxy: 'example.com' })
  assert.equal(fallback.httpsProxy, 'socks5h://127.0.0.1:1080')
  assert.equal(fallback.httpProxy, 'socks5h://127.0.0.1:1080')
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
    [{ WA_PROXY: `socks5://${'u'.repeat(256)}:${secretPass}@127.0.0.1:1080` }, 'WA_PROXY'],
    [{ WA_PROXY: `socks5://${secretUser}@127.0.0.1:1080` }, 'WA_PROXY'],
    [{ WA_PROXY: `socks5://:${secretPass}@127.0.0.1:1080` }, 'WA_PROXY'],
    [{ WA_PROXY: `socks5://host%20name:1080` }, 'WA_PROXY'],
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
        for (const secret of [secretUser, secretPass, 'secret-path', '127.0.0.1', 'socks4', 'ftp'])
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

test('on Bun, fetch gets the proxy through HTTPS_PROXY, HTTP_PROXY and NO_PROXY; SOCKS is refused; Node is untouched', () => {
  const proxyUrl = 'http://alice:topsecretpass@127.0.0.1:12345'
  const cfg = loadProxyConfig({
    WA_PROXY: proxyUrl,
    NO_PROXY: 'media.local,.corp.example,10.0.0.0/8,a.test b.test',
  })

  // Node: the agents and the fetch dispatcher already carry the proxy, so the environment stays as it was.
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

  // SOCKS: Bun's fetch cannot use it, so refuse instead of letting media requests go direct. No secret in the message.
  for (const url of ['socks5://alice:topsecretpass@127.0.0.1:1080', 'socks5h://127.0.0.1:1080']) {
    const env: NodeJS.ProcessEnv = { WA_PROXY: url }
    assert.throws(
      () => useProxyForBunFetch(loadProxyConfig(env), env, true),
      (e: unknown) => {
        assert.ok(e instanceof ConfigError)
        assert.match(e.message, /SOCKS/)
        for (const secret of ['alice', 'topsecretpass', '127.0.0.1', '1080'])
          assert.ok(!e.message.includes(secret), `leaked ${secret} in ${e.message}`)
        return true
      },
    )
    assert.deepEqual(env, { WA_PROXY: url }, 'nothing is changed before refusing')
  }
})

// Real Bun in a child process: Bun's own fetch and the default runtime detection. test/guard.ts does not cover the
// child, so it only gets loopback addresses: even if the SOCKS refusal broke, its WhatsApp socket could only reach
// the dead loopback SOCKS port, and no fetch runs before a WhatsApp login.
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
  'real Bun: fetch downloads, uploads and the version check go through WA_PROXY, NO_PROXY hosts go direct, SOCKS makes main exit 78',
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
// Baileys' version check, with its web.whatsapp.com URL pointed at the closed port so nothing can leave this host.
const realFetch = globalThis.fetch
globalThis.fetch = ((url: any, o: any) => realFetch(String(url).replace('https://web.whatsapp.com', base), o)) as any
const { fetchLatestWaWebVersion } = await import(${JSON.stringify(join(REPO, 'node_modules/baileys/lib/index.js'))})
console.log((await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5000) })).isLatest)
`,
    )
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`

    const viaProxy = await runBun([script], { WA_PROXY: proxyUrl })
    assert.equal(viaProxy.code, 0, viaProxy.out)
    assert.deepEqual(seen, Array(3).fill(`CONNECT 127.0.0.1:${target} HTTP/1.1`)) // media, upload, version check

    const bypass = await runBun([script], { WA_PROXY: proxyUrl, NO_PROXY: '127.0.0.1' })
    assert.equal(bypass.code, 0, bypass.out)
    assert.match(bypass.out, /ECONNREFUSED/, 'the direct request reaches the closed port')
    assert.equal(seen.length, 3, 'NO_PROXY host did not go through the proxy')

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
      assert.match(r.out, /config-invalid.*SOCKS/)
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

// 3. Real loopback tunneling: HTTP CONNECT, HTTPS CONNECT, SOCKS5, failure handling

test('loopback HTTP CONNECT proxy tunnels WebSocket (agent), https.request (fetchAgent) and fetch (dispatcher)', async t => {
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

  const plainServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`plain:${req.url}`)
  })
  plainServer.listen(0, '127.0.0.1')
  await once(plainServer, 'listening')
  const plainPort = (plainServer.address() as net.AddressInfo).port
  t.after(async () => {
    await new Promise<void>(r => plainServer.close(() => r()))
  })

  const expectedAuth = 'Basic ' + Buffer.from('user@corp:p:ass').toString('base64')
  const proxy = await startHttpConnectProxy({ expectedAuth, allowPlainHttp: true })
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

  // Native fetch() via dispatcher (as Baileys getHttpStream uses for history sync and app-state patches)
  const fetchRes = await fetch(`https://127.0.0.1:${tlsPort}/history`, {
    dispatcher: transport.dispatcher,
  } as RequestInit)
  assert.equal(fetchRes.status, 200)
  assert.equal(await fetchRes.text(), 'https:GET:/history')

  // Plain http:// fetch via dispatcher
  const plainRes = await fetch(`http://127.0.0.1:${plainPort}/check`, {
    dispatcher: transport.dispatcher,
  } as RequestInit)
  assert.equal(plainRes.status, 200)
  assert.equal(await plainRes.text(), 'plain:/check')

  assert.equal(proxy.requests.length, 4)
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

test('loopback SOCKS5 proxy tunnels WebSocket and fetch with remote hostname (ATYP=0x03) and auth', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)

  const httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, (_req, res) => {
    res.writeHead(200)
    res.end('socks5-ok')
  })
  const wss = new WebSocketServer({ server: httpsServer, path: '/ws/chat' })
  wss.on('connection', ws => {
    ws.on('message', d => ws.send(`socks5:${d.toString()}`))
  })
  httpsServer.listen(0, '127.0.0.1')
  await once(httpsServer, 'listening')
  const tlsPort = (httpsServer.address() as net.AddressInfo).port
  t.after(async () => {
    wss.close()
    await new Promise<void>(r => httpsServer.close(() => r()))
  })

  const proxy = await startSocks5Proxy({ username: 'wa-user', password: 'wa-password' })
  t.after(proxy.close)

  const transport = createWaProxyTransport(
    loadProxyConfig({ WA_PROXY: `socks5h://wa-user:wa-password@127.0.0.1:${proxy.port}` }),
    { tls: { ca: certs.cert } },
  )
  assert.ok(transport)
  t.after(() => transport.destroy())

  const ws = new WebSocket(`wss://localhost:${tlsPort}/ws/chat`, { agent: transport.agent, ca: certs.cert })
  await once(ws, 'open')
  ws.send('hello')
  const [reply] = await once(ws, 'message')
  assert.equal(reply.toString(), 'socks5:hello')
  ws.close()
  await once(ws, 'close')

  const res = await fetch(`https://localhost:${tlsPort}/blob`, {
    dispatcher: transport.dispatcher,
  } as RequestInit)
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'socks5-ok')

  assert.equal(proxy.requests.length, 2)
  assert.equal(proxy.requests[0]!.atyp, 0x03, 'domain hostname resolved at proxy')
  assert.equal(proxy.requests[0]!.host, 'localhost')
  assert.equal(proxy.requests[0]!.user, 'wa-user')
  assert.equal(proxy.requests[0]!.pass, 'wa-password')
  assert.equal(blocked.length, 0)
})

test('proxy failure handling: rejected CONNECT, dropped socket, bad SOCKS5 auth, and timeout never leak credentials', async t => {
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

  const badAuthSocks = await startSocks5Proxy({ username: 'other', password: 'pw' })
  t.after(badAuthSocks.close)
  const tSocks = createWaProxyTransport(
    loadProxyConfig({ WA_PROXY: `socks5://${secretUser}:${secretPass}@127.0.0.1:${badAuthSocks.port}` }),
  )!
  t.after(() => tSocks.destroy())
  const ws3 = new WebSocket('wss://127.0.0.1:443/ws/chat', { agent: tSocks.agent })
  const [err3] = (await once(ws3, 'error')) as [Error]
  assert.match(err3.message, /SOCKS5/i)
  assert.ok(!err3.message.includes(secretUser) && !err3.message.includes(secretPass))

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

async function* sampleBodyChunks() {
  yield Buffer.from('chunk-1-')
  yield Buffer.from('chunk-2')
}

test('dispatcher prevents double-slash path authority hijack, handles pre-aborted/mid-flight abort, and streams POST bodies', async t => {
  const plainServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.url === '/slow') return // hold open for mid-flight abort
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`${req.method}|${req.url}|${Buffer.concat(chunks).toString('utf8')}`)
    })
  })
  plainServer.listen(0, '127.0.0.1')
  await once(plainServer, 'listening')
  const plainPort = (plainServer.address() as net.AddressInfo).port
  t.after(async () => {
    await new Promise<void>(r => plainServer.close(() => r()))
  })

  const socks = await startSocks5Proxy()
  t.after(socks.close)
  const transport = createWaProxyTransport(loadProxyConfig({ WA_PROXY: `socks5://127.0.0.1:${socks.port}` }))!
  t.after(() => transport.destroy())

  // Plain http:// fetch through SOCKS5 (ProxySocksHttpAgent) + streaming POST body.
  const postRes = await fetch(`http://127.0.0.1:${plainPort}/upload`, {
    method: 'POST',
    body: ReadableStream.from(sampleBodyChunks()),
    duplex: 'half',
    dispatcher: transport.dispatcher,
  } as unknown as RequestInit)
  assert.equal(postRes.status, 200)
  assert.equal(await postRes.text(), 'POST|/upload|chunk-1-chunk-2')
  assert.equal(socks.requests.length, 1)

  // Double-slash path must stay pinned to the origin authority, never hijack to another host.
  const dblRes = await fetch(`http://127.0.0.1:${plainPort}//example.invalid/steal`, {
    dispatcher: transport.dispatcher,
  } as RequestInit)
  assert.equal(dblRes.status, 200)
  assert.equal(await dblRes.text(), 'GET|//example.invalid/steal|')
  assert.equal(socks.requests[1]!.host, '127.0.0.1')

  // Pre-aborted signal rejects cleanly without throwing an unhandled error or opening a tunnel.
  const before = socks.requests.length
  await assert.rejects(
    fetch(`http://127.0.0.1:${plainPort}/aborted`, {
      signal: AbortSignal.abort(new Error('pre-aborted')),
      dispatcher: transport.dispatcher,
    } as RequestInit),
  )
  assert.equal(socks.requests.length, before)

  // Mid-flight abort tears down the request cleanly.
  const ac = new AbortController()
  const slowReq = fetch(`http://127.0.0.1:${plainPort}/slow`, {
    signal: ac.signal,
    dispatcher: transport.dispatcher,
  } as RequestInit)
  setTimeout(() => ac.abort(new Error('stop-now')), 40)
  await assert.rejects(slowReq)
  assert.equal(blocked.length, 0)
})

test('NO_PROXY bypasses proxy end-to-end for WebSocket and fetch; destroy aborts stalled handshakes', async t => {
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
  const res = await fetch(`https://127.0.0.1:${tlsPort}/direct`, {
    dispatcher: bypassed.dispatcher,
  } as RequestInit)
  assert.equal(await res.text(), 'direct-origin')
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

test('plain HTTP fetch through HTTPS forward proxy uses proxy SNI and avoids header duplication; oversized CONNECT fails', async t => {
  const certs = makeLoopbackCert()
  t.after(certs.cleanup)

  const plainServer = http.createServer((req, res) => {
    res.writeHead(200)
    res.end(`fwd:${req.url}`)
  })
  plainServer.listen(0, '127.0.0.1')
  await once(plainServer, 'listening')
  const plainPort = (plainServer.address() as net.AddressInfo).port
  t.after(async () => {
    await new Promise<void>(r => plainServer.close(() => r()))
  })

  const httpsProxy = await startHttpConnectProxy({ tls: { key: certs.key, cert: certs.cert }, allowPlainHttp: true })
  t.after(httpsProxy.close)
  const transport = createWaProxyTransport(loadProxyConfig({ WA_PROXY: `https://127.0.0.1:${httpsProxy.port}` }), {
    proxyTls: { ca: certs.cert },
  })!
  t.after(() => transport.destroy())

  const res = await fetch(`http://localhost:${plainPort}/via-https-proxy`, {
    headers: { Host: `localhost:${plainPort}` },
    dispatcher: transport.dispatcher,
  } as unknown as RequestInit)
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'fwd:/via-https-proxy')
  assert.equal(httpsProxy.requests.length, 1)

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

test('runLive and listGroups pass proxy agent, fetchAgent, and options.dispatcher when configured and omit them when unset', async t => {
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
    assert.equal(typeof liveOpts[0]!.options?.dispatcher?.dispatch, 'function')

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

  // runLive without proxy omits agent/fetchAgent/options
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
  assert.equal(directOpts[0]!.options, undefined)
  await directHandle.stop()

  // listGroups with proxy passes agent, fetchAgent, and options.dispatcher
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
  assert.equal(typeof groupOpts[0]!.options?.dispatcher?.dispatch, 'function')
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

test('WhatsApp Web version: fetched through WA_PROXY, used only when current, built-in otherwise', async t => {
  const seen: string[] = []
  const proxy = net.createServer(sock => {
    sock.once('data', d => {
      seen.push(d.toString('latin1').split('\r\n')[0]!)
      sock.destroy()
    })
  })
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
  t.after(() => proxy.close())
  const dir = mkdtempSync(join(tmpdir(), 'wa-version-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const WA_PROXY = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`

  let n = 0
  const run = async (fetcher: any, env: Record<string, string> = {}) => {
    const opts: Record<string, any>[] = []
    const events: Record<string, unknown>[] = []
    n++
    const handle = await runLive(
      loadConfig({ ...BASE, WA_AUTH_DIR: join(dir, `auth${n}`), WA_STATE_DIR: join(dir, `state${n}`), ...env }),
      {
        useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
        makeWASocket: o => {
          opts.push(o)
          return { ev: new EventEmitter(), user: { id: BOT }, end() {} } as any
        },
        maiClient: () => ({ connected: true, start() {}, stop: async () => {}, send: async () => {} }),
        fetchLatestWaWebVersion: fetcher,
      },
      (event, f = {}) => events.push({ event, ...f }),
    )
    await handle.stop()
    return { version: opts[0]!.version, logged: events.filter(e => e.event === 'whatsapp-version') }
  }

  // Baileys' own helper: sw.js goes to the proxy as a CONNECT; the proxy hangs up, so the built-in version is used.
  const real = await run(fetchLatestWaWebVersion, { WA_PROXY })
  assert.deepEqual(seen, ['CONNECT web.whatsapp.com:443 HTTP/1.1'])
  assert.equal(real.version, undefined)
  assert.deepEqual(real.logged, [{ event: 'whatsapp-version', source: 'built-in' }])

  let passed: Record<string, any> = {}
  const current = await run(
    async (o: Record<string, any>) => {
      passed = o
      return { version: [2, 3000, 1056699981], isLatest: true }
    },
    { WA_PROXY },
  )
  assert.deepEqual(current.version, [2, 3000, 1056699981])
  assert.deepEqual(current.logged, [{ event: 'whatsapp-version', source: 'web', version: '2.3000.1056699981' }])
  assert.equal(typeof passed.dispatcher?.dispatch, 'function', 'the fetch gets the proxy dispatcher')
  assert.equal(passed.redirect, 'error', 'a redirect cannot leave the proxy')
  assert.ok(passed.signal instanceof AbortSignal, 'the fetch has a time limit')

  // Not current, malformed, or failed: Baileys' built-in version.
  for (const fetcher of [
    async () => ({ version: [2, 3000, 1], isLatest: false }),
    async () => ({ version: [2, 3000], isLatest: true }),
    async () => ({ version: [2, 3000, 2 ** 32], isLatest: true }), // would wrap to 0 as a uint32
    async () => {
      throw new Error('offline')
    },
  ]) {
    const r = await run(fetcher)
    assert.equal(r.version, undefined)
    assert.deepEqual(r.logged, [{ event: 'whatsapp-version', source: 'built-in' }])
  }
  // Without a fetcher (the other tests), nothing is fetched or logged.
  assert.deepEqual((await run(undefined)).logged, [])

  // After a 405 (outdated client) the version is fetched again before reconnecting; other closes reuse it.
  const socks: EventEmitter[] = []
  const versions: unknown[] = []
  let lookups = 0
  const reconnecting = await runLive(
    loadConfig({ ...BASE, WA_AUTH_DIR: join(dir, 'auth-405'), WA_STATE_DIR: join(dir, 'state-405') }),
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: o => {
        versions.push(o.version)
        const ev = new EventEmitter()
        socks.push(ev)
        return { ev, user: { id: BOT }, end() {} } as any
      },
      maiClient: () => ({ connected: true, start() {}, stop: async () => {}, send: async () => {} }),
      sleep: async () => {},
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, ++lookups], isLatest: true }),
    },
    () => {},
  )
  const close = (i: number, statusCode: number) =>
    socks[i]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode } } } })
  close(0, 405)
  await waitFor(() => socks.length === 2)
  close(1, 428)
  await waitFor(() => socks.length === 3)
  await reconnecting.stop()
  assert.deepEqual(versions, [
    [2, 3000, 1],
    [2, 3000, 2],
    [2, 3000, 2],
  ])

  // listGroups uses the same version.
  const groupOpts: Record<string, any>[] = []
  const sock = {
    ev: new EventEmitter(),
    user: { id: BOT },
    authState: { creds: { registered: true } },
    groupFetchAllParticipating: async () => ({}),
    end() {},
  }
  const done = listGroups(
    { botJid: BOT, authDir: join(dir, 'auth-groups') },
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: o => {
        groupOpts.push(o)
        return sock
      },
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 7], isLatest: true }),
    },
    () => {},
    () => {},
  )
  await waitFor(() => groupOpts.length === 1)
  assert.deepEqual(groupOpts[0]!.version, [2, 3000, 7])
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
