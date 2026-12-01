// Outbound proxy transport for WhatsApp connections only (Baileys WebSocket, Node HTTP uploads and fetch).
// MaiBot loopback traffic in maibot.ts never uses this module. Zero external dependencies: Node 22 built-ins only.
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { ConfigError, type ProxyConfig } from './config.ts'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000
const MAX_CONNECT_HEADER_BYTES = 16 * 1024

type ProxyProtocol = 'http:' | 'https:' | 'socks5:' | 'socks5h:'

type ParsedProxy = {
  protocol: ProxyProtocol
  host: string
  port: number
  username: string
  password: string
  authHeader?: string
}

type FetchHandler = {
  onConnect?(abort: (reason?: unknown) => void): void
  onError?(err: Error): void
  onHeaders?(statusCode: number, headers: Buffer[], resume: () => void, statusText: string): boolean | void
  onData?(chunk: Buffer): boolean | void
  onComplete?(trailers: Buffer[]): void
}

type FetchDispatchOptions = {
  origin?: string | URL
  path: string
  method?: string
  headers?: Record<string, string | string[] | undefined> | string[]
  body?: unknown
  signal?: AbortSignal | null
  headersTimeout?: number | null
  bodyTimeout?: number | null
}

type FetchDispatcher = {
  dispatch(opts: FetchDispatchOptions, handler: FetchHandler): boolean
}

type WaProxyTransport = {
  /** Proxy agent for Baileys WebSocket (wss://) connections. */
  agent: https.Agent
  /** Proxy agent for Baileys Node HTTP uploads (fetchAgent). */
  fetchAgent: https.Agent
  /** Undici-compatible fetch dispatcher for Baileys fetch() downloads (history sync, app-state patches, media). */
  dispatcher: FetchDispatcher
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
  if (protocol === 'https:') return 443
  return 1080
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
  return { protocol, host, port, username, password, authHeader }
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

const readExact = (socket: net.Socket, state: TunnelState, n: number, deadlineErr: () => Error | undefined) =>
  readUntil(socket, state, buf => (buf.length >= n ? n : 0), Math.max(n, 1024), deadlineErr)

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

async function handshakeSocks5(
  socket: net.Socket,
  state: TunnelState,
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  deadlineErr: () => Error | undefined,
): Promise<void> {
  const hasAuth = Boolean(proxy.username || proxy.password)
  socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))

  const greeting = await readExact(socket, state, 2, deadlineErr)
  if (greeting[0] !== 0x05) throw new Error('SOCKS5 proxy returned an unsupported version')
  const method = greeting[1]!
  if (method === 0xff) throw new Error('SOCKS5 proxy rejected authentication methods')
  if (method === 0x02) {
    if (!hasAuth) throw new Error('SOCKS5 proxy requires authentication')
    const userBuf = Buffer.from(proxy.username, 'utf8')
    const passBuf = Buffer.from(proxy.password, 'utf8')
    if (userBuf.length < 1 || userBuf.length > 255 || passBuf.length < 1 || passBuf.length > 255)
      throw new Error('SOCKS5 credentials must be 1 to 255 bytes')
    socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]))
    const authRes = await readExact(socket, state, 2, deadlineErr)
    if (authRes[0] !== 0x01 || authRes[1] !== 0x00) throw new Error('SOCKS5 proxy authentication failed')
  } else if (method !== 0x00) {
    throw new Error(`SOCKS5 proxy selected unsupported auth method ${method}`)
  }

  let addrPart: Buffer
  if (net.isIPv4(targetHost)) {
    addrPart = Buffer.from([0x01, ...targetHost.split('.').map(Number)])
  } else if (net.isIPv6(targetHost)) {
    addrPart = Buffer.concat([Buffer.from([0x04]), encodeIpv6(targetHost)])
  } else {
    const hostBuf = Buffer.from(targetHost, 'ascii')
    if (hostBuf.length === 0 || hostBuf.length > 255) throw new Error('SOCKS5 target hostname length invalid')
    addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
  }
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(targetPort, 0)
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]))

  const replyHead = await readExact(socket, state, 4, deadlineErr)
  if (replyHead[0] !== 0x05) throw new Error('SOCKS5 proxy returned an invalid reply version')
  if (replyHead[1] !== 0x00) throw new Error(`SOCKS5 CONNECT failed with status ${replyHead[1]}`)
  if (replyHead[2] !== 0x00) throw new Error('SOCKS5 proxy returned an invalid reserved byte')
  const atyp = replyHead[3]!
  if (atyp === 0x01) {
    await readExact(socket, state, 6, deadlineErr)
  } else if (atyp === 0x04) {
    await readExact(socket, state, 18, deadlineErr)
  } else if (atyp === 0x03) {
    const len = (await readExact(socket, state, 1, deadlineErr))[0]!
    if (len === 0) throw new Error('SOCKS5 proxy returned an empty bound domain')
    await readExact(socket, state, len + 2, deadlineErr)
  } else {
    throw new Error(`SOCKS5 proxy returned unsupported address type ${atyp}`)
  }
}

