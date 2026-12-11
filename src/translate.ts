// Converts WhatsApp messages to MaiBot legacy frames and back. Pure functions: no IO, no clock, no writes.
// Checks return a Result, so the caller sees the reason for each rejection.
import { jidDecode, jidNormalizedUser, type proto, type WAMessage } from 'baileys'
import { GROUP_JID, LID_JID, PN_JID } from './config.ts'

const PLATFORM = 'whatsapp'
export const STANZA_ID = /^[A-Za-z0-9._:-]{1,128}$/
const MAI_ID = /^[\w.:|@-]{1,256}$/
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TEXT_FRAME_BYTES = 65536
export const MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024
/** Largest voice note the adapter downloads. Its base64 frame stays far below MaiBot's 100 MiB websocket limit. */
export const MAX_VOICE_BYTES = 16 * 1024 * 1024
/**
 * Largest file (video, document, other attachment) sent with its bytes. MaiBot keeps a file's base64 in memory for up
 * to 200 messages per chat and in its database, so bigger files go as name, size and type only.
 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024
/** Largest file MaiBot sends that goes out as a WhatsApp document. MaiBot includes a file's base64 only up to this size. */
const MAX_OUTBOUND_FILE_BYTES = 8 * 1024 * 1024
// Covers both an 8 MiB image and an 8 MiB outbound file.
const MAX_BASE64_LEN = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4
const MAX_SEGMENTS = 32
const AUX_KEYS = new Set(['messageContextInfo', 'senderKeyDistributionMessage'])
const WRAPPER_KEYS = new Set([
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'lottieStickerMessage',
])
// Media hosts Baileys may fetch from. Any other url in a message is dropped, so a sender cannot point a download elsewhere.
const MEDIA_HOST = /(^|\.)whatsapp\.net$/
// Broadcast lists have numeric ids. status@broadcast (and its status_<n> variants) is the status feed.
const BROADCAST_JID = /^\d{1,32}@broadcast$/
const STATUS_JID = /^status(_\d+)?@broadcast$/
const CHANNEL_JID = /^[\w.-]{1,64}@newsletter$/
const MIME_RE = /^[a-z0-9][\w.+-]{0,63}\/[\w.+-]{1,63}$/
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'])
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const FUTURE_SKEW_SEC = 300

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'

export type Result<T, R extends string = string> = { ok: true; value: T } | { ok: false; reason: R }
const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })
const fail = <R extends string>(reason: R): { ok: false; reason: R } => ({ ok: false, reason })

export type Segment =
  | { type: 'text' | 'at' | 'reply' | 'image' | 'emoji' | 'voice'; data: string }
  | { type: 'file'; data: FilePayload }

/** Lookups the translator needs. Store implements it. */
export interface Directory {
  canonical(jid: string): string
  memberJid(group: string, canonical: string): string | undefined
  /** The id MaiBot knows a forwarded or sent message by, or undefined if this adapter never handled it. */
  replyTarget(group: string, key: string): string | undefined
}

export const isUserJid = (x: unknown): x is string => typeof x === 'string' && (PN_JID.test(x) || LID_JID.test(x))

/** What kind of chat a message came from: a group, a private chat, a broadcast list, status, a channel, or anything else. */
export function chatKind(jid: unknown): 'group' | 'private' | 'broadcast' | 'status' | 'channel' | 'other' {
  if (typeof jid !== 'string') return 'other'
  if (GROUP_JID.test(jid)) return 'group'
  if (STATUS_JID.test(jid)) return 'status'
  if (BROADCAST_JID.test(jid)) return 'broadcast'
  if (CHANNEL_JID.test(jid)) return 'channel'
  return isUserJid(normJid(jid)) ? 'private' : 'other'
}
export function normJid(x: unknown): string {
  if (typeof x !== 'string') return ''
  try {
    return jidNormalizedUser(x)
  } catch {
    return ''
  }
}
/** Message id used for inbound ids and quotes. Stanza ids repeat across chats and senders, so the key includes account, group and sender. */
export const messageKey = (account: string, group: string, sender: string, id: string): string =>
  `wa1|${account}|${group}|${sender}|${id}`

