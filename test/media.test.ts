import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { readBoundedMedia, runLive } from '../src/live.ts'
import { MAX_FILE_BYTES, MAX_IMAGE_BYTES, MAX_VOICE_BYTES, detectImageMime, inboundSegments } from '../src/translate.ts'
import { Store } from '../src/store.ts'
import {
  A,
  B,
  BOT,
  GIF_BYTES,
  HUMAN,
  HUMAN_LID,
  JPEG_BYTES,
  K,
  NOW,
  OTHER,
  PNG_BYTES,
  SELF_LID,
  WEBP_BYTES,
  frame,
  msg,
  setup,
  waitFor,
} from './helpers.ts'

test('detectImageMime recognizes JPEG, PNG, GIF and WebP magic bytes and rejects everything else', () => {
  assert.equal(detectImageMime(JPEG_BYTES), 'image/jpeg')
  assert.equal(detectImageMime(PNG_BYTES), 'image/png')
  assert.equal(detectImageMime(GIF_BYTES), 'image/gif')
  assert.equal(detectImageMime(WEBP_BYTES), 'image/webp')
  assert.equal(detectImageMime(Buffer.from('<svg></svg>')), undefined)
  assert.equal(detectImageMime(Buffer.from('plain text')), undefined)
  assert.equal(detectImageMime(Buffer.alloc(0)), undefined)
})

const quoted = (caption: string) => [{ type: 'text', data: `[回复了一条作者未核验的消息: ${caption}] 回应` }]
const meta = (extra: object = {}) => ({ type: 'file', data: { name: 'image', mime_type: 'image/png', ...extra } })
const cap = { type: 'text', data: '图注' }
const img = (id: string, extra: object = {}) =>
  msg(id, A, '', { message: { imageMessage: { mimetype: 'image/png', caption: '图注', ...extra } } })
const dropLog = (logs: Record<string, unknown>[]) => logs.filter(l => l.event === 'drop')

test('unknown quote of a view-once, expiring, video or document message shows its caption like any other', () => {
  const s = new Store(null, BOT)
  const seg = (quotedMessage: object) =>
    inboundSegments(BOT, A, { text: '回应', time: 1, context: { stanzaId: 'u', participant: HUMAN, quotedMessage } }, s)
  assert.deepEqual(seg({ imageMessage: { caption: '普通图注' } }), quoted('普通图注'))
  assert.deepEqual(seg({ imageMessage: { caption: '阅后即焚', viewOnce: true } }), quoted('阅后即焚'))
  assert.deepEqual(seg({ imageMessage: { caption: '限时图', contextInfo: { expiration: 86400 } } }), quoted('限时图'))
  assert.deepEqual(seg({ viewOnceMessageV2: { message: { imageMessage: { caption: '包装' } } } }), quoted('包装'))
  assert.deepEqual(seg({ videoMessage: { caption: '视频' } }), quoted('视频'))
  assert.deepEqual(
    seg({ documentWithCaptionMessage: { message: { documentMessage: { caption: '文件' } } } }),
    quoted('文件'),
  )
})

test('inbound image with caption, quote and mention forwards image + text segments and marks read', async () => {
  const { mai, wa, emit, logs } = setup({
    downloadMedia: async () => PNG_BYTES,
  })
  await emit([msg('q0', A, '原消息')])
  await emit([
    msg('img1', A, '', {
      message: {
        imageMessage: {
          mimetype: 'image/png',
          caption: '看看这个',
          contextInfo: { stanzaId: 'q0', participant: HUMAN, mentionedJid: [SELF_LID] },
        },
      },
    }),
  ])
  assert.equal(mai.frames.length, 2)
  assert.deepEqual(mai.frames[1].message_segment.data, [
    { type: 'reply', data: K(A, HUMAN, 'q0') },
    { type: 'at', data: BOT },
    { type: 'image', data: PNG_BYTES.toString('base64') },
    { type: 'text', data: '看看这个' },
  ])
  assert.equal(wa.reads.length, 2)
  assert.ok(logs.some(l => l.event === 'inbound' && l.media === 'image'))
  assert.ok(!JSON.stringify(logs).includes(PNG_BYTES.toString('base64')), 'base64 never enters logs')
})

