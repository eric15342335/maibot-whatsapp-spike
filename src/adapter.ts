// Runs the queues, state and transports. Parsing and validation live in translate.ts.
// Callers pass in both sockets, so this module opens no connections of its own.
import { existsSync } from 'node:fs'
import type { proto, WAMessage, WAMessageKey } from 'baileys'
import sharp from 'sharp'
import { GROUP_JID, LID_JID, PN_JID, type Limits } from './config.ts'
import type { Store } from './store.ts'
import {
  MAX_IMAGE_BYTES,
  STANZA_ID,
  chatKind,
  detectImageMime,
  downloadTarget,
  inboundFrame,
  inboundSegments,
  inboundType,
  isFreshLottie,
  isUserJid,
  messageKey,
  normJid,
  parseOutbound,
  quoteForSend,
  readInbound,
  isStale,
  type ImageMime,
  type InboundMedia,
  type Segment,
  type SendPlan,
} from './translate.ts'

const QUEUE_MAX = 100
const QUEUE_MAX_BYTES = 32 * 1024 * 1024
const QUOTE_TTL_MS = 6 * 3600 * 1000
const QUOTE_MAX = 500
const NAME_TTL_MS = 600_000
const METADATA_TIMEOUT_MS = 5000
const META_TTL_MS = 1_800_000
const MEDIA_DOWNLOAD_TIMEOUT_MS = 15_000
// Voice notes can be 16 MiB, so voice and files get longer than images.
const FILE_DOWNLOAD_TIMEOUT_MS = 60_000
const MANUAL_TRACK_MAX = 5000
const GROUP_CACHE_MAX = 500
// How long after a send timeout the adapter still watches the send promise for a late result.
const LATE_WATCH_MS = 600_000

export type Log = (event: string, fields?: Record<string, string | number | boolean>) => void

export type WaSendContent =
  | { text: string; mentions?: string[] }
  | { image: Buffer; mimetype: ImageMime; caption?: string; mentions?: string[] }
  | { sticker: Buffer }
  | { document: Buffer; mimetype: string; fileName: string; caption?: string; mentions?: string[] }

/** Downloads decrypted bytes for one inbound WhatsApp media message, enforcing a byte cap and timeout. */
export type MediaDownloader = (message: WAMessage, maxBytes: number, timeoutMs: number) => Promise<Buffer>

/** Subset of a Baileys socket used by the adapter. */
export interface WaSocket {
  ev: { on(event: string, fn: (arg: any) => void): void; off(event: string, fn: (arg: any) => void): void }
  sendMessage(
    jid: string,
    content: WaSendContent,
    options?: { quoted?: WAMessage; messageId?: string },
  ): Promise<WAMessage | undefined>
  groupMetadata?(jid: string): Promise<GroupMeta>
  /** Marks messages read (blue ticks). Optional, so a socket without it just sends no receipts. */
  readMessages?(keys: WAMessageKey[]): Promise<void>
}

/** Group metadata as Baileys returns it. Cached whole, because Baileys reads the participant list from the cache when it sends. */
export type GroupMeta = { subject?: string; participants?: { id: string; lid?: string; phoneNumber?: string }[] }

/**
 * Connection to MaiBot (see maibot.ts and bridge.ts). In legacy mode send() resolves when the frame is written to the
 * socket, and MaiBot does not acknowledge it. In plugin mode it resolves when MaiBot accepted message `id`, and rejects
 * with MaiDropped when MaiBot refused it or its fate is unknown.
 */
export interface MaiLink {
  readonly connected: boolean
  send(frame: object, id?: string): Promise<void>
}

/** Plugin mode: MaiBot did not take an inbound message. The message is the drop reason for the log. */
export class MaiDropped extends Error {}

/** Plugin mode: one send that MaiBot waits for. The adapter reports exactly one outcome for it. */
export interface SendTicket {
  /** True once the send was handed to Baileys. A cancel no longer stops it, and an error after it reports unknown. */
  handed: boolean
  /** Why the send may not be handed to Baileys now (cancelled, deadline or bridge-down), or undefined. */
  gate(now: number): string | undefined
  /** Report the outcome. Only the first call counts. `detail` is the reason, or the stanza id for sent. */
  report(result: 'sent' | 'refused' | 'unknown', detail?: string): void
}