function hasControlOrSpace(s: string): boolean {
  if (/\s/.test(s)) return true
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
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

    if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
      await handshakeHttpConnect(socket, state, proxy, targetHost, targetPort, () => timedOut)
    } else {
      await handshakeSocks5(socket, state, proxy, targetHost, targetPort, () => timedOut)
    }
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

class ProxySocksHttpAgent extends http.Agent {
  readonly #proxy: ParsedProxy
  readonly #noProxy: readonly string[]
  readonly #timeoutMs: number
  readonly #pending = new Set<net.Socket>()
  #destroyed = false

  constructor(proxy: ParsedProxy, noProxy: readonly string[], timeoutMs: number) {
    super({ keepAlive: false })
    this.#proxy = proxy
    this.#noProxy = noProxy
    this.#timeoutMs = timeoutMs
  }

  override destroy(): void {
    this.#destroyed = true
    for (const s of this.#pending) s.destroy(new Error('proxy transport destroyed'))
    this.#pending.clear()
    super.destroy()
  }

  override createConnection(
    options: http.ClientRequestArgs,
    cb?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const rawHost = String(options.hostname ?? options.host ?? 'localhost').replace(/^\[|\]$/g, '')
    const port = Number(options.port || options.defaultPort || 80)
    if (shouldBypassProxy(rawHost, port, this.#noProxy)) {
      return super.createConnection(options, cb)
    }
    const timeoutMs =
      typeof options.timeout === 'number' && options.timeout > 0
        ? Math.min(options.timeout, this.#timeoutMs)
        : this.#timeoutMs
    void (async () => {
      let tunnel: EstablishedTunnel | undefined
      try {
        tunnel = await openProxyTunnel(this.#proxy, rawHost, port, timeoutMs, this.#pending, () => this.#destroyed)
        cb?.(null, tunnel.socket)
        tunnel.releaseGuard()
      } catch (err) {
        tunnel?.socket.destroy()
        cb?.(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex)
      }
    })()
    return undefined
  }
}

function normalizeHeaders(headers: FetchDispatchOptions['headers']): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  if (!headers) return out
  if (Array.isArray(headers)) {
    if (headers.length % 2 !== 0) throw new Error('invalid fetch header list')
    for (let i = 0; i < headers.length; i += 2) {
      const k = headers[i]!.toLowerCase()
      const v = headers[i + 1]!
      const prev = out[k]
      out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v]
    }
    return out
  }
  for (const [rawKey, v] of Object.entries(headers)) {
    if (v === undefined) continue
    const k = rawKey.toLowerCase()
    const prev = out[k]
    if (prev === undefined) {
      out[k] = Array.isArray(v) ? [...v] : v
    } else {
      const arr = Array.isArray(prev) ? prev : [prev]
      out[k] = Array.isArray(v) ? [...arr, ...v] : [...arr, v]
    }
  }
  return out
}

function isAsyncIterable(v: unknown): v is AsyncIterable<unknown> {
  return typeof v === 'object' && v !== null && Symbol.asyncIterator in v
}

function isSyncIterable(v: unknown): v is Iterable<unknown> {
  return typeof v === 'object' && v !== null && Symbol.iterator in v
}

function toChunk(chunk: unknown): string | Uint8Array {
  if (typeof chunk === 'string' || Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) return chunk
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk)
  throw new Error('unsupported fetch request body chunk')
}

function waitForDrainOrClose(req: http.ClientRequest): Promise<void> {
  return new Promise<void>(resolve => {
    const done = () => {
      req.off('drain', done)
      req.off('close', done)
      req.off('error', done)
      resolve()
    }
    req.once('drain', done)
    req.once('close', done)
    req.once('error', done)
  })
}

function writeRequestBody(req: http.ClientRequest, body: unknown, onErr: (err: Error) => void): void {
  if (body === undefined || body === null) {
    req.end()
    return
  }
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
    req.end(body)
    return
  }
  if (ArrayBuffer.isView(body)) {
    req.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength))
    return
  }
  if (body instanceof ArrayBuffer) {
    req.end(Buffer.from(body))
    return
  }
  if (isAsyncIterable(body) || isSyncIterable(body)) {
    void (async () => {
      try {
        for await (const chunk of body) {
          if (req.destroyed) return
          if (!req.write(toChunk(chunk))) {
            await waitForDrainOrClose(req)
            if (req.destroyed) return
          }
        }
        if (!req.destroyed) req.end()
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err))
        req.destroy(e)
        onErr(e)
      }
    })()
    return
  }
  const err = new Error('unsupported fetch request body')
  req.destroy(err)
  onErr(err)
}