test('inbound image without caption and inbound WebP sticker forward cleanly', async () => {
  let next = JPEG_BYTES
  const { mai, emit } = setup({ downloadMedia: async () => next })
  await emit([msg('img-only', A, '', { message: { imageMessage: { mimetype: 'image/jpeg' } } })])
  next = WEBP_BYTES
  await emit([msg('stk-1', A, '', { message: { stickerMessage: { mimetype: 'image/webp' } } })])
  assert.deepEqual(mai.frames[0].message_segment.data, [{ type: 'image', data: JPEG_BYTES.toString('base64') }])
  assert.deepEqual(mai.frames[1].message_segment.data, [{ type: 'emoji', data: WEBP_BYTES.toString('base64') }])
})

test('an image that cannot be attached still reaches MaiBot as file metadata plus caption, and logs why', async t => {
  // Missing downloader
  const noDl = setup()
  await noDl.emit([img('m1')])
  assert.deepEqual(noDl.mai.frames[0].message_segment.data, [meta(), cap])
  assert.equal(noDl.a.dropped.media, 1)
  assert.deepEqual(dropLog(noDl.logs), [{ event: 'drop', reason: 'media-unsupported', group: A, kept: 'metadata' }])
  assert.ok(noDl.logs.some(l => l.event === 'inbound' && l.media === 'file-meta'))

  // Download failure logs category/status without arbitrary exception text (such as signed URLs or captions)
  const failDl = setup({
    downloadMedia: async () => {
      const err: any = new Error('https://mmg.whatsapp.net/secret-signed-token-value')
      err.status = 404
      throw err
    },
  })
  await failDl.emit([img('m2', { fileLength: 70 })])
  assert.deepEqual(failDl.mai.frames[0].message_segment.data, [meta({ size: '70' }), cap])
  assert.equal(failDl.a.dropped.media, 1)
  assert.ok(!JSON.stringify(failDl.logs).includes('secret-signed-token'))
  assert.ok(!JSON.stringify(failDl.logs).includes('图注'), 'captions never enter logs')
  assert.deepEqual(dropLog(failDl.logs), [
    {
      event: 'drop',
      reason: 'media-download-failed',
      group: A,
      kept: 'metadata',
      category: 'download-error',
      status: 404,
    },
  ])

  // Invalid magic bytes disguised as PNG
  const badMagic = setup({ downloadMedia: async () => Buffer.from('<html>not an image</html>') })
  await badMagic.emit([img('m3')])
  assert.deepEqual(badMagic.mai.frames[0].message_segment.data, [meta(), cap])
  assert.equal(badMagic.a.dropped.media, 1)

  // Declared fileLength too large (downloader never even called)
  let called = 0
  const bigDeclared = setup({
    downloadMedia: async () => {
      called++
      return PNG_BYTES
    },
  })
  await bigDeclared.emit([img('m4', { fileLength: MAX_IMAGE_BYTES + 1 })])
  assert.equal(called, 0)
  assert.deepEqual(bigDeclared.mai.frames[0].message_segment.data, [meta({ size: String(MAX_IMAGE_BYTES + 1) }), cap])
  assert.equal(bigDeclared.a.dropped.media, 1)

  // Undeclared exact boundary: MAX_IMAGE_BYTES accepted, MAX_IMAGE_BYTES + 1 falls back to metadata
  const exactBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES - PNG_BYTES.length)])
  const overBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES + 1 - PNG_BYTES.length)])
  let nextBuf = exactBuf
  const boundary = setup({ downloadMedia: async () => nextBuf })
  await boundary.emit([img('m-exact')])
  assert.equal(boundary.mai.frames[0].message_segment.data[0].type, 'image')
  nextBuf = overBuf
  await boundary.emit([img('m-over')])
  assert.deepEqual(boundary.mai.frames[1].message_segment.data, [meta({ size: String(MAX_IMAGE_BYTES + 1) }), cap])
  assert.equal(boundary.a.dropped.media, 1)

  // Kill switch pulled during download
  const dir = mkdtempSync(join(tmpdir(), 'wa-mkill-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kill = join(dir, 'KILL')
  const killed = setup({
    killFile: kill,
    downloadMedia: async () => {
      writeFileSync(kill, '')
      return PNG_BYTES
    },
  })
  await killed.emit([msg('m5', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })])
  assert.equal(killed.mai.frames.length, 0)
  assert.equal(killed.store.seen(K(A, HUMAN, 'm5')), false)
  assert.deepEqual(dropLog(killed.logs), [{ event: 'drop', reason: 'kill-switch', group: A }])
})

