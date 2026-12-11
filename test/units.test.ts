// Table-driven checks for the pure modules. Each case pins one boundary that a mutation run showed was untested.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WAMessage } from 'baileys'
import { ConfigError, DEFAULT_LIMITS, loadConfig } from '../src/config.ts'
import { Store } from '../src/store.ts'
import {
  inboundFrame,
  inboundSegments,
  downloadTarget,
  inboundType,
  parseOutbound,
  quoteForSend,
  readInbound,
  type OutboundPolicy,
} from '../src/translate.ts'
import { A, B, BOT, HUMAN, HUMAN_LID, JPEG_BYTES, K, NOW, NOW_S, OTHER, PNG_BYTES, baseEnv, frame } from './helpers.ts'

// config

const BASE = baseEnv()
const URL_OK = (host: string, port: number) => `ws://${host}:${port}/maim/${'a'.repeat(32)}/ws`

test('config: valid env loads with defaults and a kill file under the state dir', () => {
  const c = loadConfig({ ...BASE, WA_GROUPS: ` ${A} , ${B} ,` })
  assert.deepEqual(c.groups, [A, B])
  assert.equal(c.killFile, join('/srv/wa/state', 'KILL'))
  assert.equal(c.botLid, undefined)
  assert.equal(c.maxAgeSec, DEFAULT_LIMITS.maxAgeSec)
  assert.equal(loadConfig({ ...BASE, WA_KILL_FILE: '/x/STOP' }).killFile, '/x/STOP')
  assert.equal(loadConfig({ ...BASE, WA_BOT_LID: '999@lid' }).botLid, '999@lid')
  assert.equal(loadConfig({ ...BASE, WA_BOT_LID: '' }).botLid, undefined)
})

test('config: boundary values are accepted', () => {
  for (const env of [
    { MAIBOT_URL: URL_OK('localhost', 1) },
    { MAIBOT_URL: URL_OK('[::1]', 65535) },
    { MAIBOT_TOKEN: '12345678' },
    { WA_MAX_AGE_SEC: '10' },
    { WA_MAX_AGE_SEC: '3600' },
    { WA_SEND_MAX_PER_MIN: '60' },
    { WA_SEND_MIN_INTERVAL_MS: '1000' },
    { WA_GROUPS: '12345-12345@g.us' },
  ]) {
    assert.doesNotThrow(() => loadConfig({ ...BASE, ...env }), JSON.stringify(env))
  }
})

test('config: each bad value is rejected and named without echoing the value', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ WA_BOT_JID: 'x900@s.whatsapp.net' }, /WA_BOT_JID/],
    [{ WA_BOT_JID: '900@s.whatsapp.net.evil' }, /WA_BOT_JID/],
    [{ WA_BOT_LID: 'x1@lid' }, /WA_BOT_LID/],
    [{ WA_BOT_LID: '1@lidx' }, /WA_BOT_LID/],
    [{ WA_GROUPS: '' }, /WA_GROUPS must list/],
    [{ WA_GROUPS: `x${A}` }, /invalid group/],
    [{ WA_GROUPS: `${A}x` }, /invalid group/],
    [{ WA_GROUPS: '120363000001-1@g.us' }, /invalid group/],
    [{ WA_GROUPS: '120363000001-abcde@g.us' }, /invalid group/],
    [{ WA_GROUPS: `${A},${A}` }, /duplicates/],
    [{ MAIBOT_URL: `x${BASE.MAIBOT_URL}` }, /MAIBOT_URL/],
    [{ MAIBOT_URL: `${BASE.MAIBOT_URL}x` }, /MAIBOT_URL/],
    [{ MAIBOT_URL: URL_OK('127.0.0.1', 0) }, /MAIBOT_URL/],
    [{ MAIBOT_URL: URL_OK('127.0.0.1', 65536) }, /MAIBOT_URL/],
    [{ MAIBOT_URL: URL_OK('10.0.0.1', 8000) }, /MAIBOT_URL/],
    [{ MAIBOT_TOKEN: '1234567' }, /MAIBOT_TOKEN/],
    [{ MAIBOT_TOKEN: '       x' }, /MAIBOT_TOKEN/],
    [{ WA_AUTH_DIR: 'rel/auth' }, /WA_AUTH_DIR must be an absolute/],
    [{ WA_STATE_DIR: 'rel/state' }, /WA_STATE_DIR must be an absolute/],
    [{ WA_STATE_DIR: BASE.WA_AUTH_DIR }, /must differ/],
    [{ WA_MAX_AGE_SEC: '9' }, /WA_MAX_AGE_SEC/],
    [{ WA_MAX_AGE_SEC: '3601' }, /WA_MAX_AGE_SEC/],
    [{ WA_MAX_AGE_SEC: '1.5' }, /WA_MAX_AGE_SEC/],
    [{ WA_SEND_MAX_PER_MIN: '61' }, /WA_SEND_MAX_PER_MIN/],
  ]
  for (const [env, re] of cases) {
    assert.throws(
      () => loadConfig({ ...BASE, ...env }),
      (e: unknown) => {
        assert.ok(e instanceof ConfigError)
        assert.match(e.message, re, JSON.stringify(env))
        for (const v of Object.values(env)) if (v.trim().length > 3) assert.ok(!e.message.includes(v), 'value leaked')
        return true
      },
    )
  }
})

