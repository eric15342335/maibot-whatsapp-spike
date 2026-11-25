import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  A,
  B,
  BOT,
  C,
  HUMAN,
  HUMAN_LID,
  K,
  NOW_S,
  OTHER,
  SELF_LID,
  ext,
  frame,
  msg,
  setup,
  waitFor,
} from './helpers.ts'
import { Store } from '../src/store.ts'

const echoes = (frames: any[]) => frames.filter(f => f.is_custom_message).map(f => f.content)

test('kill switch pulled during the pacing wait stops the send', async () => {
  const kill = join(mkdtempSync(join(tmpdir(), 'wa-kill-')), 'KILL')
  const { wa, out, logs } = setup({ killFile: kill, sleep: async () => writeFileSync(kill, '') })
  await out(frame('k1', A, [{ type: 'text', data: 'first' }]))
  await out(frame('k2', A, [{ type: 'text', data: 'second' }]))
  assert.deepEqual(
    wa.sends.map(s => s.content.text),
    ['first'],
  )
  assert.ok(logs.some(l => l.event === 'reject' && l.reason === 'kill-switch'))
})

test('reactive quoted reply; bot quote round-trips to the MaiBot id', async () => {
  const { wa, mai, emit, out } = setup()
  await emit([msg('in1', A, '测试回复')])
  await out(
    frame('mai-1', A, [
      { type: 'reply', data: K(A, HUMAN, 'in1') },
      { type: 'text', data: '鲸鱼收到！' },
    ]),
  )
  assert.equal(wa.sends.length, 1)
  assert.equal(wa.sends[0]!.g, A)
  assert.equal(wa.sends[0]!.content.text, '鲸鱼收到！')
  assert.equal(wa.sends[0]!.opts.quoted.key.id, 'in1')
  assert.deepEqual(echoes(mai.frames), [])
  // Human quotes the bot's message (addressed via the bot LID). The quote carries the id MaiBot gave it.
  await emit([msg('in2', A, '', { message: ext('回鱼', { stanzaId: 'OUT1', participant: SELF_LID }) })])
  assert.deepEqual(mai.frames.at(-1).message_segment.data[0], { type: 'reply', data: 'mai-1' })
  // MaiBot can quote the bot's own message back by WhatsApp key too (older, echoed messages).
  await out(
    frame('mai-2', A, [
      { type: 'reply', data: K(A, BOT, 'OUT1') },
      { type: 'text', data: '再说一次' },
    ]),
  )
  assert.equal(wa.sends[1]!.opts.quoted.key.id, 'OUT1')
})

test('proactive unsolicited message to an allowlisted group', async () => {
  const { wa, mai, out } = setup()
  await out(frame('pro-1', B, [{ type: 'text', data: '主动搭话' }], {}, { account_id: BOT }))
  assert.deepEqual(
    wa.sends.map(s => [s.g, s.content.text]),
    [[B, '主动搭话']],
  )
  assert.deepEqual(echoes(mai.frames), [])
})

test('native mentions use verified members and keep the group addressing mode', async () => {
  const { wa, emit, out } = setup()
  await emit([msg('p', A, 'pn member', { participant: OTHER }), msg('l', A, 'lid member', { participant: HUMAN_LID })])
  await out(
    frame('men', A, [
      { type: 'at', data: OTHER },
      { type: 'at', data: { target_user_id: HUMAN_LID } },
      { type: 'text', data: '你们好' },
    ]),
  )
  assert.deepEqual(wa.sends[0]!.content, { text: '@222 @321 你们好', mentions: [OTHER, HUMAN_LID] })
})

test('arbitrary or cross-group mentions rejected without any partial post', async () => {
  const { wa, emit, out } = setup()
  await emit([msg('b', B, 'member of B only', { participant: OTHER })])
  await out(
    frame('m1', A, [
      { type: 'at', data: '123456@s.whatsapp.net' },
      { type: 'text', data: 'x' },
    ]),
  )
  await out(
    frame('m2', A, [
      { type: 'at', data: OTHER },
      { type: 'text', data: 'x' },
    ]),
  )
  await out(
    frame('m3', A, [
      { type: 'at', data: 42 },
      { type: 'text', data: 'x' },
    ]),
  )
  assert.equal(wa.sends.length, 0)
})