const OGG_BYTES = Buffer.from('OggS\x00\x02voice-note', 'binary')
const MP4_BYTES = Buffer.from('\x00\x00\x00\x18ftypmp42video', 'binary')
const PDF_BYTES = Buffer.from('%PDF-1.7 document', 'binary')

test('voice notes, videos, documents and view-once media reach MaiBot as voice and file segments with captions', async () => {
  const calls: { max: number; timeout: number }[] = []
  let next = OGG_BYTES
  const { mai, emit, logs, wa } = setup({
    downloadMedia: async (_m, max, timeout) => {
      calls.push({ max, timeout })
      return next
    },
  })
  const timer = { expiration: 604800 }
  // Voice note in a disappearing chat, sent as view-once.
  await emit([
    msg('v1', A, '', {
      message: {
        viewOnceMessageV2Extension: {
          message: {
            audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, viewOnce: true, contextInfo: timer },
          },
        },
      },
    }),
  ])
  next = MP4_BYTES
  await emit([
    msg('vid1', A, '', {
      message: { videoMessage: { mimetype: 'video/mp4', caption: '看片', fileLength: MP4_BYTES.length } },
    }),
  ])
  next = PDF_BYTES
  await emit([
    msg('doc1', A, '', {
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              mimetype: 'application/pdf',
              fileName: '报告.pdf',
              caption: '请看 @111',
              contextInfo: { mentionedJid: [HUMAN] },
            },
          },
        },
      },
    }),
  ])
  next = JPEG_BYTES
  await emit([
    msg('vo1', A, '', {
      message: {
        viewOnceMessageV2: {
          message: { imageMessage: { mimetype: 'image/jpeg', caption: '只看一次', viewOnce: true } },
        },
      },
    }),
  ])
  assert.deepEqual(
    mai.frames.map(f => f.message_segment.data),
    [
      [{ type: 'voice', data: OGG_BYTES.toString('base64') }],
      [
        {
          type: 'file',
          data: {
            name: 'video',
            size: String(MP4_BYTES.length),
            mime_type: 'video/mp4',
            base64: MP4_BYTES.toString('base64'),
          },
        },
        { type: 'text', data: '看片' },
      ],
      [
        {
          type: 'file',
          data: {
            name: '报告.pdf',
            size: String(PDF_BYTES.length),
            mime_type: 'application/pdf',
            base64: PDF_BYTES.toString('base64'),
          },
        },
        { type: 'text', data: '请看' },
        { type: 'at', data: HUMAN },
      ],
      [
        { type: 'image', data: JPEG_BYTES.toString('base64') },
        { type: 'text', data: '只看一次' },
      ],
    ],
  )
  assert.deepEqual(calls, [
    { max: MAX_VOICE_BYTES, timeout: 60_000 },
    { max: MAX_FILE_BYTES, timeout: 60_000 },
    { max: MAX_FILE_BYTES, timeout: 60_000 },
    { max: MAX_IMAGE_BYTES, timeout: 15_000 },
  ])
  assert.deepEqual(
    logs.filter(l => l.event === 'inbound').map(l => l.media),
    ['voice', 'file', 'file', 'image'],
  )
  assert.equal(logs.filter(l => l.event === 'drop').length, 0)
  assert.equal(wa.reads.length, 4)
  const logText = JSON.stringify(logs)
  for (const secret of ['报告', '看片', OGG_BYTES.toString('base64'), PDF_BYTES.toString('base64')])
    assert.ok(!logText.includes(secret), 'no file names, captions or bytes in logs')
})

test('a file over 2 MiB or a voice note over 16 MiB is never downloaded and reaches MaiBot as metadata plus caption', async () => {
  let called = 0
  const { mai, emit, logs } = setup({
    downloadMedia: async () => {
      called++
      return MP4_BYTES
    },
  })
  const big = MAX_FILE_BYTES + 1
  await emit([
    msg('big', A, '', { message: { videoMessage: { mimetype: 'video/mp4', caption: '大视频', fileLength: big } } }),
    msg('bigvoice', A, '', { message: { audioMessage: { mimetype: 'audio/ogg', fileLength: MAX_VOICE_BYTES + 1 } } }),
  ])
  assert.equal(called, 0)
  assert.deepEqual(
    mai.frames.map(f => f.message_segment.data),
    [
      [
        { type: 'file', data: { name: 'video', size: String(big), mime_type: 'video/mp4' } },
        { type: 'text', data: '大视频' },
      ],
      [{ type: 'file', data: { name: 'voice', size: String(MAX_VOICE_BYTES + 1), mime_type: 'audio/ogg' } }],
    ],
  )
  assert.deepEqual(
    logs.filter(l => l.event === 'drop'),
    [
      { event: 'drop', reason: 'media-too-large', group: A, kept: 'metadata' },
      { event: 'drop', reason: 'media-too-large', group: A, kept: 'metadata' },
    ],
  )
})