// store

const LID2 = '444@lid',
  PN2 = '444@s.whatsapp.net'

test('store: link validates format and refuses conflicting pairs', () => {
  const s = new Store(null, BOT)
  assert.equal(s.link(HUMAN, HUMAN_LID), false, 'arguments swapped')
  assert.equal(s.link(HUMAN_LID, 'x'), false)
  assert.equal(s.link(HUMAN_LID, HUMAN), true)
  assert.equal(s.link(HUMAN_LID, HUMAN), true, 'same pair again is fine')
  assert.equal(s.conflicts, 0)
  assert.equal(s.link(HUMAN_LID, OTHER), false, 'lid already paired to another pn')
  assert.equal(s.link(LID2, HUMAN), false, 'pn already paired to another lid')
  assert.equal(s.conflicts, 2)
})

test('store: canonical id sticks to whichever form was seen first', () => {
  const lidFirst = new Store(null, BOT)
  assert.equal(lidFirst.canonical(HUMAN_LID), HUMAN_LID)
  assert.equal(lidFirst.link(HUMAN_LID, HUMAN), true)
  assert.equal(lidFirst.canonical(HUMAN), HUMAN_LID, 'pn joins the existing lid identity')

  const pnFirst = new Store(null, BOT)
  assert.equal(pnFirst.canonical(HUMAN), HUMAN)
  assert.equal(pnFirst.link(HUMAN_LID, HUMAN), true)
  assert.equal(pnFirst.canonical(HUMAN_LID), HUMAN, 'lid joins the existing pn identity')

  const pairFirst = new Store(null, BOT)
  pairFirst.link(HUMAN_LID, HUMAN)
  assert.equal(pairFirst.canonical(HUMAN_LID), HUMAN, 'fresh pair resolves to the pn')
  assert.equal(pairFirst.canonical(HUMAN), HUMAN)

  const separate = new Store(null, BOT)
  separate.canonical(LID2)
  separate.canonical(PN2)
  assert.equal(separate.link(LID2, PN2), false, 'two ids already used apart are not merged')
  assert.equal(separate.conflicts, 1)
  assert.equal(separate.canonical(LID2), LID2)
  assert.equal(separate.canonical(PN2), PN2)
})

test('store: self lid maps to the account and members keep their raw form', () => {
  const s = new Store(null, BOT, { selfLid: '999@lid' })
  assert.ok(s.isSelf('999@lid'))
  assert.ok(!s.isSelf(HUMAN))
  assert.equal(s.addMember(A, HUMAN_LID), HUMAN_LID)
  assert.equal(s.memberJid(A, HUMAN_LID), HUMAN_LID)
  assert.equal(s.memberJid(B, HUMAN_LID), undefined)
  assert.equal(new Store(null, BOT).isSelf('999@lid'), false)
})

test('store: save prunes by age and by size, oldest first', () => {
  let now = NOW
  const s = new Store(null, BOT, { now: () => now })
  s.markSeen('old')
  s.setOutbound(`${A}|old`, 'sent', 'wa1|x')
  now += 2 * 24 * 3600 * 1000
  s.markSeen('mid')
  s.save()
  assert.ok(s.seen('old'), 'exactly at the seen TTL is kept')
  now += 1
  s.save()
  assert.ok(!s.seen('old'), 'past the seen TTL is dropped')
  assert.ok(s.seen('mid'))
  assert.equal(s.ownActual(A, 'old'), 'wa1|x')
  assert.equal(s.replyTarget(A, 'wa1|x'), 'old', 'quotes of the bot map back to the MaiBot id')
  assert.equal(s.replyTarget(B, 'wa1|x'), undefined, 'not from another group')
  now = NOW + 7 * 24 * 3600 * 1000
  s.save()
  assert.ok(s.outbound(`${A}|old`), 'exactly at the outbound TTL is kept')
  now += 1
  s.save()
  assert.equal(s.outbound(`${A}|old`), undefined)
  assert.equal(s.replyTarget(A, 'wa1|x'), undefined)

  const big = new Store(null, BOT, { now: () => now })
  for (let i = 0; i <= 20000; i++) {
    now = NOW + i
    big.markSeen(`k${i}`)
  }
  big.save()
  assert.ok(!big.seen('k0'), 'oldest entry evicted at the cap')
  assert.ok(big.seen('k1'))
  assert.ok(big.seen('k20000'))
})

test('store: file is 0600, holds no message text, and refuses foreign or bad state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwa-unit-'))
  const s = new Store(dir, BOT)
  s.markSeen(K(A, HUMAN, 'm1'))
  s.save()
  const file = join(dir, 'state.json')
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(new Store(dir, BOT).seen(K(A, HUMAN, 'm1')), 'reload keeps dedupe keys')
  assert.throws(() => new Store(dir, OTHER), /different account/)
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), v: 2 }))
  assert.throws(() => new Store(dir, BOT), /unsupported version/)
  const isDir = mkdtempSync(join(tmpdir(), 'mwa-unit-'))
  mkdirSync(join(isDir, 'state.json'))
  assert.throws(() => new Store(isDir, BOT), /EISDIR/)
})