const toNumber = (t: unknown): number =>
  typeof t === 'object' && t !== null && 'toNumber' in t ? (t as { toNumber(): number }).toNumber() : Number(t)

/** Identify a supported raster image from its magic bytes, or undefined for anything else. */
export function detectImageMime(buf: Buffer): ImageMime | undefined {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  )
    return 'image/png'
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  )
    return 'image/gif'
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  )
    return 'image/webp'
  return undefined
}

function decodeBase64Image(raw: unknown): Result<{ data: Buffer; mimetype: ImageMime }, 'invalid-media'> {
  if (typeof raw !== 'string' || !raw.length || raw.length > MAX_BASE64_LEN || raw.length % 4 !== 0)
    return fail('invalid-media')
  if (!BASE64_RE.test(raw)) return fail('invalid-media')
  const data = Buffer.from(raw, 'base64')
  if (!data.length || data.length > MAX_IMAGE_BYTES) return fail('invalid-media')
  const mimetype = detectImageMime(data)
  if (!mimetype) return fail('invalid-media')
  return ok({ data, mimetype })
}

// inbound
/** What MaiBot receives for an attachment: its file segment payload (FileComponent.from_payload). */
type FilePayload = { name: string; size?: string; mime_type: string; base64?: string }
export type InboundMedia = {
  /** image and emoji become MaiBot image and emoji segments, voice a voice segment, file a file segment. */
  kind: 'image' | 'emoji' | 'voice' | 'file'
  name: string
  mime: string
  /** Largest download the adapter attempts for this kind. */
  maxBytes: number
  /** True when the declared size is already over maxBytes, so the adapter sends the metadata without downloading. */
  tooLarge: boolean
  /** Bytes carried in the message itself (a Lottie sticker's PNG thumbnail), as base64. Nothing is downloaded. */
  base64?: string
}
export type InboundContent = {
  kind: 'text' | 'media'
  text: string
  time: number
  context: proto.IContextInfo | null | undefined
  fileLength?: number
  media?: InboundMedia
}
export type InboundReject = 'unsupported' | 'empty' | 'bad-time' | 'stale'

function checkTimestamp(m: WAMessage, maxAgeSec: number, nowSec: number): Result<number, 'bad-time' | 'stale'> {
  const time = toNumber(m.messageTimestamp)
  if (!Number.isFinite(time) || time <= 0 || time > nowSec + FUTURE_SKEW_SEC) return fail('bad-time')
  if (nowSec - time > maxAgeSec) return fail('stale')
  return ok(time)
}

