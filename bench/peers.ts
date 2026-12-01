// Everything the adapter talks to during a benchmark run, in one process that is not measured:
// - a fake MaiBot server that answers about 30% of group messages, sometimes with a mention or an image;
// - a fake WhatsApp stream that sends group messages encrypted with real Baileys sender keys;
// - a media server for the encrypted images those messages point at;
// - a sampler that reads the adapter's memory and CPU from /proc once a second.
// At the end it sends SIGTERM to the adapter and times the shutdown. Results go to $OUT_DIR/<label>.json.
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { encodeWAMessage, getMediaKeys, initAuthCreds } from 'baileys'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  BOT,
  BOT_LID,
  GROUPS,
  MAI_PATH,
  MAI_PORT,
  MAI_TOKEN,
  MEDIA_PORT,
  member,
  memKeyStore,
  rng,
  signalRepository,
  streamCodec,
  WA_PORT,
} from './common.ts'

const label = process.env.LABEL ?? 'run'
const outDir = process.env.OUT_DIR ?? '/out'
// BENCH_SCALE shortens every phase for smoke tests. 1 is the real run.
const scale = Number(process.env.BENCH_SCALE ?? 1)
const phaseSeconds = { warm: 20, idle: 60, load: 180, cool: 90 }
const messagesPerSecond = 3
const imageShare = 0.03
const activeSendersPerGroup = 40

const counts = { waIn: 0, waImages: 0, waFromAdapter: 0, maiIn: 0, maiOut: 0, mediaServed: 0 }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** A JPEG-looking buffer: real magic bytes and random filler. The adapter only checks the magic. */
const fakeJpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(bytes - 4)])
const replyImageBase64 = fakeJpeg(30_000).toString('base64')

// Media server: serves the encrypted image bodies that inbound image messages point at.
const mediaFiles = new Map<string, Buffer>()
http
  .createServer((req, res) => {
    const body = mediaFiles.get(req.url ?? '')
    if (!body) return void res.writeHead(404).end()
    counts.mediaServed++
    res.writeHead(200, { 'content-length': body.length }).end(body)
  })
  .listen(MEDIA_PORT, '127.0.0.1')

/** Encrypt like WhatsApp media: AES-256-CBC with keys from the media key, then a 10-byte HMAC. */
async function encryptMedia(plain: Buffer, mediaKey: Buffer): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'image')
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  const mac = createHmac('sha256', macKey!).update(iv).update(body).digest().subarray(0, 10)
  return Buffer.concat([body, mac])
}

// Fake MaiBot: answers some group messages after 0.5 to 1.5 s, like a slow model.
const maiRandom = rng(2)
let replySeq = 0
const maiServer = new WebSocketServer({ host: '127.0.0.1', port: MAI_PORT, path: MAI_PATH })
maiServer.on('connection', (ws, req) => {
  if (req.headers.authorization !== MAI_TOKEN) return void ws.close(1008)
  ws.on('message', data => onMaiBotFrame(ws, data as Buffer))
})
function onMaiBotFrame(ws: WebSocket, data: Buffer): void {
  counts.maiIn++
  const info = JSON.parse(data.toString()).message_info
  if (!info?.group_info || maiRandom() >= 0.3) return
  const n = ++replySeq
  const segments: { type: string; data: string }[] = [
    { type: 'reply', data: info.message_id },
    { type: 'text', data: `回复 ${n}: ` + 'lorem ipsum '.repeat(1 + (n % 8)) },
  ]
  if (n % 5 === 0) segments.push({ type: 'at', data: info.user_info.user_id })
  if (n % 20 === 0) segments.push({ type: 'image', data: replyImageBase64 })
  const group = { platform: 'whatsapp', group_id: info.group_info.group_id, group_name: info.group_info.group_name }
  const frame = {
    message_info: {
      platform: 'whatsapp',
      message_id: `mai-${n}`,
      time: Date.now() / 1000,
      group_info: group,
      user_info: { platform: 'whatsapp', user_id: BOT, user_nickname: 'bot' },
      receiver_info: { group_info: group },
      additional_config: { platform_io_account_id: BOT },
    },
    message_segment: { type: 'seglist', data: segments },
  }
  setTimeout(
    () => {
      if (ws.readyState !== ws.OPEN) return
      ws.send(JSON.stringify(frame))
      counts.maiOut++
    },
    500 + maiRandom() * 1000,
  )
}

// Fake WhatsApp stream. Senders encrypt with real Baileys sender keys; the first message from each sender in a group
// carries the sender key distribution message, as WhatsApp delivers it before the first group message.
const senderRepo = signalRepository(initAuthCreds(), memKeyStore().keys)
const distributed = new Set<string>()
let waSocket: WebSocket | undefined
let codec = streamCodec()
const waServer = new WebSocketServer({ host: '127.0.0.1', port: WA_PORT })
waServer.on('connection', ws => {
  waSocket = ws
  codec = streamCodec()
  ws.on('message', data => {
    counts.waFromAdapter++
    void codec.open(data as Buffer).catch(() => {})
  })
})

const workload = rng(1)
const words = ['你好', '今天', '吃饭', 'meeting', 'link', '哈哈', 'ok', '明天见', 'photo', '谢谢', 'why', '真的吗']
const sentence = () =>
  Array.from({ length: 2 + Math.floor(workload() * 30) }, () => words[Math.floor(workload() * words.length)]).join(' ')

