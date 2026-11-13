import test from 'node:test'
import assert from 'node:assert/strict'
import { A, BOT, HUMAN, HUMAN_LID, K, NOW_S, OTHER, SELF_LID, ext, msg, setup } from './helpers.ts'
import { Store } from '../src/store.ts'
import { ConfigError, loadConfig } from '../src/config.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A private reply as MaiBot sends it: no group_info, the person in receiver_info.user_info. */
const pframe = (id: string, user: string, data: unknown[]) => ({
  message_info: {
    platform: 'whatsapp',
    message_id: id,
    time: NOW_S,
    receiver_info: { user_info: { platform: 'whatsapp', user_id: user } },
  },
  message_segment: { type: 'seglist', data },
})
const BASE = {
  WA_BOT_JID: BOT,
  WA_GROUPS: A,
  MAIBOT_URL: `ws://127.0.0.1:8000/maim/${'a'.repeat(32)}/ws`,
  MAIBOT_TOKEN: 'secret-token-1',
  WA_AUTH_DIR: '/srv/wa/auth',
  WA_STATE_DIR: '/srv/wa/state',
}
const T = [{ type: 'text', data: '你好呀' }]
const rejects = (logs: Record<string, unknown>[]) => logs.filter(l => l.event === 'reject').map(l => l.reason)

test('private chats are off by default: DMs dropped and counted, private replies refused', async () => {
  const { a, mai, wa, emit, out, logs } = setup()
  await emit([msg('d1', HUMAN, 'hi')])
  assert.equal(mai.frames.length, 0)
  assert.equal(a.dropped.private, 1)
  await out(pframe('mai-p', HUMAN, T))
  assert.equal(wa.sends.length, 0)
  assert.deepEqual(rejects(logs), ['private'])
})

test('status, broadcast and newsletter chats are dropped and counted', async () => {
  const { a, mai, emit } = setup({ privateChats: true })
  await emit([
    msg('s1', 'status@broadcast', 'story'),
    msg('s2', '12345@broadcast', 'list'),
    msg('s3', '12345@newsletter', 'channel'),
  ])
  assert.equal(mai.frames.length, 0)
  assert.equal(a.dropped.otherChat, 3)
})

test('a DM reaches MaiBot without group_info, keyed by the canonical sender; the log has no person id', async () => {
  const { mai, emit, logs } = setup({ privateChats: true })
  // Baileys 7 addresses DMs by LID and gives the phone number in remoteJidAlt.
  await emit([msg('d1', HUMAN_LID, '私聊你好', { remoteJidAlt: HUMAN })])
  assert.equal(mai.frames.length, 1)
  const info = mai.frames[0].message_info
  assert.equal(info.group_info, undefined)
  assert.equal(info.message_id, K(HUMAN, HUMAN, 'd1'))
  assert.equal(info.user_info.user_id, HUMAN)
  const line = logs.find(l => l.event === 'inbound')!
  assert.deepEqual(line, { event: 'inbound', chat: 'private', segments: 1 })
  assert.ok(!JSON.stringify(logs).includes('111'), 'no phone digits in logs')
})