function readDeclaredLength(raw: unknown): number | undefined {
  if (raw == null) return undefined
  const n = toNumber(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

const presentKeys = (body: object): string[] =>
  Object.keys(body).filter(k => (body as Record<string, unknown>)[k] != null && !AUX_KEYS.has(k))

/**
 * Remove the wrappers WhatsApp puts around disappearing, view-once, captioned document and animated sticker messages.
 * Edits and group status posts stay wrapped, so they remain unsupported.
 */
function unwrapMessage(body: proto.IMessage | null | undefined): proto.IMessage | null | undefined {
  for (let i = 0; i < 5 && body && typeof body === 'object'; i++) {
    const keys = presentKeys(body)
    if (keys.length !== 1 || !WRAPPER_KEYS.has(keys[0]!)) break
    body = (body as Record<string, { message?: proto.IMessage | null } | null>)[keys[0]!]?.message
    // The wrapper itself says the sticker is animated, even when the sticker has neither isLottie nor the Lottie mime.
    const sticker = keys[0] === 'lottieStickerMessage' && body && typeof body === 'object' ? body.stickerMessage : null
    if (sticker && typeof sticker === 'object') body = { ...body, stickerMessage: { ...sticker, isLottie: true } }
  }
  return body
}

/** The WhatsApp message type, for drop logs: a proto field name such as locationMessage, or mixed or none. */
export function inboundType(m: WAMessage): string {
  const body = unwrapMessage(m?.message)
  const keys = body && typeof body === 'object' ? presentKeys(body) : []
  if (keys.length > 1) return 'mixed'
  if (keys[0] === 'stickerMessage' && isLottie(body!.stickerMessage)) return 'lottieStickerMessage'
  return keys.length && /^[A-Za-z]{1,64}$/.test(keys[0]!) ? keys[0]! : 'none'
}

const normMime = (raw: unknown): string => {
  const mime = typeof raw === 'string' ? raw.split(';')[0]!.trim().toLowerCase() : ''
  return MIME_RE.test(mime) ? mime : ''
}
/** Animated stickers are Lottie files, which MaiBot cannot read. */
const isLottie = (s: proto.Message.IStickerMessage | null | undefined): boolean =>
  !!s && typeof s === 'object' && (s.isLottie === true || normMime(s.mimetype) === 'application/was')
/**
 * A sticker's inline PNG thumbnail as base64, or undefined when it is missing, too large or not a PNG. The first chunk
 * must be IHDR with a width and height from 1 to 4096 pixels.
 */
function pngThumbnail(raw: unknown): string | undefined {
  if (!(raw instanceof Uint8Array) || raw.length < 24 || raw.length > MAX_IMAGE_BYTES) return undefined
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (detectImageMime(buf) !== 'image/png' || buf.toString('latin1', 12, 16) !== 'IHDR') return undefined
  const [w, h] = [buf.readUInt32BE(16), buf.readUInt32BE(20)]
  return w >= 1 && w <= 4096 && h >= 1 && h <= 4096 ? buf.toString('base64') : undefined
}
// Control characters, format characters (bidirectional marks and overrides among them), line and paragraph separators
// and path separators are removed, so the name is safe to show and store.
const hiddenChar = (c: string): boolean => {
  const cp = c.codePointAt(0)!
  return cp < 0x20 || cp === 0x7f || cp === 0x2028 || cp === 0x2029 || /\p{Cf}/u.test(c)
}
const fileName = (raw: unknown, fallback: string): string => {
  const chars = typeof raw === 'string' ? Array.from(raw) : []
  const name = chars
    .filter(c => !hiddenChar(c) && c !== '/' && c !== '\\')
    .join('')
    .trim()
  return name ? Array.from(name).slice(0, 255).join('') : fallback
}

type MediaMessage = {
  mimetype?: string | null
  fileLength?: unknown
  caption?: string | null
  contextInfo?: proto.IContextInfo | null
}

/**
 * Accept recent text and every attachment MaiBot has a segment for: images, stickers, voice and audio, video,
 * documents. Disappearing and view-once messages count as ordinary ones. Reactions, edits, deletions, locations,
 * contacts and polls have no MaiBot segment and are rejected as unsupported.
 */
export function readInbound(m: WAMessage, maxAgeSec: number, nowSec: number): Result<InboundContent, InboundReject> {
  const body = unwrapMessage(m?.message)
  if (!body || typeof body !== 'object') return fail('unsupported')
  const keys = presentKeys(body)
  if (keys.length !== 1) return fail('unsupported')
  const type = keys[0]!

  if (type === 'conversation' || type === 'extendedTextMessage') {
    const ext = body.extendedTextMessage
    const text = body.conversation ?? ext?.text
    if (typeof text !== 'string' || !text.trim()) return fail('empty')
    const ts = checkTimestamp(m, maxAgeSec, nowSec)
    if (!ts.ok) return ts
    return ok({ kind: 'text', text, time: ts.value, context: ext?.contextInfo })
  }

  let media: Omit<InboundMedia, 'tooLarge'>
  const msg = (body as Record<string, MediaMessage | null | undefined>)[type]
  if (!msg || typeof msg !== 'object') return fail('unsupported')
  const mime = normMime(msg.mimetype)
  if (type === 'imageMessage') {
    media =
      ALLOWED_IMAGE_MIMES.has(mime) || !mime
        ? { kind: 'image', name: 'image', mime: mime || 'image/jpeg', maxBytes: MAX_IMAGE_BYTES }
        : { kind: 'file', name: 'image', mime, maxBytes: MAX_FILE_BYTES }
  } else if (type === 'stickerMessage' && isLottie(body.stickerMessage)) {
    // MaiBot cannot show the animation, so its thumbnail stands in for it. Without one the sticker is dropped.
    const thumb = pngThumbnail(body.stickerMessage!.pngThumbnail)
    if (!thumb) return fail('unsupported')
    media = { kind: 'emoji', name: 'sticker', mime: 'image/png', maxBytes: MAX_IMAGE_BYTES, base64: thumb }
  } else if (type === 'stickerMessage') {
    media =
      ALLOWED_IMAGE_MIMES.has(mime) || !mime
        ? { kind: 'emoji', name: 'sticker', mime: mime || 'image/webp', maxBytes: MAX_IMAGE_BYTES }
        : { kind: 'file', name: 'sticker', mime: mime || 'application/octet-stream', maxBytes: MAX_FILE_BYTES }
  } else if (type === 'audioMessage') {
    media = { kind: 'voice', name: 'voice', mime: mime || 'audio/ogg', maxBytes: MAX_VOICE_BYTES }
  } else if (type === 'videoMessage' || type === 'ptvMessage') {
    media = { kind: 'file', name: 'video', mime: mime || 'video/mp4', maxBytes: MAX_FILE_BYTES }
  } else if (type === 'documentMessage') {
    const name = fileName(body.documentMessage!.fileName, 'document')
    media = { kind: 'file', name, mime: mime || 'application/octet-stream', maxBytes: MAX_FILE_BYTES }
  } else return fail('unsupported')

  const len = readDeclaredLength(msg.fileLength)
  const caption = typeof msg.caption === 'string' ? msg.caption : ''
  const ts = checkTimestamp(m, maxAgeSec, nowSec)
  if (!ts.ok) return ts
  return ok({
    kind: 'media',
    text: caption,
    time: ts.value,
    context: msg.contextInfo,
    ...(len !== undefined ? { fileLength: len } : {}),
    media: { ...media, tooLarge: !media.base64 && len !== undefined && len > media.maxBytes },
  })
}

/**
 * True for a recent animated sticker. One without a usable thumbnail is not forwarded, but when the owner sends it, it
 * still counts as a human takeover.
 */
export const isFreshLottie = (m: WAMessage, maxAgeSec: number, nowSec: number): boolean =>
  inboundType(m) === 'lottieStickerMessage' && checkTimestamp(m, maxAgeSec, nowSec).ok

/**
 * The cached message to hand Baileys as a quote. Baileys removes contextInfo from the quoted message but does not look
 * inside the animated sticker wrapper, so the sticker's own quote and mentions would go along. This copy leaves them
 * out and keeps the cached original as it is.
 */
export function quoteForSend(m: WAMessage): WAMessage {
  const strip = (body: proto.IMessage | null | undefined, depth: number): proto.IMessage | null | undefined => {
    if (!body || typeof body !== 'object' || depth >= 5) return body
    const keys = presentKeys(body)
    if (keys.length !== 1 || !WRAPPER_KEYS.has(keys[0]!)) return body
    const key = keys[0]!
    const wrapper = (body as Record<string, { message?: proto.IMessage | null }>)[key]!
    const inner = wrapper.message
    let next = strip(inner, depth + 1)
    const sticker = key === 'lottieStickerMessage' ? inner?.stickerMessage : undefined
    if (sticker && typeof sticker === 'object' && sticker.contextInfo != null) {
      const { contextInfo: _, ...rest } = sticker
      next = { ...inner, stickerMessage: rest }
    }
    return next === inner ? body : { ...body, [key]: { ...wrapper, message: next } }
  }
  const message = strip(m.message, 0)
  return message === m.message ? m : { ...m, message }
}

/**
 * The message to hand to Baileys' downloader: wrappers removed (Baileys does not remove the animated sticker one), and
 * the media url kept only on a WhatsApp host. Without it Baileys builds the url from directPath on its default host.
 */
export function downloadTarget(m: WAMessage): WAMessage {
  const body = unwrapMessage(m.message)
  const type = body && typeof body === 'object' ? presentKeys(body)[0] : undefined
  const media = type ? (body as Record<string, { url?: string | null } | null>)[type] : undefined
  if (!type || !media || typeof media !== 'object') return m
  let url: string | undefined
  try {
    const u = new URL(media.url ?? '')
    if (u.protocol === 'https:' && MEDIA_HOST.test(u.hostname)) url = media.url!
  } catch {
    // no usable url: Baileys falls back to directPath
  }
  const rest = { ...media }
  delete rest.url
  return { ...m, message: { [type]: { ...rest, ...(url ? { url } : {}) } } } as WAMessage
}

const QUOTE_CAP = 200

/**
 * MaiBot's own rendering of a reply whose author it cannot verify. Used when the quoted message is not one this adapter
 * knows, so MaiBot still sees what was quoted. The author is never named: the adapter keeps no names for quoted people.
 */
function quotedPrefix(quoted: proto.IMessage | null | undefined): string {
  const q = unwrapMessage(quoted)
  const raw =
    q?.conversation ??
    q?.extendedTextMessage?.text ??
    q?.imageMessage?.caption ??
    q?.videoMessage?.caption ??
    q?.ptvMessage?.caption ??
    q?.documentMessage?.caption
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const chars = Array.from(raw.trim())
  const body = chars.length > QUOTE_CAP ? `${chars.slice(0, QUOTE_CAP).join('')}…` : chars.join('')
  return `[回复了一条作者未核验的消息: ${body}] `
}

/**
 * Build segments: a reply (only to a known message in the same chat), then mentions, then media (if any), then text (if any).
 * `chat` is the key namespace (group jid, or the peer's canonical id in a private chat). `rawChats` are the jids
 * WhatsApp may use for that chat in a quote's remoteJid.
 */
export function inboundSegments(
  account: string,
  chat: string,
  c: Pick<InboundContent, 'text' | 'time' | 'context'>,
  dir: Directory,
  rawChats: readonly string[] = [chat],
  media?: Segment,
): Segment[] {
  const segs: Segment[] = []
  const ctx = c.context
  let text = '' // text not yet in a segment: an unknown quote's preview, then the body up to the next mention
  if (
    typeof ctx?.stanzaId === 'string' &&
    STANZA_ID.test(ctx.stanzaId) &&
    (!ctx.remoteJid || rawChats.includes(normJid(ctx.remoteJid)) || dir.canonical(normJid(ctx.remoteJid)) === chat)
  ) {
    const qp = normJid(ctx.participant)
    if (isUserJid(qp)) {
      const qid = messageKey(account, chat, dir.canonical(qp), ctx.stanzaId)
      const target = dir.replyTarget(chat, qid)
      if (target) segs.push({ type: 'reply', data: target })
      else text = quotedPrefix(ctx.quotedMessage)
    } else text = quotedPrefix(ctx.quotedMessage)
  }
  const mentioned = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : []
  const ats = new Map<string, string>() // the "@<number>" token WhatsApp writes in the text -> the mentioned user
  for (const j of new Set(mentioned.slice(0, MAX_SEGMENTS).map(normJid))) {
    if (isUserJid(j)) ats.set(`@${jidDecode(j)!.user}`, dir.canonical(j))
  }
  // A standalone mention token becomes its at segment in the same place, so the model reads names in sentence order.
  const body: { type: 'text' | 'at'; data: string }[] = []
  for (const part of c.text.split(/(?<!\S)(@\d+)/)) {
    const id = ats.get(part)
    if (!id) {
      text += part
      continue
    }
    if (text.trim()) body.push({ type: 'text', data: text.trim() })
    body.push({ type: 'at', data: id })
    text = ''
  }
  if (text.trim()) body.push({ type: 'text', data: text.trim() })
  const placed = new Set(body.filter(b => b.type === 'at').map(b => b.data))
  for (const id of new Set(ats.values())) if (!placed.has(id)) segs.push({ type: 'at', data: id })
  if (media) segs.push(media)
  segs.push(...body)
  return segs
}

export type InboundFrameInput = {
  account: string
  id: string
  time: number
  /** Omitted for a private chat. */
  group?: { id: string; name: string }
  sender: string
  nickname: unknown
  segments: Segment[]
  /** True when the human behind the bot's WhatsApp account sent this message manually. */
  manualSelf?: boolean
  /** Canonical peer id for a manual private chat message sent by the bot's WhatsApp account. */
  peer?: string
}
export function inboundFrame(i: InboundFrameInput) {
  const nick = typeof i.nickname === 'string' && i.nickname.trim() ? i.nickname.trim().slice(0, 64) : 'WhatsApp用户'
  return {
    account_id: i.account,
    message_info: {
      platform: PLATFORM,
      message_id: i.id,
      time: i.time,
      ...(i.group ? { group_info: { platform: PLATFORM, group_id: i.group.id, group_name: i.group.name } } : {}),
      user_info: { platform: PLATFORM, user_id: i.sender, user_nickname: nick, user_cardname: null },
      additional_config: {
        platform_io_account_id: i.account,
        ...(i.manualSelf ? { wa_manual_self: true } : {}),
        ...(i.peer && !i.group ? { platform_io_target_user_id: i.peer } : {}),
      },
    },
    message_segment: { type: 'seglist', data: i.segments },
    raw_message: null,
  }
}

// outbound
type OutboundMedia =
  | {
      kind: 'image' | 'sticker'
      data: Buffer
      mimetype: ImageMime
    }
  | { kind: 'document'; data: Buffer; mimetype: string; fileName: string }

/** `group` is the chat key (group jid, or the person's canonical id for a private chat). `to` is the jid to send to. */
export type SendPlan = {
  group: string
  to: string
  private: boolean
  mid: string
  time: number
  text: string
  mentions: string[]
  quoteKey?: string
  media?: OutboundMedia
}
export type OutboundReject =
  | 'custom'
  | 'frame'
  | 'json'
  | 'platform'
  | 'group'
  | 'private'
  | 'message-id'
  | 'account'
  | 'receiver'
  | 'stale'
  | 'time'
  | 'segments'
  | 'mention'
  | 'mention-unverified'
  | 'unsupported-segment'
  | 'invalid-media'
  | 'too-many-media'
  | 'file-missing-data'
  | 'file-too-large'
  | 'file-invalid'
  | 'file-blocked-type'
  | 'text'

export type OutboundPolicy = {
  account: string
  groups: ReadonlySet<string>
  allGroups?: boolean
  maxTextLength: number
  maxAgeSec: number
  nowSec: number
  memberJid(group: string, canonical: string): string | undefined
  /** WhatsApp key of the bot's own message that MaiBot calls `mid` in this chat. */
  ownActual(chat: string, mid: string): string | undefined
  /** Where to send a private reply to this person. Undefined if they never messaged the bot, or private chats are off. */
  dmJid?(canonical: string): string | undefined
}

type OutboundFile = { segType: 'file'; data: Buffer; mimetype: string; fileName: string }

// File types that run, install or show active content when opened. A file whose last extension is one of these is refused.
const BLOCKED_FILE_EXT = new Set(
  (
    'exe com bat cmd scr pif msi msp msix appx apk xapk aab ipa dmg pkg app deb rpm jar js jse mjs vbs vbe wsf wsh ' +
    'hta ps1 psm1 sh py pl rb reg lnk url scf dll sys cpl iso img vhd vhdx html htm svg xht xhtml chm application ' +
    'gadget inf ins msc'
  ).split(' '),
)
/** True if the name ends in a blocked extension. Trailing dots and spaces, which Windows ignores, do not hide it. */
const blockedType = (name: string): boolean => {
  const ext = /\.([^.]+)$/.exec(name.replace(/[. ]+$/, ''))?.[1]
  return ext !== undefined && BLOCKED_FILE_EXT.has(ext.toLowerCase())
}

/**
 * Read an outbound file segment: MaiBot's file with its bytes as base64. The bytes must be strict base64 of 1 byte to
 * 8 MiB and match the declared size. MaiBot leaves base64 out of bigger files, so those count as too large.
 */
function decodeFile(
  raw: unknown,
): Result<OutboundFile, 'file-missing-data' | 'file-too-large' | 'file-invalid' | 'file-blocked-type'> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('file-invalid')
  const f = raw as Record<string, unknown>
  let size: number | undefined
  if (f.size != null) {
    if (typeof f.size === 'string' && /^\d{1,16}$/.test(f.size)) size = Number(f.size)
    else if (typeof f.size === 'number' && Number.isSafeInteger(f.size) && f.size >= 0) size = f.size
    else return fail('file-invalid')
    if (size > MAX_OUTBOUND_FILE_BYTES) return fail('file-too-large')
  }
  const b64 = f.base64
  if (b64 == null || b64 === '') return fail('file-missing-data')
  if (typeof b64 !== 'string') return fail('file-invalid')
  if (b64.length > MAX_BASE64_LEN) return fail('file-too-large')
  if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) return fail('file-invalid')
  const data = Buffer.from(b64, 'base64')
  if (data.length > MAX_OUTBOUND_FILE_BYTES) return fail('file-too-large')
  if (!data.length || (size !== undefined && data.length !== size)) return fail('file-invalid')
  const name = fileName(f.name, 'file')
  if (blockedType(name)) return fail('file-blocked-type')
  return ok({
    segType: 'file',
    data,
    mimetype: normMime(f.mime_type) || 'application/octet-stream',
    fileName: name,
  })
}

