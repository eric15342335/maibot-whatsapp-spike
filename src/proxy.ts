// Outbound proxy transport for WhatsApp connections only (Baileys WebSocket and Node HTTP uploads).
// MaiBot loopback traffic in maibot.ts never uses this module. Zero external dependencies: Node 22 built-ins only.
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { hasControlOrSpace, type ProxyConfig } from './config.ts'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000
const MAX_CONNECT_HEADER_BYTES = 16 * 1024

type ProxyProtocol = 'http:' | 'https:'

type ParsedProxy = {
  protocol: ProxyProtocol
  host: string
  port: number
  authHeader?: string
}

type WaProxyTransport = {
  /** Proxy agent for Baileys WebSocket (wss://) connections. */
  agent: https.Agent
  /** Proxy agent for Baileys Node HTTP uploads (fetchAgent). */
  fetchAgent: https.Agent
  /** Close idle and in-flight proxy transport resources. */
  destroy(): void
}

type ProxyTransportTestOptions = {
  /** Extra TLS options for upstream connections (used by offline loopback TLS tests). */
  tls?: tls.ConnectionOptions
  /** Extra TLS options for connecting to an https:// proxy (used by offline loopback TLS tests). */
  proxyTls?: tls.ConnectionOptions
  /** Override tunnel handshake timeout in ms. */
  handshakeTimeoutMs?: number
}

function defaultPortFor(protocol: ProxyProtocol): number {
  if (protocol === 'http:') return 80
  return 443
}

function parseProxy(raw: string): ParsedProxy {
  const u = new URL(raw)
  const protocol = u.protocol as ProxyProtocol
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const port = u.port ? Number(u.port) : defaultPortFor(protocol)
  const username = u.username ? decodeURIComponent(u.username) : ''
  const password = u.password ? decodeURIComponent(u.password) : ''
  const authHeader =
    username || password ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}` : undefined
  return { protocol, host, port, authHeader }
}

function encodeIpv4(ip: string): Buffer | undefined {
  if (!net.isIPv4(ip)) return undefined
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  return Buffer.from(parts)
}

function encodeIpv6(ip: string): Buffer {
  const out = Buffer.alloc(16)
  let clean = ip
  const zone = clean.indexOf('%')
  if (zone !== -1) clean = clean.slice(0, zone)
  const lastColon = clean.lastIndexOf(':')
  if (lastColon !== -1 && clean.includes('.')) {
    const v4 = clean
      .slice(lastColon + 1)
      .split('.')
      .map(Number)
    if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255))
      throw new Error('invalid IPv6 target address')
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16)
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16)
    clean = `${clean.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = clean.split('::')
  if (halves.length > 2) throw new Error('invalid IPv6 target address')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1))
    throw new Error('invalid IPv6 target address')
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  for (let i = 0; i < 8; i++) {
    const n = Number.parseInt(groups[i]!, 16)
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error('invalid IPv6 target address')
    out.writeUInt16BE(n, i * 2)
  }
  return out
}

function ipBytes(host: string): Buffer | undefined {
  const clean = host.includes('%') ? host.slice(0, host.indexOf('%')) : host
  const v4 = encodeIpv4(clean)
  if (v4) return v4
  if (!net.isIPv6(clean)) return undefined
  try {
    return encodeIpv6(clean)
  } catch {
    return undefined
  }
}