test('metadata fallback is logged only when the message reaches MaiBot; a failed MaiBot write logs one drop', async () => {
  const down = setup()
  down.mai.connected = false
  await down.emit([img('d1')])
  assert.deepEqual(dropLog(down.logs), [{ event: 'drop', reason: 'maibot-down', group: A }])
  const broken = setup()
  broken.mai.send = async () => {
    throw new Error('link broke')
  }
  await broken.emit([img('d2')])
  assert.deepEqual(dropLog(broken.logs), [
    { event: 'drop', reason: 'maibot-write-failed', group: A, message: 'link broke' },
  ])
  assert.deepEqual(broken.wa.reads, [])
})

test('a slow download does not age out messages that arrived on time behind it', async () => {
  let clock = NOW
  let release!: () => void
  const gate = new Promise<void>(r => {
    release = r
  })
  const { a, mai, wa, logs } = setup({
    now: () => clock,
    downloadMedia: async () => {
      await gate
      return MP4_BYTES
    },
  })
  wa.ev.emit('messages.upsert', { type: 'notify', messages: [msg('slow', A, '', { message: { videoMessage: {} } })] })
  wa.ev.emit('messages.upsert', { type: 'notify', messages: [msg('fresh', B, '准时')] })
  clock = NOW + 200_000 // past the 120 s age limit while the video downloads
  release()
  await a.idle()
  assert.deepEqual(
    mai.frames.map(f => f.message_info.message_id),
    [K(A, HUMAN, 'slow'), K(B, HUMAN, 'fresh')],
  )
  assert.equal(dropLog(logs).length, 0)
})

test('a private voice note is logged without the person id', async () => {
  const { mai, emit, logs } = setup({ privateChats: true, downloadMedia: async () => OGG_BYTES })
  await emit([msg('pv', HUMAN, '', { message: { audioMessage: { mimetype: 'audio/ogg', ptt: true } } })])
  assert.deepEqual(mai.frames[0].message_segment.data, [{ type: 'voice', data: OGG_BYTES.toString('base64') }])
  assert.ok(!JSON.stringify(logs).includes('111'), 'no private-chat ids in logs')
})

test('outbound image and emoji segments send properly formatted WhatsApp media messages', async () => {
  const { wa, emit, out, logs } = setup()
  await emit([msg('u1', A, '发张图', { participant: HUMAN_LID, participantAlt: HUMAN })])
  // Standalone PNG image with quote
  await out(
    frame('out-img', A, [
      { type: 'reply', data: K(A, HUMAN, 'u1') },
      { type: 'image', data: PNG_BYTES.toString('base64') },
    ]),
  )
  // Image with mention + caption
  await out(
    frame('out-cap', A, [
      { type: 'at', data: HUMAN },
      { type: 'text', data: '给你看' },
      { type: 'image', data: JPEG_BYTES.toString('base64') },
    ]),
  )
  // Standalone WebP emoji -> WhatsApp sticker
  await out(frame('out-stk', A, [{ type: 'emoji', data: WEBP_BYTES.toString('base64') }]))
  // GIF emoji -> its first frame as a PNG image (WhatsApp clients do not show GIF images)
  const gif = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
    .gif()
    .toBuffer()
  await out(frame('out-gif', A, [{ type: 'emoji', data: gif.toString('base64') }]))
  // WebP emoji with caption -> WhatsApp image (stickers cannot carry captions)
  await out(
    frame('out-webp-cap', A, [
      { type: 'emoji', data: WEBP_BYTES.toString('base64') },
      { type: 'text', data: '哈哈' },
    ]),
  )

  assert.equal(wa.sends.length, 5)
  assert.deepEqual(wa.sends[0]!.content, { image: PNG_BYTES, mimetype: 'image/png' })
  assert.equal(wa.sends[0]!.opts.quoted?.key.id, 'u1')
  assert.deepEqual(wa.sends[1]!.content, {
    image: JPEG_BYTES,
    mimetype: 'image/jpeg',
    caption: '@321 给你看',
    mentions: [HUMAN_LID],
  })
  assert.deepEqual(wa.sends[2]!.content, { sticker: WEBP_BYTES })
  const sentGif = wa.sends[3]!.content as { image: Buffer; mimetype: string }
  assert.equal(sentGif.mimetype, 'image/png')
  assert.equal(detectImageMime(sentGif.image), 'image/png')
  assert.deepEqual(wa.sends[4]!.content, { image: WEBP_BYTES, mimetype: 'image/webp', caption: '哈哈' })
  assert.equal(logs.filter(l => l.event === 'sent' && l.media === 'sticker').length, 1)
  assert.equal(logs.filter(l => l.event === 'sent' && l.media === 'image').length, 4)
})