/** Outbound frames older than this are dropped. MaiBot replies can take a while, so the floor is 10 minutes. */
export const isStale = (timeSec: number, nowSec: number, maxAgeSec: number): boolean =>
  nowSec - timeSec > Math.max(maxAgeSec, 600)

/** Turn a MaiBot frame into a send plan. Any bad segment rejects the whole frame, so nothing is half posted. */
export function parseOutbound(raw: unknown, p: OutboundPolicy): Result<SendPlan, OutboundReject> {
  const text0 = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : null
  if (text0 === null) return fail('frame')
  const frameBytes = Buffer.byteLength(text0)
  if (frameBytes > MAX_MEDIA_FRAME_BYTES) return fail('frame')
  let frame: any
  try {
    frame = JSON.parse(text0)
  } catch {
    return fail('json')
  }
  if (frame?.is_custom_message) return fail('custom')
  const info = frame?.message_info
  const mid = info?.message_id
  const recv = info?.receiver_info
  if (info?.platform !== PLATFORM) return fail('platform')
  let group: string
  let to: string
  const isPrivate = info.group_info == null
  if (!isPrivate) {
    group = to = info.group_info.group_id
    if (typeof group !== 'string' || (p.allGroups ? !GROUP_JID.test(group) : !p.groups.has(group))) return fail('group')
  } else {
    // A private reply names the person in receiver_info.user_info. Only people who messaged the bot can get one.
    const target = recv?.user_info?.user_id
    if (recv?.group_info != null || typeof target !== 'string') return fail('receiver')
    const dm = p.dmJid?.(target)
    if (!dm) return fail('private')
    group = target
    to = dm
  }
  if (typeof mid !== 'string' || !MAI_ID.test(mid)) return fail('message-id')
  for (const a of [frame.account_id, info.additional_config?.platform_io_account_id]) {
    if (a != null && a !== p.account) return fail('account')
  }
  // MaiBot sets receiver_info.group_info to the target group on group replies. Any other receiver is rejected.
  if (!isPrivate && recv != null && recv.group_info?.group_id !== group) return fail('receiver')
  const t = info.time == null ? NaN : Number(info.time)
  if (!Number.isFinite(t) || t <= 0 || t > p.nowSec + FUTURE_SKEW_SEC) return fail('time')
  if (isStale(t, p.nowSec, p.maxAgeSec)) return fail('stale')

  const seg = frame.message_segment
  const segs: unknown = seg?.type === 'seglist' ? seg.data : [seg]
  if (!Array.isArray(segs) || !segs.length || segs.length > MAX_SEGMENTS) return fail('segments')
  let text = ''
  let quoteKey: string | undefined
  const mentions: string[] = []
  let media: { segType: 'image' | 'emoji'; data: Buffer; mimetype: ImageMime } | OutboundFile | undefined
  for (const s of segs) {
    if (s?.type === 'text' && typeof s.data === 'string') text += s.data
    else if (s?.type === 'reply' && typeof s.data === 'string') {
      // Quote only messages from this account and group: a WhatsApp key, or MaiBot's id for one of the bot's own
      // messages. Anything else is ignored and the text goes out unquoted.
      if (s.data.startsWith(`wa1|${p.account}|${group}|`)) quoteKey = s.data
      else quoteKey = p.ownActual(group, s.data) ?? quoteKey
    } else if (s?.type === 'at' && isPrivate) {
      // Nobody else is in a private chat, so a mention adds nothing. It is dropped and the text still goes out.
    } else if (s?.type === 'at') {
      const target = typeof s.data === 'string' ? s.data : s.data?.target_user_id
      if (typeof target !== 'string') return fail('mention')
      const rawJid = p.memberJid(group, target)
      if (!rawJid) return fail('mention-unverified') // the model may only mention people seen in this group
      mentions.push(rawJid) // use the id form the group uses (pn or lid)
      text += '@' + jidDecode(rawJid)!.user + ' '
    } else if (s?.type === 'image' || s?.type === 'emoji') {
      if (media) return fail('too-many-media')
      const decoded = decodeBase64Image(s.data)
      if (!decoded.ok) return decoded
      media = { segType: s.type, ...decoded.value }
    } else if (s?.type === 'file') {
      if (media) return fail('too-many-media')
      const decoded = decodeFile(s.data)
      if (!decoded.ok) return decoded
      media = decoded.value
    } else return fail('unsupported-segment')
  }
  if (!media && frameBytes > MAX_TEXT_FRAME_BYTES) return fail('frame')
  if (text.length > p.maxTextLength) return fail('text')
  if (!media && !text.trim()) return fail('text')
  const trimmedCaption = media && !text.trim() ? '' : text
  const outMedia: OutboundMedia | undefined =
    media?.segType === 'file'
      ? { kind: 'document', data: media.data, mimetype: media.mimetype, fileName: media.fileName }
      : media
        ? {
            // WhatsApp stickers cannot carry captions or mentions; send WebP emojis as stickers only when standalone.
            kind:
              media.segType === 'emoji' && media.mimetype === 'image/webp' && !trimmedCaption && !mentions.length
                ? 'sticker'
                : 'image',
            data: media.data,
            mimetype: media.mimetype,
          }
        : undefined
  return ok({
    group,
    to,
    private: isPrivate,
    mid,
    time: t,
    text: trimmedCaption,
    mentions,
    ...(quoteKey ? { quoteKey } : {}),
    ...(outMedia ? { media: outMedia } : {}),
  })
}
