// Plugin mode: the client side of the bridge to the WhatsApp plugin inside MaiBot (docs/bridge-protocol.md).
// The socket, reconnect, heartbeat, write timeout and 1008 handling are MaiClient's; this adds the control frames.
import { randomBytes } from 'node:crypto'
import { MaiDropped, type Log, type MaiLink, type SendTicket } from './adapter.ts'
import { MaiClient } from './maibot.ts'

const VERSION = 1
const INBOUND_TIMEOUT_MS = 15_000
/** Results the plugin has not acknowledged yet. Each send gets one, and the send queue holds at most 100. */
const OUTBOX_MAX = 500
/** Sent in every hello. A new value tells the plugin this process restarted, so its old sends are gone. */
const SESSION = randomBytes(16).toString('hex')

export type WhatsAppState = 'open' | 'connecting' | 'closed'
type InboundResult = 'accepted' | 'refused' | 'unknown'
type SendResult = { op: 'send_result'; id: string; result: string; reason?: string; stanza?: string }

export type BridgeClientOptions = {
  url: string
  token: string
  /** The bot JID, sent in hello. */
  account: string
  /** One send from MaiBot: the legacy outbound frame as JSON text, and its ticket. */
  onSend: (frame: string, ticket: SendTicket) => void
  onFatal?: (reason: string) => void
  log?: Log
  minBackoffMs?: number
  maxBackoffMs?: number
  connectTimeoutMs?: number
  writeTimeoutMs?: number
  heartbeatMs?: number
  inboundTimeoutMs?: number
}