const file = (bytes: Buffer, extra: object) => ({
  type: 'file',
  data: { file_ref: 'ab12', size: String(bytes.length), base64: bytes.toString('base64'), ...extra },
})

test('outbound file segments go out as WhatsApp documents with caption, quote and mentions; logs keep no name or bytes', async () => {
  const { wa, emit, out, logs } = setup()
  await emit([msg('u1', A, '发个文件', { participant: HUMAN_LID, participantAlt: HUMAN })])
  await out(
    frame('out-doc', A, [
      { type: 'reply', data: K(A, HUMAN, 'u1') },
      { type: 'at', data: HUMAN },
      { type: 'text', data: '请看' },
      file(PDF_BYTES, { name: '报告.pdf', mime_type: 'application/pdf' }),
    ]),
  )
  // A GIF sent as a file stays a document: only image and emoji segments are converted.
  await out(frame('out-gif-doc', A, [file(GIF_BYTES, { name: 'a.gif', mime_type: 'image/gif' })]))
  await out(frame('out-nodata', A, [file(PDF_BYTES, { name: '缺数据.pdf', base64: undefined })]))
  await out(
    frame('out-big', A, [
      { type: 'file', data: { name: '大文件.zip', size: String(9 * 1024 * 1024), mime_type: 'application/zip' } },
    ]),
  )
  await out(frame('out-bad', A, [file(PDF_BYTES, { name: '坏.pdf', size: '1' })]))
  await out(frame('out-exe', A, [file(PDF_BYTES, { name: '发票.pdf.exe', mime_type: 'application/pdf' })]))

  assert.equal(wa.sends.length, 2)
  assert.deepEqual(wa.sends[0]!.content, {
    document: PDF_BYTES,
    mimetype: 'application/pdf',
    fileName: '报告.pdf',
    caption: '@321 请看',
    mentions: [HUMAN_LID],
  })
  assert.equal(wa.sends[0]!.opts.quoted?.key.id, 'u1')
  assert.deepEqual(wa.sends[1]!.content, { document: GIF_BYTES, mimetype: 'image/gif', fileName: 'a.gif' })
  assert.equal(logs.filter(l => l.event === 'sent' && l.media === 'document').length, 2)
  assert.deepEqual(
    logs.filter(l => l.event === 'reject').map(l => l.reason),
    ['file-missing-data', 'file-too-large', 'file-invalid', 'file-blocked-type'],
  )
  const logText = JSON.stringify(logs)
  for (const secret of [
    '报告',
    '发票',
    'a.gif',
    '缺数据',
    '大文件',
    '坏',
    PDF_BYTES.toString('base64'),
    GIF_BYTES.toString('base64'),
  ])
    assert.ok(!logText.includes(secret), 'no file names or bytes in logs')
})

const lottie = (id: string, sticker: object) =>
  msg(id, A, '', {
    message: {
      lottieStickerMessage: {
        message: { stickerMessage: { isLottie: true, mimetype: 'application/was', directPath: '/s', ...sticker } },
      },
    },
  })

