// MaiBot legacy maim_message WebSocket client with bounded reconnect backoff.
import http from 'node:http'
import { WebSocket } from 'ws'
import { redact, type Log, type MaiLink } from './adapter.ts'
import { MAX_MEDIA_FRAME_BYTES } from './translate.ts'

export type MaiClientOptions = {
  url: string
  token: string
  onFrame: (data: Buffer) => void
  onFatal?: (reason: string) => void
  /** Called once each socket opens, before any frame from MaiBot is read. */
  onOpen?: () => void
  /** Called once each socket closes, before a reconnect is scheduled. */
  onClose?: () => void
  log?: Log
  minBackoffMs?: number
  maxBackoffMs?: number
  connectTimeoutMs?: number
  writeTimeoutMs?: number
  heartbeatMs?: number
}

export class MaiClient implements MaiLink {
  private ws: WebSocket | null = null
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private attempt = 0
  // Dedicated direct agent ensures loopback traffic never inherits http.globalAgent even if NODE_USE_ENV_PROXY=1.
  private readonly agent = new http.Agent({ keepAlive: false })
  readonly o: MaiClientOptions
  constructor(o: MaiClientOptions) {
    this.o = o
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  start(): void {
    this.stopped = false
    this.open()
  }

  stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    const ws = this.ws
    this.ws = null
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      this.agent.destroy()
      return Promise.resolve()
    }
    return new Promise(r => {
      const done = () => {
        this.agent.destroy()
        r()
      }
      ws.once('close', done)
      ws.close(1000)
      setTimeout(() => {
        ws.terminate()
        done()
      }, 2000).unref()
    })
  }

  /** Write one frame. A write that does not finish within the timeout drops the connection, so queues cannot stall. */
  send(frame: object): Promise<void> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('MaiBot not connected'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('MaiBot write timed out'))
        ws.terminate() // the close handler reconnects
      }, this.o.writeTimeoutMs ?? 10_000)
      ws.send(JSON.stringify(frame), e => {
        clearTimeout(timer)
        if (e) reject(e)
        else resolve()
      })
    })
  }

  private open(): void {
    const log = this.o.log ?? (() => {})
    const ws = new WebSocket(this.o.url, {
      agent: this.agent,
      headers: { authorization: this.o.token, platform: 'whatsapp' },
      handshakeTimeout: this.o.connectTimeoutMs ?? 5000,
      maxPayload: MAX_MEDIA_FRAME_BYTES,
      followRedirects: false,
    })
    this.ws = ws
    ws.on('open', () => {
      this.attempt = 0
      log('maibot-open')
      // Heartbeat: a peer that stops answering pings is dropped, so the close path reconnects.
      let alive = true
      ws.on('pong', () => {
        alive = true
      })
      const beat = setInterval(() => {
        if (!alive) return ws.terminate()
        alive = false
        ws.ping()
      }, this.o.heartbeatMs ?? 30_000).unref()
      ws.once('close', () => clearInterval(beat))
      this.o.onOpen?.()
    })
    ws.on('message', (data: Buffer) => this.o.onFrame(data))
    ws.on('error', e => log('maibot-error', { message: redact((e as Error).message) }))
    ws.on('close', code => {
      ws.removeAllListeners('message')
      if (this.ws === ws) this.ws = null
      log('maibot-close', { code })
      this.o.onClose?.()
      if (this.stopped) return
      if (code === 1008) {
        // 1008: MaiBot rejected the token or bot ID, so retrying will not help.
        this.stopped = true
        this.o.onFatal?.('maibot-auth-rejected')
        return
      }
      const min = this.o.minBackoffMs ?? 1000,
        max = this.o.maxBackoffMs ?? 30000
      const delay = Math.min(max, min * 2 ** Math.min(this.attempt++, 10))
      this.timer = setTimeout(() => this.open(), delay)
    })
  }
}
