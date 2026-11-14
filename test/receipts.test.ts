import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { A, B, C, HUMAN, NOW_S, OTHER, fakeWa, msg, setup } from './helpers.ts'
import { ConfigError, loadConfig } from '../src/config.ts'

const settle = () => new Promise(r => setImmediate(r))
const ids = (wa: { reads: { id?: string | null }[][] }) => wa.reads.map(k => k.map(x => x.id))
const BASE = {
  WA_BOT_JID: '900@s.whatsapp.net',
  WA_GROUPS: A,
  MAIBOT_URL: `ws://127.0.0.1:8000/maim/${'a'.repeat(32)}/ws`,
  MAIBOT_TOKEN: 'secret-token-1',
  WA_AUTH_DIR: '/srv/wa/auth',
  WA_STATE_DIR: '/srv/wa/state',
}

test('a forwarded group message is marked read with its original key', async () => {
  const { wa, mai, emit } = setup()
  const m = msg('r1', A, 'hi', { participant: HUMAN })
  await emit([m])
  assert.equal(mai.frames.length, 1)
  assert.deepEqual(wa.reads, [[m.key]])
  assert.equal(wa.reads[0]![0]!.participant, HUMAN)
})

test('a forwarded private message is marked read', async () => {
  const { wa, emit } = setup({ privateChats: true })
  await emit([msg('r2', HUMAN, 'hi', { participant: '' })])
  assert.deepEqual(ids(wa), [['r2']])
})

test('one upsert gives one readMessages call per chat, with that chat keys', async () => {
  const { wa, emit } = setup()
  await emit([msg('r3', A, 'a'), msg('r4', A, 'b', { participant: OTHER }), msg('r5', B, 'c')])
  assert.deepEqual(ids(wa), [['r3', 'r4'], ['r5']])
})

test('a rejecting chat does not stop the receipt for another chat', async () => {
  const { wa, mai, emit, logs } = setup()
  wa.readMessages = async keys => {
    wa.reads.push(keys)
    if (keys[0]!.remoteJid === A) throw new Error('first chat failed')
  }
  await emit([msg('c1', A, 'a'), msg('c2', B, 'b')])
  await new Promise(r => setImmediate(r))
  assert.equal(mai.frames.length, 2)
  assert.deepEqual(ids(wa), [['c1'], ['c2']])
  const f = logs.filter(l => l.event === 'receipt-failed')
  assert.equal(f.length, 1)
  assert.equal(f[0]!.count, 1)
})

test('receipt-failed is logged once per failure episode', async () => {
  const { wa, emit, logs } = setup()
  const failures = () => logs.filter(l => l.event === 'receipt-failed').length
  wa.readFail = new Error('down')
  await emit([msg('e1', A, 'a')])
  await emit([msg('e2', A, 'b')])
  await settle()
  assert.equal(failures(), 1)
  wa.readFail = undefined
  await emit([msg('e3', A, 'c')])
  await settle()
  assert.equal(failures(), 1)
  wa.readFail = new Error('down again')
  await emit([msg('e4', A, 'd')])
  await settle()
  assert.equal(failures(), 2)
})

test('a socket replaced during the batch gets no receipt on either socket', async () => {
  const { a, wa, mai, emit } = setup()
  const wa2 = fakeWa()
  const send = mai.send
  mai.send = async f => {
    await send(f)
    a.detach()
    a.attach(wa2)
  }
  await emit([msg('t1', A, 'a')])
  assert.equal(mai.frames.length, 1)
  assert.deepEqual(wa.reads, [])
  assert.deepEqual(wa2.reads, [])
})

test('a mixed upsert where MaiBot rejects one frame still marks the others read', async () => {
  const { wa, mai, emit } = setup()
  const send = mai.send
  let n = 0
  mai.send = async f => {
    if (++n === 2) throw new Error('link broke')
    await send(f)
  }
  await emit([msg('q1', A, 'a'), msg('q2', A, 'b'), msg('q3', A, 'c')])
  assert.deepEqual(ids(wa), [['q1', 'q3']])
})

test('an unsupported (media) message is not marked read', async () => {
  const { wa, mai, emit } = setup()
  await emit([msg('u1', A, '', { message: { imageMessage: { caption: 'pic' } } })])
  assert.equal(mai.frames.length, 0)
  assert.deepEqual(wa.reads, [])
})

test('no receipt for a stale message', async () => {
  const { wa, mai, emit } = setup({ now: () => (NOW_S + 1000) * 1000 })
  await emit([msg('s1', A, 'old')])
  assert.equal(mai.frames.length, 0)
  assert.deepEqual(wa.reads, [])
})

test('no receipt for other chats, private chats while off, or own messages; a mixed upsert marks only forwarded ones', async () => {
  const { wa, emit } = setup()
  await emit([
    msg('o1', C, 'not allowlisted'),
    msg('o2', 'status@broadcast', 'status', { participant: HUMAN }),
    msg('o3', HUMAN, 'dm while private chats are off', { participant: '' }),
    msg('o4', A, 'mine', { fromMe: true }),
  ])
  assert.deepEqual(wa.reads, [])
  await emit([msg('o5', C, 'x'), msg('ok1', A, 'fine'), msg('o6', A, 'mine', { fromMe: true })])
  assert.deepEqual(ids(wa), [['ok1']])
})