// translate: inbound

const LIMIT = 50
const wa = (message: unknown, ts: unknown = NOW_S) =>
  ({ key: {}, message, messageTimestamp: ts }) as unknown as WAMessage
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? 'ok' : r.reason)
const MIB = 1024 * 1024

test('readInbound: accepts text and every attachment MaiBot has a segment for; rejects only what it has none for', () => {
  const long = { toNumber: () => NOW_S }
  const cases: [WAMessage, string][] = [
    [wa(null), 'unsupported'],
    [wa('text'), 'unsupported'],
    [wa({}), 'unsupported'],
    [wa({ videoMessage: {} }), 'ok'],
    [wa({ ptvMessage: {} }), 'ok'],
    [wa({ audioMessage: { ptt: true } }), 'ok'],
    [wa({ documentMessage: { fileName: 'a.pdf' } }), 'ok'],
    [wa({ imageMessage: { mimetype: 'image/png' } }), 'ok'],
    [wa({ imageMessage: { mimetype: 'image/svg+xml' } }), 'ok'],
    [wa({ imageMessage: { viewOnce: true } }), 'ok'],
    [wa({ imageMessage: { fileLength: 8 * MIB + 1 } }), 'ok'],
    [wa({ imageMessage: { caption: 'x'.repeat(5000) } }), 'ok'],
    [wa({ imageMessage: { contextInfo: { expiration: 86400 } } }), 'ok'],
    [wa({ stickerMessage: { mimetype: 'image/webp' } }), 'ok'],
    [wa({ stickerMessage: { isLottie: true } }), 'unsupported'],
    [wa({ stickerMessage: { isLottie: true, pngThumbnail: PNG_BYTES } }), 'ok'],
    [wa({ conversation: 'hi', imageMessage: {} }), 'unsupported'],
    [wa({ conversation: 'hi', imageMessage: null }), 'ok'],
    [wa({ conversation: 'hi', messageContextInfo: {}, senderKeyDistributionMessage: {} }), 'ok'],
    [wa({ extendedTextMessage: { text: 'hi', contextInfo: { expiration: 86400 } } }), 'ok'],
    [wa({ ephemeralMessage: { message: { conversation: 'hi' } } }), 'ok'],
    [wa({ viewOnceMessage: { message: { conversation: 'hi' } } }), 'ok'],
    [wa({ viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } }), 'ok'],
    [wa({ viewOnceMessageV2Extension: { message: { audioMessage: { viewOnce: true } } } }), 'ok'],
    [wa({ documentWithCaptionMessage: { message: { documentMessage: { caption: 'c' } } } }), 'ok'],
    [wa({ ephemeralMessage: { message: null } }), 'unsupported'],
    [wa({ editedMessage: { message: { conversation: 'hi' } } }), 'unsupported'],
    [wa({ protocolMessage: { type: 14 } }), 'unsupported'],
    [wa({ reactionMessage: { text: '👍' } }), 'unsupported'],
    [wa({ locationMessage: { degreesLatitude: 1 } }), 'unsupported'],
    [wa({ contactMessage: { vcard: 'x' } }), 'unsupported'],
    [wa({ pollCreationMessageV3: { name: 'p' } }), 'unsupported'],
    [wa({ extendedTextMessage: { text: 'hi' } }), 'ok'],
    [wa({ conversation: '   ' }), 'empty'],
    [wa({ conversation: 'x'.repeat(100_000) }), 'ok'],
    [wa({ conversation: 'hi' }, 0), 'bad-time'],
    [wa({ conversation: 'hi' }, 'soon'), 'bad-time'],
    [wa({ conversation: 'hi' }, NOW_S + 300), 'ok'],
    [wa({ conversation: 'hi' }, NOW_S + 301), 'bad-time'],
    [wa({ conversation: 'hi' }, NOW_S - 120), 'ok'],
    [wa({ conversation: 'hi' }, NOW_S - 121), 'stale'],
    [wa({ videoMessage: {} }, NOW_S - 121), 'stale'],
    [wa({ conversation: 'hi' }, long), 'ok'],
  ]
  for (const [m, want] of cases) assert.equal(reason(readInbound(m, 120, NOW_S)), want, JSON.stringify(m))
  const r = readInbound(wa({ conversation: 'hi' }, long), 120, NOW_S)
  assert.ok(r.ok && r.value.time === NOW_S && r.value.kind === 'text')
})

