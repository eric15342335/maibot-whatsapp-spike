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
  type SendPlan,
} from './translate.ts'

const QUEUE_MAX = 100
const QUOTE_TTL_MS = 6 * 3600 * 1000
const QUOTE_MAX = 500
const NAME_TTL_MS = 600_000
const METADATA_TIMEOUT_MS = 5000
const META_TTL_MS = 1_800_000
// How long after a send timeout the adapter still watches the send promise for a late result.
const LATE_WATCH_MS = 600_000

export type Log = (event: string, fields?: Record<string, string | number | boolean>) => void

/** Subset of a Baileys socket used by the adapter. */
export interface WaSocket {
  ev: { on(event: string, fn: (arg: any) => void): void; off(event: string, fn: (arg: any) => void): void }
  sendMessage(
    jid: string,
    content: { text: string; mentions?: string[] },
    options?: { quoted?: WAMessage },
  ): Promise<WAMessage | undefined>
  groupMetadata?(jid: string): Promise<GroupMeta>
  /** Marks messages read (blue ticks). Optional, so a socket without it just sends no receipts. */
  readMessages?(keys: WAMessageKey[]): Promise<void>
}

/** Group metadata as Baileys returns it. Cached whole, because Baileys reads the participant list from the cache when it sends. */
export type GroupMeta = { subject?: string; participants?: { id: string; lid?: string; phoneNumber?: string }[] }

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
  /** Send WhatsApp read receipts for messages forwarded to MaiBot. On unless set to false. */
  readReceipts?: boolean
}