test('no receipt when MaiBot is down', async () => {
  const { wa, mai, emit } = setup()
  mai.connected = false
  await emit([msg('d1', A, 'hi')])
  assert.deepEqual(wa.reads, [])
})

test('no receipt when MaiBot rejects the frame, and later messages still work', async () => {
  const { wa, mai, emit, logs } = setup()
  const send = mai.send
  mai.send = async () => {
    throw new Error('link broke')
  }
  await emit([msg('f1', A, 'hi')])
  assert.deepEqual(wa.reads, [])
  assert.ok(logs.some(l => l.event === 'error'))
  mai.send = send
  await emit([msg('f2', A, 'again')])
  assert.deepEqual(ids(wa), [['f2']])
})

test('no receipt while the kill switch is on', async () => {
  const kill = join(mkdtempSync(join(tmpdir(), 'wa-rkill-')), 'KILL')
  writeFileSync(kill, '')
  const { wa, mai, emit } = setup({ killFile: kill })
  await emit([msg('k1', A, 'hi')])
  assert.equal(mai.frames.length, 0)
  assert.deepEqual(wa.reads, [])
})

test('a kill switch pulled during the batch stops the receipt', async () => {
  const kill = join(mkdtempSync(join(tmpdir(), 'wa-rkill2-')), 'KILL')
  const { wa, mai, emit } = setup({ killFile: kill })
  const send = mai.send
  mai.send = async f => {
    await send(f)
    writeFileSync(kill, '')
  }
  await emit([msg('k2', A, 'hi')])
  assert.equal(mai.frames.length, 1)
  assert.deepEqual(wa.reads, [])
})

test('a readMessages rejection does not stop forwarding and is logged once without ids', async () => {
  const { wa, mai, emit, logs } = setup()
  wa.readFail = new Error('boom 12345678@s.whatsapp.net')
  await emit([msg('x1', A, 'a'), msg('x2', A, 'b')])
  assert.equal(mai.frames.length, 2)
  await new Promise(r => setImmediate(r))
  const f = logs.filter(l => l.event === 'receipt-failed')
  assert.equal(f.length, 1)
  assert.equal(f[0]!.count, 2)
  const line = JSON.stringify(f[0])
  for (const secret of ['12345678@s.whatsapp.net', '12345678', 'x1', 'x2', A, HUMAN, '111'])
    assert.ok(!line.includes(secret), secret)
  assert.deepEqual(Object.keys(f[0]!).toSorted(), ['count', 'event', 'reason'])
  wa.readFail = undefined
  await emit([msg('x3', A, 'c')])
  assert.equal(mai.frames.length, 3)
  assert.deepEqual(ids(wa).at(-1), ['x3'])
})

test('a readMessages that throws synchronously is also contained', async () => {
  const { wa, mai, emit, logs } = setup()
  ;(wa as { readMessages: unknown }).readMessages = () => {
    throw new Error('sync boom')
  }
  await emit([msg('y1', A, 'a')])
  await new Promise(r => setImmediate(r))
  assert.equal(mai.frames.length, 1)
  assert.equal(logs.filter(l => l.event === 'receipt-failed').length, 1)
})

test('a slow readMessages does not hold up the inbound queue', async () => {
  const { wa, mai, emit } = setup()
  ;(wa as { readMessages: unknown }).readMessages = () => new Promise(() => {})
  await emit([msg('z1', A, 'a')])
  await emit([msg('z2', A, 'b')])
  assert.equal(mai.frames.length, 2)
})

test('readReceipts false never calls readMessages', async () => {
  const { wa, mai, emit } = setup({ readReceipts: false })
  await emit([msg('n1', A, 'a')])
  assert.equal(mai.frames.length, 1)
  assert.deepEqual(wa.reads, [])
})

test('a socket without readMessages is handled', async () => {
  const { wa, mai, emit, logs } = setup()
  delete (wa as { readMessages?: unknown }).readMessages
  await emit([msg('m1', A, 'a')])
  assert.equal(mai.frames.length, 1)
  assert.ok(!logs.some(l => l.event === 'receipt-failed' || l.event === 'error'))
})

test('config: WA_READ_RECEIPTS accepts only empty, 0 or 1, and defaults on', () => {
  for (const [v, want] of [
    [undefined, true],
    ['', true],
    ['1', true],
    ['0', false],
  ] as const) {
    assert.equal(loadConfig({ ...BASE, ...(v === undefined ? {} : { WA_READ_RECEIPTS: v }) }).readReceipts, want)
  }
  for (const bad of ['2', 'yes'])
    assert.throws(
      () => loadConfig({ ...BASE, WA_READ_RECEIPTS: bad }),
      (e: Error) => e instanceof ConfigError && e.message.includes('WA_READ_RECEIPTS') && !e.message.includes(bad),
    )
})
