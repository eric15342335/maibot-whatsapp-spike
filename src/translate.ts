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
const MAX_BASE64_LEN = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4
const MAX_SEGMENTS = 32
const AUX_KEYS = new Set(['messageContextInfo', 'senderKeyDistributionMessage'])
const TEXT_KEYS = new Set(['conversation', 'extendedTextMessage', ...AUX_KEYS])
const IMAGE_KEYS = new Set(['imageMessage', ...AUX_KEYS])
const STICKER_KEYS = new Set(['stickerMessage', ...AUX_KEYS])
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'])
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const FUTURE_SKEW_SEC = 300

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'

export type Result<T, R extends string = string> = { ok: true; value: T } | { ok: false; reason: R }
const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })
const fail = <R extends string>(reason: R): { ok: false; reason: R } => ({ ok: false, reason })

export type Segment = { type: 'text' | 'at' | 'reply' | 'image' | 'emoji'; data: string }

/** Lookups the translator needs. Store implements it. */
export interface Directory {
  canonical(jid: string): string
  memberJid(group: string, canonical: string): string | undefined
  /** The id MaiBot knows a forwarded or sent message by, or undefined if this adapter never handled it. */
  replyTarget(group: string, key: string): string | undefined
}

export const isUserJid = (x: unknown): x is string => typeof x === 'string' && (PN_JID.test(x) || LID_JID.test(x))

/** What kind of chat a message came from. Status updates, broadcast lists, newsletters and anything else are 'other'. */
export function chatKind(jid: unknown): 'group' | 'private' | 'other' {
  if (typeof jid !== 'string') return 'other'
  if (GROUP_JID.test(jid)) return 'group'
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
export type InboundContent = {
  kind: 'text' | 'image' | 'emoji'
  text: string
  time: number
  context: proto.IContextInfo | null | undefined
  fileLength?: number
}
export type InboundReject =
  | 'unsupported'
  | 'disappearing'
  | 'empty'
  | 'too-long'
  | 'media-too-large'
  | 'bad-time'
  | 'stale'

function checkTimestamp(m: WAMessage, maxAgeSec: number, nowSec: number): Result<number, 'bad-time' | 'stale'> {
  const time = toNumber(m.messageTimestamp)
  if (!Number.isFinite(time) || time <= 0 || time > nowSec + FUTURE_SKEW_SEC) return fail('bad-time')
  if (nowSec - time > maxAgeSec) return fail('stale')
  return ok(time)
}

function readDeclaredLength(raw: unknown): Result<number | undefined, 'media-too-large'> {
  if (raw == null) return ok(undefined)
  const n = toNumber(raw)
  if (!Number.isFinite(n) || n < 0) return ok(undefined)
  if (n > MAX_IMAGE_BYTES) return fail('media-too-large')
  return ok(n)
}

/** Accept recent text, images (with optional caption) and non-Lottie stickers. View-once, disappearing, edited, video, audio, document and reaction messages are rejected. */
export function readInbound(
  m: WAMessage,
  maxTextLength: number,
  maxAgeSec: number,
  nowSec: number,
): Result<InboundContent, InboundReject> {
  if ((m?.key as { isViewOnce?: boolean } | null | undefined)?.isViewOnce) return fail('unsupported')
  const body = m?.message
  if (!body || typeof body !== 'object') return fail('unsupported')
  const keys = Object.keys(body).filter(k => (body as Record<string, unknown>)[k] != null)
  if (!keys.length) return fail('unsupported')

  if (keys.every(k => TEXT_KEYS.has(k)) && (body.conversation != null || body.extendedTextMessage != null)) {
    const ext = body.extendedTextMessage
    const text = body.conversation ?? ext?.text
    const context = ext?.contextInfo
    if (context?.expiration) return fail('disappearing')
    if (typeof text !== 'string' || !text.trim()) return fail('empty')
    if (text.length > maxTextLength) return fail('too-long')
    const ts = checkTimestamp(m, maxAgeSec, nowSec)
    if (!ts.ok) return ts
    return ok({ kind: 'text', text, time: ts.value, context })
  }

  if (keys.every(k => IMAGE_KEYS.has(k)) && body.imageMessage != null) {
    const img = body.imageMessage
    if (img.viewOnce) return fail('unsupported')
    const context = img.contextInfo
    if (context?.expiration) return fail('disappearing')
    const mime = typeof img.mimetype === 'string' ? img.mimetype.split(';')[0]!.trim().toLowerCase() : ''
    if (mime && !ALLOWED_IMAGE_MIMES.has(mime)) return fail('unsupported')
    const len = readDeclaredLength(img.fileLength)
    if (!len.ok) return len
    const caption = typeof img.caption === 'string' ? img.caption : ''
    if (caption.length > maxTextLength) return fail('too-long')
    const ts = checkTimestamp(m, maxAgeSec, nowSec)
    if (!ts.ok) return ts
    return ok({
      kind: 'image',
      text: caption,
      time: ts.value,
      context,
      ...(len.value !== undefined ? { fileLength: len.value } : {}),
    })
  }

  if (keys.every(k => STICKER_KEYS.has(k)) && body.stickerMessage != null) {
    const sticker = body.stickerMessage
    if (sticker.isLottie) return fail('unsupported')
    const context = sticker.contextInfo
    if (context?.expiration) return fail('disappearing')
    const mime = typeof sticker.mimetype === 'string' ? sticker.mimetype.split(';')[0]!.trim().toLowerCase() : ''
    if (mime && !ALLOWED_IMAGE_MIMES.has(mime)) return fail('unsupported')
    const len = readDeclaredLength(sticker.fileLength)
    if (!len.ok) return len
    const ts = checkTimestamp(m, maxAgeSec, nowSec)
    if (!ts.ok) return ts
    return ok({
      kind: 'emoji',
      text: '',
      time: ts.value,
      context,
      ...(len.value !== undefined ? { fileLength: len.value } : {}),
    })
  }

  return fail('unsupported')
}

const QUOTE_CAP = 200

/**
 * MaiBot's own rendering of a reply whose author it cannot verify. Used when the quoted message is not one this adapter
 * knows, so MaiBot still sees what was quoted. The author is never named: the adapter keeps no names for quoted people.
 */
function quotedPrefix(q: proto.IMessage | null | undefined): string {
  if (
    q?.imageMessage?.viewOnce ||
    q?.imageMessage?.contextInfo?.expiration ||
    q?.extendedTextMessage?.contextInfo?.expiration
  )
    return ''
  const raw = q?.conversation ?? q?.extendedTextMessage?.text ?? q?.imageMessage?.caption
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
  media?: { type: 'image' | 'emoji'; base64: string },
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
  const body: Segment[] = []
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
  if (media) segs.push({ type: media.type, data: media.base64 })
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
type OutboundMedia = {
  kind: 'image' | 'sticker'
  data: Buffer
  mimetype: ImageMime
}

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
  let media: { segType: 'image' | 'emoji'; data: Buffer; mimetype: ImageMime } | undefined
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
    } else return fail('unsupported-segment')
  }
  if (!media && frameBytes > MAX_TEXT_FRAME_BYTES) return fail('frame')
  if (text.length > p.maxTextLength) return fail('text')
  if (!media && !text.trim()) return fail('text')
  const trimmedCaption = media && !text.trim() ? '' : text
  const outMedia: OutboundMedia | undefined = media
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