test('readInbound maps each attachment to its MaiBot segment kind, name, type, size cap and caption', () => {
  const media = (message: unknown) => {
    const r = readInbound(wa(message), 120, NOW_S)
    assert.ok(r.ok && r.value.kind === 'media', JSON.stringify(message))
    return { ...r.value.media, text: r.value.text, len: r.value.fileLength }
  }
  const ctx = { expiration: 604800, stanzaId: 'q1', participant: HUMAN }
  assert.deepEqual(
    media({ imageMessage: { mimetype: 'image/jpeg', caption: '图', fileLength: 10, contextInfo: ctx } }),
    {
      kind: 'image',
      name: 'image',
      mime: 'image/jpeg',
      maxBytes: 8 * MIB,
      tooLarge: false,
      text: '图',
      len: 10,
    },
  )
  assert.deepEqual(media({ imageMessage: { mimetype: 'image/heic' } }), {
    kind: 'file',
    name: 'image',
    mime: 'image/heic',
    maxBytes: 2 * MIB,
    tooLarge: false,
    text: '',
    len: undefined,
  })
  assert.deepEqual(
    media({ stickerMessage: { mimetype: 'application/was', isLottie: true, pngThumbnail: PNG_BYTES, fileLength: 9 } }),
    {
      kind: 'emoji',
      name: 'sticker',
      mime: 'image/png',
      maxBytes: 8 * MIB,
      tooLarge: false,
      base64: PNG_BYTES.toString('base64'),
      text: '',
      len: 9,
    },
  )
  assert.deepEqual(media({ audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, fileLength: 2048 } }), {
    kind: 'voice',
    name: 'voice',
    mime: 'audio/ogg',
    maxBytes: 16 * MIB,
    tooLarge: false,
    text: '',
    len: 2048,
  })
  assert.deepEqual(media({ videoMessage: { caption: '片', fileLength: 2 * MIB + 1 } }), {
    kind: 'file',
    name: 'video',
    mime: 'video/mp4',
    maxBytes: 2 * MIB,
    tooLarge: true,
    text: '片',
    len: 2 * MIB + 1,
  })
  assert.deepEqual(media({ ptvMessage: { mimetype: 'video/mp4' } }).name, 'video')
  assert.deepEqual(
    media({
      documentWithCaptionMessage: {
        message: { documentMessage: { fileName: 'a/b\\c\u0007.pdf', caption: '文', mimetype: 'Application/PDF' } },
      },
    }),
    {
      kind: 'file',
      name: 'abc.pdf',
      mime: 'application/pdf',
      maxBytes: 2 * MIB,
      tooLarge: false,
      text: '文',
      len: undefined,
    },
  )
  assert.equal(media({ documentMessage: { fileName: '  ' } }).name, 'document')
  assert.equal(media({ documentMessage: { fileName: 'x'.repeat(300) } }).name?.length, 255)
  assert.equal(media({ documentMessage: { mimetype: 'not a mime' } }).mime, 'application/octet-stream')
  // A disappearing reply keeps its quote context.
  const r = readInbound(
    wa({ ephemeralMessage: { message: { extendedTextMessage: { text: 'bot test', contextInfo: ctx } } } }),
    120,
    NOW_S,
  )
  assert.ok(r.ok && r.value.text === 'bot test' && r.value.context?.stanzaId === 'q1')
})

test('an animated sticker becomes its PNG thumbnail as an emoji, or is unsupported without a usable one', () => {
  const lottie = (sticker: object) =>
    wa({
      lottieStickerMessage: {
        message: { stickerMessage: { isLottie: true, mimetype: 'application/was', ...sticker } },
      },
    })
  const r = readInbound(lottie({ pngThumbnail: PNG_BYTES }), 120, NOW_S)
  assert.ok(r.ok && r.value.media?.kind === 'emoji' && r.value.media.base64 === PNG_BYTES.toString('base64'))
  // The animated file itself is never forwarded, whatever its declared size.
  const big = readInbound(lottie({ pngThumbnail: PNG_BYTES, fileLength: 9 * MIB }), 120, NOW_S)
  assert.ok(big.ok && big.value.media?.kind === 'emoji' && !big.value.media.tooLarge)
  const tooBig = Buffer.concat([PNG_BYTES, Buffer.alloc(8 * MIB + 1 - PNG_BYTES.length)])
  for (const thumb of [undefined, null, Buffer.alloc(0), JPEG_BYTES, Buffer.from('not a png'), tooBig]) {
    const m = lottie({ pngThumbnail: thumb })
    assert.equal(reason(readInbound(m, 120, NOW_S)), 'unsupported', String(thumb?.length))
    assert.equal(inboundType(m), 'lottieStickerMessage')
  }
  // The isLottie flag alone, or the Lottie mime type alone, marks an animated sticker too.
  assert.equal(reason(readInbound(wa({ stickerMessage: { mimetype: 'application/was' } }), 120, NOW_S)), 'unsupported')
  assert.equal(inboundType(wa({ stickerMessage: { isLottie: true } })), 'lottieStickerMessage')
  assert.equal(inboundType(wa({ stickerMessage: { mimetype: 'image/webp' } })), 'stickerMessage')
})

const wrapped = (sticker: object) => wa({ lottieStickerMessage: { message: { stickerMessage: sticker } } })
/** PNG_BYTES with one big-endian int overwritten. */
const png = (at: number, value: number) => {
  const b = Buffer.from(PNG_BYTES)
  b.writeUInt32BE(value, at)
  return b
}