function createFetchDispatcher(
  httpsAgent: ProxyHttpsAgent,
  directHttpAgent: http.Agent,
  forwardHttpsAgent: https.Agent,
  httpProxy: ParsedProxy | undefined,
  socksHttpAgent: ProxySocksHttpAgent | undefined,
  noProxy: readonly string[],
  activeRequests: Set<http.ClientRequest>,
  isClosed: () => boolean,
  timeoutMs: number,
  opts: ProxyTransportTestOptions,
): FetchDispatcher {
  return {
    dispatch(dispatchOpts, handler) {
      if (isClosed()) {
        handler.onError?.(new Error('proxy transport destroyed'))
        return false
      }
      if (dispatchOpts.signal?.aborted) {
        const reason = dispatchOpts.signal.reason
        handler.onError?.(reason instanceof Error ? reason : new Error('request aborted'))
        return false
      }

      let originUrl: URL
      let reqPath: string
      let headers: Record<string, string | string[]>
      try {
        const originRaw =
          typeof dispatchOpts.origin === 'string' ? dispatchOpts.origin : (dispatchOpts.origin?.toString() ?? '')
        // Parse origin independently so a path starting with "//" can never override the target authority.
        originUrl = new URL(originRaw)
        if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
          throw new Error('unsupported fetch origin protocol')
        }
        if (!originUrl.hostname) throw new Error('missing fetch origin host')
        const rawPath = dispatchOpts.path || '/'
        if (hasControlOrSpace(rawPath)) throw new Error('invalid fetch request path')
        reqPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
        headers = normalizeHeaders(dispatchOpts.headers)
      } catch (err) {
        handler.onError?.(err instanceof Error ? err : new Error(String(err)))
        return false
      }

      const isHttps = originUrl.protocol === 'https:'
      const targetHost = originUrl.hostname.replace(/^\[|\]$/g, '')
      const targetPort = originUrl.port ? Number(originUrl.port) : isHttps ? 443 : 80
      const method = dispatchOpts.method ?? 'GET'

      let req: http.ClientRequest
      try {
        if (isHttps) {
          req = https.request({
            hostname: targetHost,
            port: targetPort,
            path: reqPath,
            method,
            headers,
            agent: httpsAgent,
            ...opts.tls,
          })
        } else if (httpProxy && !shouldBypassProxy(targetHost, targetPort, noProxy)) {
          if (httpProxy.protocol === 'http:' || httpProxy.protocol === 'https:') {
            const proxyHeaders: Record<string, string | string[]> = { ...headers, host: originUrl.host }
            if (httpProxy.authHeader) proxyHeaders['proxy-authorization'] = httpProxy.authHeader
            const absoluteTarget = `${originUrl.protocol}//${originUrl.host}${reqPath}`
            if (httpProxy.protocol === 'https:') {
              req = https.request({
                hostname: httpProxy.host,
                port: httpProxy.port,
                path: absoluteTarget,
                method,
                headers: proxyHeaders,
                agent: forwardHttpsAgent,
                // Keep TLS identity bound to the HTTPS proxy, not the target Host header.
                servername: net.isIP(httpProxy.host) ? '' : httpProxy.host,
                ...opts.proxyTls,
              })
            } else {
              req = http.request({
                hostname: httpProxy.host,
                port: httpProxy.port,
                path: absoluteTarget,
                method,
                headers: proxyHeaders,
                agent: directHttpAgent,
              })
            }
          } else {
            req = http.request({
              hostname: targetHost,
              port: targetPort,
              path: reqPath,
              method,
              headers,
              agent: socksHttpAgent,
            })
          }
        } else {
          req = http.request({
            hostname: targetHost,
            port: targetPort,
            path: reqPath,
            method,
            headers,
            agent: directHttpAgent,
          })
        }
      } catch (err) {
        handler.onError?.(err instanceof Error ? err : new Error(String(err)))
        return false
      }

      activeRequests.add(req)
      let activeRes: http.IncomingMessage | undefined
      let finished = false
      const cleanup = () => {
        activeRequests.delete(req)
        dispatchOpts.signal?.removeEventListener('abort', onSignalAbort)
      }
      const fail = (err: Error) => {
        if (finished) return
        finished = true
        cleanup()
        handler.onError?.(err)
      }
      const abort = (reason?: unknown) => {
        const err = reason instanceof Error ? reason : new Error('request aborted')
        if (!req.destroyed) req.destroy(err)
        if (activeRes && !activeRes.destroyed) activeRes.destroy(err)
        fail(err)
      }
      const onSignalAbort = () => abort(dispatchOpts.signal?.reason)

      // Attach error listener before invoking any callback or abort handler.
      req.on('error', err => fail(err))
      req.on('close', () => {
        activeRequests.delete(req)
      })
      const reqTimeout =
        typeof dispatchOpts.headersTimeout === 'number' && dispatchOpts.headersTimeout > 0
          ? dispatchOpts.headersTimeout
          : timeoutMs
      req.setTimeout(reqTimeout, () => abort(new Error('proxy request timed out')))

      if (dispatchOpts.signal) {
        dispatchOpts.signal.addEventListener('abort', onSignalAbort, { once: true })
      }

      try {
        handler.onConnect?.(abort)
      } catch (err) {
        abort(err)
        return false
      }
      if (finished) return false

      req.on('response', res => {
        if (finished) {
          res.destroy()
          return
        }
        activeRes = res
        req.setTimeout(0)
        const bodyTimeout =
          typeof dispatchOpts.bodyTimeout === 'number' && dispatchOpts.bodyTimeout > 0 ? dispatchOpts.bodyTimeout : 0
        if (bodyTimeout > 0) res.setTimeout(bodyTimeout, () => abort(new Error('proxy response body timed out')))

        try {
          const rawHeaders = res.rawHeaders.map(h => Buffer.from(h, 'latin1'))
          const keepGoing = handler.onHeaders?.(
            res.statusCode ?? 200,
            rawHeaders,
            () => res.resume(),
            res.statusMessage ?? '',
          )
          if (keepGoing === false) res.pause()
        } catch (err) {
          abort(err)
          return
        }
        if (finished) return

        res.on('data', (chunk: Buffer) => {
          if (finished) return
          try {
            if (handler.onData?.(chunk) === false) res.pause()
          } catch (err) {
            abort(err)
          }
        })
        res.on('end', () => {
          if (finished) return
          finished = true
          cleanup()
          const trailers = res.rawTrailers.map(t => Buffer.from(t, 'latin1'))
          handler.onComplete?.(trailers)
        })
        res.on('error', err => fail(err))
      })

      if (!finished) writeRequestBody(req, dispatchOpts.body, fail)
      return true
    },
  }
}

