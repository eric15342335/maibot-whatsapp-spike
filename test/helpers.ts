// Deterministic fixtures: synthetic IDs only, no real accounts or groups.
import { EventEmitter } from 'node:events'
import { proto, type WAMessage } from 'baileys'
import { Adapter, type AdapterOptions, type WaSendContent } from '../src/adapter.ts'
import { DEFAULT_LIMITS } from '../src/config.ts'
import { Store } from '../src/store.ts'

// Minimal valid image headers/payloads for offline media tests.
export const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
export const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
export const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary')
export const WEBP_BYTES = Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a', 'binary')

export const A = '120363000001@g.us',
  B = '120363000002@g.us',
  C = '120363000003@g.us'
export const BOT = '900@s.whatsapp.net',
  SELF_LID = '999@lid'
export const HUMAN = '111@s.whatsapp.net',
  HUMAN_LID = '321@lid'
export const OTHER = '222@s.whatsapp.net',
  LID_ONLY = '555@lid'
export const NOW_S = 1794560000
export const NOW = NOW_S * 1000
export const K = (group: string, sender: string, id: string) => `wa1|${BOT}|${group}|${sender}|${id}`

/** Returns a valid adapter environment with synthetic values. Pass overrides to change or add variables. */
export const baseEnv = (overrides: Record<string, string> = {}) => ({
  WA_BOT_JID: BOT,
  WA_GROUPS: A,
  MAIBOT_URL: `ws://127.0.0.1:8001/maim/${'a'.repeat(32)}/ws`,
  MAIBOT_TOKEN: 'synthetic-test-token',
  WA_AUTH_DIR: '/srv/wa/auth',
  WA_STATE_DIR: '/srv/wa/state',
  ...overrides,
})

type MsgOpts = {
  participant?: string
  participantAlt?: string
  remoteJidAlt?: string
  fromMe?: boolean
  ts?: number
  message?: object
  pushName?: string
}
export function msg(id: string, group: string, text = '你好', o: MsgOpts = {}): WAMessage {
  const m = proto.WebMessageInfo.fromObject({
    key: { remoteJid: group, id, participant: o.participant ?? HUMAN, fromMe: !!o.fromMe },
    pushName: o.pushName ?? '阿岚',
    messageTimestamp: o.ts ?? NOW_S,
    message: o.message ?? { conversation: text },
  }) as WAMessage
  // Baileys runtime-only fields are lost by protobuf conversion; reattach like decode-wa-message does.
  if (o.participantAlt) m.key.participantAlt = o.participantAlt
  if (o.remoteJidAlt) m.key.remoteJidAlt = o.remoteJidAlt
  return m
}
export const ext = (text: string, contextInfo: object) => ({ extendedTextMessage: { text, contextInfo } })

export function fakeWa() {
  const ev = new EventEmitter()
  const sends: {
    g: string
    content: WaSendContent & {
      text?: string
      caption?: string
      mentions?: string[]
      image?: Buffer
      mimetype?: string
      sticker?: Buffer
      document?: Buffer
      fileName?: string
    }
    opts: any
  }[] = []
  const reads: { remoteJid?: string | null; id?: string | null; participant?: string | null }[][] = []
  let n = 0
  return {
    ev,
    sends,
    reads,
    /** Set to make readMessages reject. */
    readFail: undefined as Error | undefined,
    readMessages: async function (this: { readFail?: Error }, keys: (typeof reads)[number]) {
      reads.push(keys)
      if (this.readFail) throw this.readFail
    },
    groupMetadata: async (g: string) => ({ subject: g === A ? '测试群A' : '测试群B' }),
    sendMessage: async (g: string, content: WaSendContent, opts?: any): Promise<WAMessage | undefined> => {
      sends.push({ g, content, opts: opts ?? {} })
      const message =
        'text' in content
          ? { conversation: content.text }
          : 'image' in content
            ? { imageMessage: { mimetype: content.mimetype, ...(content.caption ? { caption: content.caption } : {}) } }
            : 'document' in content
              ? {
                  documentMessage: {
                    mimetype: content.mimetype,
                    ...(content.caption ? { caption: content.caption } : {}),
                  },
                }
              : { stickerMessage: { mimetype: 'image/webp' } }
      return msg('OUT' + ++n, g, '', { fromMe: true, participant: BOT, message })
    },
  }
}

export function fakeMai() {
  const frames: any[] = []
  return {
    connected: true,
    frames,
    send: async (f: object) => {
      frames.push(JSON.parse(JSON.stringify(f)))
    },
  }
}

export function setup(over: Partial<AdapterOptions> & { dir?: string | null } = {}) {
  const store = over.store ?? new Store(over.dir ?? null, BOT, { selfLid: SELF_LID, now: () => NOW })
  const wa = fakeWa()
  const mai = fakeMai()
  const logs: Record<string, unknown>[] = []
  const sleeps: number[] = []
  const a = new Adapter({
    ...DEFAULT_LIMITS,
    account: BOT,
    groups: [A, B],
    store,
    mai,
    log: (event, f) => logs.push({ event, ...f }),
    now: () => NOW,
    sleep: async ms => {
      sleeps.push(ms)
    },
    ...over,
  })
  a.attach(wa)
  a.sendsEnabled.add(A)
  a.sendsEnabled.add(B)
  a.whatsappVerified = true
  const emit = async (messages: WAMessage[], type = 'notify') => {
    wa.ev.emit('messages.upsert', { type, messages })
    await a.idle()
  }
  const out = async (f: unknown) => {
    a.onFrame(typeof f === 'string' ? f : JSON.stringify(f))
    await a.idle()
  }
  return { a, store, wa, mai, logs, sleeps, emit, out }
}

/** Poll until cond() is true. Fails after about two seconds. */
export async function waitFor(cond: () => unknown, what = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('timeout waiting for ' + what)
}

export const frame = (
  id: string,
  group: string,
  data: unknown[],
  extra: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) => ({
  ...top,
  message_info: {
    platform: 'whatsapp',
    message_id: id,
    time: NOW_S,
    group_info: { platform: 'whatsapp', group_id: group, group_name: 'g' },
    ...extra,
  },
  message_segment: { type: 'seglist', data },
})