test('invalid account/platform/group/receiver/frames and mixed segments rejected', async () => {
  const { wa, mai, out, logs } = setup()
  const t = [{ type: 'text', data: 'x' }]
  await out(frame('a1', A, t, {}, { account_id: 'wrong@s.whatsapp.net' }))
  await out(frame('a2', A, t, { additional_config: { platform_io_account_id: 'wrong' } }))
  await out(frame('a3', A, t, { platform: 'qq' }))
  await out(frame('a4', C, t))
  await out(frame('a5', A, t, { receiver_info: { group_info: { group_id: B } } }))
  await out(frame('', A, t))
  await out(
    frame('a7', A, [
      { type: 'text', data: 'partial' },
      { type: 'voice', data: 'base64' },
    ]),
  )
  await out(frame('a8', A, [{ type: 'text', data: '   ' }]))
  await out(frame('a9', A, [{ type: 'text', data: 'x'.repeat(4001) }]))
  await out(
    frame(
      'a10',
      A,
      Array.from({ length: 33 }, () => ({ type: 'text', data: 'x' })),
    ),
  )
  await out(frame('a11', A, t, { time: NOW_S - 3600 }))
  await out({
    message_info: { platform: 'whatsapp', message_id: 'a12', group_info: { group_id: A } },
    message_segment: { type: 'text', data: 'x'.repeat(70000) },
  })
  await out('not json')
  await out(JSON.stringify({ is_custom_message: true, message_type_name: 'x', content: {} }))
  assert.equal(wa.sends.length, 0)
  assert.equal(mai.frames.length, 0)
  assert.ok(logs.filter(l => l.event === 'reject').length >= 13)
})

test('unavailable or other-group quote degrades to plain text', async () => {
  const { wa, emit, out } = setup()
  await emit([msg('qb', B, 'in B')])
  await out(
    frame('u1', A, [
      { type: 'reply', data: K(A, HUMAN, 'missing') },
      { type: 'text', data: 'safe' },
    ]),
  )
  await out(
    frame('u2', A, [
      { type: 'reply', data: K(B, HUMAN, 'qb') },
      { type: 'text', data: 'no leak' },
    ]),
  )
  assert.deepEqual(
    wa.sends.map(s => [s.g, s.content.text, s.opts.quoted]),
    [
      [A, 'safe', undefined],
      [A, 'no leak', undefined],
    ],
  )
})

test('per-minute cap frees up after 60 s, and each send waits for the pacing sleep to finish', async () => {
  let now = NOW_S * 1000
  const order: string[] = []
  const { wa, out, logs } = setup({
    now: () => now,
    sendMaxPerMinute: 2,
    sleep: async ms => {
      order.push('sleep')
      await new Promise(r => setImmediate(r))
      now += ms
      order.push('woke')
    },
  })
  const send = wa.sendMessage
  wa.sendMessage = (...a) => {
    order.push('send')
    return send(...a)
  }
  const text = (id: string) => frame(id, A, [{ type: 'text', data: id }], { time: Math.floor(now / 1000) })
  await out(text('r1'))
  await out(text('r2'))
  await out(text('r3'))
  assert.deepEqual(order, ['send', 'sleep', 'woke', 'send'], 'second send only after the sleep resolved')
  assert.ok(
    logs.some(l => l.reason === 'rate-cap'),
    'third send in the same minute capped',
  )
  now += 60_001
  await out(text('r4'))
  assert.deepEqual(
    wa.sends.map(s => s.content.text),
    ['r1', 'r2', 'r4'],
  )
})