export type AdapterOptions = Limits & {
  account: string
  groups: string[]
  /** Allow every valid WhatsApp group JID (mutually exclusive with non-empty groups). */
  allGroups?: boolean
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
  /** Download inbound WhatsApp attachments. When omitted, MaiBot gets each attachment's name, size and type only. */
  downloadMedia?: MediaDownloader
  /** Pre-allocate outgoing WhatsApp stanza IDs before sending so in-flight echoes are recognized immediately. */
  nextMessageId?: () => string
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
 * One serial queue per chat, with shared caps on job count and queued bytes across all chats.
 * A chat's queue exists only while it has jobs, so the map stays small.
 */
class ChatQueues {
  readonly #chats = new Map<string, { tail: Promise<void>; n: number }>()
  #pending = 0
  #pendingBytes = 0
  readonly #max: number
  readonly #maxBytes: number
  readonly #onError: (e: unknown) => void
  constructor(max: number, maxBytes: number, onError: (e: unknown) => void) {
    this.#max = max
    this.#maxBytes = maxBytes
    this.#onError = onError
  }
  get size(): number {
    return this.#chats.size
  }
  /** Jobs queued or running across all chats. */
  get pending(): number {
    return this.#pending
  }
  canAccept(bytes: number): boolean {
    if (this.#pending >= this.#max) return false
    return this.#pending === 0 || this.#pendingBytes + bytes <= this.#maxBytes
  }
  push(key: string, bytes: number, fn: () => Promise<void>): boolean {
    if (!this.canAccept(bytes)) return false
    this.#pending++
    this.#pendingBytes += bytes
    const chat = this.#chats.get(key) ?? { tail: Promise.resolve(), n: 0 }
    chat.n++
    this.#chats.set(key, chat)
    chat.tail = chat.tail
      .then(fn)
      .catch(this.#onError)
      .finally(() => {
        this.#pending--
        this.#pendingBytes = Math.max(0, this.#pendingBytes - bytes)
        if (--chat.n === 0) this.#chats.delete(key)
      })
    return true
  }
  async idle(): Promise<void> {
    while (this.#chats.size) await Promise.all([...this.#chats.values()].map(c => c.tail)) // eslint-disable-line no-await-in-loop
  }
}

/** Sets a key as the newest entry in a Map, then removes the oldest entries until at most max remain. */
function setBounded<K, V>(m: Map<K, V>, k: K, v: V, max: number): void {
  m.delete(k)
  m.set(k, v)
  while (m.size > max) m.delete(m.keys().next().value!)
}

/** Returns the group subject, trimmed and shortened to 100 characters, or undefined if missing or blank. */
function subjectName(meta: GroupMeta | undefined): string | undefined {
  const name = typeof meta?.subject === 'string' ? meta.subject.trim().slice(0, 100) : ''
  return name || undefined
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
    setBounded(this.#m, k, { v, at: this.#now() }, this.#max)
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
  readonly dropped = { queue: 0, stale: 0, maiDown: 0, rate: 0, private: 0, otherChat: 0, media: 0 }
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
  // Last timestamp (ms) and generation counter when the account owner manually sent a message in a chat.
  readonly #lastManualAt = new Map<string, number>()
  readonly #manualGen = new Map<string, number>()
  // Group metadata cache, bounded by GROUP_CACHE_MAX so all-groups mode stays capped.
  readonly #meta = new Map<string, { meta: GroupMeta; at: number }>()
  readonly #metaGen = new Map<string, number>()
  #metaEpoch = 0
  readonly #inflight = new Map<string, Promise<GroupMeta | undefined>>()
  readonly #recentSends: number[] = []
  /** Earliest time the next send may start. Slots are reserved in one step, so chats cannot send together. */
  #nextSlot = 0
  /** True while read receipts are failing, so a long outage logs one line. */
  #receiptFailing = false

  constructor(o: AdapterOptions) {
    const validGroups = o.allGroups
      ? o.groups.length === 0
      : o.groups.length > 0 && o.groups.every(g => GROUP_JID.test(g))
    if (!PN_JID.test(o.account) || !validGroups) throw new Error('invalid adapter config')
    this.#o = o
    this.#groups = new Set(o.groups)
    this.#log = o.log ?? (() => {})
    this.#now = o.now ?? Date.now
    const onError = (e: unknown) => this.#log('error', { message: errMessage(e) })
    this.#inQ = new SerialQueue(QUEUE_MAX, onError)
    this.#outQ = new ChatQueues(QUEUE_MAX, QUEUE_MAX_BYTES, onError)
    this.#quotes = new ExpiringCache(QUOTE_MAX, QUOTE_TTL_MS, this.#now)
    this.#own = new ExpiringCache(QUOTE_MAX, QUOTE_TTL_MS, this.#now)
  }

  // lifecycle
  // Only messages.upsert events with type notify reach MaiBot. Baileys delivers history through
  // messaging-history.set and append upserts, and the adapter ignores both for messages.
  readonly #onUpsert = (ev: unknown) => {
    this.#preScanManualTakeover(ev)
    const arrived = this.#now() // ages are judged at arrival, so slow downloads ahead in the queue cannot age a message out
    this.#enqueue(this.#inQ, () => this.receive(ev, arrived))
  }
  readonly #onLid = (m: { lid?: unknown; pn?: unknown }) => {
    if (this.#o.store.link(normJid(m?.lid), normJid(m?.pn))) this.#o.store.save()
  }

  // Baileys emits these when a group's subject, settings or members change, so the cached copy is stale.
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
    this.#names.clear()
    this.#inflight.clear()
    this.#metaGen.clear()
    this.#metaEpoch++
    if (this.#o.allGroups) this.sendsEnabled.clear()
  }

  #allowsGroup(jid: string): boolean {
    return this.#o.allGroups ? GROUP_JID.test(jid) : this.#groups.has(jid)
  }

  /** Current version of a group's cache entry. Pass it to cacheGroup to drop a fetch that an update or detach overtook. */
  metaVersion(group: string): number {
    return this.#metaEpoch * 1_000_000 + (this.#metaGen.get(group) ?? 0)
  }
  /** Store fetched metadata for an allowed group. Also feeds the group-name lookup and, in all-groups mode, membership. */
  cacheGroup(group: string, meta: GroupMeta, version?: number): void {
    if (!this.#allowsGroup(group)) return
    if (version !== undefined && version !== this.metaVersion(group)) return
    setBounded(this.#meta, group, { meta, at: this.#now() }, GROUP_CACHE_MAX)
    const name = subjectName(meta)
    if (name) setBounded(this.#names, group, { name, at: this.#now() }, GROUP_CACHE_MAX)
    if (this.#o.allGroups && Array.isArray(meta.participants)) {
      const { store } = this.#o
      store.resetMembers(group)
      let member = false
      for (const p of meta.participants) {
        const id = normJid(p.id)
        const lid = p.lid ? normJid(p.lid) : LID_JID.test(id) ? id : undefined
        const pn = p.phoneNumber ? normJid(p.phoneNumber) : PN_JID.test(id) ? id : undefined
        if (lid && pn) store.link(lid, pn)
        if (store.isSelf(id)) member = true
        else if (isUserJid(id)) store.addMember(group, id)
      }
      store.save()
      if (member) this.sendsEnabled.add(group)
      else this.sendsEnabled.delete(group)
    }
  }
  /** Passed to Baileys as cachedGroupMetadata. On a miss the adapter fetches and caches, so Baileys does not repeat the fetch on every send. */
  readonly cachedGroupMetadata = async (jid: string): Promise<GroupMeta | undefined> => {
    const e = this.#meta.get(jid)
    if (e && this.#now() - e.at < META_TTL_MS) return e.meta
    if (e) this.#meta.delete(jid)
    return this.#allowsGroup(jid) ? this.#load(jid) : undefined // undefined makes Baileys fetch it itself
  }
  /** Drop the cached copy and fetch a fresh one in the background. */
  #refreshGroup(id: unknown): void {
    if (typeof id !== 'string' || !this.#allowsGroup(id)) return
    const active = this.#meta.has(id) || this.#names.has(id) || this.#inflight.has(id) || this.sendsEnabled.has(id)
    if (this.#o.allGroups && !active) return
    this.#meta.delete(id)
    this.#names.delete(id)
    if (this.#o.allGroups) this.sendsEnabled.delete(id)
    const nextGen = (this.#metaGen.get(id) ?? 0) + 1
    setBounded(this.#metaGen, id, nextGen, GROUP_CACHE_MAX)
    this.#inflight.delete(id) // a fetch that started before this update must not be shared
    void this.#load(id)
  }
  /** Fetch one group's metadata and cache it. Concurrent callers share one fetch. Undefined when the fetch failed or timed out. */
  #load(group: string): Promise<GroupMeta | undefined> {
    const running = this.#inflight.get(group)
    if (running) return running
    const version = this.metaVersion(group)
    const p = this.#fetchMeta(group).then(meta => {
      if (this.#inflight.get(group) !== p) return undefined
      this.#inflight.delete(group)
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
  /** Queue a frame received from MaiBot. Returns false if the queue or byte budget is full. */
  onFrame(raw: unknown, ticket?: SendTicket): boolean {
    const bytes = frameByteSize(raw)
    if (!this.#outQ.canAccept(bytes)) {
      this.dropped.queue++
      this.#log('drop', { reason: 'queue-full' })
      ticket?.report('refused', 'queue-full')
      return false
    }
    const { key, chat } = chatQueueTarget(raw)
    const arrived = this.#now()
    const manualGen = chat ? (this.#manualGen.get(chat) ?? 0) : 0
    // The finally reports a send that ended in an error, so every send in plugin mode gets exactly one result.
    const job = () =>
      this.deliver(raw, arrived, manualGen, key, ticket).finally(() =>
        ticket?.report(ticket.handed ? 'unknown' : 'refused', 'error'),
      )
    if (this.#outQ.push(key, bytes, job)) return true
    this.dropped.queue++
    this.#log('drop', { reason: 'queue-full' })
    ticket?.report('refused', 'queue-full')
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
  async receive(event: unknown, arrived: number = this.#now()): Promise<void> {
    const ev = event as { type?: unknown; messages?: unknown } | null
    if (!Array.isArray(ev?.messages)) return
    if (ev.type !== 'notify') {
      // History and the bot's own sends arrive as append upserts. They are not new messages, so they are not forwarded.
      // The bot's own sends are echoes, not dropped messages, so only the others are counted.
      // An owner reply delivered offline is also an append with fromMe, so only ids this adapter sent are left out.
      const count = ev.messages.filter(m => !this.#isOwnSend(m as WAMessage | null)).length
      if (count) this.#log('drop', { reason: 'not-notify', count })
      return
    }
    // Keys of the messages MaiBot's link accepted. One receipt call covers the whole upsert, sent after the batch is handled.
    const wa = this.#wa // a receipt goes only to the socket that received the batch
    const forwarded: WAMessageKey[] = []
    for (const m of ev.messages as WAMessage[]) {
      try {
        // Messages are handled in order, one at a time.
        // oxlint-disable-next-line no-await-in-loop
        const key = await this.#receiveOne(m, arrived)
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

  /**
   * Record validated manual owner messages synchronously on upsert admission, so slow media downloads or a full
   * inbound queue in one chat cannot delay takeover suppression in another chat.
   */
  #preScanManualTakeover(event: unknown): void {
    if (this.#killed()) return
    const ev = event as { type?: unknown; messages?: unknown } | null
    if (ev?.type !== 'notify' || !Array.isArray(ev.messages)) return
    const { store } = this.#o
    for (const m of ev.messages as WAMessage[]) {
      const k = m?.key
      if (!k || typeof k.id !== 'string' || !STANZA_ID.test(k.id)) continue
      const cls = this.#classifyInbound(k, false)
      if (!cls || !cls.isManualSelf) continue
      const nowSec = this.#now() / 1000
      const content = readInbound(m, this.#o.maxAgeSec, nowSec)
      // An animated sticker without a usable thumbnail is not forwarded, but it is still the owner taking over.
      if (!content.ok && !isFreshLottie(m, this.#o.maxAgeSec, nowSec)) continue
      const chat = cls.isGroup ? cls.chatJid : store.canonical(cls.rawPeer)
      const id = this.#key(chat, this.#o.account, k.id)
      if (store.isOwnActual(chat, id) || store.seen(id)) continue
      this.#noteManual(chat)
    }
  }

  /** True if `m` is the echo of a message this adapter sent or reserved an id for. */
  #isOwnSend(m: WAMessage | null): boolean {
    const k = m?.key
    if (k?.fromMe !== true || typeof k.id !== 'string' || !STANZA_ID.test(k.id)) return false
    const cls = this.#classifyInbound(k, false)
    if (!cls?.isManualSelf) return false
    const { store } = this.#o
    const chat = cls.isGroup ? cls.chatJid : store.canonical(cls.rawPeer)
    return store.isOwnActual(chat, this.#key(chat, this.#o.account, k.id))
  }

  #classifyInbound(
    k: WAMessageKey,
    mutate: boolean,
  ): { isGroup: boolean; chatJid: string; isManualSelf: boolean; rawPeer: string; altPeer: string } | undefined {
    const kind = chatKind(k.remoteJid)
    const chatJid = k.remoteJid as string
    const isGroup = kind === 'group'
    const isPrivate = kind === 'private' || kind === 'broadcast'
    // Only the receiving pass logs, so a message never logs twice.
    const drop = (reason: string) => {
      if (mutate) this.#dropIn(reason, isGroup || isPrivate ? { isGroup, chatJid } : undefined)
      return undefined
    }
    if (kind === 'other' || kind === 'status' || kind === 'channel') {
      if (mutate) this.dropped.otherChat++
      return drop(kind === 'other' ? 'other-chat' : kind)
    }
    if (isPrivate && !this.#o.privateChats) {
      if (mutate) this.dropped.private++
      return drop('private-off')
    }
    if (isGroup && !this.#allowsGroup(chatJid)) return drop('group-not-allowed')
    const { store } = this.#o

    if (isGroup) {
      const rawPart = normJid(k.participant)
      const altPart = normJid(k.participantAlt)
      if (mutate && isUserJid(rawPart)) this.#learnAlt(rawPart, altPart)
      if (k.fromMe) {
        if (rawPart) {
          const mappedPn = PN_JID.test(rawPart)
            ? rawPart
            : (store.pairOf(rawPart) ?? (PN_JID.test(altPart) ? altPart : undefined))
          if (mappedPn && mappedPn !== this.#o.account) return drop('foreign-from-me')
        }
        return { isGroup: true, chatJid, isManualSelf: true, rawPeer: '', altPeer: '' }
      }
      if (!isUserJid(rawPart)) return drop('not-a-user')
      if (store.isSelf(rawPart)) return { isGroup: true, chatJid, isManualSelf: true, rawPeer: '', altPeer: '' }
      return { isGroup: true, chatJid, isManualSelf: false, rawPeer: rawPart, altPeer: altPart }
    }

    if (kind === 'broadcast') {
      // A broadcast-list message shows up in the sender's private chat, so it is a private message from its sender, and
      // replies go to the jid they wrote from, never to the list. The owner's own list sends have no single peer.
      if (k.fromMe) return drop('own-broadcast')
      const sender = normJid(k.participant)
      if (!isUserJid(sender)) return drop('not-a-user')
      const alt = normJid(k.remoteJidAlt) // Baileys puts the sender's other id here for every chat but a group
      // Baileys sets fromMe only when the sender is the bot's phone number, so check both ids.
      if (store.isSelf(sender) || store.isSelf(alt)) return drop('own-broadcast')
      if (mutate) this.#learnAlt(sender, alt)
      return { isGroup: false, chatJid, isManualSelf: false, rawPeer: sender, altPeer: alt }
    }

    const normRemote = normJid(chatJid)
    if (!isUserJid(normRemote)) return drop('not-a-user')
    // Never forward Note-to-Self DMs.
    if (store.isSelf(normRemote)) return drop('note-to-self')
    if (k.fromMe) {
      // Hold ambiguous fromMe LID DMs until our own LID is known, so a Note-to-Self LID DM can never leak.
      if (LID_JID.test(normRemote) && !store.hasSelfLid()) return drop('self-lid-unknown')
      // On fromMe DMs, Baileys may put sender_pn (self) into remoteJidAlt; do not link it to the peer.
      return { isGroup: false, chatJid, isManualSelf: true, rawPeer: normRemote, altPeer: '' }
    }
    const altPeer = normJid(k.remoteJidAlt)
    if (mutate) this.#learnAlt(normRemote, altPeer)
    return { isGroup: false, chatJid, isManualSelf: false, rawPeer: normRemote, altPeer }
  }

  /** Returns the message key when a non-self frame reached MaiBot's link, so the caller can mark it read. */
  async #receiveOne(m: WAMessage, arrived: number): Promise<WAMessageKey | undefined> {
    if (this.#killed()) return void this.#dropIn('kill-switch', undefined)
    const k = m?.key
    if (!k || typeof k.id !== 'string' || !STANZA_ID.test(k.id)) return void this.#dropIn('bad-id', undefined)
    const cls = this.#classifyInbound(k, true)
    if (!cls) return
    const { store } = this.#o
    const { isGroup, chatJid, isManualSelf, rawPeer, altPeer } = cls

    const content = readInbound(m, this.#o.maxAgeSec, arrived / 1000)
    if (!content.ok) {
      if (content.reason === 'stale') this.dropped.stale++
      // An animated sticker without a usable thumbnail is not forwarded, but it is still the owner taking over.
      if (isManualSelf && isFreshLottie(m, this.#o.maxAgeSec, arrived / 1000)) {
        const chat = isGroup ? chatJid : store.canonical(rawPeer)
        const id = this.#key(chat, this.#o.account, k.id)
        if (!store.isOwnActual(chat, id) && !store.seen(id)) this.#noteManual(chat)
      }
      return void this.#dropIn(content.reason, cls, content.reason === 'unsupported' ? { type: inboundType(m) } : {})
    }

    // A private chat is keyed by the peer's canonical id, so a PN and a LID for the same person share one chat.
    const sender = isManualSelf
      ? this.#o.account
      : isGroup
        ? store.addMember(chatJid, rawPeer)
        : store.canonical(rawPeer)
    const chat = isGroup ? chatJid : store.canonical(rawPeer)
    const id = this.#key(chat, sender, k.id)
    if (isManualSelf && store.isOwnActual(chat, id)) return void this.#dropIn('own-echo', cls)
    if (store.seen(id)) return void this.#dropIn('duplicate', cls)

    // Suppress stale in-flight or queued bot replies immediately when the account owner manually sends a message.
    if (isManualSelf) this.#noteManual(chat)

    // An attachment that cannot be downloaded still reaches MaiBot as a file segment with its name, size and type.
    const attached = content.value.media
      ? await this.#inboundMedia(m, content.value.media, content.value.fileLength)
      : undefined
    const media = attached?.segment
    if (this.#killed()) return void this.#dropIn('kill-switch', cls)

    // A quote inside a broadcast-list message names the list as its chat.
    const rawChats = isGroup
      ? [chatJid]
      : [rawPeer, ...(isUserJid(altPeer) ? [altPeer] : []), ...(chatKind(chatJid) === 'broadcast' ? [chatJid] : [])]
    const segments = inboundSegments(this.#o.account, chat, content.value, store, rawChats, media)
    if (!segments.length) return void this.#dropIn('empty', cls)

    // Save the dedupe key before forwarding. After a crash MaiBot may miss this message, but it will not get it twice and reply twice.
    if (!isGroup && !isManualSelf) store.noteDm(chat, rawPeer)
    store.markSeen(id)
    store.save()
    this.#quotes.set(id, m)
    let group: { id: string; name: string } | undefined
    if (isGroup) {
      group = { id: chatJid, name: await this.#groupName(chatJid) }
      // The metadata lookup can take seconds; the operator may have pulled the switch meanwhile.
      if (this.#killed()) return void this.#dropIn('kill-switch', cls)
    }
    if (!this.#o.mai.connected) {
      this.dropped.maiDown++
      return void this.#dropIn('maibot-down', cls)
    }
    const time = content.value.time
    try {
      await this.#o.mai.send(
        inboundFrame({
          account: this.#o.account,
          id,
          time,
          ...(group ? { group } : {}),
          sender,
          nickname: m.pushName,
          segments,
          ...(isManualSelf ? { manualSelf: true, ...(!isGroup ? { peer: chat } : {}) } : {}),
        }),
        id,
      )
    } catch (e) {
      // MaiBot may not have it, so no receipt. The dedupe key is already saved, so a redelivery is not forwarded twice.
      if (e instanceof MaiDropped) return void this.#dropIn(e.message, cls)
      return void this.#dropIn('maibot-write-failed', cls, { message: errMessage(e) })
    }
    // An attachment sent without its bytes is logged once MaiBot has the rest of the message.
    if (attached?.skipped) {
      this.dropped.media++
      this.#dropIn(attached.skipped.reason, cls, { kept: 'metadata', ...attached.skipped.extra })
    }
    // Private chats are logged without the person's id.
    this.#log('inbound', {
      ...(isGroup ? { group: chatJid } : { chat: 'private' }),
      segments: segments.length,
      ...(media ? { media: media.type === 'file' && !media.data.base64 ? 'file-meta' : media.type } : {}),
      ...(isManualSelf ? { manual: true } : {}),
    })
    // No read receipt for a broadcast-list message: Baileys would address it to the list.
    return isManualSelf || chatKind(chatJid) === 'broadcast' ? undefined : k
  }

  /** Log an inbound message the adapter does not forward, or forwards without its attachment. Private chats are logged without the person's id. */
  #dropIn(
    reason: string,
    where: { isGroup: boolean; chatJid: string } | undefined,
    extra: Record<string, string | number> = {},
  ): void {
    this.#log('drop', {
      reason,
      ...(where ? (where.isGroup ? { group: where.chatJid } : { chat: 'private' }) : {}),
      ...extra,
    })
  }

  /**
   * The attachment's segment: its bytes when they download and fit, otherwise its name, size and type only. `skipped`
   * says why the bytes were left out; the caller logs it once the message reaches MaiBot.
   */
  async #inboundMedia(
    m: WAMessage,
    media: InboundMedia,
    declared: number | undefined,
  ): Promise<{ segment: Segment; skipped?: { reason: string; extra: Record<string, string | number> } }> {
    const meta = (size: number | undefined, reason: string, extra: Record<string, string | number> = {}) => ({
      segment: {
        type: 'file' as const,
        data: { name: media.name, ...(size !== undefined ? { size: String(size) } : {}), mime_type: media.mime },
      },
      skipped: { reason, extra },
    })
    if (media.base64 && media.kind !== 'file') return { segment: { type: media.kind, data: media.base64 } }
    if (media.tooLarge) return meta(declared, 'media-too-large')
    if (!this.#o.downloadMedia) return meta(declared, 'media-unsupported')
    const image = media.kind === 'image' || media.kind === 'emoji'
    let buf: Buffer
    try {
      buf = await this.#o.downloadMedia(
        downloadTarget(m),
        media.maxBytes,
        image ? MEDIA_DOWNLOAD_TIMEOUT_MS : FILE_DOWNLOAD_TIMEOUT_MS,
      )
    } catch (e) {
      return meta(declared, 'media-download-failed', classifyMediaError(e))
    }
    if (buf.length > media.maxBytes) return meta(buf.length, 'media-too-large')
    if (!buf.length || (image && !detectImageMime(buf))) return meta(declared, 'media-invalid')
    const base64 = buf.toString('base64')
    if (media.kind === 'file')
      return {
        segment: { type: 'file', data: { name: media.name, size: String(buf.length), mime_type: media.mime, base64 } },
      }
    return { segment: { type: media.kind, data: base64 } }
  }

  #noteManual(chat: string): void {
    const now = this.#now()
    const prev = this.#lastManualAt.get(chat) ?? 0
    this.#lastManualAt.delete(chat)
    this.#lastManualAt.set(chat, Math.max(prev, now))
    const gen = (this.#manualGen.get(chat) ?? 0) + 1
    this.#manualGen.delete(chat)
    this.#manualGen.set(chat, gen)
    while (this.#lastManualAt.size > MANUAL_TRACK_MAX) {
      const oldest = this.#lastManualAt.keys().next().value!
      this.#lastManualAt.delete(oldest)
      this.#manualGen.delete(oldest)
    }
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
    const version = this.metaVersion(group)
    const meta = await this.#load(group) // also caches the participants, so the next send does not fetch them
    const name = subjectName(meta) ?? group
    if (version === this.metaVersion(group)) {
      setBounded(this.#names, group, { name, at: this.#now() }, GROUP_CACHE_MAX)
    }
    return name
  }

  // outbound
  async deliver(
    raw: unknown,
    arrived: number = this.#now(),
    manualGen?: number,
    qkey?: string,
    ticket?: SendTicket,
  ): Promise<void> {
    const reject = (reason: string) => {
      this.#log('reject', { reason })
      ticket?.report('refused', reason)
    }
    const { store } = this.#o
    let targetGroup = qkey?.startsWith('g|') ? qkey.slice(2) : undefined
    if (!targetGroup && this.#o.allGroups && this.whatsappVerified) {
      try {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : ''
        const g = JSON.parse(text)?.message_info?.group_info?.group_id
        if (typeof g === 'string') targetGroup = g
      } catch {
        // invalid json will be rejected by parseOutbound
      }
    }
    if (
      this.#o.allGroups &&
      this.whatsappVerified &&
      targetGroup &&
      GROUP_JID.test(targetGroup) &&
      !this.sendsEnabled.has(targetGroup)
    )
      await this.#load(targetGroup)
    const parsed = parseOutbound(raw, {
      account: this.#o.account,
      groups: this.#groups,
      allGroups: this.#o.allGroups,
      maxTextLength: this.#o.maxTextLength,
      maxAgeSec: this.#o.maxAgeSec,
      nowSec: this.#now() / 1000,
      memberJid: (g, c) => store.memberJid(g, c),
      ownActual: (g, m) => store.ownActual(g, m),
      ...(this.#o.privateChats ? { dmJid: (c: string) => store.dmJid(c) } : {}),
    })
    if (!parsed.ok) {
      if (parsed.reason !== 'custom') reject(parsed.reason)
      else ticket?.report('refused', 'custom')
      return
    }
    const media = parsed.value.media
    if (media && media.kind !== 'document' && media.mimetype === 'image/gif') {
      // WhatsApp clients do not show GIF images, so send the first frame as a PNG. The pixel cap bounds decode memory.
      try {
        media.data = await sharp(media.data, { limitInputPixels: 4096 * 4096 })
          .png()
          .toBuffer()
        media.mimetype = 'image/png'
      } catch {
        return reject('invalid-media')
      }
      if (media.data.length > MAX_IMAGE_BYTES) return reject('invalid-media')
    }
    const gen = manualGen ?? this.#manualGen.get(parsed.value.group) ?? 0
    const plan: Planned = { ...parsed.value, arrived, manualGen: gen }
    const why = this.#blocked(plan)
    if (why) return reject(why)
    const cached = plan.quoteKey ? this.#quotes.get(plan.quoteKey) : undefined // unknown or expired quote: send as plain text
    const quoted = cached && quoteForSend(cached)

    const rkey = `${plan.group}|${plan.mid}`
    if (store.outbound(rkey)) return reject('duplicate')
    const queueKey = qkey ?? (plan.private ? `p|${plan.group}` : `g|${plan.group}`)
    return this.#transmit(plan, rkey, quoted, queueKey, false, ticket)
  }

  /** Why a planned send may not go out now, or undefined. Shared by the first attempt and the late retry. */
  #blocked(plan: Planned): string | undefined {
    if (this.#killed()) return 'kill-switch'
    // Groups need membership confirmed on this connection. Private replies and all-groups mode also require verified identity.
    if (
      plan.private
        ? !this.whatsappVerified
        : !this.sendsEnabled.has(plan.group) || (this.#o.allGroups && !this.whatsappVerified)
    )
      return 'sends-disabled'
    if (this.pausedUntil > this.#now()) return 'account-restricted'
    if ((this.#manualGen.get(plan.group) ?? 0) !== plan.manualGen) return 'human-takeover'
    const manualAt = this.#lastManualAt.get(plan.group)
    if (manualAt !== undefined && plan.time * 1000 < manualAt) return 'human-takeover'
    return undefined
  }

  /**
   * Pace and send one planned message. `retry` marks the single late retry: its refusals log send-retry-skipped
   * instead of reject, and a timeout on it is never watched, so a frame is retried at most once. The retry has no
   * ticket: its send already reported unknown, which MaiBot counts as sent, so no deadline or bridge check applies.
   */
  async #transmit(
    plan: Planned,
    rkey: string,
    quoted: WAMessage | undefined,
    qkey: string,
    retry: boolean,
    ticket?: SendTicket,
  ): Promise<void> {
    const { store } = this.#o
    const reject = (reason: string) => {
      this.#log(retry ? 'send-retry-skipped' : 'reject', { reason })
      ticket?.report('refused', reason)
    }
    const early = ticket?.gate(this.#now()) // checked before the rate slot too, so a dead send does not use one
    if (early) return reject(early)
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
    // The operator may have pulled the switch, or the deadline may have passed, during the wait. From here to the
    // Baileys call nothing awaits, so a cancel cannot slip in between.
    const why = this.#blocked(plan) ?? ticket?.gate(this.#now())
    if (why) return reject(why)
    if (isStale(plan.time, this.#now() / 1000, this.#o.maxAgeSec)) return reject('stale') // a long wait can age it out
    const wa = this.#wa
    if (!wa) return reject('whatsapp-down')

    // Pre-allocate the stanza ID when available so any in-flight or post-timeout notify echo is recognized as our own send.
    const rawId = this.#o.nextMessageId?.()
    const stanzaId = rawId && STANZA_ID.test(rawId) ? rawId : undefined
    const reservedActual = stanzaId ? this.#key(plan.group, this.#o.account, stanzaId) : undefined
    // Save the reservation before sending. If the send times out we cannot tell whether it posted, so this id is not sent again.
    store.setOutbound(rkey, 'reserved', reservedActual, retry ? true : undefined)
    store.save()
    const where = plan.private ? 'private' : plan.group // logs never carry a person's id
    const content: WaSendContent = plan.media
      ? plan.media.kind === 'sticker'
        ? { sticker: plan.media.data }
        : plan.media.kind === 'document'
          ? {
              document: plan.media.data,
              mimetype: plan.media.mimetype,
              fileName: plan.media.fileName,
              ...(plan.text ? { caption: plan.text } : {}),
              ...(plan.mentions.length ? { mentions: plan.mentions } : {}),
            }
          : {
              image: plan.media.data,
              mimetype: plan.media.mimetype,
              ...(plan.text ? { caption: plan.text } : {}),
              ...(plan.mentions.length ? { mentions: plan.mentions } : {}),
            }
      : { text: plan.text, ...(plan.mentions.length ? { mentions: plan.mentions } : {}) }
    const sendOpts = { ...(quoted ? { quoted } : {}), ...(stanzaId ? { messageId: stanzaId } : {}) }
    const late = ticket?.gate(this.#now()) // checked again: saving the reservation can be slow
    if (late) return reject(late)
    if (ticket) ticket.handed = true
    const sending = wa.sendMessage(plan.to, content, sendOpts)
    let result: WAMessage | undefined
    try {
      result = await withTimeout(sending, this.#o.sendTimeoutMs)
    } catch (e) {
      this.#uncertain(rkey, where, errMessage(e))
      ticket?.report('unknown', e instanceof SendTimeout ? 'timeout' : 'send-failed')
      if (!retry && e instanceof SendTimeout) this.#watchLate(sending, plan, rkey, quoted, qkey)
      return
    }
    if (!this.#recordSent(plan, rkey, result)) {
      ticket?.report('unknown', 'no-confirmed-id')
      return this.#uncertain(rkey, where, 'no-confirmed-id')
    }
    // The stanza reported to MaiBot is WhatsApp's own message id, without the chat and sender of the wa1 key.
    ticket?.report('sent', result!.key.id!)
    this.#log('sent', {
      group: where,
      mentions: plan.mentions.length,
      quoted: !!quoted,
      ...(plan.media ? { media: plan.media.kind } : {}),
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
    // Keep retry state in a clearable box so large media buffers are released promptly when the watch window expires.
    let pending: { plan: Planned; quoted: WAMessage | undefined; qkey: string } | undefined = { plan, quoted, qkey }
    const timer = setTimeout(() => {
      pending = undefined
    }, LATE_WATCH_MS)
    timer.unref()
    const settle = async (): Promise<void> => {
      let result: WAMessage | undefined
      try {
        result = await sending
      } catch (e) {
        clearTimeout(timer)
        const state = pending
        pending = undefined
        if (!state || this.#o.store.outbound(rkey)?.status !== 'uncertain') return
        this.#o.store.setOutbound(rkey, 'failed', this.#o.store.outbound(rkey)?.actual)
        this.#o.store.save()
        this.#log('send-failed-late', { group: where, reason: errMessage(e) })
        this.#retryLate(state.plan, rkey, state.quoted, state.qkey)
        return
      }
      clearTimeout(timer)
      const state = pending
      pending = undefined
      if (!state || this.#o.store.outbound(rkey)?.status !== 'uncertain') return
      if (!this.#recordSent(state.plan, rkey, result)) {
        this.#log('send-uncertain', { group: where, reason: 'late-no-confirmed-id' })
        return
      }
      this.#log('sent-late', {
        group: where,
        mentions: state.plan.mentions.length,
        quoted: !!state.quoted,
        ...(state.plan.media ? { media: state.plan.media.kind } : {}),
        ...this.#timing(state.plan),
      })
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
    const bytes = plan.media ? plan.media.data.length : Buffer.byteLength(plan.text)
    const queued = this.#outQ.push(qkey, bytes, async () => {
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
    const existingActual = this.#o.store.outbound(rkey)?.actual
    this.#o.store.setOutbound(rkey, 'uncertain', existingActual)
    this.#o.store.save()
    this.#log('send-uncertain', { group, reason })
  }
}

/** A parsed reply plus arrival timing and takeover generation captured when the frame entered the adapter. */
type Planned = SendPlan & { arrived: number; manualGen: number }

function frameByteSize(raw: unknown): number {
  if (Buffer.isBuffer(raw)) return raw.length
  if (typeof raw === 'string') return Buffer.byteLength(raw)
  return 0
}

/** Queue key and chat id for a frame. Frames that name no chat share one queue and are rejected there. */
function chatQueueTarget(raw: unknown): { key: string; chat: string } {
  try {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : ''
    const info = JSON.parse(text)?.message_info
    const group = info?.group_info?.group_id
    if (typeof group === 'string') return { key: `g|${group}`, chat: group }
    const user = info?.receiver_info?.user_info?.user_id
    if (typeof user === 'string') return { key: `p|${user}`, chat: user }
  } catch {
    // not a routable frame
  }
  return { key: '', chat: '' }
}

function classifyMediaError(e: unknown): { category: string; status?: number } {
  const msg = e instanceof Error ? e.message.toLowerCase() : ''
  const statusRaw =
    (e as { output?: { statusCode?: unknown }; status?: unknown } | null)?.output?.statusCode ??
    (e as { status?: unknown } | null)?.status
  const status = typeof statusRaw === 'number' && Number.isInteger(statusRaw) ? statusRaw : undefined
  const category = msg.includes('timeout') ? 'timeout' : msg.includes('size limit') ? 'size-limit' : 'download-error'
  return status !== undefined ? { category, status } : { category }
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
