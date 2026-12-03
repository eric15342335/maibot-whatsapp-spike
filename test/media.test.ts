import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { readBoundedMedia, runLive } from '../src/live.ts'
import { MAX_IMAGE_BYTES, detectImageMime, inboundSegments } from '../src/translate.ts'
import { Store } from '../src/store.ts'
import {
  A,
  BOT,
  GIF_BYTES,
  HUMAN,
  HUMAN_LID,
  JPEG_BYTES,
  K,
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

test('unknown quote of a view-once or expiring image never leaks its caption', () => {
  const s = new Store(null, BOT)
  const seg = (quotedMessage: object) =>
    inboundSegments(BOT, A, { text: '回应', time: 1, context: { stanzaId: 'u', participant: HUMAN, quotedMessage } }, s)
  assert.deepEqual(seg({ imageMessage: { caption: '普通图注' } }), [
    { type: 'text', data: '[回复了一条作者未核验的消息: 普通图注] 回应' },
  ])
  assert.deepEqual(seg({ imageMessage: { caption: '阅后即焚', viewOnce: true } }), [{ type: 'text', data: '回应' }])
  assert.deepEqual(seg({ imageMessage: { caption: '限时图', contextInfo: { expiration: 86400 } } }), [
    { type: 'text', data: '回应' },
  ])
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

test('inbound image rejection paths: missing downloader, error category without raw text, bad magic, undeclared/declared oversize, kill switch', async t => {
  // Missing downloader
  const noDl = setup()
  await noDl.emit([msg('m1', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })])
  assert.equal(noDl.mai.frames.length, 0)
  assert.equal(noDl.a.dropped.media, 1)
  assert.equal(noDl.wa.reads.length, 0)

  // Download failure logs category/status without arbitrary exception text (such as signed URLs or captions)
  const failDl = setup({
    downloadMedia: async () => {
      const err: any = new Error('https://mmg.whatsapp.net/secret-signed-token-value')
      err.status = 404
      throw err
    },
  })
  await failDl.emit([msg('m2', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })])
  assert.equal(failDl.mai.frames.length, 0)
  assert.equal(failDl.a.dropped.media, 1)
  assert.ok(!JSON.stringify(failDl.logs).includes('secret-signed-token'))
  assert.ok(
    failDl.logs.some(l => l.reason === 'media-download-failed' && l.category === 'download-error' && l.status === 404),
  )

  // Invalid magic bytes disguised as JPEG
  const badMagic = setup({ downloadMedia: async () => Buffer.from('<html>not an image</html>') })
  await badMagic.emit([msg('m3', A, '', { message: { imageMessage: { mimetype: 'image/jpeg' } } })])
  assert.equal(badMagic.mai.frames.length, 0)
  assert.equal(badMagic.a.dropped.media, 1)

  // Declared fileLength too large (downloader never even called)
  let called = 0
  const bigDeclared = setup({
    downloadMedia: async () => {
      called++
      return PNG_BYTES
    },
  })
  await bigDeclared.emit([
    msg('m4', A, '', { message: { imageMessage: { mimetype: 'image/png', fileLength: MAX_IMAGE_BYTES + 1 } } }),
  ])
  assert.equal(called, 0)
  assert.equal(bigDeclared.a.dropped.media, 1)

  // Undeclared exact boundary: MAX_IMAGE_BYTES accepted, MAX_IMAGE_BYTES + 1 rejected
  const exactBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES - PNG_BYTES.length)])
  const overBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES + 1 - PNG_BYTES.length)])
  let nextBuf = exactBuf
  const boundary = setup({ downloadMedia: async () => nextBuf })
  await boundary.emit([msg('m-exact', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })])
  assert.equal(boundary.mai.frames.length, 1)
  nextBuf = overBuf
  await boundary.emit([msg('m-over', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })])
  assert.equal(boundary.mai.frames.length, 1)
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

test('runLive wires proxy dispatcher into downloadMediaMessage for inbound images', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-live-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const authDir = join(dir, 'auth')
  const stateDir = join(dir, 'state')
  let sockDispatcher: unknown
  let dlDispatcher: unknown
  const maiFrames: any[] = []
  const ev = new EventEmitter()
  const handle = await runLive(
    {
      botJid: BOT,
      groups: [A],
      allGroups: false,
      maibotUrl: `ws://127.0.0.1:8000/maim/${'a'.repeat(32)}/ws`,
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
      proxy: { httpsProxy: 'http://127.0.0.1:18080', httpProxy: 'http://127.0.0.1:18080', noProxy: [] },
    },
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: opts => {
        sockDispatcher = (opts.options as { dispatcher?: unknown } | undefined)?.dispatcher
        return {
          ev,
          user: { id: BOT, lid: SELF_LID },
          groupMetadata: async () => ({ subject: 'G', participants: [{ id: BOT }] }),
          sendMessage: async () => undefined,
          end: () => {},
        }
      },
      downloadMediaMessage: async (_m, _type, opts) => {
        dlDispatcher = (opts.options as { dispatcher?: unknown } | undefined)?.dispatcher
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
    await waitFor(() => sockDispatcher !== undefined, 'socket opened')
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
    assert.ok(sockDispatcher !== undefined)
    assert.equal(dlDispatcher, sockDispatcher, 'downloadMediaMessage must receive the same proxy dispatcher')
  } finally {
    await handle.stop()
  }
})