test('a private reply goes to the jid the person wrote from, quotes work both ways, mentions are dropped', async () => {
  const { wa, mai, emit, out, logs } = setup({ privateChats: true })
  await emit([msg('d1', HUMAN_LID, '在吗', { remoteJidAlt: HUMAN })])
  await out(
    pframe('mai-p1', HUMAN, [
      { type: 'reply', data: K(HUMAN, HUMAN, 'd1') },
      { type: 'at', data: OTHER },
      { type: 'text', data: '在的' },
    ]),
  )
  assert.equal(wa.sends.length, 1)
  assert.equal(wa.sends[0]!.g, HUMAN_LID)
  assert.deepEqual(wa.sends[0]!.content, { text: '在的' })
  assert.equal(wa.sends[0]!.opts.quoted.key.id, 'd1')
  assert.deepEqual(
    logs.filter(l => l.event === 'sent'),
    [{ event: 'sent', group: 'private', mentions: 0, quoted: true, latency_ms: 0, queue_ms: 0 }],
  )
  // The person quotes the bot's DM. The quote maps to MaiBot's id for it. remoteJid is the LID chat here.
  await emit([
    msg('d2', HUMAN_LID, '', {
      remoteJidAlt: HUMAN,
      message: ext('你说啥', { stanzaId: 'OUT1', participant: SELF_LID, remoteJid: HUMAN_LID }),
    }),
  ])
  assert.deepEqual(mai.frames.at(-1).message_segment.data[0], { type: 'reply', data: 'mai-p1' })
  // MaiBot quotes its own DM by MaiBot id.
  await out(
    pframe('mai-p2', HUMAN, [
      { type: 'reply', data: 'mai-p1' },
      { type: 'text', data: '我说在的' },
    ]),
  )
  assert.equal(wa.sends[1]!.opts.quoted.key.id, 'OUT1')
})

test('a quote from a DM never resolves into a group message, and the reverse', async () => {
  const { wa, mai, emit, out } = setup({ privateChats: true })
  await emit([msg('g1', A, 'group msg'), msg('d1', HUMAN, 'dm')])
  // DM quoting the group message's stanza id.
  await emit([msg('d2', HUMAN, '', { message: ext('x', { stanzaId: 'g1', participant: HUMAN, remoteJid: A }) })])
  assert.equal(mai.frames.at(-1).message_segment.data[0].type, 'text')
  // Private reply quoting a group key goes out unquoted; group reply quoting a DM key too.
  await out(pframe('mai-a', HUMAN, [{ type: 'reply', data: K(A, HUMAN, 'g1') }, ...T]))
  await out({
    message_info: {
      platform: 'whatsapp',
      message_id: 'mai-b',
      time: NOW_S,
      group_info: { platform: 'whatsapp', group_id: A },
    },
    message_segment: { type: 'seglist', data: [{ type: 'reply', data: K(HUMAN, HUMAN, 'd1') }, ...T] },
  })
  assert.equal(wa.sends.length, 2)
  assert.ok(wa.sends.every(s => !s.opts.quoted))
})

test('private replies refused: unknown person, group receiver, missing receiver, before WhatsApp is verified', async () => {
  const { a, wa, emit, out, logs } = setup({ privateChats: true })
  await out(pframe('mai-1', OTHER, T))
  const bad = pframe('mai-2', HUMAN, T) as any
  bad.message_info.receiver_info.group_info = { group_id: A }
  await out(bad)
  const none = pframe('mai-3', HUMAN, T) as any
  delete none.message_info.receiver_info
  await out(none)
  await emit([msg('d1', HUMAN, 'hi')])
  a.whatsappVerified = false
  await out(pframe('mai-4', HUMAN, T))
  assert.equal(wa.sends.length, 0)
  assert.deepEqual(rejects(logs), ['private', 'receiver', 'receiver', 'sends-disabled'])
})

test('the same private reply id is sent once', async () => {
  const { wa, emit, out, logs } = setup({ privateChats: true })
  await emit([msg('d1', HUMAN, 'hi')])
  await out(pframe('mai-1', HUMAN, T))
  await out(pframe('mai-1', HUMAN, T))
  assert.equal(wa.sends.length, 1)
  assert.deepEqual(rejects(logs), ['duplicate'])
})

test('the bot does not answer DMs from itself', async () => {
  const { mai, emit } = setup({ privateChats: true })
  await emit([msg('d1', BOT, 'note to self'), msg('d2', SELF_LID, 'note to self')])
  assert.equal(mai.frames.length, 0)
})