test('crash while a send is pending: the saved reservation blocks a repost after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-pending-'))
  const first = setup({ dir })
  first.wa.sendMessage = () => new Promise(() => {}) // WhatsApp never answers; the process "dies" here
  first.a.onFrame(JSON.stringify(frame('pend', A, [{ type: 'text', data: 'x' }])))
  await waitFor(() => first.wa.sends.length === 0 && new Store(dir, BOT).outbound(`${A}|pend`), 'reservation on disk')
  assert.equal(new Store(dir, BOT).outbound(`${A}|pend`)?.status, 'reserved')
  const second = setup({ dir })
  await second.out(frame('pend', A, [{ type: 'text', data: 'x' }]))
  assert.equal(second.wa.sends.length, 0, 'not posted again')
})

test('duplicate MaiBot id: one WhatsApp post, later copies rejected', async () => {
  const { wa, mai, out, logs } = setup()
  const f = frame('dup', A, [{ type: 'text', data: 'once' }])
  await out(f)
  await out(f)
  await out(f)
  assert.equal(wa.sends.length, 1)
  assert.equal(echoes(mai.frames).length, 0)
  assert.equal(logs.filter(l => l.reason === 'duplicate').length, 2)
})

test('send failure, ambiguous timeout and unconfirmed result: never re-posted', async () => {
  const { wa, mai, out, a } = setup({ sendTimeoutMs: 30 })
  let attempts = 0
  wa.sendMessage = async () => {
    attempts++
    throw new Error('network')
  }
  const f1 = frame('fail', A, [{ type: 'text', data: 'x' }])
  await out(f1)
  await out(f1)
  wa.sendMessage = () => {
    attempts++
    return new Promise(() => {})
  } // never resolves
  const f2 = frame('hang', A, [{ type: 'text', data: 'x' }])
  await out(f2)
  await out(f2)
  wa.sendMessage = async () => {
    attempts++
    return undefined
  }
  const f3 = frame('noid', A, [{ type: 'text', data: 'x' }])
  await out(f3)
  await out(f3)
  assert.equal(attempts, 3)
  assert.equal(echoes(mai.frames).length, 0)
  assert.equal(a.dropped.queue, 0)
})

test('pacing: minimum interval waits, per-minute cap drops excess', async () => {
  const { wa, out, sleeps, a } = setup({ sendMaxPerMinute: 2, sendMinIntervalMs: 1500 })
  for (const id of ['r1', 'r2', 'r3']) await out(frame(id, A, [{ type: 'text', data: id }]))
  assert.equal(wa.sends.length, 2)
  assert.deepEqual(sleeps, [1500])
  assert.equal(a.dropped.rate, 1)
})

test('kill switch stops both directions; sends-disabled group refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-kill-'))
  const killFile = join(dir, 'KILL')
  const { wa, mai, emit, out, a } = setup({ killFile })
  writeFileSync(killFile, '')
  await emit([msg('k1', A, 'hello')])
  await out(frame('k2', A, [{ type: 'text', data: 'x' }]))
  assert.equal(mai.frames.length + wa.sends.length, 0)
  const s2 = setup()
  s2.a.sendsEnabled.delete(B)
  await s2.out(frame('k3', B, [{ type: 'text', data: 'x' }]))
  assert.equal(s2.wa.sends.length, 0)
  void a
})

test('MaiBot disconnected: inbound dropped (counted), send still recorded', async () => {
  const { mai, emit, out, a, wa, store } = setup()
  mai.connected = false
  await emit([msg('d1', A, 'hello')])
  await out(frame('d2', A, [{ type: 'text', data: 'x' }]))
  assert.equal(mai.frames.length, 0)
  assert.equal(a.dropped.maiDown, 1)
  assert.equal(wa.sends.length, 1)
  assert.equal(store.outbound(`${A}|d2`)?.status, 'sent')
})

test('a fresh adapter sends nothing until live verification enables a group', async () => {
  const { a, wa, out, logs } = setup()
  a.sendsEnabled.clear() // setup() pre-enables A and B; undo that to see the real starting state
  await out(frame('closed', A, [{ type: 'text', data: 'x' }]))
  assert.equal(wa.sends.length, 0)
  assert.ok(logs.some(l => l.reason === 'sends-disabled'))
})