test('an animated sticker reaches MaiBot as its PNG thumbnail without a download, or is dropped as unsupported', async () => {
  let called = 0
  const { mai, emit, logs } = setup({
    downloadMedia: async () => {
      called++
      return PNG_BYTES
    },
  })
  await emit([lottie('l1', { pngThumbnail: PNG_BYTES })])
  await emit([lottie('l2', {})])
  await emit([lottie('l3', { pngThumbnail: JPEG_BYTES })])
  assert.equal(called, 0, 'the animation itself is never downloaded')
  assert.deepEqual(
    mai.frames.map(f => f.message_segment.data),
    [[{ type: 'emoji', data: PNG_BYTES.toString('base64') }]],
  )
  assert.ok(logs.some(l => l.event === 'inbound' && l.media === 'emoji'))
  assert.deepEqual(dropLog(logs), [
    { event: 'drop', reason: 'unsupported', group: A, type: 'lottieStickerMessage' },
    { event: 'drop', reason: 'unsupported', group: A, type: 'lottieStickerMessage' },
  ])
})

test('quoting a wrapped animated sticker leaves out the quote and mentions the sticker itself carried', async () => {
  const { wa, emit, out } = setup()
  const m = lottie('lq', { pngThumbnail: PNG_BYTES, contextInfo: { stanzaId: 'older', mentionedJid: [OTHER] } })
  await emit([m])
  await out(
    frame('out-q', A, [
      { type: 'reply', data: K(A, HUMAN, 'lq') },
      { type: 'text', data: '好看' },
    ]),
  )
  assert.equal(wa.sends.length, 1)
  const sent = wa.sends[0]!.opts.quoted
  assert.equal(sent?.key.id, 'lq')
  const inner = sent.message.lottieStickerMessage.message.stickerMessage
  assert.equal(inner.contextInfo, undefined)
  assert.ok(inner.pngThumbnail?.length, 'the rest of the sticker stays')
  const cached = m.message!.lottieStickerMessage!.message!.stickerMessage!
  assert.equal(cached.contextInfo?.stanzaId, 'older', 'the cached original keeps its context')
})

test('outbound rejects invalid media, multiple media segments, oversized payloads, and enforces aggregate queue byte cap', async () => {
  const { wa, out, logs } = setup()
  const png64 = PNG_BYTES.toString('base64')
  const exactBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES - PNG_BYTES.length)])
  const overBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES + 1 - PNG_BYTES.length)])
  await out(frame('b1', A, [{ type: 'image', data: 'not!base64!' }]))
  await out(frame('b2', A, [{ type: 'image', data: Buffer.from('<svg/>').toString('base64') }]))
  await out(
    frame('b3', A, [
      { type: 'image', data: png64 },
      { type: 'image', data: png64 },
    ]),
  )
  await out(
    frame('b4', A, [
      { type: 'at', data: OTHER },
      { type: 'image', data: png64 },
    ]),
  )
  await out(frame('b5', A, [{ type: 'image', data: overBuf.toString('base64') }]))
  await out(frame('b6', A, [{ type: 'image', data: GIF_BYTES.toString('base64') }])) // GIF header, no frame to convert
  const huge = await sharp({ create: { width: 4097, height: 4097, channels: 3, background: 'red' } })
    .gif()
    .toBuffer()
  await out(frame('b7', A, [{ type: 'image', data: huge.toString('base64') }])) // small file, over the pixel cap
  assert.equal(wa.sends.length, 0)
  assert.deepEqual(
    logs.filter(l => l.event === 'reject').map(l => l.reason),
    [
      'invalid-media',
      'invalid-media',
      'too-many-media',
      'mention-unverified',
      'invalid-media',
      'invalid-media',
      'invalid-media',
    ],
  )
  // Exact MAX_IMAGE_BYTES succeeds.
  await out(frame('ok-exact', A, [{ type: 'image', data: exactBuf.toString('base64') }]))
  assert.equal(wa.sends.length, 1)

  // Aggregate queued-byte cap (32 MiB) drops frames once pending payload bytes exceed budget.
  let releaseSend!: () => void
  const gate = new Promise<void>(r => {
    releaseSend = r
  })
  const q = setup({ sendTimeoutMs: 60_000 })
  q.wa.sendMessage = async () => {
    await gate
    return undefined
  }
  const bigFrame = JSON.stringify(frame('big1', A, [{ type: 'image', data: exactBuf.toString('base64') }]))
  try {
    // Each 8 MiB image encodes to ~11.2 MiB JSON, so two (~22.4 MiB) fit in the 32 MiB cap and the third (~33.6 MiB) drops.
    assert.equal(q.a.onFrame(bigFrame), true)
    assert.equal(q.a.onFrame(bigFrame.replace('big1', 'big2')), true)
    assert.equal(q.a.onFrame(bigFrame.replace('big1', 'big3')), false, 'third ~11.2 MiB frame exceeds 32 MiB budget')
    assert.equal(q.a.dropped.queue, 1)
  } finally {
    releaseSend()
    await q.a.idle()
  }
})