/** Match a target host and port against parsed NO_PROXY entries. */
export function shouldBypassProxy(host: string, port: number, noProxy: readonly string[]): boolean {
  if (!noProxy.length) return false
  const target = host
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  const targetIp = ipBytes(target)
  for (const raw of noProxy) {
    if (raw === '*') return true
    let pattern = raw
    let entryPort: number | undefined
    if (pattern.startsWith('[')) {
      const end = pattern.indexOf(']')
      if (end === -1) continue
      const rest = pattern.slice(end + 1)
      pattern = pattern.slice(1, end)
      if (rest.startsWith(':')) {
        const p = Number(rest.slice(1))
        if (!Number.isInteger(p) || p < 1 || p > 65535) continue
        entryPort = p
      } else if (rest !== '') continue
    } else {
      const colon = pattern.lastIndexOf(':')
      if (colon > 0 && pattern.indexOf(':') === colon) {
        const p = Number(pattern.slice(colon + 1))
        if (!Number.isInteger(p) || p < 1 || p > 65535) continue
        entryPort = p
        pattern = pattern.slice(0, colon)
      }
    }
    if (entryPort !== undefined && entryPort !== port) continue
    const cleanPattern = pattern.replace(/\.$/, '').toLowerCase()
    const patternIp = ipBytes(cleanPattern)
    if (targetIp || patternIp) {
      if (targetIp && patternIp && targetIp.equals(patternIp)) return true
      continue
    }
    const domain = cleanPattern.replace(/^(?:\*\.|\.)/, '')
    if (!domain) continue
    if (target === domain || target.endsWith(`.${domain}`)) return true
  }
  return false
}