/** Message keys and correlation ids (the MaiBot message id, `#` and 8 hex characters). */
const isId = (x: unknown): x is string => typeof x === 'string' && /^[\w.:|@#-]{1,256}$/.test(x)

export class Ticket implements SendTicket {
  handed = false
  cancelled = false
  done = false
  readonly id: string
  readonly deadline: number
  readonly instance: string
  readonly #live: () => string | undefined
  readonly #emit: (t: Ticket, r: SendResult) => void
  constructor(
    id: string,
    deadline: number,
    instance: string,
    live: () => string | undefined,
    emit: (t: Ticket, r: SendResult) => void,
  ) {
    this.id = id
    this.deadline = deadline
    this.instance = instance
    this.#live = live
    this.#emit = emit
  }
  gate(now: number): string | undefined {
    if (this.cancelled) return 'cancelled'
    if (now > this.deadline) return 'deadline'
    if (this.#live() !== this.instance) return 'bridge-down'
    return undefined
  }
  report(result: 'sent' | 'refused' | 'unknown', detail?: string): void {
    if (this.done) return
    this.done = true
    const r: SendResult = { op: 'send_result', id: this.id, result }
    if (detail !== undefined) {
      if (result === 'sent') r.stanza = detail
      else r.reason = detail
    }
    this.#emit(this, r)
  }
}

export class BridgeClient implements MaiLink {
  readonly #mai: MaiClient
  readonly #o: BridgeClientOptions
  readonly #log: Log
  /** Instance id from the last welcome. Kept across reconnects, so a welcome can tell a reload from a reconnect. */
  #instance: string | undefined
  /** True once this socket got its welcome. */
  #welcomed = false
  #state: { whatsapp: WhatsAppState; verified: boolean } = { whatsapp: 'connecting', verified: false }
  #pairing: { qr: string | null; code: string | null } = { qr: null, code: null }
  readonly #inbound = new Map<string, (r: InboundResult) => void>()
  /** Sends from MaiBot that have no result yet, by id. */
  readonly #tickets = new Map<string, Ticket>()
  /** Results for the current instance that the plugin has not acknowledged, by id. Replayed on its next welcome. */
  readonly #outbox = new Map<string, SendResult>()

  constructor(o: BridgeClientOptions) {
    this.#o = o
    this.#log = o.log ?? (() => {})
    this.#mai = new MaiClient({
      ...o,
      log: this.#log,
      onFrame: d => this.#onFrame(d),
      onOpen: () => this.#onOpen(),
      onClose: () => this.#onClose(),
    })
  }

  /** True when the socket is open and the plugin answered hello. */
  get connected(): boolean {
    return this.#mai.connected && this.#welcomed
  }

  start(): void {
    this.#mai.start()
  }

  stop(): Promise<void> {
    return this.#mai.stop()
  }

  /** Forward one inbound message and wait for MaiBot's answer. Rejects with MaiDropped unless MaiBot accepted it. */
  async send(frame: object, id?: string): Promise<void> {
    if (!isId(id)) throw new Error('inbound message without an id')
    if (!this.connected) throw new MaiDropped('maibot-unknown')
    this.#inbound.get(id)?.('unknown')
    const answer = new Promise<InboundResult>(resolve => {
      const timer = setTimeout(() => finish('unknown'), this.#o.inboundTimeoutMs ?? INBOUND_TIMEOUT_MS)
      const finish = (r: InboundResult) => {
        clearTimeout(timer)
        if (this.#inbound.get(id) === finish) this.#inbound.delete(id)
        resolve(r)
      }
      this.#inbound.set(id, finish)
    })
    // A failed write closes the socket, and the close answers unknown.
    this.#mai.send({ op: 'inbound', id, frame }).catch(() => this.#inbound.get(id)?.('unknown'))
    const r = await answer
    if (r !== 'accepted') throw new MaiDropped(r === 'refused' ? 'maibot-refused' : 'maibot-unknown')
  }

  /** The WhatsApp socket or the identity and group check changed. */
  setState(whatsapp: WhatsAppState, verified: boolean): void {
    if (this.#state.whatsapp === whatsapp && this.#state.verified === verified) return
    this.#state = { whatsapp, verified }
    if (this.#mai.connected) this.#write({ op: 'state', whatsapp, verified })
  }

  /** Pairing data for the WebUI. Fields left out keep their value, and null clears one. */
  setPairing(p: { qr?: string | null; code?: string | null }): void {
    const next = {
      qr: p.qr !== undefined ? p.qr : this.#pairing.qr,
      code: p.code !== undefined ? p.code : this.#pairing.code,
    }
    if (next.qr === this.#pairing.qr && next.code === this.#pairing.code) return
    this.#pairing = next
    if (this.#mai.connected) this.#write({ op: 'pairing', ...next })
  }

  #write(frame: object): void {
    // A failed write terminates the socket, and the next open sends hello with the current state again.
    this.#mai.send(frame).catch(() => {})
  }

  #onOpen(): void {
    this.#welcomed = false
    this.#write({ op: 'hello', v: VERSION, session: SESSION, account: this.#o.account, ...this.#state })
    if (this.#pairing.qr !== null || this.#pairing.code !== null) this.#write({ op: 'pairing', ...this.#pairing })
  }

  #onClose(): void {
    this.#welcomed = false
    for (const finish of this.#inbound.values()) finish('unknown')
  }

  #onFrame(data: Buffer): void {
    let f: any
    try {
      f = JSON.parse(data.toString('utf8'))
    } catch {
      return this.#log('bridge-bad-frame', { reason: 'json' })
    }
    switch (f?.op) {
      case 'welcome':
        return this.#onWelcome(f)
      case 'inbound_result':
        if (isId(f.id) && ['accepted', 'refused', 'unknown'].includes(f.result)) this.#inbound.get(f.id)?.(f.result)
        else this.#log('bridge-bad-frame', { reason: 'inbound_result' })
        return
      case 'send':
        return this.#onSend(f)
      case 'result_ack':
        if (isId(f.id)) this.#outbox.delete(f.id)
        else this.#log('bridge-bad-frame', { reason: 'result_ack' })
        return
      case 'cancel': {
        const t = isId(f.id) ? this.#tickets.get(f.id) : undefined
        if (t && !t.handed) {
          t.cancelled = true
          t.report('refused', 'cancelled')
        }
        return
      }
      default:
        this.#log('bridge-unknown-op', { op: typeof f?.op === 'string' ? f.op.slice(0, 32) : typeof f?.op })
    }
  }

  #onWelcome(f: { v?: unknown; instance?: unknown }): void {
    if (f.v !== VERSION || !isId(f.instance)) return this.#log('bridge-bad-frame', { reason: 'welcome' })
    const fresh = this.#instance !== undefined && f.instance !== this.#instance
    if (fresh) {
      // A new plugin instance: nobody waits for the old results, and the old sends must not go out. They stay
      // queued until their turn and are refused there (bridge-down) without a report.
      for (const t of this.#tickets.values()) t.done = true
      this.#tickets.clear()
      this.#outbox.clear()
    }
    this.#instance = f.instance
    this.#welcomed = true
    this.#log('bridge-welcome', { new_instance: fresh })
    for (const r of this.#outbox.values()) this.#write(r)
  }

  #onSend(f: { id?: unknown; deadline?: unknown; frame?: unknown }): void {
    if (!isId(f.id)) return this.#log('bridge-bad-frame', { reason: 'send' })
    if (!this.#welcomed || this.#instance === undefined) return this.#log('bridge-bad-frame', { reason: 'send-early' })
    if (this.#tickets.has(f.id)) return this.#log('bridge-bad-frame', { reason: 'send-duplicate' })
    const t = new Ticket(
      f.id,
      typeof f.deadline === 'number' && Number.isFinite(f.deadline) ? f.deadline : Number.NaN,
      this.#instance,
      () => (this.connected ? this.#instance : undefined),
      (ticket, r) => {
        this.#tickets.delete(ticket.id)
        // A result for an instance that has been replaced is dropped.
        if (ticket.instance === this.#instance) this.#emit(r)
      },
    )
    this.#tickets.set(t.id, t)
    const bad = typeof f.frame !== 'object' || f.frame === null || Array.isArray(f.frame) || Number.isNaN(t.deadline)
    if (bad) return t.report('refused', 'frame')
    this.#o.onSend(JSON.stringify(f.frame), t)
  }

  /** Keep a result until the plugin acknowledges it, and write it now if the bridge is up. */
  #emit(r: SendResult): void {
    this.#outbox.set(r.id, r)
    if (this.#outbox.size > OUTBOX_MAX) this.#outbox.delete(this.#outbox.keys().next().value!)
    if (this.connected) this.#write(r)
  }
}
