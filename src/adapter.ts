// Runs the queues, state and transports. Parsing and validation live in translate.ts.
// Callers pass in both sockets, so this module opens no connections of its own.
import { existsSync } from 'node:fs'
import type { proto, WAMessage, WAMessageKey } from 'baileys'
import { GROUP_JID, LID_JID, PN_JID, type Limits } from './config.ts'
import type { Store } from './store.ts'
import {
  STANZA_ID,
  chatKind,
  inboundFrame,
  inboundSegments,
  isUserJid,
  messageKey,
  normJid,
  parseOutbound,
  readText,
  isStale,
} from './translate.ts'

const QUEUE_MAX = 100
const QUOTE_TTL_MS = 6 * 3600 * 1000
const QUOTE_MAX = 500
const NAME_TTL_MS = 600_000
const METADATA_TIMEOUT_MS = 5000

export type Log = (event: string, fields?: Record<string, string | number | boolean>) => void

/** Subset of a Baileys socket used by the adapter. */
export interface WaSocket {
  ev: { on(event: string, fn: (arg: any) => void): void; off(event: string, fn: (arg: any) => void): void }
  sendMessage(
    jid: string,
    content: { text: string; mentions?: string[] },
    options?: { quoted?: WAMessage },
  ): Promise<WAMessage | undefined>
  groupMetadata?(jid: string): Promise<{ subject?: string }>
}

/** Connection to MaiBot (see maibot.ts). send() resolves when the frame is written to the socket. MaiBot does not acknowledge it. */
export interface MaiLink {
  readonly connected: boolean
  send(frame: object): Promise<void>
}

export type AdapterOptions = Limits & {
  account: string
  groups: string[]
  killFile?: string
  store: Store
  mai: MaiLink
  log?: Log
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Forward private chats and allow replies to people who messaged first. Off by default. */
  privateChats?: boolean
}

/** Error text for logs: WhatsApp ids of any length and long digit runs (phone numbers) masked, length capped. */
export const redact = (s: string): string =>
  s
    .replace(/[\d:.-]+@[a-z.]+/gi, '#@')
    .replace(/\d{6,}/g, '#')
    .slice(0, 200)
const errMessage = (e: unknown) => redact(e instanceof Error ? e.message : String(e))

