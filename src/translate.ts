// Converts WhatsApp messages to MaiBot legacy frames and back. Pure functions: no IO, no clock, no writes.
// Checks return a Result, so the caller sees the reason for each rejection.
import { jidDecode, jidNormalizedUser, type proto, type WAMessage } from 'baileys'
import { LID_JID, PN_JID } from './config.ts'

const PLATFORM = 'whatsapp'
export const STANZA_ID = /^[A-Za-z0-9._:-]{1,128}$/
const MAI_ID = /^[\w.:|@-]{1,256}$/
const MAX_FRAME_BYTES = 65536
const MAX_SEGMENTS = 32
const TEXT_KEYS = new Set(['conversation', 'extendedTextMessage', 'messageContextInfo'])
const FUTURE_SKEW_SEC = 300

export type Result<T, R extends string = string> = { ok: true; value: T } | { ok: false; reason: R }
const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })
const fail = <R extends string>(reason: R): { ok: false; reason: R } => ({ ok: false, reason })

export type Segment = { type: 'text' | 'at' | 'reply'; data: string }

/** Lookups the translator needs. Store implements it. */
export interface Directory {
  canonical(jid: string): string
  memberJid(group: string, canonical: string): string | undefined
  /** The id MaiBot knows a forwarded or sent message by, or undefined if this adapter never handled it. */
  replyTarget(group: string, key: string): string | undefined
}

export const isUserJid = (x: unknown): x is string => typeof x === 'string' && (PN_JID.test(x) || LID_JID.test(x))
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

// inbound
export type TextContent = { text: string; time: number; context: proto.IContextInfo | null | undefined }
export type TextReject = 'not-text' | 'disappearing' | 'empty' | 'too-long' | 'bad-time' | 'stale'

/** Accept recent plain or extended text. View-once, disappearing, edited, media and reaction messages are rejected. */
export function readText(
  m: WAMessage,
  maxTextLength: number,
  maxAgeSec: number,
  nowSec: number,
): Result<TextContent, TextReject> {
  const body = m.message
  if (!body || typeof body !== 'object') return fail('not-text')
  const keys = Object.keys(body).filter(k => (body as Record<string, unknown>)[k] != null)
  if (!keys.length || !keys.every(k => TEXT_KEYS.has(k))) return fail('not-text')
  const ext = body.extendedTextMessage
  const text = body.conversation ?? ext?.text
  const context = ext?.contextInfo
  if (context?.expiration) return fail('disappearing')
  if (typeof text !== 'string' || !text.trim()) return fail('empty')
  if (text.length > maxTextLength) return fail('too-long')
  const time = toNumber(m.messageTimestamp)
  if (!Number.isFinite(time) || time <= 0 || time > nowSec + FUTURE_SKEW_SEC) return fail('bad-time')
  if (nowSec - time > maxAgeSec) return fail('stale')
  return ok({ text, time, context })
}

/** Build segments: a reply (only to a known message in the same group), then mentions, then the text. */
export function inboundSegments(account: string, group: string, c: TextContent, dir: Directory): Segment[] {
  const segs: Segment[] = []
  const ctx = c.context
  if (
    typeof ctx?.stanzaId === 'string' &&
    STANZA_ID.test(ctx.stanzaId) &&
    (!ctx.remoteJid || ctx.remoteJid === group)
  ) {
    const qp = normJid(ctx.participant)
    if (isUserJid(qp)) {
      const qid = messageKey(account, group, dir.canonical(qp), ctx.stanzaId)
      const target = dir.replyTarget(group, qid)
      if (target) segs.push({ type: 'reply', data: target })
    }
  }
  const mentioned = Array.isArray(ctx?.mentionedJid) ? ctx.mentionedJid : []
  for (const j of new Set(mentioned.slice(0, MAX_SEGMENTS).map(normJid))) {
    if (isUserJid(j)) segs.push({ type: 'at', data: dir.canonical(j) })
  }
  segs.push({ type: 'text', data: c.text })
  return segs
}

export type InboundFrameInput = {
  account: string
  id: string
  time: number
  group: string
  groupName: string
  sender: string
  nickname: unknown
  segments: Segment[]
}
export function inboundFrame(i: InboundFrameInput) {
  const nick = typeof i.nickname === 'string' && i.nickname.trim() ? i.nickname.trim().slice(0, 64) : 'WhatsApp用户'
  return {
    account_id: i.account,
    message_info: {
      platform: PLATFORM,
      message_id: i.id,
      time: i.time,
      group_info: { platform: PLATFORM, group_id: i.group, group_name: i.groupName },
      user_info: { platform: PLATFORM, user_id: i.sender, user_nickname: nick, user_cardname: null },
      additional_config: { platform_io_account_id: i.account },
    },
    message_segment: { type: 'seglist', data: i.segments },
    raw_message: null,
  }
}