test('store: DM addresses survive a reload; the cap drops the oldest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dm-'))
  const s = new Store(dir, BOT, { selfLid: SELF_LID, now: () => 0 })
  for (let i = 0; i < 5001; i++) s.noteDm(`${i}@s.whatsapp.net`, `${i}@lid`)
  s.noteDm('0@s.whatsapp.net', '0@s.whatsapp.net') // writing again makes it the newest
  s.save()
  const r = new Store(dir, BOT, { selfLid: SELF_LID, now: () => 0 })
  assert.equal(r.dmJid('0@s.whatsapp.net'), '0@s.whatsapp.net')
  assert.equal(r.dmJid('1@s.whatsapp.net'), undefined, 'oldest trimmed')
  assert.equal(r.dmJid('5000@s.whatsapp.net'), '5000@lid')
  assert.equal(r.dmJid('99999@s.whatsapp.net'), undefined)
})

test('config: WA_PRIVATE_CHATS accepts only empty, 0 or 1', () => {
  for (const [v, want] of [
    [undefined, false],
    ['', false],
    ['0', false],
    ['1', true],
  ] as const) {
    assert.equal(loadConfig({ ...BASE, ...(v === undefined ? {} : { WA_PRIVATE_CHATS: v }) }).privateChats, want)
  }
  assert.throws(
    () => loadConfig({ ...BASE, WA_PRIVATE_CHATS: 'yes' }),
    (e: Error) => e instanceof ConfigError && e.message.includes('WA_PRIVATE_CHATS') && !e.message.includes('yes'),
  )
})

test('private replies need only a verified identity, not group membership', async () => {
  const { a, wa, emit, out } = setup({ privateChats: true })
  await emit([msg('d1', HUMAN, 'hi')])
  a.sendsEnabled.clear() // the group checks are still running after connect
  await out(pframe('mai-1', HUMAN, T))
  assert.equal(wa.sends.length, 1)
})

test('private send failures never log the person id, even a short one', async () => {
  const { wa, emit, out, logs } = setup({ privateChats: true })
  await emit([msg('d1', HUMAN_LID, 'hi', { remoteJidAlt: HUMAN })])
  wa.sendMessage = async () => {
    throw new Error('failed sending to 321@lid (111@s.whatsapp.net, 111:3@s.whatsapp.net)')
  }
  await out(pframe('mai-1', HUMAN, T))
  const text = JSON.stringify(logs)
  for (const id of ['321', '111']) assert.ok(!text.includes(id), id)
  assert.deepEqual(
    logs.filter(l => l.event === 'send-uncertain'),
    [{ event: 'send-uncertain', group: 'private', reason: 'failed sending to #@ (#@, #@)' }],
  )
})

test('a frame naming an inherited property is refused before any reservation or rate slot', async () => {
  const { a, store, wa, emit, out, logs } = setup({ privateChats: true, sendMaxPerMinute: 1 })
  await emit([msg('d1', HUMAN, 'hi')])
  for (const [i, id] of ['toString', 'constructor', '__proto__', 'hasOwnProperty'].entries()) {
    await out(pframe(`mai-x${i}`, id, T))
  }
  assert.deepEqual(rejects(logs), ['private', 'private', 'private', 'private'])
  assert.equal(store.outbound('toString|mai-x0'), undefined)
  await out(pframe('mai-ok', HUMAN, T)) // the single rate slot is still free
  assert.equal(wa.sends.length, 1)
  void a
})

test('a DM quote resolves through a learned alias when the new message has no remoteJidAlt', async () => {
  const { mai, emit, out } = setup({ privateChats: true })
  await emit([msg('d1', HUMAN_LID, 'hi', { remoteJidAlt: HUMAN })])
  await out(pframe('mai-p1', HUMAN, T))
  // Later the person writes from the phone number chat and quotes the bot message sent in the LID chat.
  await emit([
    msg('d2', HUMAN, '', { message: ext('回你', { stanzaId: 'OUT1', participant: SELF_LID, remoteJid: HUMAN_LID }) }),
  ])
  assert.deepEqual(mai.frames.at(-1).message_segment.data[0], { type: 'reply', data: 'mai-p1' })
})