/** Error text for logs: URL credentials, auth headers, WhatsApp ids and long digit runs masked, length capped. */
export const redact = (s: string): string =>
  s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/]+@/gi, '$1#@')
    .replace(/((?:proxy-)?authorization["']?\s*:\s*["']?digest\s+)[^\r\n]+/gi, '$1#')
    .replace(/((?:proxy-)?authorization["']?\s*:\s*["']?(?:(?:basic|bearer|digest|token)\s+)?)[^\s,"']+/gi, '$1#')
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

/**
 * One serial queue per chat, with one cap on the jobs waiting across all chats.
 * A chat's queue exists only while it has jobs, so the map stays small.
 */
class ChatQueues {
  readonly #chats = new Map<string, { tail: Promise<void>; n: number }>()
  #pending = 0
  readonly #max: number
  readonly #onError: (e: unknown) => void
  constructor(max: number, onError: (e: unknown) => void) {
    this.#max = max
    this.#onError = onError
  }
  get size(): number {
    return this.#chats.size
  }
  /** Jobs queued or running across all chats. */
  get pending(): number {
    return this.#pending
  }
  push(key: string, fn: () => Promise<void>): boolean {
    if (this.#pending >= this.#max) return false
    this.#pending++
    const chat = this.#chats.get(key) ?? { tail: Promise.resolve(), n: 0 }
    chat.n++
    this.#chats.set(key, chat)
    chat.tail = chat.tail
      .then(fn)
      .catch(this.#onError)
      .finally(() => {
        this.#pending--
        if (--chat.n === 0) this.#chats.delete(key)
      })
    return true
  }
  async idle(): Promise<void> {
    while (this.#chats.size) await Promise.all([...this.#chats.values()].map(c => c.tail)) // eslint-disable-line no-await-in-loop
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
  readonly #outQ: ChatQueues
  readonly #quotes: ExpiringCache<WAMessage>
  readonly #own: ExpiringCache<proto.IMessage>
  readonly #names = new Map<string, { name: string; at: number }>()
  // Group metadata, allowlisted groups only, so the size is bounded by the allowlist.
  readonly #meta = new Map<string, { meta: GroupMeta; at: number }>()
  readonly #metaGen = new Map<string, number>()
  readonly #inflight = new Map<string, Promise<GroupMeta | undefined>>()
  readonly #recentSends: number[] = []
  /** Earliest time the next send may start. Slots are reserved in one step, so chats cannot send together. */
  #nextSlot = 0
  /** True while read receipts are failing, so a long outage logs one line. */
  #receiptFailing = false

  constructor(o: AdapterOptions) {
    if (!PN_JID.test(o.account) || !o.groups.length || !o.groups.every(g => GROUP_JID.test(g)))
      throw new Error('invalid adapter config')
    this.#o = o
    this.#groups = new Set(o.groups)
    this.#log = o.log ?? (() => {})
    this.#now = o.now ?? Date.now
    const onError = (e: unknown) => this.#log('error', { message: errMessage(e) })
    this.#inQ = new SerialQueue(QUEUE_MAX, onError)
    this.#outQ = new ChatQueues(QUEUE_MAX, onError)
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

  // Baileys emits these when a group's subject, settings or members change, so the cached copy is stale.
  // Only messages.upsert with type notify reaches MaiBot. Baileys delivers history through messaging-history.set
  // and append upserts, and the adapter listens to neither for messages.
  readonly #onGroups = (updates: unknown) => {
    if (Array.isArray(updates)) for (const u of updates) this.#refreshGroup((u as { id?: unknown } | null)?.id)
  }
  readonly #onParticipants = (u: { id?: unknown } | null) => {
    this.#refreshGroup(u?.id)
  }
  // A change of the disappearing-message timer arrives as chats.update. Baileys reads it from the cached metadata.
  readonly #onChats = (updates: unknown) => {
    if (!Array.isArray(updates)) return
    for (const u of updates as ({ id?: unknown; ephemeralExpiration?: unknown } | null)[])
      if (u && 'ephemeralExpiration' in u) this.#refreshGroup(u.id)
  }

  attach(wa: WaSocket): void {
    this.detach()
    this.#wa = wa
    wa.ev.on('messages.upsert', this.#onUpsert)
    wa.ev.on('lid-mapping.update', this.#onLid)
    wa.ev.on('groups.update', this.#onGroups)
    wa.ev.on('group-participants.update', this.#onParticipants)
    wa.ev.on('chats.update', this.#onChats)
  }
  /** Stop listening for WhatsApp events but keep the socket, so queued replies can still be sent. */
  stopInbound(): void {
    if (!this.#wa) return
    this.#wa.ev.off('messages.upsert', this.#onUpsert)
    this.#wa.ev.off('lid-mapping.update', this.#onLid)
    this.#wa.ev.off('groups.update', this.#onGroups)
    this.#wa.ev.off('group-participants.update', this.#onParticipants)
    this.#wa.ev.off('chats.update', this.#onChats)
  }
  detach(): void {
    if (!this.#wa) return
    this.stopInbound()
    this.#wa = null
    // A new socket may have missed updates, so it starts from fresh metadata. Fetches still in flight are made stale.
    this.#meta.clear()
    this.#inflight.clear()
    for (const g of this.#groups) this.#metaGen.set(g, (this.#metaGen.get(g) ?? 0) + 1)
  }

  /** Current version of a group's cache entry. Pass it to cacheGroup to drop a fetch that an update or detach overtook. */
  metaVersion(group: string): number {
    return this.#metaGen.get(group) ?? 0
  }
  /** Store fetched metadata for an allowlisted group. Also feeds the group-name lookup. */
  cacheGroup(group: string, meta: GroupMeta, version?: number): void {
    if (!this.#groups.has(group)) return
    if (version !== undefined && version !== this.metaVersion(group)) return
    this.#meta.set(group, { meta, at: this.#now() })
    if (typeof meta.subject === 'string' && meta.subject.trim())
      this.#names.set(group, { name: meta.subject.trim().slice(0, 100), at: this.#now() })
  }
  /** Passed to Baileys as cachedGroupMetadata. On a miss the adapter fetches and caches, so Baileys does not repeat the fetch on every send. */
  readonly cachedGroupMetadata = async (jid: string): Promise<GroupMeta | undefined> => {
    const e = this.#meta.get(jid)
    if (e && this.#now() - e.at < META_TTL_MS) return e.meta
    if (e) this.#meta.delete(jid)
    return this.#groups.has(jid) ? this.#load(jid) : undefined // undefined makes Baileys fetch it itself
  }
  /** Drop the cached copy and fetch a fresh one in the background. */
  #refreshGroup(id: unknown): void {
    if (typeof id !== 'string' || !this.#groups.has(id)) return
    this.#meta.delete(id)
    this.#names.delete(id)
    this.#metaGen.set(id, this.metaVersion(id) + 1)
    this.#inflight.delete(id) // a fetch that started before this update must not be shared
    void this.#load(id)
  }
  /** Fetch one group's metadata and cache it. Concurrent callers share one fetch. Undefined when the fetch failed or timed out. */
  #load(group: string): Promise<GroupMeta | undefined> {
    const running = this.#inflight.get(group)
    if (running) return running
    const version = this.metaVersion(group)
    const p = this.#fetchMeta(group).then(meta => {
      if (this.#inflight.get(group) === p) this.#inflight.delete(group)
      if (meta) this.cacheGroup(group, meta, version)
      return meta
    })
    this.#inflight.set(group, p)
    return p
  }
  async #fetchMeta(group: string): Promise<GroupMeta | undefined> {
    try {
      return await Promise.race([
        this.#wa?.groupMetadata?.(group),
        new Promise<undefined>(r => setTimeout(() => r(undefined), METADATA_TIMEOUT_MS).unref()),
      ])
    } catch {
      return undefined
    }
  }
  /** Queue a frame received from MaiBot. Returns false if the queue is full. */
  onFrame(raw: unknown): boolean {
    const key = chatQueueKey(raw)
    const arrived = this.#now()
    if (this.#outQ.push(key, () => this.deliver(raw, arrived))) return true
    this.dropped.queue++
    this.#log('drop', { reason: 'queue-full' })
    return false
  }
  /** Number of chats with queued sends. */
  get chatQueues(): number {
    return this.#outQ.size
  }
  /** Replies queued or being sent right now. */
  get queuedReplies(): number {
    return this.#outQ.pending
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
    // Keys of the messages MaiBot's link accepted. One receipt call covers the whole upsert, sent after the batch is handled.
    const wa = this.#wa // a receipt goes only to the socket that received the batch
    const forwarded: WAMessageKey[] = []
    for (const m of ev.messages as WAMessage[]) {
      try {
        // Messages are handled in order, one at a time.
        // oxlint-disable-next-line no-await-in-loop
        const key = await this.#receiveOne(m)
        if (key) forwarded.push(key)
      } catch (e) {
        this.#log('error', { message: errMessage(e) })
      }
    }
    this.#markRead(wa, forwarded)
  }

  /**
   * Fire and forget: a receipt never delays the inbound queue and its failure never affects a message.
   * Baileys stops at the first failing chat, so each chat gets its own call. Its own IQ is bounded by defaultQueryTimeoutMs.
   * A failure is logged once, then not again until a receipt call succeeds.
   */
  #markRead(wa: WaSocket | null, keys: WAMessageKey[]): void {
    if (!keys.length || this.#o.readReceipts === false || !wa?.readMessages || wa !== this.#wa || this.#killed()) return
    const byChat = new Map<string, WAMessageKey[]>()
    for (const k of keys) byChat.set(k.remoteJid ?? '', [...(byChat.get(k.remoteJid ?? '') ?? []), k])
    for (const chatKeys of byChat.values()) {
      const failed = (e: unknown) => {
        if (this.#receiptFailing) return
        this.#receiptFailing = true
        this.#log('receipt-failed', { reason: errMessage(e), count: chatKeys.length })
      }
      try {
        wa.readMessages(chatKeys).then(() => {
          this.#receiptFailing = false
          return true
        }, failed)
      } catch (e) {
        failed(e)
      }
    }
  }

  /** Returns the message key when the frame reached MaiBot's link, so the caller can mark it read. */
  async #receiveOne(m: WAMessage): Promise<WAMessageKey | undefined> {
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
    return k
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
    const meta = await this.#load(group) // also caches the participants, so the next send does not fetch them
    if (typeof meta?.subject === 'string' && meta.subject.trim()) name = meta.subject.trim().slice(0, 100)
    this.#names.set(group, { name, at: this.#now() })
    return name
  }

  // outbound
  async deliver(raw: unknown, arrived: number = this.#now()): Promise<void> {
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
    const plan: Planned = { ...parsed.value, arrived }
    const why = this.#blocked(plan)
    if (why) return reject(why)
    const quoted = plan.quoteKey ? this.#quotes.get(plan.quoteKey) : undefined // unknown or expired quote: send as plain text

    const rkey = `${plan.group}|${plan.mid}`
    if (store.outbound(rkey)) return reject('duplicate')
    return this.#transmit(plan, rkey, quoted, chatQueueKey(raw), false)
  }

  /** Why a planned send may not go out now, or undefined. Shared by the first attempt and the late retry. */
  #blocked(plan: SendPlan): string | undefined {
    if (this.#killed()) return 'kill-switch'
    // Groups need membership confirmed on this connection. Private replies need only the verified identity.
    if (plan.private ? !this.whatsappVerified : !this.sendsEnabled.has(plan.group)) return 'sends-disabled'
    if (this.pausedUntil > this.#now()) return 'account-restricted'
    return undefined
  }

  /**
   * Pace and send one planned message. `retry` marks the single late retry: its refusals log send-retry-skipped
   * instead of reject, and a timeout on it is never watched, so a frame is retried at most once.
   */
  async #transmit(
    plan: Planned,
    rkey: string,
    quoted: WAMessage | undefined,
    qkey: string,
    retry: boolean,
  ): Promise<void> {
    const { store } = this.#o
    const reject = (reason: string) => {
      this.#log(retry ? 'send-retry-skipped' : 'reject', { reason })
    }
    if (!this.#takeRateSlot()) {
      if (!retry) this.dropped.rate++
      return reject('rate-cap')
    }
    // Reserve the rate slot and the send time in one step, before any await, so another chat cannot take the same one.
    const start = Math.max(this.#now(), this.#nextSlot)
    this.#nextSlot = start + this.#o.sendMinIntervalMs
    this.#recentSends.push(start)
    const wait = start - this.#now()
    if (wait > 0) await (this.#o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))))(wait)
    const why = this.#blocked(plan) // the operator may have pulled the switch during the wait
    if (why) return reject(why)
    if (isStale(plan.time, this.#now() / 1000, this.#o.maxAgeSec)) return reject('stale') // a long wait can age it out
    const wa = this.#wa
    if (!wa) return reject('whatsapp-down')

    // Save the reservation before sending. If the send times out we cannot tell whether it posted, so this id is not sent again.
    store.setOutbound(rkey, 'reserved', undefined, retry ? true : undefined)
    store.save()
    const where = plan.private ? 'private' : plan.group // logs never carry a person's id
    const content = { text: plan.text, ...(plan.mentions.length ? { mentions: plan.mentions } : {}) }
    const sending = wa.sendMessage(plan.to, content, quoted ? { quoted } : {})
    let result: WAMessage | undefined
    try {
      result = await withTimeout(sending, this.#o.sendTimeoutMs)
    } catch (e) {
      this.#uncertain(rkey, where, errMessage(e))
      if (!retry && e instanceof SendTimeout) this.#watchLate(sending, plan, rkey, quoted, qkey)
      return
    }
    if (!this.#recordSent(plan, rkey, result)) return this.#uncertain(rkey, where, 'no-confirmed-id')
    this.#log('sent', {
      group: where,
      mentions: plan.mentions.length,
      quoted: !!quoted,
      ...this.#timing(plan),
      ...(retry ? { retry: true } : {}),
    })
  }

  /** Reply latency for the log: whole milliseconds, never negative. latency_ms runs from MaiBot's frame time, queue_ms from arrival here. */
  #timing(plan: Planned): { latency_ms: number; queue_ms: number } {
    const now = this.#now()
    return {
      latency_ms: Math.max(0, Math.round(now - plan.time * 1000)),
      queue_ms: Math.max(0, Math.round(now - plan.arrived)),
    }
  }

  /** Record a confirmed send: store state, quote cache and own-message cache. False when WhatsApp gave no usable id. */
  #recordSent(plan: SendPlan, rkey: string, result: WAMessage | undefined): boolean {
    const rid = result?.key?.id
    if (!result || !rid || normJid(result.key.remoteJid) !== normJid(plan.to) || !STANZA_ID.test(rid)) return false
    const actual = this.#key(plan.group, this.#o.account, rid)
    this.#o.store.setOutbound(rkey, 'sent', actual)
    this.#o.store.save()
    this.#quotes.set(actual, result)
    if (result.message) this.#own.set(`${result.key.remoteJid}|${rid}`, result.message)
    // No message_id_echo: MaiBot would rename the message in its database but not in the planner's live history,
    // and quotes would then point at an id the planner cannot find. Inbound quotes map back to plan.mid instead.
    return true
  }

  /**
   * After a send timeout, keep watching the original promise for a bounded time. A late result settles the record:
   * resolved means WhatsApp posted it (record it, never retry), rejected means it did not (retry once). The watcher
   * exists only in memory, so after a restart an uncertain record is never retried. It ignores results that arrive
   * after the bound, and it never acts unless the record is still uncertain.
   */
  #watchLate(
    sending: Promise<WAMessage | undefined>,
    plan: Planned,
    rkey: string,
    quoted: WAMessage | undefined,
    qkey: string,
  ): void {
    const where = plan.private ? 'private' : plan.group
    let open = true
    const timer = setTimeout(() => {
      open = false
    }, LATE_WATCH_MS)
    timer.unref()
    const live = () => open && this.#o.store.outbound(rkey)?.status === 'uncertain'
    const settle = async (): Promise<void> => {
      let result: WAMessage | undefined
      try {
        result = await sending
      } catch (e) {
        clearTimeout(timer)
        if (!live()) return
        this.#o.store.setOutbound(rkey, 'failed')
        this.#o.store.save()
        this.#log('send-failed-late', { group: where, reason: errMessage(e) })
        this.#retryLate(plan, rkey, quoted, qkey)
        return
      }
      clearTimeout(timer)
      if (!live()) return
      if (!this.#recordSent(plan, rkey, result)) {
        this.#log('send-uncertain', { group: where, reason: 'late-no-confirmed-id' })
        return
      }
      this.#log('sent-late', { group: where, mentions: plan.mentions.length, quoted: !!quoted, ...this.#timing(plan) })
    }
    settle().catch(e => this.#log('error', { message: errMessage(e) }))
  }

  /**
   * The one retry of a send that failed after its timeout. It joins the tail of the same chat queue, so it
   * waits for that chat's other jobs (it may land after newer replies) and cannot delay other chats, and it goes
   * through the same pacing and rate cap. It runs on whatever socket is attached when its turn comes: the failed
   * send never posted, so a reconnected socket is as good as the old one. With no socket attached (closed or
   * stopped) nothing is retried.
   */
  #retryLate(plan: Planned, rkey: string, quoted: WAMessage | undefined, qkey: string): void {
    const { store } = this.#o
    const skip = (reason: string) => this.#log('send-retry-skipped', { reason })
    const check = (): string | undefined => {
      const o = store.outbound(rkey)
      if (o?.status !== 'failed' || o.retried) return 'not-failed'
      if (!this.#wa) return 'whatsapp-down'
      if (isStale(plan.time, this.#now() / 1000, this.#o.maxAgeSec)) return 'stale'
      return this.#blocked(plan)
    }
    const why = check()
    if (why) return skip(why)
    const queued = this.#outQ.push(qkey, async () => {
      const again = check() // the world may have changed while the job waited in the queue
      if (again) return skip(again)
      this.#log('send-retry', { group: plan.private ? 'private' : plan.group })
      await this.#transmit(plan, rkey, quoted, qkey, true)
    })
    if (!queued) skip('queue-full')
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

/** A parsed reply plus the time (ms) the frame reached the adapter. */
type Planned = SendPlan & { arrived: number }

/** Queue key for a frame: the destination chat. Frames that name no chat share one queue and are rejected there. */
function chatQueueKey(raw: unknown): string {
  try {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : ''
    const info = JSON.parse(text)?.message_info
    const group = info?.group_info?.group_id
    if (typeof group === 'string') return `g|${group}`
    const user = info?.receiver_info?.user_info?.user_id
    if (typeof user === 'string') return `p|${user}`
  } catch {
    // not a routable frame
  }
  return ''
}

class SendTimeout extends Error {
  constructor() {
    super('send timeout')
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>()
  const timer = setTimeout(() => reject(new SendTimeout()), ms)
  return Promise.race([p, promise]).finally(() => clearTimeout(timer))
}