/** Build WhatsApp-scoped proxy agents and fetch dispatcher, or undefined when no proxy is configured. */
export function createWaProxyTransport(
  cfg: ProxyConfig,
  testOpts: ProxyTransportTestOptions = {},
): WaProxyTransport | undefined {
  if (!cfg.httpsProxy && !cfg.httpProxy) return undefined
  const httpsProxy = cfg.httpsProxy ? parseProxy(cfg.httpsProxy) : undefined
  const httpProxy = cfg.httpProxy ? parseProxy(cfg.httpProxy) : undefined
  const timeoutMs = testOpts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const agent = new ProxyHttpsAgent(httpsProxy, cfg.noProxy, testOpts)
  const fetchAgent = new ProxyHttpsAgent(httpsProxy, cfg.noProxy, testOpts)
  const directHttpAgent = new http.Agent({ keepAlive: false })
  const forwardHttpsAgent = new https.Agent({ keepAlive: false })
  const socksHttpAgent =
    httpProxy && (httpProxy.protocol === 'socks5:' || httpProxy.protocol === 'socks5h:')
      ? new ProxySocksHttpAgent(httpProxy, cfg.noProxy, timeoutMs)
      : undefined
  const activeRequests = new Set<http.ClientRequest>()
  let closed = false
  const dispatcher = createFetchDispatcher(
    fetchAgent,
    directHttpAgent,
    forwardHttpsAgent,
    httpProxy,
    socksHttpAgent,
    cfg.noProxy,
    activeRequests,
    () => closed,
    timeoutMs,
    testOpts,
  )
  return {
    agent,
    fetchAgent,
    dispatcher,
    destroy() {
      closed = true
      for (const req of activeRequests) req.destroy(new Error('proxy transport destroyed'))
      activeRequests.clear()
      agent.destroy()
      fetchAgent.destroy()
      directHttpAgent.destroy()
      forwardHttpsAgent.destroy()
      socksHttpAgent?.destroy()
    },
  }
}

/**
 * Bun's fetch ignores the undici dispatcher above, and on Bun Baileys also uploads media with fetch, so media,
 * history and app-state requests would skip the proxy. Bun's fetch reads HTTPS_PROXY, HTTP_PROXY and NO_PROXY
 * instead, so on Bun the adapter's proxy settings are copied there. Bun's fetch has no SOCKS support, so a SOCKS
 * proxy is refused rather than letting those requests go direct. Does nothing on Node or without a proxy.
 * Bun also splits NO_PROXY entries on spaces and matches CIDR ranges; shouldBypassProxy treats such entries as
 * matching nothing, so they are left out and Bun bypasses exactly the hosts Node does.
 */
export function useProxyForBunFetch(
  cfg: ProxyConfig,
  env: NodeJS.ProcessEnv,
  isBun = process.versions.bun !== undefined,
): void {
  if (!isBun || (!cfg.httpsProxy && !cfg.httpProxy)) return
  for (const url of [cfg.httpsProxy, cfg.httpProxy])
    if (url && !['http:', 'https:'].includes(new URL(url).protocol))
      throw new ConfigError(
        "on Bun the WhatsApp proxy must be http:// or https://: Bun's fetch cannot use SOCKS, so media would bypass it",
      )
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