function formatAuthority(host: string, port: number): string {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`
}

type TunnelState = {
  buf: Buffer
  err?: Error
  closed?: boolean
  wake?: () => void
}

function readUntil(
  socket: net.Socket,
  state: TunnelState,
  ready: (buf: Buffer) => number,
  maxBytes: number,
  deadlineErr: () => Error | undefined,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const err = deadlineErr() ?? state.err
      if (err) {
        state.wake = undefined
        reject(err)
        return
      }
      const n = ready(state.buf)
      if (n > 0) {
        state.wake = undefined
        if (n > maxBytes) {
          reject(new Error('proxy handshake response too large'))
          return
        }
        const slice = state.buf.subarray(0, n)
        state.buf = state.buf.subarray(n)
        resolve(slice)
        return
      }
      if (state.buf.length > maxBytes) {
        state.wake = undefined
        reject(new Error('proxy handshake response too large'))
        return
      }
      if (state.closed || socket.destroyed) {
        state.wake = undefined
        reject(new Error('proxy closed connection during handshake'))
      }
    }
    state.wake = check
    check()
  })
}

async function handshakeHttpConnect(
  socket: net.Socket,
  state: TunnelState,
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  deadlineErr: () => Error | undefined,
): Promise<void> {
  const authority = formatAuthority(targetHost, targetPort)
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: Keep-Alive']
  if (proxy.authHeader) lines.push(`Proxy-Authorization: ${proxy.authHeader}`)
  socket.write(`${lines.join('\r\n')}\r\n\r\n`)

  let budget = MAX_CONNECT_HEADER_BYTES
  for (let responses = 0; responses < 5; responses++) {
    // oxlint-disable-next-line no-await-in-loop
    const headBuf = await readUntil(
      socket,
      state,
      buf => {
        const idx = buf.indexOf('\r\n\r\n')
        return idx === -1 ? 0 : idx + 4
      },
      budget,
      deadlineErr,
    )
    budget -= headBuf.length
    const firstLine = headBuf.toString('latin1').split('\r\n', 1)[0] ?? ''
    const match = /^HTTP\/1\.[01] (\d{3})(?: [^\r\n]*)?$/.exec(firstLine)
    if (!match) throw new Error('proxy CONNECT returned an invalid status line')
    const status = Number(match[1])
    if (status >= 100 && status < 200) {
      if (budget <= 0) throw new Error('proxy handshake response too large')
      continue
    }
    if (status < 200 || status >= 300) throw new Error(`proxy CONNECT rejected with status ${status}`)
    return
  }
  throw new Error('proxy CONNECT returned too many informational responses')
}

type EstablishedTunnel = {
  socket: net.Socket
  /** Remove the handshake error guard synchronously after the caller attaches its own error listener. */
  releaseGuard(): void
}

async function openProxyTunnel(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  pendingSockets: Set<net.Socket>,
  isClosed: () => boolean,
  proxyTls?: tls.ConnectionOptions,
): Promise<EstablishedTunnel> {
  if (isClosed()) throw new Error('proxy transport destroyed')
  if (!targetHost || hasControlOrSpace(targetHost)) throw new Error('invalid proxy target host')
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535)
    throw new Error('invalid proxy target port')

  const socket: net.Socket =
    proxy.protocol === 'https:'
      ? tls.connect({
          host: proxy.host,
          port: proxy.port,
          servername: net.isIP(proxy.host) ? '' : proxy.host,
          ...proxyTls,
        })
      : net.connect({ host: proxy.host, port: proxy.port })

  pendingSockets.add(socket)
  const state: TunnelState = { buf: Buffer.alloc(0) }
  let timedOut: Error | undefined

  // Single persistent listener set covers the full handshake and handoff window so no unhandled 'error' can escape.
  const onData = (chunk: Buffer) => {
    state.buf = Buffer.concat([state.buf, chunk])
    state.wake?.()
  }
  const onError = (err: Error) => {
    state.err ??= timedOut ?? new Error(err.message || 'proxy connection failed')
    state.wake?.()
  }
  const onClose = () => {
    state.closed = true
    state.wake?.()
  }
  socket.on('data', onData)
  socket.on('error', onError)
  socket.on('close', onClose)
  socket.on('end', onClose)

  const timer = setTimeout(() => {
    timedOut = new Error('proxy tunnel timed out')
    state.err ??= timedOut
    socket.destroy(timedOut)
    state.wake?.()
  }, timeoutMs)
  timer.unref()

  try {
    await new Promise<void>((resolve, reject) => {
      const event = proxy.protocol === 'https:' ? 'secureConnect' : 'connect'
      const done = (err?: Error) => {
        socket.off(event, onConnect)
        state.wake = undefined
        if (err) reject(err)
        else resolve()
      }
      const onConnect = () => done()
      state.wake = () => {
        const err = timedOut ?? state.err
        if (err) done(err)
        else if (state.closed || socket.destroyed) done(new Error('proxy closed before tunnel established'))
      }
      socket.once(event, onConnect)
      state.wake()
    })

    await handshakeHttpConnect(socket, state, proxy, targetHost, targetPort, () => timedOut)
    clearTimeout(timer)
    if (isClosed()) throw new Error('proxy transport destroyed')
    if (timedOut ?? state.err) throw timedOut ?? state.err!
    if (state.closed || socket.destroyed) throw new Error('proxy closed connection during handshake')

    // Detach data/close listeners before unshifting pipelined bytes, while keeping onError until caller handoff.
    socket.off('data', onData)
    socket.off('close', onClose)
    socket.off('end', onClose)
    if (state.buf.length > 0) socket.unshift(state.buf)
    pendingSockets.delete(socket)
    return {
      socket,
      releaseGuard: () => {
        socket.off('error', onError)
      },
    }
  } catch (err) {
    clearTimeout(timer)
    pendingSockets.delete(socket)
    socket.off('data', onData)
    socket.off('close', onClose)
    socket.off('end', onClose)
    socket.destroy()
    throw timedOut ?? state.err ?? err
  }
}

class ProxyHttpsAgent extends https.Agent {
  readonly #proxy: ParsedProxy | undefined
  readonly #noProxy: readonly string[]
  readonly #extraTls: tls.ConnectionOptions | undefined
  readonly #proxyTls: tls.ConnectionOptions | undefined
  readonly #timeoutMs: number
  readonly #pending = new Set<net.Socket>()
  #destroyed = false

  constructor(proxy: ParsedProxy | undefined, noProxy: readonly string[], opts: ProxyTransportTestOptions = {}) {
    super({ keepAlive: false })
    this.#proxy = proxy
    this.#noProxy = noProxy
    this.#extraTls = opts.tls
    this.#proxyTls = opts.proxyTls
    this.#timeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  }

  override destroy(): void {
    this.#destroyed = true
    for (const s of this.#pending) s.destroy(new Error('proxy transport destroyed'))
    this.#pending.clear()
    super.destroy()
  }

  override createConnection(
    options: https.RequestOptions,
    cb?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const rawHost = String(options.hostname ?? options.host ?? 'localhost').replace(/^\[|\]$/g, '')
    const port = Number(options.port || options.defaultPort || 443)
    if (!this.#proxy || shouldBypassProxy(rawHost, port, this.#noProxy)) {
      return super.createConnection(this.#extraTls ? { ...options, ...this.#extraTls } : options, cb)
    }
    const timeoutMs =
      typeof options.timeout === 'number' && options.timeout > 0
        ? Math.min(options.timeout, this.#timeoutMs)
        : this.#timeoutMs
    const proxy = this.#proxy
    void (async () => {
      let tunnel: EstablishedTunnel | undefined
      try {
        tunnel = await openProxyTunnel(
          proxy,
          rawHost,
          port,
          timeoutMs,
          this.#pending,
          () => this.#destroyed,
          this.#proxyTls,
        )
        const servername = (options as tls.ConnectionOptions).servername ?? (net.isIP(rawHost) ? '' : rawHost)
        const tlsOpts: tls.ConnectionOptions = {
          ...(options as tls.ConnectionOptions),
          ...this.#extraTls,
          socket: tunnel.socket,
          // Keep host for TLS certificate identity verification (especially IP-literal targets where SNI is omitted).
          host: rawHost,
          servername,
          port: undefined,
          path: undefined,
        }
        const tlsSocket = tls.connect(tlsOpts)
        tunnel.releaseGuard()
        const tlsTimer = setTimeout(() => {
          tlsSocket.destroy(new Error('TLS handshake timed out'))
        }, timeoutMs)
        tlsTimer.unref()
        const clearTlsTimer = () => clearTimeout(tlsTimer)
        tlsSocket.once('secureConnect', clearTlsTimer)
        tlsSocket.once('error', clearTlsTimer)
        tlsSocket.once('close', clearTlsTimer)
        cb?.(null, tlsSocket)
      } catch (err) {
        tunnel?.socket.destroy()
        cb?.(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex)
      }
    })()
    return undefined
  }
}

/** Builds WhatsApp-scoped proxy agents, or returns undefined when no proxy is configured. */
export function createWaProxyTransport(
  cfg: ProxyConfig,
  testOpts: ProxyTransportTestOptions = {},
): WaProxyTransport | undefined {
  if (!cfg.httpsProxy && !cfg.httpProxy) return undefined
  const httpsProxy = cfg.httpsProxy ? parseProxy(cfg.httpsProxy) : undefined
  const agent = new ProxyHttpsAgent(httpsProxy, cfg.noProxy, testOpts)
  const fetchAgent = new ProxyHttpsAgent(httpsProxy, cfg.noProxy, testOpts)
  return {
    agent,
    fetchAgent,
    destroy() {
      agent.destroy()
      fetchAgent.destroy()
    },
  }
}

/**
 * Bun's fetch does not use the agents above, and on Bun Baileys also uploads media with fetch, so media,
 * history and app-state requests would skip the proxy. Bun's fetch reads HTTPS_PROXY, HTTP_PROXY and NO_PROXY
 * instead, so on Bun the adapter's proxy settings are copied there. Does nothing on Node or without a proxy.
 * Bun also splits NO_PROXY entries on spaces and matches CIDR ranges; shouldBypassProxy treats such entries as
 * matching nothing, so they are left out and Bun bypasses exactly the hosts Node does.
 */
export function useProxyForBunFetch(
  cfg: ProxyConfig,
  env: NodeJS.ProcessEnv,
  isBun = process.versions.bun !== undefined,
): void {
  if (!isBun || (!cfg.httpsProxy && !cfg.httpProxy)) return
  for (const name of ['https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'no_proxy']) delete env[name]
  // href is the normalized form, so Bun reads the same proxy the agents use (for example `http:host:8080`).
  if (cfg.httpsProxy) env.HTTPS_PROXY = new URL(cfg.httpsProxy).href
  else delete env.HTTPS_PROXY
  if (cfg.httpProxy) env.HTTP_PROXY = new URL(cfg.httpProxy).href
  else delete env.HTTP_PROXY
  const noProxy = cfg.noProxy.filter(entry => !/[\s/]/.test(entry))
  if (noProxy.length) env.NO_PROXY = noProxy.join(',')
  else delete env.NO_PROXY
}