/** Runs jobs one at a time. When `max` jobs are waiting, new jobs are dropped. */
class SerialQueue {
  #tail: Promise<void> = Promise.resolve()
  #pending = 0
  readonly #max: number
  readonly #onError: (e: unknown) => void
  constructor(max: number, onError: (e: unknown) => void) {
    this.#max = max
    this.#onError = onError
  }
  push(fn: () => Promise<void>): boolean {
    if (this.#pending >= this.#max) return false
    this.#pending++
    this.#tail = this.#tail
      .then(fn)
      .catch(this.#onError)
      .finally(() => {
        this.#pending--
      })
    return true
  }
  idle(): Promise<void> {
    return this.#tail
  }
}

/** Small LRU cache with expiry. Kept in memory so quoted message bodies stay off disk. */
class ExpiringCache<V> {
  readonly #m = new Map<string, { v: V; at: number }>()
  readonly #max: number
  readonly #ttl: number
  readonly #now: () => number
  constructor(max: number, ttl: number, now: () => number) {
    this.#max = max
    this.#ttl = ttl
    this.#now = now
  }
  set(k: string, v: V): void {
    this.#m.delete(k)
    this.#m.set(k, { v, at: this.#now() })
    while (this.#m.size > this.#max) this.#m.delete(this.#m.keys().next().value!)
  }
  get(k: string): V | undefined {
    const e = this.#m.get(k)
    if (!e) return undefined
    if (this.#now() - e.at > this.#ttl) {
      this.#m.delete(k)
      return undefined
    }
    return e.v
  }
}

export class Adapter {
  readonly sendsEnabled = new Set<string>()
  /** True once this connection's identity is verified. Private replies need only this, not group membership. */
  whatsappVerified = false
  /** Epoch ms until which WhatsApp restricts this account (reachout time lock). No sends before then. */
  pausedUntil = 0
  readonly dropped = { queue: 0, stale: 0, maiDown: 0, rate: 0, private: 0, otherChat: 0 }
  #wa: WaSocket | null = null
  readonly #o: AdapterOptions
  readonly #groups: ReadonlySet<string>
  readonly #log: Log
  readonly #now: () => number
  readonly #inQ: SerialQueue
  readonly #outQ: SerialQueue
  readonly #quotes: ExpiringCache<WAMessage>
  readonly #own: ExpiringCache<proto.IMessage>
  readonly #names = new Map<string, { name: string; at: number }>()
  readonly #recentSends: number[] = []
  #lastSend = 0

  constructor(o: AdapterOptions) {
    if (!PN_JID.test(o.account) || !o.groups.length || !o.groups.every(g => GROUP_JID.test(g)))
      throw new Error('invalid adapter config')
    this.#o = o
    this.#groups = new Set(o.groups)
    this.#log = o.log ?? (() => {})
    this.#now = o.now ?? Date.now
    const onError = (e: unknown) => this.#log('error', { message: errMessage(e) })
    this.#inQ = new SerialQueue(QUEUE_MAX, onError)
    this.#outQ = new SerialQueue(QUEUE_MAX, onError)
    this.#quotes = new ExpiringCache(QUOTE_MAX, QUOTE_TTL_MS, this.#now)
    this.#own = new ExpiringCache(QUOTE_MAX, QUOTE_TTL_MS, this.#now)
  }

  // lifecycle
  readonly #onUpsert = (ev: unknown) => {
    this.#enqueue(this.#inQ, () => this.receive(ev))
  }
  readonly #onLid = (m: { lid?: unknown; pn?: unknown }) => {
    if (this.#o.store.link(normJid(m?.lid), normJid(m?.pn))) this.#o.store.save()
  }

  attach(wa: WaSocket): void {
    this.detach()
    this.#wa = wa
    wa.ev.on('messages.upsert', this.#onUpsert)
    wa.ev.on('lid-mapping.update', this.#onLid)
  }
  detach(): void {
    if (!this.#wa) return
    this.#wa.ev.off('messages.upsert', this.#onUpsert)
    this.#wa.ev.off('lid-mapping.update', this.#onLid)
    this.#wa = null
  }
  /** Queue a frame received from MaiBot. Returns false if the queue is full. */
  onFrame(raw: unknown): boolean {
    return this.#enqueue(this.#outQ, () => this.deliver(raw))
  }
  async idle(): Promise<void> {
    await this.#inQ.idle()
    await this.#outQ.idle()
  }

  /** Baileys asks for this when it retries a send. Returns text this adapter sent recently to that same chat, from memory. */
  readonly getMessage = async (key: WAMessageKey): Promise<proto.IMessage | undefined> => {
    if (this.#killed() || typeof key.remoteJid !== 'string' || typeof key.id !== 'string') return undefined
    return this.#own.get(`${key.remoteJid}|${key.id}`) // stanza ids can repeat across chats, so the chat is part of the key
  }

  #enqueue(q: SerialQueue, fn: () => Promise<void>): boolean {
    if (q.push(fn)) return true
    this.dropped.queue++
    this.#log('drop', { reason: 'queue-full' })
    return false
  }
  #killed(): boolean {
    return !!this.#o.killFile && existsSync(this.#o.killFile)
  }
  #key(group: string, sender: string, id: string): string {
    return messageKey(this.#o.account, group, sender, id)
  }

  // inbound
  async receive(event: unknown): Promise<void> {
    const ev = event as { type?: unknown; messages?: unknown } | null
    if (ev?.type !== 'notify' || !Array.isArray(ev.messages)) return
    for (const m of ev.messages as WAMessage[]) {
      try {
        // Messages are handled in order, one at a time.
        // oxlint-disable-next-line no-await-in-loop
        await this.#receiveOne(m)
      } catch (e) {
        this.#log('error', { message: errMessage(e) })
      }
    }
  }

  async #receiveOne(m: WAMessage): Promise<void> {
    if (this.#killed()) return
    const k = m?.key
    if (!k || k.fromMe || typeof k.id !== 'string' || !STANZA_ID.test(k.id)) return
    const kind = chatKind(k.remoteJid)
    if (kind === 'other') return void this.dropped.otherChat++ // status updates, broadcast lists, newsletters
    if (kind === 'private' && !this.#o.privateChats) return void this.dropped.private++
    const chatJid = k.remoteJid as string
    if (kind === 'group' && !this.#groups.has(chatJid)) return
    const { store } = this.#o
    const isGroup = kind === 'group'
    const raw = normJid(isGroup ? k.participant : chatJid)
    if (!isUserJid(raw)) return
    const alt = normJid(isGroup ? k.participantAlt : k.remoteJidAlt)
    this.#learnAlt(raw, alt)
    if (store.isSelf(raw)) return

    const content = readText(m, this.#o.maxTextLength, this.#o.maxAgeSec, this.#now() / 1000)
    if (!content.ok) {
      if (content.reason === 'stale') this.dropped.stale++
      return
    }

    // A private chat is keyed by the person's canonical id, so a PN and a LID for the same person share one chat.
    const sender = isGroup ? store.addMember(chatJid, raw) : store.canonical(raw)
    const chat = isGroup ? chatJid : sender
    const id = this.#key(chat, sender, k.id)
    if (store.seen(id)) return
    const rawChats = isGroup ? [chatJid] : [raw, ...(isUserJid(alt) ? [alt] : [])]
    const segments = inboundSegments(this.#o.account, chat, content.value, store, rawChats)

    // Save the dedupe key before forwarding. After a crash MaiBot may miss this message, but it will not get it twice and reply twice.
    if (!isGroup) store.noteDm(sender, raw)
    store.markSeen(id)
    store.save()
    this.#quotes.set(id, m)
    let group: { id: string; name: string } | undefined
    if (isGroup) {
      group = { id: chatJid, name: await this.#groupName(chatJid) }
      if (this.#killed()) return // the metadata lookup can take seconds; the operator may have pulled the switch meanwhile
    }
    if (!this.#o.mai.connected) {
      this.dropped.maiDown++
      this.#log('drop', { reason: 'maibot-down' })
      return
    }
    await this.#o.mai.send(
      inboundFrame({
        account: this.#o.account,
        id,
        time: content.value.time,
        ...(group ? { group } : {}),
        sender,
        nickname: m.pushName,
        segments,
      }),
    )
    // Private chats are logged without the person's id.
    this.#log('inbound', { ...(isGroup ? { group: chatJid } : { chat: 'private' }), segments: segments.length })
  }

  /** Link a verified LID and PN pair and save it at once, so it survives even if this message is dropped later. */
  #learnAlt(raw: string, alt: string): void {
    if (!isUserJid(alt) || alt === raw) return
    const [lid, pn] =
      LID_JID.test(raw) && PN_JID.test(alt) ? [raw, alt] : PN_JID.test(raw) && LID_JID.test(alt) ? [alt, raw] : []
    if (!lid || !pn || this.#o.store.pairOf(lid) === pn) return
    if (this.#o.store.link(lid, pn)) this.#o.store.save()
  }

  async #groupName(group: string): Promise<string> {
    const cached = this.#names.get(group)
    if (cached && this.#now() - cached.at < NAME_TTL_MS) return cached.name
    let name = group
    try {
      const meta = await Promise.race([
        this.#wa?.groupMetadata?.(group),
        new Promise<undefined>(r => setTimeout(() => r(undefined), METADATA_TIMEOUT_MS).unref()),
      ])
      if (typeof meta?.subject === 'string' && meta.subject.trim()) name = meta.subject.trim().slice(0, 100)
    } catch {
      /* keep jid as name */
    }
    this.#names.set(group, { name, at: this.#now() })
    return name
  }

  // outbound
  async deliver(raw: unknown): Promise<void> {
    const reject = (reason: string) => {
      this.#log('reject', { reason })
    }
    const { store } = this.#o
    const parsed = parseOutbound(raw, {
      account: this.#o.account,
      groups: this.#groups,
      maxTextLength: this.#o.maxTextLength,
      maxAgeSec: this.#o.maxAgeSec,
      nowSec: this.#now() / 1000,
      memberJid: (g, c) => store.memberJid(g, c),
      ownActual: (g, m) => store.ownActual(g, m),
      ...(this.#o.privateChats ? { dmJid: (c: string) => store.dmJid(c) } : {}),
    })
    if (!parsed.ok) {
      if (parsed.reason !== 'custom') reject(parsed.reason)
      return
    }
    const plan = parsed.value
    if (this.#killed()) return reject('kill-switch')
    // Groups need membership confirmed on this connection. Private replies need only the verified identity.
    if (plan.private ? !this.whatsappVerified : !this.sendsEnabled.has(plan.group)) return reject('sends-disabled')
    if (this.pausedUntil > this.#now()) return reject('account-restricted')
    const quoted = plan.quoteKey ? this.#quotes.get(plan.quoteKey) : undefined // unknown or expired quote: send as plain text

    const rkey = `${plan.group}|${plan.mid}`
    if (store.outbound(rkey)) return reject('duplicate')
    if (!this.#takeRateSlot()) {
      this.dropped.rate++
      return reject('rate-cap')
    }
    const wait = this.#lastSend + this.#o.sendMinIntervalMs - this.#now()
    if (wait > 0) await (this.#o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))))(wait)
    if (this.#killed()) return reject('kill-switch') // the operator may have pulled it during the wait
    if (isStale(plan.time, this.#now() / 1000, this.#o.maxAgeSec)) return reject('stale') // a long wait can age it out
    if (this.pausedUntil > this.#now()) return reject('account-restricted')
    const wa = this.#wa
    if (!wa) return reject('whatsapp-down')

    // Save the reservation before sending. If the send times out we cannot tell whether it posted, so this id is not sent again.
    store.setOutbound(rkey, 'reserved')
    store.save()
    this.#lastSend = this.#now()
    this.#recentSends.push(this.#lastSend)
    const where = plan.private ? 'private' : plan.group // logs never carry a person's id
    const content = { text: plan.text, ...(plan.mentions.length ? { mentions: plan.mentions } : {}) }
    let result: WAMessage | undefined
    try {
      result = await withTimeout(wa.sendMessage(plan.to, content, quoted ? { quoted } : {}), this.#o.sendTimeoutMs)
    } catch (e) {
      return this.#uncertain(rkey, where, errMessage(e))
    }
    const rid = result?.key?.id
    if (!result || !rid || normJid(result.key.remoteJid) !== normJid(plan.to) || !STANZA_ID.test(rid)) {
      return this.#uncertain(rkey, where, 'no-confirmed-id')
    }
    const actual = this.#key(plan.group, this.#o.account, rid)
    store.setOutbound(rkey, 'sent', actual)
    store.save()
    this.#quotes.set(actual, result)
    if (result.message) this.#own.set(`${result.key.remoteJid}|${rid}`, result.message)
    // No message_id_echo: MaiBot would rename the message in its database but not in the planner's live history,
    // and quotes would then point at an id the planner cannot find. Inbound quotes map back to plan.mid instead.
    this.#log('sent', { group: where, mentions: plan.mentions.length, quoted: !!quoted })
  }

  #takeRateSlot(): boolean {
    const now = this.#now()
    while (this.#recentSends.length && now - this.#recentSends[0]! > 60_000) this.#recentSends.shift()
    return this.#recentSends.length < this.#o.sendMaxPerMinute
  }

  #uncertain(rkey: string, group: string, reason: string): void {
    this.#o.store.setOutbound(rkey, 'uncertain')
    this.#o.store.save()
    this.#log('send-uncertain', { group, reason })
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>()
  const timer = setTimeout(() => reject(new Error('send timeout')), ms)
  return Promise.race([p, promise]).finally(() => clearTimeout(timer))
}