test('getMessage returns a sent body only for the same chat, and nothing once killed', async () => {
  const kill = join(mkdtempSync(join(tmpdir(), 'wa-gm-')), 'KILL')
  const { a, out } = setup({ killFile: kill })
  await out(frame('g1', A, [{ type: 'text', data: 'only for A' }]))
  assert.equal((await a.getMessage({ remoteJid: A, id: 'OUT1' }))?.conversation, 'only for A')
  assert.equal(await a.getMessage({ remoteJid: B, id: 'OUT1' }), undefined, 'same id in another chat')
  assert.equal(await a.getMessage({ id: 'OUT1' }), undefined)
  writeFileSync(kill, '')
  assert.equal(await a.getMessage({ remoteJid: A, id: 'OUT1' }), undefined)
})

test('a frame that ages out during the pacing wait is not sent', async () => {
  let now = NOW_S * 1000
  const { wa, out, logs } = setup({
    now: () => now,
    sendMinIntervalMs: 600_000,
    sleep: async ms => {
      now += ms
    },
  })
  await out(frame('w1', A, [{ type: 'text', data: 'first' }]))
  await out(frame('w2', A, [{ type: 'text', data: 'late' }], { time: NOW_S - 500 }))
  assert.deepEqual(
    wa.sends.map(s => s.content.text),
    ['first'],
  )
  assert.ok(logs.some(l => l.reason === 'stale'))
})

test('the reservation is on disk before sendMessage is called', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-entry-'))
  const { wa, out } = setup({ dir })
  const seen: (string | undefined)[] = []
  const send = wa.sendMessage
  wa.sendMessage = (...args) => {
    seen.push(new Store(dir, BOT).outbound(`${A}|entry`)?.status)
    return send(...args)
  }
  await out(frame('entry', A, [{ type: 'text', data: 'x' }]))
  assert.deepEqual(seen, ['reserved'])
})

test('send errors are logged with long digit runs masked', async () => {
  const { wa, out, logs } = setup()
  wa.sendMessage = async () => {
    throw new Error('rejected for 8613800138000 in 120363000001')
  }
  await out(frame('red', A, [{ type: 'text', data: 'x' }]))
  assert.ok(!JSON.stringify(logs).includes('8613800138000'))
  assert.deepEqual(
    logs.filter(l => l.event === 'send-uncertain').map(l => l.reason),
    ['rejected for # in #'],
  )
})

// Regression, seen live: MaiBot's message_id_echo renames the bot's message only in its database. The planner's
// in-memory history keeps the MaiBot id, so a quote carrying the WhatsApp key pointed at a message the planner
// could not find ("未找到要回复的目标消息"). Quotes of the bot must carry the id MaiBot assigned.
test('bot quotes carry the MaiBot id and no echo is sent, so the planner can resolve them', async () => {
  const { wa, mai, emit, out } = setup()
  await out(frame('mai-7', A, [{ type: 'text', data: '我先说' }]))
  assert.deepEqual(echoes(mai.frames), [], 'no echo: it would desync the planner history from the database')
  await emit([msg('in2', A, '', { message: ext('回鱼', { stanzaId: 'OUT1', participant: SELF_LID }) })])
  assert.deepEqual(mai.frames.at(-1).message_segment.data[0], { type: 'reply', data: 'mai-7' })
  // MaiBot quotes its own message by its own id: it goes out quoted.
  await out(
    frame('mai-8', A, [
      { type: 'reply', data: 'mai-7' },
      { type: 'text', data: '再说一次' },
    ]),
  )
  assert.equal(wa.sends[1]!.opts.quoted?.key.id, 'OUT1')
  // Its own id from another group is not a quote here.
  await out(
    frame('mai-9', B, [
      { type: 'reply', data: 'mai-7' },
      { type: 'text', data: 'x' },
    ]),
  )
  assert.equal(wa.sends[2]!.opts.quoted, undefined)
})
