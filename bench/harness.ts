// The adapter's live path (the same steps as `main.ts --live`) with one swap: makeWASocket returns a stand-in that
// talks to bench/peers.ts instead of WhatsApp. Everything else is real: config, store, MaiBot client, auth files
// (useMultiFileAuthState), media download (downloadMediaMessage), and per-message Baileys work (stream decryption,
// binary node decoding, sender-key decryption, protobuf decoding, and sender-key encryption for sends).
// Baileys checks WhatsApp's noise certificate against WhatsApp's public key, so the real socket cannot be faked offline.
import { EventEmitter } from 'node:events'
import { unlink } from 'node:fs/promises'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import * as baileys from 'baileys'
import {
  DEFAULT_CONNECTION_CONFIG,
  encodeWAMessage,
  encryptedStream,
  generateMessageIDV2,
  proto,
  unpadRandomMax16,
} from 'baileys'
import { WebSocket } from 'ws'
import { loadConfig } from '../src/config.ts'
import { runLive } from '../src/live.ts'
import { log } from '../src/main.ts'
import { useProxyForBunFetch } from '../src/proxy.ts'
import {
  BOT,
  BOT_LID,
  GROUPS,
  MEMBERS_PER_GROUP,
  member,
  quiet,
  signalRepository,
  streamCodec,
  WA_PORT,
} from './common.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function groupMeta(jid: string) {
  const g = GROUPS.indexOf(jid)
  const participants = [{ id: BOT_LID, phoneNumber: BOT, admin: null }]
  for (let i = 0; i < MEMBERS_PER_GROUP; i++) {
    const m = member(g, i)
    participants.push({ id: m.lid, phoneNumber: m.pn, admin: null })
  }
  return { id: jid, subject: `Bench group ${g + 1}`, addressingMode: 'lid', size: participants.length, participants }
}