test('the animated sticker wrapper marks its sticker as Lottie, and a thumbnail needs a sane PNG header', () => {
  const r = readInbound(wrapped({ pngThumbnail: PNG_BYTES }), 120, NOW_S)
  assert.ok(r.ok && r.value.media?.kind === 'emoji' && r.value.media.base64 === PNG_BYTES.toString('base64'))
  const bare = wrapped({ directPath: '/s' })
  assert.equal(reason(readInbound(bare, 120, NOW_S)), 'unsupported')
  assert.equal(inboundType(bare), 'lottieStickerMessage')
  const notIhdr = Buffer.from(PNG_BYTES)
  notIhdr.write('IDAT', 12, 'latin1')
  const edge = png(16, 4096)
  edge.writeUInt32BE(4096, 20)
  assert.ok(readInbound(wrapped({ pngThumbnail: edge }), 120, NOW_S).ok, '4096 by 4096 is allowed')
  for (const thumb of [
    PNG_BYTES.subarray(0, 8),
    PNG_BYTES.subarray(0, 23),
    notIhdr,
    png(16, 0),
    png(20, 0),
    png(16, 4097),
    png(20, 4097),
  ])
    assert.equal(
      reason(readInbound(wrapped({ pngThumbnail: thumb }), 120, NOW_S)),
      'unsupported',
      thumb.toString('hex'),
    )
})

test('file names lose bidirectional controls', () => {
  const d = readInbound(wa({ documentMessage: { fileName: 'invoice\u202Efdp.exe\u2066x\u200F' } }), 120, NOW_S)
  assert.ok(d.ok && d.value.media?.name === 'invoicefdp.exex')
  // Every Unicode format character and the line and paragraph separators go too.
  const hidden = [0x61c, 0x2028, 0x2029, 0xfeff, 0xad, 0x200b, 0x2060, 0xe0001].map(c => String.fromCodePoint(c))
  const e = readInbound(wa({ documentMessage: { fileName: 'a' + hidden.join('b') + '.pdf' } }), 120, NOW_S)
  assert.ok(
    e.ok && e.value.media?.name === 'a' + 'b'.repeat(hidden.length - 1) + '.pdf',
    e.ok ? e.value.media?.name : '',
  )
})

const doc = (url?: string) =>
  ({
    key: { id: 'x' },
    message: {
      documentWithCaptionMessage: {
        message: { documentMessage: { directPath: '/v/t62/x', mediaKey: 'k', ...(url ? { url } : {}) } },
      },
    },
  }) as unknown as WAMessage

test('downloadTarget unwraps the media and keeps its url only on a WhatsApp host', () => {
  const inner = (url?: string) => (downloadTarget(doc(url)).message as any).documentMessage
  assert.equal(inner('https://mmg.whatsapp.net/v/t62/x?a=1').url, 'https://mmg.whatsapp.net/v/t62/x?a=1')
  assert.equal(inner('https://media-hkg4-1.cdn.whatsapp.net/v/x').url, 'https://media-hkg4-1.cdn.whatsapp.net/v/x')
  for (const bad of [
    'https://169.254.169.254/latest',
    'http://mmg.whatsapp.net/x',
    'https://whatsapp.net.evil.example/x',
    'https://evilwhatsapp.net/x',
    'not a url',
  ])
    assert.equal(inner(bad).url, undefined, bad)
  assert.equal(inner().directPath, '/v/t62/x')
  assert.equal(inner().mediaKey, 'k')
  assert.equal(downloadTarget(doc()).key.id, 'x')
  const sticker = {
    key: {},
    message: { lottieStickerMessage: { message: { stickerMessage: { directPath: '/s' } } } },
  } as unknown as WAMessage
  assert.equal((downloadTarget(sticker).message as any).stickerMessage.directPath, '/s')
})

test('inboundType names the WhatsApp message type for drop logs without reading its content', () => {
  assert.equal(inboundType(wa({ locationMessage: { degreesLatitude: 1 }, messageContextInfo: {} })), 'locationMessage')
  assert.equal(inboundType(wa({ ephemeralMessage: { message: { reactionMessage: {} } } })), 'reactionMessage')
  assert.equal(inboundType(wa({ editedMessage: { message: { conversation: 'secret' } } })), 'editedMessage')
  assert.equal(inboundType(wa({ conversation: 'x', imageMessage: {} })), 'mixed')
  assert.equal(inboundType(wa(null)), 'none')
  assert.equal(inboundType(wa({ 'weird key!': {} })), 'none')
})

