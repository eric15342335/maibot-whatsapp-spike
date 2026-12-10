// Line-oriented bridge used by the Python core-integration test: real Adapter, fake WhatsApp socket.
// stdin:  {"op":"inbound"} | {"op":"dm"} | {"op":"attachments"} | {"op":"deliver","frame":{...}}   stdout: one JSON result per line.
import { createInterface } from 'node:readline'
import { Adapter } from '../../src/adapter.ts'
import { DEFAULT_LIMITS } from '../../src/config.ts'
import { Store } from '../../src/store.ts'
import {
  A,
  B,
  BOT,
  HUMAN,
  HUMAN_LID,
  OTHER,
  PNG_BYTES,
  SELF_LID,
  WEBP_BYTES,
  ext,
  fakeMai,
  fakeWa,
  msg,
} from '../helpers.ts'

const store = new Store(null, BOT, { selfLid: SELF_LID })
const wa = fakeWa()
const mai = fakeMai()
let nextDownload: Buffer = PNG_BYTES
const OGG_BYTES = Buffer.from('OggS voice-note')
const MP4_BYTES = Buffer.from('ftypmp42 video')
const PDF_BYTES = Buffer.from('%PDF-1.7 document')
const adapter = new Adapter({
  ...DEFAULT_LIMITS,
  sendMinIntervalMs: 0,
  account: BOT,
  groups: [A, B],
  store,
  mai,
  privateChats: true,
  downloadMedia: async () => nextDownload,
  sleep: async () => {},
})
adapter.attach(wa)
adapter.sendsEnabled.add(A)
adapter.sendsEnabled.add(B)
adapter.whatsappVerified = true
const now = () => Math.floor(Date.now() / 1000)

for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  const before = { frames: mai.frames.length, sends: wa.sends.length }
  if (req.op === 'inbound') {
    wa.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        msg('amb', A, '普通群消息', { ts: now() }),
        msg('cmd', A, '', {
          participant: HUMAN_LID,
          participantAlt: HUMAN,
          ts: now(),
          message: ext('@999 你好', { stanzaId: 'amb', participant: HUMAN, mentionedJid: [SELF_LID] }),
        }),
        msg('uq', A, '', {
          participant: OTHER,
          ts: now(),
          message: ext('回应', { stanzaId: 'gone', participant: HUMAN, quotedMessage: { conversation: '旧话' } }),
        }),
      ],
    })
  } else if (req.op === 'dm') {
    // Baileys 7 addresses a DM by the person's LID and gives the phone number in remoteJidAlt.
    const m = msg('dm1', HUMAN_LID, '私聊你好', { ts: now() })
    m.key.remoteJidAlt = HUMAN
    wa.ev.emit('messages.upsert', { type: 'notify', messages: [m] })
  } else if (req.op === 'media') {
    nextDownload = PNG_BYTES
    wa.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        msg('img1', A, '', { ts: now(), message: { imageMessage: { mimetype: 'image/png', caption: '看图' } } }),
      ],
    })
    await adapter.idle()
    nextDownload = WEBP_BYTES
    wa.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [msg('stk1', A, '', { ts: now(), message: { stickerMessage: { mimetype: 'image/webp' } } })],
    })
  } else if (req.op === 'attachments') {
    // Shapes Baileys 7 delivers in a group with disappearing messages on, plus view-once, voice, video and documents.
    const timer = { expiration: 604800 }
    const sends: [Buffer, object][] = [
      [PNG_BYTES, { extendedTextMessage: { text: 'bot test', contextInfo: timer } }],
      [
        PNG_BYTES,
        {
          viewOnceMessageV2: {
            message: { imageMessage: { mimetype: 'image/png', viewOnce: true, contextInfo: timer } },
          },
        },
      ],
      [OGG_BYTES, { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, contextInfo: timer } }],
      [MP4_BYTES, { videoMessage: { mimetype: 'video/mp4', caption: '看片', contextInfo: timer } }],
      [
        PDF_BYTES,
        {
          documentWithCaptionMessage: {
            message: { documentMessage: { mimetype: 'application/pdf', fileName: '报告.pdf', caption: '请看' } },
          },
        },
      ],
      [MP4_BYTES, { videoMessage: { mimetype: 'video/mp4', caption: '太大', fileLength: 17 * 1024 * 1024 } }],
    ]
    for (const [i, [bytes, message]] of sends.entries()) {
      nextDownload = bytes
      wa.ev.emit('messages.upsert', { type: 'notify', messages: [msg(`att${i}`, A, '', { ts: now(), message })] })
      // oxlint-disable-next-line no-await-in-loop
      await adapter.idle()
    }
  } else if (req.op === 'manual_self') {
    wa.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        msg('ms-grp', A, '我亲自回复群里', { fromMe: true, participant: BOT, ts: now(), pushName: '主人' }),
        msg('ms-dm', HUMAN_LID, '我亲自回复私聊', { fromMe: true, ts: now(), pushName: '主人' }),
      ],
    })
  } else if (req.op === 'deliver') {
    adapter.onFrame(JSON.stringify(req.frame))
  }
  await adapter.idle()
  process.stdout.write(
    JSON.stringify({
      frames: mai.frames.slice(before.frames),
      sends: wa.sends.slice(before.sends).map(s => ({
        group: s.g,
        content: s.content.image
          ? {
              image_b64: s.content.image.toString('base64'),
              mimetype: s.content.mimetype,
              ...(s.content.caption ? { caption: s.content.caption } : {}),
              ...(s.content.mentions ? { mentions: s.content.mentions } : {}),
            }
          : s.content.sticker
            ? { sticker_b64: s.content.sticker.toString('base64') }
            : s.content,
        quoted: s.opts.quoted?.key?.id ?? null,
      })),
    }) + '\n',
  )
}