test('readBoundedMedia enforces byte cap, timeout, and destroys a late-opened stream cleanly without throwing on error event', async () => {
  // Normal stream
  const okBuf = await readBoundedMedia(
    async () => ({
      async *[Symbol.asyncIterator]() {
        yield PNG_BYTES.subarray(0, 10)
        yield PNG_BYTES.subarray(10)
      },
    }),
    1024,
    1000,
  )
  assert.deepEqual(okBuf, PNG_BYTES)

  // Overflow destroys stream quietly
  let destroyed = false
  await assert.rejects(
    () =>
      readBoundedMedia(
        async () => ({
          destroy() {
            destroyed = true
          },
          async *[Symbol.asyncIterator]() {
            yield Buffer.alloc(60)
            yield Buffer.alloc(60)
          },
        }),
        100,
        1000,
      ),
    /size limit/,
  )
  assert.equal(destroyed, true)

  // Timeout before open() resolves: late stream must be destroyed without an error argument and without iteration.
  let resolveOpen!: (s: any) => void
  let lateDestroyed = false
  let lateIterated = false
  let signalAborted = false
  await assert.rejects(
    () =>
      readBoundedMedia(
        signal => {
          signal.addEventListener('abort', () => {
            signalAborted = true
          })
          return new Promise(r => {
            resolveOpen = r
          })
        },
        100,
        25,
      ),
    /timeout/,
  )
  assert.equal(signalAborted, true)
  const lateStream: any = new EventEmitter()
  lateStream.destroy = (err?: Error) => {
    lateDestroyed = true
    assert.equal(err, undefined, 'late stream must be destroyed without an error')
  }
  lateStream[Symbol.asyncIterator] = async function* () {
    lateIterated = true
    yield Buffer.alloc(1)
  }
  resolveOpen(lateStream)
  await new Promise(r => setImmediate(r))
  assert.equal(lateDestroyed, true)
  assert.equal(lateIterated, false)
})

test('runLive downloads inbound images as a stream with an abort signal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-live-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const authDir = join(dir, 'auth')
  const stateDir = join(dir, 'state')
  let sockOpened = false
  let dlSignal: unknown
  const maiFrames: any[] = []
  const ev = new EventEmitter()
  const handle = await runLive(
    {
      botJid: BOT,
      groups: [A],
      allGroups: false,
      maibotUrl: `ws://127.0.0.1:8000/maim/${'a'.repeat(32)}/ws`,
      maibotMode: 'legacy',
      maibotToken: 'secret-token-1',
      authDir,
      stateDir,
      killFile: join(stateDir, 'KILL'),
      privateChats: false,
      readReceipts: false,
      maxAgeSec: 120,
      sendMinIntervalMs: 500,
      sendMaxPerMinute: 6,
      sendTimeoutMs: 5000,
      maxTextLength: 4000,
      proxy: { noProxy: [] },
    },
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: () => {
        sockOpened = true
        return {
          ev,
          user: { id: BOT, lid: SELF_LID },
          groupMetadata: async () => ({ subject: 'G', participants: [{ id: BOT }] }),
          sendMessage: async () => undefined,
          end: () => {},
        }
      },
      downloadMediaMessage: async (_m, type, opts) => {
        assert.equal(type, 'stream')
        dlSignal = (opts.options as { signal?: unknown } | undefined)?.signal
        return {
          async *[Symbol.asyncIterator]() {
            yield PNG_BYTES
          },
        }
      },
      maiClient: () => ({
        connected: true,
        start: () => {},
        stop: async () => {},
        send: async f => {
          maiFrames.push(f)
        },
      }),
      drainMs: 100,
      closeGraceMs: 100,
    },
    () => {},
  )
  try {
    ev.emit('connection.update', { connection: 'open' })
    await waitFor(() => sockOpened, 'socket opened')
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        msg('live-img', A, '', {
          ts: Math.floor(Date.now() / 1000),
          message: { imageMessage: { mimetype: 'image/png' } },
        }),
      ],
    })
    await waitFor(() => maiFrames.length === 1, 'media frame forwarded')
    assert.ok(dlSignal instanceof AbortSignal, 'downloadMediaMessage gets the signal that enforces the timeout')
  } finally {
    await handle.stop()
  }
})