test('inboundSegments: replies only to known same-group messages; mentions are deduped and checked', () => {
  const s = new Store(null, BOT)
  s.markSeen(K(A, HUMAN, 'q1'))
  const seg = (context: object) => inboundSegments(BOT, A, { text: 't', time: NOW_S, context }, s)
  const replyTo = { stanzaId: 'q1', participant: HUMAN }
  assert.deepEqual(seg(replyTo)[0], { type: 'reply', data: K(A, HUMAN, 'q1') })
  assert.deepEqual(seg({ ...replyTo, remoteJid: A })[0]?.type, 'reply')
  assert.equal(seg({ ...replyTo, remoteJid: B })[0]?.type, 'text', 'quote from another chat')
  assert.equal(seg({ ...replyTo, stanzaId: 'q2' })[0]?.type, 'text', 'unknown quote')
  assert.equal(seg({ ...replyTo, participant: 'nobody' })[0]?.type, 'text')
  assert.equal(seg({ ...replyTo, stanzaId: 'bad id!' })[0]?.type, 'text')
  assert.deepEqual(seg({ mentionedJid: [HUMAN, HUMAN, 'junk', OTHER] }), [
    { type: 'at', data: HUMAN },
    { type: 'at', data: OTHER },
    { type: 'text', data: 't' },
  ])
  assert.deepEqual(seg({ mentionedJid: 'not-array' }), [{ type: 'text', data: 't' }])
  // WhatsApp's raw "@<number>" token becomes the at segment in its place; other numbers and emails stay text.
  const raw = (text: string, context: object = { mentionedJid: [HUMAN, OTHER] }) =>
    inboundSegments(BOT, A, { text, time: NOW_S, context }, s)
  assert.deepEqual(raw('@111 owes @222 $5, not @1110 or a@111.example'), [
    { type: 'at', data: HUMAN },
    { type: 'text', data: 'owes' },
    { type: 'at', data: OTHER },
    { type: 'text', data: '$5, not @1110 or a@111.example' },
  ])
  assert.deepEqual(
    raw('@111'),
    [
      { type: 'at', data: OTHER },
      { type: 'at', data: HUMAN },
    ],
    'untyped mention goes first',
  )
  assert.deepEqual(
    raw('看 @111', { ...replyTo, stanzaId: 'q2', quotedMessage: { conversation: '@111 旧' }, mentionedJid: [HUMAN] }),
    [
      { type: 'text', data: '[回复了一条作者未核验的消息: @111 旧] 看' },
      { type: 'at', data: HUMAN },
    ],
  )
})

const q = (stanzaId: string, quotedMessage: object) => ({ stanzaId, participant: HUMAN, quotedMessage })
test('inboundSegments: an unknown quote keeps its text in MaiBot style, a known one keeps the reply segment', () => {
  const s = new Store(null, BOT)
  s.markSeen(K(A, HUMAN, 'q1'))
  const seg = (context: object) => inboundSegments(BOT, A, { text: 't', time: NOW_S, context }, s)
  const label = '回复了一条作者未核验的消息'
  assert.deepEqual(seg(q('q2', { conversation: '原文' })), [{ type: 'text', data: `[${label}: 原文] t` }])
  assert.deepEqual(seg(q('q2', { extendedTextMessage: { text: '长文本' } })), [
    { type: 'text', data: `[${label}: 长文本] t` },
  ])
  const cut = seg(q('q2', { conversation: 'x'.repeat(250) }))[0]?.data
  assert.equal(cut, `[${label}: ${'x'.repeat(200)}…] t`)
  const emoji = seg(q('q2', { conversation: '😀'.repeat(201) }))[0]?.data
  assert.equal(emoji, `[${label}: ${'😀'.repeat(200)}…] t`, 'cut on a code point boundary')
  assert.deepEqual(seg(q('q1', { conversation: '原文' })), [
    { type: 'reply', data: K(A, HUMAN, 'q1') },
    { type: 'text', data: 't' },
  ])
  const noWho = { stanzaId: 'q2', quotedMessage: { conversation: '无人' } }
  assert.deepEqual(seg(noWho), [{ type: 'text', data: `[${label}: 无人] t` }])
  assert.deepEqual(seg({ ...noWho, participant: 'nobody' }), [{ type: 'text', data: `[${label}: 无人] t` }])
  assert.deepEqual(seg(q('q2', { imageMessage: {} })), [{ type: 'text', data: 't' }])
  assert.deepEqual(seg(q('q2', { conversation: '   ' })), [{ type: 'text', data: 't' }])
  assert.deepEqual(seg({ ...q('q2', { conversation: '别群' }), remoteJid: B }), [{ type: 'text', data: 't' }])
})

const nickOf = (nickname: unknown) =>
  inboundFrame({ account: BOT, id: 'i', time: 1, group: { id: A, name: 'g' }, sender: HUMAN, nickname, segments: [] })
    .message_info.user_info.user_nickname

test('inboundFrame: nickname is trimmed, capped at 64 chars, and has a default', () => {
  assert.equal(nickOf('  阿岚  '), '阿岚')
  assert.equal(nickOf('n'.repeat(80)), 'n'.repeat(64))
  assert.equal(nickOf('   '), 'WhatsApp用户')
  assert.equal(nickOf(42), 'WhatsApp用户')
})

// translate: outbound