let seq = 0
async function sendInbound(): Promise<void> {
  const groupIndex = Math.floor(workload() * GROUPS.length)
  const group = GROUPS[groupIndex]!
  const sender = member(groupIndex, Math.floor(workload() * activeSendersPerGroup))
  const id = 'BENCH' + (++seq).toString(16).toUpperCase().padStart(12, '0')
  let message: object
  if (workload() < imageShare) {
    const mediaKey = randomBytes(32)
    const plain = fakeJpeg(120_000)
    mediaFiles.set(`/m/${id}`, await encryptMedia(plain, mediaKey))
    message = {
      imageMessage: {
        url: `http://127.0.0.1:${MEDIA_PORT}/m/${id}`,
        mimetype: 'image/jpeg',
        mediaKey,
        fileLength: plain.length,
        ...(workload() < 0.5 ? { caption: sentence() } : {}),
      },
    }
    counts.waImages++
  } else if (workload() < 0.2) {
    message = { extendedTextMessage: { text: '@999 ' + sentence(), contextInfo: { mentionedJid: [BOT_LID] } } }
  } else message = { conversation: sentence() }
  const { ciphertext, senderKeyDistributionMessage } = await senderRepo.encryptGroupMessage({
    group,
    meId: sender.lid,
    data: encodeWAMessage(message as any),
  })
  const children: object[] = []
  if (!distributed.has(group + sender.lid)) {
    distributed.add(group + sender.lid)
    children.push({ tag: 'skdm', attrs: {}, content: senderKeyDistributionMessage })
  }
  children.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext })
  const node = {
    tag: 'message',
    attrs: {
      from: group,
      participant: sender.lid,
      participant_pn: sender.pn,
      addressing_mode: 'lid',
      id,
      t: String(Math.floor(Date.now() / 1000)),
      type: 'text',
      notify: `用户${sender.lid.slice(4, 7)}`,
    },
    content: children,
  }
  if (waSocket?.readyState === waSocket?.OPEN) {
    waSocket!.send(codec.seal(node))
    counts.waIn++
  }
}

// Sampler: memory and CPU of the adapter process, read from /proc (the two containers share a PID namespace).
function findAdapterPid(): number | undefined {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').includes('bench/harness.ts')) return Number(entry)
    } catch {
      /* the process exited while we looked */
    }
  }
  return undefined
}
type Sample = {
  t: number
  phase: string
  rssKb: number
  hwmKb: number
  anonKb: number
  fileKb: number
  threads: number
  cpuTicks: number
}
function readSample(pid: number, t: number, phase: string): Sample | undefined {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(status)?.[1] ?? 0)
    // Fields 14 and 15 of /proc/<pid>/stat are user and system CPU time in clock ticks; the name field may hold spaces.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return {
      t,
      phase,
      rssKb: kb('VmRSS'),
      hwmKb: kb('VmHWM'),
      anonKb: kb('RssAnon'),
      fileKb: kb('RssFile'),
      threads: kb('Threads'),
      cpuTicks: Number(fields[11]) + Number(fields[12]),
    }
  } catch {
    return undefined
  }
}

let pid: number | undefined
const findDeadline = Date.now() + 60_000
while (!(pid = findAdapterPid()) && Date.now() < findDeadline) await sleep(50)
if (!pid) throw new Error('adapter process not found')
const t0 = Date.now()
const bounds = {
  warm: phaseSeconds.warm * scale,
  idle: (phaseSeconds.warm + phaseSeconds.idle) * scale,
  load: (phaseSeconds.warm + phaseSeconds.idle + phaseSeconds.load) * scale,
  cool: (phaseSeconds.warm + phaseSeconds.idle + phaseSeconds.load + phaseSeconds.cool) * scale,
}
const elapsed = () => (Date.now() - t0) / 1000
const phaseAt = (s: number) => (s < bounds.warm ? 'warm' : s < bounds.idle ? 'idle' : s < bounds.load ? 'load' : 'cool')
const samples: Sample[] = []
const sampler = setInterval(() => {
  const s = readSample(pid!, elapsed(), phaseAt(elapsed()))
  if (s) samples.push(s)
}, 1000)

// Load phase: a steady stream plus a 15-message burst every 30 s, like a busy group chat.
while (elapsed() < bounds.idle) await sleep(100)
let nextBurst = elapsed() + 30 * scale
while (elapsed() < bounds.load) {
  const tick = Date.now()
  // oxlint-disable-next-line no-await-in-loop
  await sendInbound()
  if (elapsed() >= nextBurst) {
    nextBurst += 30 * scale
    // oxlint-disable-next-line no-await-in-loop
    for (let i = 0; i < 15; i++) await sendInbound()
  }
  // oxlint-disable-next-line no-await-in-loop
  await sleep(Math.max(0, 1000 / messagesPerSecond - (Date.now() - tick)))
}
while (elapsed() < bounds.cool) await sleep(200)

// Graceful shutdown: SIGTERM, then wait for the process to leave /proc.
const beforeStop = readSample(pid, elapsed(), 'stop')
const termAt = Date.now()
process.kill(pid, 'SIGTERM')
let exitMs: number | null = null
while (Date.now() - termAt < 60_000) {
  try {
    readFileSync(`/proc/${pid}/status`)
  } catch {
    exitMs = Date.now() - termAt
    break
  }
  // oxlint-disable-next-line no-await-in-loop
  await sleep(20)
}
clearInterval(sampler)
writeFileSync(
  `${outDir}/${label}.json`,
  JSON.stringify({ label, scale, phaseSeconds, bounds, counts, exitMs, beforeStop, samples }),
)
console.log(JSON.stringify({ label, counts, exitMs, samples: samples.length }))
process.exit(0)
