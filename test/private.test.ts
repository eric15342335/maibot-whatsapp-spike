import test from 'node:test'
import assert from 'node:assert/strict'
import { A, BOT, HUMAN, HUMAN_LID, K, NOW_S, OTHER, PNG_BYTES, SELF_LID, baseEnv, ext, msg, setup } from './helpers.ts'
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
const BASE = baseEnv()
const LIST = '1765000000@broadcast'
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

test('status, channel, unknown chats and own broadcast-list sends are dropped with a reason and no ids', async () => {
  const { a, mai, emit, logs } = setup({ privateChats: true })
  await emit([
    msg('s1', 'status@broadcast', 'story'),
    msg('s3', '12345@newsletter', 'channel'),
    msg('s4', 'weird@server', 'other'),
    msg('s5', LIST, 'to my list', { fromMe: true, participant: BOT }),
    msg('s6', LIST, 'no sender', { participant: 'nobody' }),
    // The owner's LID before the adapter knows it, with the owner's phone number as the alt id.
    msg('s7', LIST, 'own list, lid', { participant: '888@lid', remoteJidAlt: BOT }),
    msg('s8', 'status_1@broadcast', 'status variant'),
  ])
  assert.equal(mai.frames.length, 0)
  assert.equal(a.dropped.otherChat, 4)
  assert.deepEqual(
    logs.filter(l => l.event === 'drop'),
    [
      { event: 'drop', reason: 'status' },
      { event: 'drop', reason: 'channel' },
      { event: 'drop', reason: 'other-chat' },
      { event: 'drop', reason: 'own-broadcast', chat: 'private' },
      { event: 'drop', reason: 'not-a-user', chat: 'private' },
      { event: 'drop', reason: 'own-broadcast', chat: 'private' },
      { event: 'drop', reason: 'status' },
    ],
  )
  assert.ok(!/12345|1765000000|111|321/.test(JSON.stringify(logs)), 'no list or person ids in logs')
})

test('a received broadcast-list text or image reaches MaiBot as a private message from its sender, and the reply goes to the sender', async () => {
  const { a, wa, mai, emit, out, logs, store } = setup({ privateChats: true, downloadMedia: async () => PNG_BYTES })
  // Baileys 7: the list is the chat, the sender is the participant (LID), with the phone number in remoteJidAlt.
  await emit([msg('b1', LIST, '群发你好', { participant: HUMAN_LID, remoteJidAlt: HUMAN })])
  await emit([
    msg('b2', LIST, '', {
      participant: HUMAN_LID,
      remoteJidAlt: HUMAN,
      message: { imageMessage: { mimetype: 'image/png', caption: '群发图片' } },
    }),
  ])
  assert.equal(mai.frames.length, 2)
  for (const f of mai.frames) {
    assert.equal(f.message_info.group_info, undefined)
    assert.equal(f.message_info.user_info.user_id, HUMAN)
  }
  assert.equal(mai.frames[0].message_info.message_id, K(HUMAN, HUMAN, 'b1'))
  assert.deepEqual(mai.frames[0].message_segment.data, [{ type: 'text', data: '群发你好' }])
  assert.deepEqual(mai.frames[1].message_segment.data, [
    { type: 'image', data: PNG_BYTES.toString('base64') },
    { type: 'text', data: '群发图片' },
  ])
  assert.equal(store.pairOf(HUMAN_LID), HUMAN, 'the LID and phone number pair is learned from the participant')
  assert.equal(a.dropped.otherChat, 0)
  assert.deepEqual(wa.reads, [], 'no read receipt is addressed to the list')
  await out(pframe('mai-b1', HUMAN, [{ type: 'reply', data: K(HUMAN, HUMAN, 'b1') }, ...T]))
  assert.equal(wa.sends.length, 1)
  assert.equal(wa.sends[0]!.g, HUMAN_LID, 'the reply goes to the jid the sender wrote from, never the list')
  assert.equal(wa.sends[0]!.opts.quoted.key.id, 'b1')
  assert.ok(!wa.sends.some(s => s.g.endsWith('@broadcast')))
  assert.deepEqual(
    logs.filter(l => l.event === 'inbound'),
    [
      { event: 'inbound', chat: 'private', segments: 1 },
      { event: 'inbound', chat: 'private', segments: 2, media: 'image' },
    ],
  )
  assert.ok(!/12345|1765000000|111|321/.test(JSON.stringify(logs)), 'no list or person ids in logs')
})

test('broadcast-list messages follow WA_PRIVATE_CHATS and are dropped when private chats are off', async () => {
  const { a, mai, emit, logs } = setup()
  await emit([msg('b1', LIST, 'hi', { participant: HUMAN })])
  assert.equal(mai.frames.length, 0)
  assert.equal(a.dropped.private, 1)
  assert.deepEqual(
    logs.filter(l => l.event === 'drop'),
    [{ event: 'drop', reason: 'private-off', chat: 'private' }],
  )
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