const policy: OutboundPolicy = {
  account: BOT,
  groups: new Set([A]),
  maxTextLength: LIMIT,
  maxAgeSec: 120,
  nowSec: NOW_S,
  memberJid: (g, c) => (g === A && c === HUMAN ? HUMAN_LID : undefined),
  ownActual: (g, m) => (g === A && m === 'mine' ? K(A, BOT, 'M1') : undefined),
}
const out = (data: unknown[], extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
  JSON.stringify(frame('mai-1', A, data, extra, top))
const T = { type: 'text', data: 'hi' }

test('parseOutbound: rejects each unsafe frame with its own reason', () => {
  const custom = JSON.stringify({ is_custom_message: true, message_info: frame('m', A, [T]).message_info })
  const cases: [unknown, string][] = [
    [42, 'frame'],
    [null, 'frame'],
    [out([{ type: 'text', data: 'x'.repeat(65537) }]), 'frame'],
    ['{nope', 'json'],
    [custom, 'custom'],
    [out([T], { platform: 'qq' }), 'platform'],
    [out([T], { group_info: { group_id: B } }), 'group'],
    [out([T], { group_info: { group_id: 7 } }), 'group'],
    [out([T], { message_id: 'bad id' }), 'message-id'],
    [out([T], { message_id: 7 }), 'message-id'],
    [out([T], {}, { account_id: OTHER }), 'account'],
    [out([T], { additional_config: { platform_io_account_id: OTHER } }), 'account'],
    [out([T], { receiver_info: { group_info: { group_id: B } } }), 'receiver'],
    [out([T], { time: NOW_S - 601 }), 'stale'],
    [out([T], { time: 0 }), 'time'],
    [out([T], { time: null }), 'time'],
    [out([T], { time: NOW_S + 301 }), 'time'],
    [out([T], { receiver_info: {} }), 'receiver'],
    [out([T], { receiver_info: { user_info: { user_id: HUMAN } } }), 'receiver'],
    [out([]), 'segments'],
    [out(Array.from({ length: 33 }, () => T)), 'segments'],
    [
      JSON.stringify({ message_info: frame('m', A, []).message_info, message_segment: { type: 'seglist', data: 'x' } }),
      'segments',
    ],
    [out([T, { type: 'at', data: 5 }]), 'mention'],
    [out([T, { type: 'at', data: OTHER }]), 'mention-unverified'],
    [out([T, { type: 'image', data: 'x' }]), 'invalid-media'],
    [out([T, { type: 'voice', data: 'AAAA' }]), 'unsupported-segment'],
    [out([T, null]), 'unsupported-segment'],
    [out([{ type: 'text', data: '  ' }]), 'text'],
    [out([{ type: 'text', data: 'x'.repeat(LIMIT + 1) }]), 'text'],
  ]
  for (const [raw, want] of cases) assert.equal(reason(parseOutbound(raw, policy)), want, String(raw).slice(0, 120))
})

const fileSeg = (extra: object) => ({
  type: 'file',
  data: { file_ref: 'ab12', name: 'a.pdf', mime_type: 'application/pdf', ...extra },
})

test('parseOutbound: a file segment without valid bytes rejects the frame with a reason that says why', () => {
  const file = (data: unknown) => out([T, { type: 'file', data }])
  const f = (extra: object) => out([T, fileSeg(extra)])
  const over = Buffer.alloc(8 * MIB + 1).toString('base64')
  const cases: [unknown, string][] = [
    [f({ size: '3' }), 'file-missing-data'],
    [f({ size: '3', base64: '' }), 'file-missing-data'],
    [f({ size: '3', base64: null }), 'file-missing-data'],
    [f({ size: String(8 * MIB + 1) }), 'file-too-large'],
    [f({ base64: over }), 'file-too-large'],
    [f({ base64: over + 'AAAA' }), 'file-too-large'],
    [f({ base64: 'not!base64' }), 'file-invalid'],
    [f({ base64: 'AAA' }), 'file-invalid'],
    [f({ base64: 'A===' }), 'file-invalid'],
    [f({ base64: 'AA AA' }), 'file-invalid'],
    [f({ base64: 7 }), 'file-invalid'],
    [f({ base64: 'AAAA', size: '4' }), 'file-invalid'],
    [f({ base64: 'AAAA', size: '-3' }), 'file-invalid'],
    [f({ base64: 'AAAA', size: '3.0' }), 'file-invalid'],
    [f({ base64: 'AAAA', size: 4 }), 'file-invalid'],
    [file('AAAA'), 'file-invalid'],
    [file(null), 'file-invalid'],
    [out([fileSeg({ base64: 'AAAA' }), fileSeg({ base64: 'AAAA' })]), 'too-many-media'],
    [out([{ type: 'image', data: PNG_BYTES.toString('base64') }, fileSeg({ base64: 'AAAA' })]), 'too-many-media'],
    [out([fileSeg({ base64: 'AAAA' }), { type: 'emoji', data: PNG_BYTES.toString('base64') }]), 'too-many-media'],
  ]
  for (const [raw, want] of cases) assert.equal(reason(parseOutbound(raw, policy)), want, String(raw).slice(0, 160))
})

test('parseOutbound: a file becomes a document with a safe name and type, and the text becomes its caption', () => {
  const pdf = Buffer.from('%PDF-1.7 document', 'binary')
  const pdfSeg = (extra: object) => ({
    type: 'file',
    data: { file_ref: 'ab12', base64: pdf.toString('base64'), ...extra },
  })
  assert.deepEqual(
    accepted(
      out([
        { type: 'reply', data: `wa1|${BOT}|${A}|${HUMAN}|q1` },
        { type: 'at', data: HUMAN },
        { type: 'text', data: '请看' },
        pdfSeg({ name: '报\u202E告/x\\.pdf\u0007', size: String(pdf.length), mime_type: 'Application/PDF; q=1' }),
      ]),
    ),
    {
      group: A,
      to: A,
      private: false,
      mid: 'mai-1',
      time: NOW_S,
      text: '@321 请看',
      mentions: [HUMAN_LID],
      quoteKey: `wa1|${BOT}|${A}|${HUMAN}|q1`,
      media: { kind: 'document', data: pdf, mimetype: 'application/pdf', fileName: '报告x.pdf' },
    },
  )
  const alone = accepted(out([pdfSeg({ name: ' /\\ ', mime_type: 'not a mime' }), { type: 'text', data: '  ' }]))
  assert.equal(alone.text, '', 'a blank caption is left out')
  assert.deepEqual(alone.media, {
    kind: 'document',
    data: pdf,
    mimetype: 'application/octet-stream',
    fileName: 'file',
  })
  assert.equal((accepted(out([pdfSeg({ name: 'n'.repeat(300) })])).media as { fileName: string }).fileName.length, 255)
  const exact = Buffer.alloc(8 * MIB, 1)
  const max = accepted(out([pdfSeg({ base64: exact.toString('base64'), size: String(exact.length), name: 'a.bin' })]))
  assert.equal(max.media?.data.length, 8 * MIB)
})

const named = (name: string) => out([fileSeg({ base64: 'AAAA', size: '3', name })])
test('parseOutbound: a file whose last extension runs, installs or renders active content is refused', () => {
  const rlo = String.fromCodePoint(0x202e)
  for (const name of [
    'invoice.pdf.exe',
    'SETUP.EXE',
    'a.Apk',
    'run.ps1',
    'page.html',
    'x.svg',
    'disk.iso',
    'a.exe.',
    'a.exe . ',
    `invoice${rlo}fdp.exe`,
    'a.application',
    'a.msc',
  ])
    assert.equal(reason(parseOutbound(named(name), policy)), 'file-blocked-type', name)
  for (const name of ['report.pdf', 'exe', 'notes.txt', 'a.exe.pdf', 'archive.zip', 'photo.png', 'a.shx'])
    assert.equal(reason(parseOutbound(named(name), policy)), 'ok', name)
})

test('quoteForSend drops the nested sticker context of a wrapped animated sticker from a copy only', () => {
  const sticker = { isLottie: true, pngThumbnail: PNG_BYTES, contextInfo: { stanzaId: 'q0', mentionedJid: [HUMAN] } }
  const m = wa({ ephemeralMessage: { message: { lottieStickerMessage: { message: { stickerMessage: sticker } } } } })
  const before = JSON.stringify(m)
  const copy = quoteForSend(m)
  const inner = copy.message?.ephemeralMessage?.message?.lottieStickerMessage?.message?.stickerMessage
  assert.ok(inner && inner.contextInfo == null && inner.isLottie === true && inner.pngThumbnail === PNG_BYTES)
  assert.equal(JSON.stringify(m), before, 'the cached message is unchanged')
  assert.equal(copy.key, m.key)
  const plain = wa({ extendedTextMessage: { text: 'hi', contextInfo: { stanzaId: 'q0' } } })
  assert.equal(quoteForSend(plain), plain, 'other messages pass through as they are')
})

const accepted = (raw: unknown) => {
  const r = parseOutbound(raw, policy)
  assert.ok(r.ok, r.ok ? '' : r.reason)
  return r.value
}

test('parseOutbound: accepted shapes', () => {
  assert.deepEqual(accepted(out([T], {}, { account_id: BOT })), {
    group: A,
    to: A,
    private: false,
    mid: 'mai-1',
    time: NOW_S,
    text: 'hi',
    mentions: [],
  })
  assert.equal(accepted(Buffer.from(out([T]))).text, 'hi')
  assert.equal(accepted(out([T], { receiver_info: { group_info: { group_id: A } } })).text, 'hi')
  assert.equal(accepted(out([T], { time: NOW_S - 600 })).text, 'hi', 'stale cutoff is max(maxAgeSec, 600)')
  const single = JSON.stringify({ message_info: frame('mai-1', A, []).message_info, message_segment: T })
  assert.equal(accepted(single).text, 'hi')
  const plan = accepted(
    out([
      { type: 'reply', data: `wa1|${BOT}|${A}|${HUMAN}|q1` },
      { type: 'at', data: { target_user_id: HUMAN } },
      { type: 'text', data: 'ok' },
    ]),
  )
  assert.deepEqual(plan, {
    group: A,
    to: A,
    private: false,
    mid: 'mai-1',
    time: NOW_S,
    text: '@321 ok',
    mentions: [HUMAN_LID],
    quoteKey: `wa1|${BOT}|${A}|${HUMAN}|q1`,
  })
  const foreign = accepted(out([{ type: 'reply', data: `wa1|${BOT}|${B}|${HUMAN}|q1` }, T]))
  assert.equal(foreign.quoteKey, undefined, 'a quote key from another group is dropped')
  assert.equal(accepted(out([{ type: 'text', data: 'x'.repeat(LIMIT) }])).text.length, LIMIT)
})

test('parseOutbound: the bot quoting its own message by MaiBot id', () => {
  assert.equal(accepted(out([{ type: 'reply', data: 'mine' }, T])).quoteKey, K(A, BOT, 'M1'))
  assert.equal(accepted(out([{ type: 'reply', data: 'unknown' }, T])).quoteKey, undefined)
})