function fakeSocket(opts: { auth: { creds: any; keys: any } }) {
  const ev = new EventEmitter()
  const keys = baileys.addTransactionCapability(opts.auth.keys, quiet, DEFAULT_CONNECTION_CONFIG.transactionOpts)
  const signal = signalRepository(opts.auth.creds, keys)
  const codec = streamCodec()
  const ws = new WebSocket(`ws://127.0.0.1:${WA_PORT}`)
  let closed = false
  const send = (node: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(codec.seal(node))
  }
  const close = (statusCode: number) => {
    if (closed) return
    closed = true
    ws.close()
    ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode } } } })
  }

  // One frame at a time, in order, as Baileys processes its socket.
  let chain = Promise.resolve()
  const onFrame = async (frame: Buffer) => {
    const node = await codec.open(frame)
    const group = node.attrs.from as string
    const author = node.attrs.participant as string
    for (const child of node.content) {
      if (child.tag === 'skdm')
        // oxlint-disable-next-line no-await-in-loop
        await signal.processSenderKeyDistributionMessage({
          item: { groupId: group, axolotlSenderKeyDistributionMessage: child.content },
          authorJid: author,
        } as any)
    }
    const enc = node.content.find((c: any) => c.tag === 'enc')
    const plain = await signal.decryptGroupMessage({ group, authorJid: author, msg: enc.content })
    const message = proto.Message.decode(unpadRandomMax16(plain))
    const m = proto.WebMessageInfo.fromObject({
      key: { remoteJid: group, id: node.attrs.id, participant: author, fromMe: false },
      messageTimestamp: Number(node.attrs.t),
      pushName: node.attrs.notify,
      message,
    }) as baileys.WAMessage
    m.key.participantAlt = node.attrs.participant_pn
    ev.emit('messages.upsert', { type: 'notify', messages: [m] })
    send({ tag: 'ack', attrs: { id: node.attrs.id, class: 'receipt', to: group } })
  }
  ws.on('message', (data: Buffer) => {
    chain = chain.then(() => onFrame(data)).catch(e => log('bench-error', { message: String(e?.message ?? e) }))
  })
  ws.on('open', () => ev.emit('connection.update', { connection: 'open' }))
  ws.on('close', () => close(428))
  ws.on('error', () => {})

  return {
    ev,
    user: { id: '900:5@s.whatsapp.net', lid: '999:5@lid' },
    authState: { creds: { registered: true } },
    async groupMetadata(jid: string) {
      await sleep(30)
      return groupMeta(jid)
    },
    async sendMessage(jid: string, content: any, o?: { quoted?: baileys.WAMessage; messageId?: string }) {
      const contextInfo = {
        mentionedJid: content.mentions ?? [],
        ...(o?.quoted
          ? { stanzaId: o.quoted.key.id, participant: o.quoted.key.participant, quotedMessage: o.quoted.message }
          : {}),
      }
      let message: any
      if (content.image || content.sticker) {
        // Real Baileys media encryption to a temp file; the upload itself is skipped.
        const kind = content.image ? 'image' : 'sticker'
        const enc = await encryptedStream(content.image ?? content.sticker, kind, { logger: quiet })
        await unlink(enc.encFilePath)
        if (enc.originalFilePath) await unlink(enc.originalFilePath)
        const media = {
          mimetype: content.mimetype ?? 'image/webp',
          mediaKey: enc.mediaKey,
          fileEncSha256: enc.fileEncSha256,
          fileSha256: enc.fileSha256,
          fileLength: enc.fileLength,
        }
        message = content.image
          ? { imageMessage: { ...media, caption: content.caption, contextInfo } }
          : { stickerMessage: media }
      } else message = { extendedTextMessage: { text: content.text, contextInfo } }
      const id = o?.messageId ?? generateMessageIDV2(BOT)
      const { ciphertext } = await signal.encryptGroupMessage({ group: jid, meId: BOT, data: encodeWAMessage(message) })
      send({
        tag: 'message',
        attrs: { to: jid, id, type: 'text' },
        content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }],
      })
      await sleep(80) // server ack
      return proto.WebMessageInfo.fromObject({
        key: { remoteJid: jid, fromMe: true, id },
        message,
        messageTimestamp: Math.floor(Date.now() / 1000),
        status: 1,
      }) as baileys.WAMessage
    },
    async readMessages(list: baileys.WAMessageKey[]) {
      send({
        tag: 'receipt',
        attrs: { type: 'read', id: list[0]!.id, to: list[0]!.remoteJid },
        content: list.slice(1).map(k => ({ tag: 'item', attrs: { id: k.id } })),
      })
    },
    end(err?: Error) {
      void err
      close(428)
    },
  }
}

const cfg = loadConfig(process.env)
useProxyForBunFetch(cfg.proxy, process.env) // as main.ts does
const handle = await runLive(
  cfg,
  {
    makeWASocket: fakeSocket as any,
    useMultiFileAuthState: baileys.useMultiFileAuthState as any,
    downloadMediaMessage: baileys.downloadMediaMessage as any,
  },
  log,
)
setInterval(() => {
  const m = process.memoryUsage()
  log('bench-mem', {
    rss: m.rss,
    heapTotal: m.heapTotal,
    heapUsed: m.heapUsed,
    external: m.external,
    arrayBuffers: m.arrayBuffers,
  })
}, 5000).unref()
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void handle.stop())
const reason = await handle.done
// Auth and state files after shutdown: how many, and their modes (expected 700 for dirs, 600 for files).
for (const dir of [cfg.authDir, cfg.stateDir]) {
  const files = readdirSync(dir)
  const modes = new Set(files.map(f => (statSync(join(dir, f)).mode & 0o777).toString(8)))
  log('bench-files', {
    dir,
    count: files.length,
    fileModes: [...modes].join(','),
    dirMode: (statSync(dir).mode & 0o777).toString(8),
  })
}
process.exit(reason === 'shutdown' ? 0 : 1)