// outbound
export type SendPlan = { group: string; mid: string; time: number; text: string; mentions: string[]; quoteKey?: string }
export type OutboundReject =
  | 'custom'
  | 'frame'
  | 'json'
  | 'platform'
  | 'group'
  | 'message-id'
  | 'account'
  | 'receiver'
  | 'stale'
  | 'time'
  | 'segments'
  | 'mention'
  | 'mention-unverified'
  | 'unsupported-segment'
  | 'text'

export type OutboundPolicy = {
  account: string
  groups: ReadonlySet<string>
  maxTextLength: number
  maxAgeSec: number
  nowSec: number
  memberJid(group: string, canonical: string): string | undefined
  /** WhatsApp key of the bot's own message that MaiBot calls `mid` in this group. */
  ownActual(group: string, mid: string): string | undefined
}

/** Outbound frames older than this are dropped. MaiBot replies can take a while, so the floor is 10 minutes. */
export const isStale = (timeSec: number, nowSec: number, maxAgeSec: number): boolean =>
  nowSec - timeSec > Math.max(maxAgeSec, 600)

/** Turn a MaiBot frame into a send plan. Any bad segment rejects the whole frame, so nothing is half posted. */
export function parseOutbound(raw: unknown, p: OutboundPolicy): Result<SendPlan, OutboundReject> {
  const text0 = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : null
  if (text0 === null || Buffer.byteLength(text0) > MAX_FRAME_BYTES) return fail('frame')
  let frame: any
  try {
    frame = JSON.parse(text0)
  } catch {
    return fail('json')
  }
  if (frame?.is_custom_message) return fail('custom')
  const info = frame?.message_info
  const group = info?.group_info?.group_id
  const mid = info?.message_id
  if (info?.platform !== PLATFORM) return fail('platform')
  if (typeof group !== 'string' || !p.groups.has(group)) return fail('group')
  if (typeof mid !== 'string' || !MAI_ID.test(mid)) return fail('message-id')
  for (const a of [frame.account_id, info.additional_config?.platform_io_account_id]) {
    if (a != null && a !== p.account) return fail('account')
  }
  const recv = info.receiver_info
  // MaiBot sets receiver_info.group_info to the target group on group replies. Any other receiver is rejected.
  if (recv != null && recv.group_info?.group_id !== group) return fail('receiver')
  const t = info.time == null ? NaN : Number(info.time)
  if (!Number.isFinite(t) || t <= 0 || t > p.nowSec + FUTURE_SKEW_SEC) return fail('time')
  if (isStale(t, p.nowSec, p.maxAgeSec)) return fail('stale')

  const seg = frame.message_segment
  const segs: unknown = seg?.type === 'seglist' ? seg.data : [seg]
  if (!Array.isArray(segs) || !segs.length || segs.length > MAX_SEGMENTS) return fail('segments')
  let text = ''
  let quoteKey: string | undefined
  const mentions: string[] = []
  for (const s of segs) {
    if (s?.type === 'text' && typeof s.data === 'string') text += s.data
    else if (s?.type === 'reply' && typeof s.data === 'string') {
      // Quote only messages from this account and group: a WhatsApp key, or MaiBot's id for one of the bot's own
      // messages. Anything else is ignored and the text goes out unquoted.
      if (s.data.startsWith(`wa1|${p.account}|${group}|`)) quoteKey = s.data
      else quoteKey = p.ownActual(group, s.data) ?? quoteKey
    } else if (s?.type === 'at') {
      const target = typeof s.data === 'string' ? s.data : s.data?.target_user_id
      if (typeof target !== 'string') return fail('mention')
      const rawJid = p.memberJid(group, target)
      if (!rawJid) return fail('mention-unverified') // the model may only mention people seen in this group
      mentions.push(rawJid) // use the id form the group uses (pn or lid)
      text += '@' + jidDecode(rawJid)!.user + ' '
    } else return fail('unsupported-segment')
  }
  if (!text.trim() || text.length > p.maxTextLength) return fail('text')
  return ok({ group, mid, time: t, text, mentions, ...(quoteKey ? { quoteKey } : {}) })
}
