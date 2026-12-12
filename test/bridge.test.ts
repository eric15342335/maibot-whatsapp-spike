// Plugin mode: the bridge client, send results and inbound verdicts (docs/bridge-protocol.md).
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import type net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Adapter } from '../src/adapter.ts'
import { BridgeClient, Ticket } from '../src/bridge.ts'
import { loadConfig } from '../src/config.ts'
import { runLive } from '../src/live.ts'
import { A, BOT, C, HUMAN, K, NOW, baseEnv, frame, msg, setup, waitFor } from './helpers.ts'

const TOKEN = 'synthetic-bridge-token'
const T = (s: string) => [{ type: 'text', data: s }]
const f = (id: string, group = A) => JSON.stringify(frame(id, group, T(id)))
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))
/** The correlation id the plugin gives one send attempt: the MaiBot message id, `#` and 8 hex characters. */
const cid = (id: string) => `${id}#0a1b2c3d`

// config

const PLUGIN_ENV = { MAIBOT_URL: 'ws://127.0.0.1:8095/wa-bridge', WA_BRIDGE_TOKEN: TOKEN }

test('MAIBOT_URL picks legacy or plugin mode; plugin mode accepts 127.0.0.1 only', () => {
  assert.equal(loadConfig(baseEnv()).maibotMode, 'legacy')
  const cfg = loadConfig(baseEnv(PLUGIN_ENV))
  assert.equal(cfg.maibotMode, 'plugin')
  assert.equal(cfg.maibotUrl, 'ws://127.0.0.1:8095/wa-bridge')
  for (const bad of [
    'ws://localhost:8095/wa-bridge',
    'ws://[::1]:8095/wa-bridge',
    'ws://127.0.0.1:8095/wa-bridge/',
    'ws://127.0.0.1:8095/wa-bridge?x=1',
    'ws://127.0.0.1:8095/wa-bridge#x',
    'ws://127.0.0.1:8095/WA-BRIDGE',
    'ws://127.0.0.1:8095/maim/wa-bridge',
    'ws://127.0.0.1/wa-bridge',
    'ws://127.0.0.1:0/wa-bridge',
    'ws://127.0.0.1:65536/wa-bridge',
    'ws://127.0.0.2:8095/wa-bridge',
    'ws://10.0.0.1:8095/wa-bridge',
    'ws://user@127.0.0.1:8095/wa-bridge',
    'wss://127.0.0.1:8095/wa-bridge',
    'http://127.0.0.1:8095/wa-bridge',
  ])
    assert.throws(() => loadConfig(baseEnv({ ...PLUGIN_ENV, MAIBOT_URL: bad })), /MAIBOT_URL/, bad)
})

/** The config error message for this environment, or an empty string. */
function err(env: Record<string, string>): string {
  try {
    loadConfig(baseEnv(env))
  } catch (e) {
    return (e as Error).message
  }
  return ''
}

test('plugin mode reads its token from WA_BRIDGE_TOKEN, legacy mode from MAIBOT_TOKEN', () => {
  assert.equal(loadConfig(baseEnv(PLUGIN_ENV)).maibotToken, TOKEN)
  // baseEnv sets MAIBOT_TOKEN, which plugin mode ignores.
  const missing = err({ MAIBOT_URL: PLUGIN_ENV.MAIBOT_URL })
  assert.match(missing, /WA_BRIDGE_TOKEN must be set/)
  assert.doesNotMatch(missing, /MAIBOT_TOKEN/)
  const short = err({ ...PLUGIN_ENV, WA_BRIDGE_TOKEN: 'short' })
  assert.match(short, /WA_BRIDGE_TOKEN/)
  assert.ok(!short.includes('short'), 'the value is never echoed')
  const legacy = err({ MAIBOT_TOKEN: '', WA_BRIDGE_TOKEN: TOKEN })
  assert.match(legacy, /MAIBOT_TOKEN must be set/)
  assert.doesNotMatch(legacy, /WA_BRIDGE_TOKEN/)
})

// adapter-level tests use the real ticket, with the bridge replaced by two closures

function ticket(o: { deadline?: number; live?: () => boolean } = {}) {
  const reports: [string, string | undefined][] = []
  const t = new Ticket(
    cid('m'),
    o.deadline ?? Number.POSITIVE_INFINITY,
    'inst-1',
    () => (!o.live || o.live() ? 'inst-1' : undefined),
    (_t, r) => reports.push([r.result, r.reason ?? r.stanza]),
  )
  return Object.assign(t, { reports })
}

async function send(s: ReturnType<typeof setup>, raw: string, t = ticket()) {
  s.a.onFrame(raw, t)
  await s.a.idle()
  return t.reports
}

// send outcomes

test('a confirmed send reports sent with the WhatsApp stanza id', async () => {
  const s = setup()
  const t = ticket()
  assert.deepEqual(await send(s, f('m1'), t), [['sent', 'OUT1']])
  assert.equal(t.handed, true)
  assert.equal(s.wa.sends.length, 1)
})

test('refusals before Baileys report refused with the reason', async () => {
  const s = setup({ sendMaxPerMinute: 1 })
  assert.deepEqual(await send(s, f('g1', C)), [['refused', 'group']], 'parse reason')
  assert.deepEqual(await send(s, '{'), [['refused', 'json']])
  assert.deepEqual(await send(s, JSON.stringify({ is_custom_message: true })), [['refused', 'custom']])
  assert.deepEqual(await send(s, f('r1')), [['sent', 'OUT1']])
  assert.deepEqual(await send(s, f('r1')), [['refused', 'duplicate']])
  assert.deepEqual(await send(s, f('r2')), [['refused', 'rate-cap']])
  assert.equal(s.wa.sends.length, 1)
  assert.ok(!s.logs.some(l => l.event === 'reject' && l.reason === 'custom'), 'custom is still not logged')
})

test('refusals that are not parse errors: sends disabled, human takeover, WhatsApp down', async () => {
  const s = setup()
  s.a.sendsEnabled.clear()
  assert.deepEqual(await send(s, f('p1')), [['refused', 'sends-disabled']])
  s.a.sendsEnabled.add(A)
  await s.emit([msg('own1', A, 'owner here', { fromMe: true, participant: BOT })])
  const late = frame('p2', A, T('p2'), { time: NOW / 1000 - 5 })
  assert.deepEqual(await send(s, JSON.stringify(late)), [['refused', 'human-takeover']])
  s.a.detach()
  assert.deepEqual(await send(s, f('p3')), [['refused', 'whatsapp-down']])
  assert.equal(s.wa.sends.length, 0)
})

test('a full queue reports queue-full', async () => {
  const s = setup({ sendTimeoutMs: 60_000, sendMaxPerMinute: 60 })
  let release!: () => void
  const gate = new Promise<void>(r => (release = r))
  const real = s.wa.sendMessage
  s.wa.sendMessage = async (g, c, o) => {
    await gate
    return real(g, c, o)
  }
  for (let i = 0; i < 100; i++) assert.ok(s.a.onFrame(f('q' + i), ticket()))
  const t = ticket()
  assert.equal(s.a.onFrame(f('q100'), t), false)
  assert.deepEqual(t.reports, [['refused', 'queue-full']])
  release()
  await s.a.idle()
})

test('a passed deadline refuses the send, also when it passes during the pacing wait', async () => {
  let now = NOW
  const s = setup({ now: () => now, sleep: async ms => void (now += ms) })
  assert.deepEqual(await send(s, f('d0'), ticket({ deadline: NOW - 1 })), [['refused', 'deadline']])
  const t1 = ticket({ deadline: NOW + 1000 })
  const t2 = ticket({ deadline: NOW + 1000 })
  s.a.onFrame(f('d1'), t1)
  s.a.onFrame(f('d2'), t2) // waits 2000 ms for its slot, so its deadline passes before Baileys
  await s.a.idle()
  assert.deepEqual(t1.reports, [['sent', 'OUT1']])
  assert.deepEqual(t2.reports, [['refused', 'deadline']])
  assert.equal(t2.handed, false)
  assert.equal(s.wa.sends.length, 1)
})

test('the deadline is checked again after saving the reservation, right before Baileys', async () => {
  let now = NOW
  const s = setup({ now: () => now })
  const save = s.store.save.bind(s.store)
  s.store.save = () => {
    now += 5000 // a slow fsync
    save()
  }
  const t = ticket({ deadline: NOW + 1000 })
  assert.deepEqual(await send(s, f('sv1'), t), [['refused', 'deadline']])
  assert.equal(t.handed, false)
  assert.equal(s.wa.sends.length, 0)
  assert.equal(s.store.outbound(`${A}|sv1`)?.status, 'reserved', 'the reservation stays')
})

test('a bridge that is down or replaced refuses the send with bridge-down', async () => {
  const s = setup()
  assert.deepEqual(await send(s, f('b1'), ticket({ live: () => false })), [['refused', 'bridge-down']])
  assert.equal(s.wa.sends.length, 0)
})

test('a cancelled ticket is refused before Baileys', async () => {
  const s = setup()
  const t = ticket()
  t.cancelled = true
  assert.deepEqual(await send(s, f('c1'), t), [['refused', 'cancelled']])
  assert.equal(s.wa.sends.length, 0)
})

test('unknown outcomes: timeout, failed send, no confirmed id', async () => {
  const s = setup({ sendTimeoutMs: 20 })
  s.wa.sendMessage = () => new Promise<undefined>(() => {})
  assert.deepEqual(await send(s, f('u1')), [['unknown', 'timeout']])
  s.wa.sendMessage = async () => {
    throw new Error('Connection Closed')
  }
  assert.deepEqual(await send(s, f('u2')), [['unknown', 'send-failed']])
  s.wa.sendMessage = async () => undefined
  assert.deepEqual(await send(s, f('u3')), [['unknown', 'no-confirmed-id']])
})

test('an error reports refused before Baileys and unknown after it', async () => {
  const before = setup({
    nextMessageId: () => {
      throw new Error('boom')
    },
  })
  assert.deepEqual(await send(before, f('e1')), [['refused', 'error']])
  const after = setup()
  after.wa.sendMessage = () => {
    throw new Error('sync boom')
  }
  assert.deepEqual(await send(after, f('e2')), [['unknown', 'error']])
})

test('the late retry is exempt from the deadline and the bridge check, and reports nothing more', async () => {
  let now = NOW
  let live = true
  const s = setup({ sendTimeoutMs: 20, now: () => now })
  const real = s.wa.sendMessage
  let fail!: (e: Error) => void
  let calls = 0
  s.wa.sendMessage = (g, c, o) => {
    if (++calls > 1) return real(g, c, o)
    return new Promise<undefined>((_, reject) => (fail = reject))
  }
  const t = ticket({ deadline: NOW + 1000, live: () => live })
  assert.deepEqual(await send(s, f('l1'), t), [['unknown', 'timeout']])
  now = NOW + 5000
  live = false
  fail(new Error('Connection Closed'))
  await waitFor(() => s.logs.some(l => l.event === 'sent' && l.retry === true), 'retry sent')
  await s.a.idle()
  assert.equal(calls, 2)
  assert.deepEqual(t.reports, [['unknown', 'timeout']])
})

test('legacy mode: frames without a ticket behave as before', async () => {
  const s = setup({ sendMaxPerMinute: 1 })
  assert.equal(s.a.onFrame(f('x1')), true)
  assert.equal(s.a.onFrame(f('x2')), true)
  await s.a.idle()
  assert.equal(s.wa.sends.length, 1)
  assert.deepEqual(
    s.logs.filter(l => l.event === 'reject'),
    [{ event: 'reject', reason: 'rate-cap' }],
  )
})

// fake plugin on loopback

async function plugin() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/wa-bridge' })
  await once(wss, 'listening')
  const port = (wss.address() as net.AddressInfo).port
  const p = {
    url: `ws://127.0.0.1:${port}/wa-bridge`,
    got: [] as any[],
    auth: [] as unknown[],
    instance: 'inst-1',
    welcome: true,
    /** What the plugin answers to inbound: a result, nothing, or a closed socket. */
    answer: 'accepted' as 'accepted' | 'refused' | 'unknown' | 'silent' | 'close',
    /** Answer every send_result with result_ack. */
    ack: true,
    sock: undefined as WebSocket | undefined,
    push: (x: object) => p.sock!.send(JSON.stringify(x)),
    results: (id?: string) => p.got.filter(x => x.op === 'send_result' && (id === undefined || x.id === cid(id))),
    close: () => wss.close(),
  }
  wss.on('connection', (ws, req) => {
    p.auth.push(req.headers.authorization)
    p.sock = ws
    ws.on('message', d => {
      const x = JSON.parse(String(d))
      p.got.push(x)
      if (x.op === 'hello' && p.welcome) p.push({ op: 'welcome', v: 1, instance: p.instance })
      if (x.op === 'send_result' && p.ack) p.push({ op: 'result_ack', id: x.id })
      if (x.op !== 'inbound') return
      if (p.answer === 'close') ws.close(1012)
      else if (p.answer !== 'silent') p.push({ op: 'inbound_result', id: x.id, result: p.answer })
    })
  })
  return p
}

type Plugin = Awaited<ReturnType<typeof plugin>>

function client(p: Plugin, onSend: (frame: string, ticket: any) => void = () => {}) {
  const logs: Record<string, unknown>[] = []
  let fatal = ''
  const c = new BridgeClient({
    url: p.url,
    token: TOKEN,
    account: BOT,
    minBackoffMs: 10,
    inboundTimeoutMs: 100,
    onSend,
    onFatal: r => {
      fatal = r
    },
    log: (event, fl) => logs.push({ event, ...fl }),
  })
  return { c, logs, fatal: () => fatal }
}

const sendOp = (id: string, extra: object = {}) => ({
  op: 'send',
  id: cid(id),
  deadline: NOW + 60_000,
  frame: frame(id, A, T(id)),
  ...extra,
})

test('bridge: hello on every open, welcome, state and pairing, 1012 reconnects, 1008 is fatal', async t => {
  const p = await plugin()
  t.after(() => p.close())
  p.welcome = false
  const { c, fatal, logs } = client(p)
  t.after(() => c.stop())
  c.start()
  await waitFor(() => p.got.length === 1, 'hello')
  const session = p.got[0].session
  assert.match(session, /^[0-9a-f]{32}$/)
  assert.deepEqual(p.got[0], { op: 'hello', v: 1, session, account: BOT, whatsapp: 'connecting', verified: false })
  assert.deepEqual(p.auth, [TOKEN])
  assert.equal(c.connected, false, 'not connected before welcome')
  p.push({ op: 'welcome', v: 1, instance: 'inst-1' })
  await waitFor(() => c.connected, 'welcome')
  c.setState('open', false)
  c.setState('open', false) // unchanged, not sent again
  c.setPairing({ qr: 'qr-1' })
  c.setPairing({ code: 'ABCD-1234' })
  await waitFor(() => p.got.length === 4, 'state and pairing')
  assert.deepEqual(p.got.slice(1), [
    { op: 'state', whatsapp: 'open', verified: false },
    { op: 'pairing', qr: 'qr-1', code: null },
    { op: 'pairing', qr: 'qr-1', code: 'ABCD-1234' },
  ])
  p.welcome = true
  p.sock!.close(1012)
  await waitFor(() => p.got.length === 6 && c.connected, 'reconnect')
  assert.deepEqual(p.got.slice(4), [
    { op: 'hello', v: 1, session, account: BOT, whatsapp: 'open', verified: false },
    { op: 'pairing', qr: 'qr-1', code: 'ABCD-1234' },
  ])
  p.push({ op: 'mystery' })
  p.push({ op: 'welcome', v: 2, instance: 'x' })
  await waitFor(() => logs.some(l => l.event === 'bridge-bad-frame'), 'bad welcome logged')
  assert.ok(logs.some(l => l.event === 'bridge-unknown-op' && l.op === 'mystery'))
  assert.ok(logs.some(l => l.event === 'bridge-bad-frame' && l.reason === 'welcome'))
  p.sock!.close(1008)
  await waitFor(() => fatal() !== '', 'fatal')
  assert.equal(fatal(), 'maibot-auth-rejected')
  await tick()
  assert.equal(p.auth.length, 2, 'no reconnect after 1008')
})

test('bridge: send hands frame and ticket over; one result; outbox flushed for the same instance', async t => {
  const p = await plugin()
  t.after(() => p.close())
  const got: { raw: string; tk: any }[] = []
  const { c } = client(p, (raw: string, tk: unknown) => got.push({ raw, tk }))
  t.after(() => c.stop())
  c.start()
  await waitFor(() => c.connected)
  p.push(sendOp('s1'))
  p.push(sendOp('s2'))
  p.push(sendOp('s3', { deadline: 'soon' }))
  p.push(sendOp('s1')) // duplicate id while s1 is pending: ignored
  await waitFor(() => got.length === 2 && p.results('s3').length === 1, 'sends')
  assert.deepEqual(JSON.parse(got[0]!.raw), frame('s1', A, T('s1')))
  assert.deepEqual(p.results('s3'), [{ op: 'send_result', id: cid('s3'), result: 'refused', reason: 'frame' }])
  const [s1, s2] = got.map(g => g.tk)
  assert.equal(s1.id, cid('s1'), 'the ticket carries the correlation id, the frame keeps the MaiBot id')
  assert.equal(s1.gate(NOW), undefined)
  assert.equal(s1.gate(NOW + 60_001), 'deadline')
  s1.report('sent', 'STANZA1')
  s1.report('unknown', 'again') // ignored
  await waitFor(() => p.results('s1').length === 1)
  assert.deepEqual(p.results('s1'), [{ op: 'send_result', id: cid('s1'), result: 'sent', stanza: 'STANZA1' }])
  // The bridge drops, and the plugin instance stays the same.
  p.welcome = false
  p.sock!.close(1012)
  await waitFor(() => !c.connected && p.auth.length === 2, 'reconnected without welcome')
  assert.equal(s2.gate(NOW), 'bridge-down')
  s2.report('refused', 'rate-cap')
  await tick()
  assert.equal(p.results('s2').length, 0, 'held while the bridge is down')
  p.push({ op: 'welcome', v: 1, instance: 'inst-1' })
  await waitFor(() => p.results('s2').length === 1, 'outbox flushed')
  assert.deepEqual(p.results('s2'), [{ op: 'send_result', id: cid('s2'), result: 'refused', reason: 'rate-cap' }])
  await tick()
  assert.equal(p.results().length, 3, 'each send has exactly one result')
})

test('bridge: a new instance drops the outbox and silences the old sends', async t => {
  const p = await plugin()
  t.after(() => p.close())
  const got: any[] = []
  const { c } = client(p, (_f: string, tk: unknown) => got.push(tk))
  t.after(() => c.stop())
  c.start()
  await waitFor(() => c.connected)
  p.push(sendOp('o1'))
  p.push(sendOp('o2'))
  await waitFor(() => got.length === 2)
  p.welcome = false
  p.sock!.close(1012)
  await waitFor(() => !c.connected && p.auth.length === 2)
  got[0].report('refused', 'rate-cap') // held in the outbox
  p.push({ op: 'welcome', v: 1, instance: 'inst-2' })
  await waitFor(() => c.connected)
  assert.equal(got[1].gate(NOW), 'bridge-down', 'the old instance is gone')
  got[1].report('refused', 'bridge-down')
  p.push(sendOp('n1'))
  await waitFor(() => got.length === 3)
  assert.equal(got[2].gate(NOW), undefined)
  got[2].report('sent', 'S9')
  await waitFor(() => p.results().length === 1)
  await tick()
  assert.deepEqual(p.results(), [{ op: 'send_result', id: cid('n1'), result: 'sent', stanza: 'S9' }])
})

test('bridge: unacknowledged results are replayed after a reconnect to the same instance', async t => {
  const p = await plugin()
  t.after(() => p.close())
  p.ack = false
  const got: any[] = []
  const { c } = client(p, (_f: string, tk: unknown) => got.push(tk))
  t.after(() => c.stop())
  c.start()
  await waitFor(() => c.connected)
  p.push(sendOp('r1'))
  p.push(sendOp('r2'))
  await waitFor(() => got.length === 2)
  got[0].report('refused', 'rate-cap')
  got[1].report('sent', 'S2')
  await waitFor(() => p.results().length === 2, 'written')
  p.push({ op: 'result_ack', id: cid('r1') })
  await tick()
  p.ack = true
  p.sock!.close(1012) // the socket drops after the write, before the plugin acknowledged r2
  await waitFor(() => p.results('r2').length === 2, 'r2 replayed')
  await tick()
  assert.equal(p.results('r1').length, 1, 'an acknowledged result is not replayed')
  p.sock!.close(1012)
  await waitFor(() => p.auth.length === 3 && c.connected, 'second reconnect')
  await tick()
  assert.equal(p.results().length, 3, 'nothing left to replay')
})

test('bridge: the outbox keeps at most 500 results, dropping the oldest', async t => {
  const p = await plugin()
  t.after(() => p.close())
  const got: any[] = []
  const { c } = client(p, (_f: string, tk: unknown) => got.push(tk))
  t.after(() => c.stop())
  c.start()
  await waitFor(() => c.connected)
  for (let i = 0; i <= 500; i++) p.push(sendOp('k' + i))
  await waitFor(() => got.length === 501, 'tickets')
  p.welcome = false
  p.sock!.close(1012)
  await waitFor(() => !c.connected && p.auth.length === 2)
  for (const tk of got) tk.report('refused', 'rate-cap')
  p.push({ op: 'welcome', v: 1, instance: 'inst-1' })
  await waitFor(() => p.results().length === 500, 'replayed')
  await tick()
  assert.equal(p.results().length, 500)
  assert.equal(p.results('k0').length, 0)
  assert.equal(p.results('k500').length, 1)
})

test('bridge: correlation ids are checked and need not equal the frame message id', async t => {
  const p = await plugin()
  t.after(() => p.close())
  const got: { raw: string; tk: any }[] = []
  const { c, logs } = client(p, (raw: string, tk: unknown) => got.push({ raw, tk }))
  t.after(() => c.stop())
  c.start()
  await waitFor(() => c.connected)
  const long = `${K(A, HUMAN, 'ABC.1:2-3')}#deadbeef`
  for (const id of ['bad id', 'x'.repeat(257), '', 'a/b', long]) p.push({ ...sendOp('m-1'), id })
  await waitFor(() => got.length === 1, 'the valid one')
  assert.equal(got[0]!.tk.id, long)
  assert.equal(JSON.parse(got[0]!.raw).message_info.message_id, 'm-1')
  assert.equal(logs.filter(l => l.event === 'bridge-bad-frame' && l.reason === 'send').length, 4)
})

// adapter and bridge together

async function linked(t: TestContext, over: Parameters<typeof setup>[0] = {}) {
  const p = await plugin()
  t.after(() => p.close())
  let a!: Adapter
  const { c } = client(p, (fr: string, tk: any) => a.onFrame(fr, tk))
  t.after(() => c.stop())
  const s = setup({ mai: c, ...over })
  a = s.a
  c.start()
  await waitFor(() => c.connected)
  return { p, c, ...s }
}

test('inbound: accepted gets a receipt; refused, unknown, timeout and disconnect do not', async t => {
  const L = await linked(t)
  const m1 = msg('i1', A, 'hi')
  await L.emit([m1])
  const inbound = L.p.got.filter(x => x.op === 'inbound')
  assert.equal(inbound.length, 1)
  assert.equal(inbound[0].id, K(A, HUMAN, 'i1'))
  assert.equal(inbound[0].frame.message_info.message_id, K(A, HUMAN, 'i1'))
  assert.deepEqual(L.wa.reads, [[m1.key]])
  assert.ok(L.logs.some(l => l.event === 'inbound'))
  const drops = () => L.logs.filter(l => l.event === 'drop').map(l => l.reason)
  L.p.answer = 'refused'
  await L.emit([msg('i2', A, 'hi')])
  L.p.answer = 'unknown'
  await L.emit([msg('i3', A, 'hi')])
  L.p.answer = 'silent'
  await L.emit([msg('i4', A, 'hi')])
  L.p.answer = 'close'
  await L.emit([msg('i5', A, 'hi')])
  assert.deepEqual(drops(), ['maibot-refused', 'maibot-unknown', 'maibot-unknown', 'maibot-unknown'])
  assert.equal(L.wa.reads.length, 1, 'only the accepted message is marked read')
  assert.ok(L.store.seen(K(A, HUMAN, 'i2')), 'still marked seen: at most once')
  await waitFor(() => L.c.connected, 'reconnected')
  L.p.answer = 'accepted'
  await L.emit([msg('i6', A, 'hi')])
  assert.equal(L.wa.reads.length, 2)
})

test('cancel refuses a send that has not reached Baileys, and does nothing after', async t => {
  let release!: () => void
  const held = new Promise<void>(r => (release = r))
  const L = await linked(t, { sleep: () => held })
  L.p.push(sendOp('x1'))
  L.p.push(sendOp('x2')) // waits for its pacing slot
  await waitFor(() => L.p.results('x1').length === 1, 'x1 sent')
  L.p.push({ op: 'cancel', id: cid('x2') })
  await waitFor(() => L.p.results('x2').length === 1, 'x2 cancelled')
  assert.deepEqual(L.p.results('x2'), [{ op: 'send_result', id: cid('x2'), result: 'refused', reason: 'cancelled' }])
  release()
  await L.a.idle()
  assert.equal(L.wa.sends.length, 1)
  assert.ok(L.logs.some(l => l.event === 'reject' && l.reason === 'cancelled'))
  await tick()
  assert.equal(L.p.results('x2').length, 1)

  const M = await linked(t, { sendTimeoutMs: 60_000 })
  let go!: () => void
  const gate = new Promise<void>(r => (go = r))
  const real = M.wa.sendMessage
  let entered = false
  M.wa.sendMessage = async (g, c, o) => {
    entered = true
    await gate
    return real(g, c, o)
  }
  M.p.push(sendOp('y1'))
  await waitFor(() => entered, 'handed to Baileys')
  M.p.push({ op: 'cancel', id: cid('y1') })
  await tick()
  assert.equal(M.p.results('y1').length, 0, 'cancel after Baileys has no effect')
  go()
  await waitFor(() => M.p.results('y1').length === 1)
  assert.equal(M.p.results('y1')[0].result, 'sent')
})

test('a plugin reload refuses the old queued sends without reporting them', async t => {
  let release!: () => void
  const held = new Promise<void>(r => (release = r))
  const L = await linked(t, { sleep: () => held })
  L.p.push(sendOp('z1'))
  L.p.push(sendOp('z2')) // waits for its pacing slot
  await waitFor(() => L.p.results('z1').length === 1)
  L.p.instance = 'inst-2'
  L.p.sock!.close(1012)
  await waitFor(() => L.p.auth.length === 2 && L.c.connected, 'new instance')
  release()
  await L.a.idle()
  await tick()
  assert.equal(L.wa.sends.length, 1)
  assert.ok(L.logs.some(l => l.event === 'reject' && l.reason === 'bridge-down'))
  assert.equal(L.p.results('z2').length, 0)
})

// live wiring

test('live: plugin mode forwards WhatsApp state and pairing data to the bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-bridge-live-'))
  const cfg = loadConfig(
    baseEnv({
      ...PLUGIN_ENV,
      WA_AUTH_DIR: join(dir, 'auth'),
      WA_STATE_DIR: join(dir, 'state'),
    }),
  )
  const calls: unknown[] = []
  const socks: { ev: EventEmitter }[] = []
  let onSend!: (frame: string, ticket: any) => void
  // The first socket's pairing code arrives only after that socket opened; later sockets get theirs at once.
  let lateCode!: (code: string) => void
  const codes = [new Promise<string>(r => (lateCode = r))]
  const h = await runLive(
    cfg,
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: () => {
        const s = {
          ev: new EventEmitter(),
          user: { id: '900:3@s.whatsapp.net', lid: '999:3@lid' },
          authState: { creds: { registered: false } },
          groupMetadata: async (g: string) => ({ subject: g, participants: [{ id: BOT }, { id: HUMAN }] }),
          sendMessage: async (g: string, c: { text: string }) =>
            msg('S1', g, c.text, { fromMe: true, participant: BOT }),
          requestPairingCode: () => codes.shift() ?? Promise.resolve('WXYZ-5678'),
          end() {},
        }
        socks.push(s)
        return s as any
      },
      maiClient: () => {
        throw new Error('plugin mode must not open the legacy client')
      },
      bridgeClient: o => {
        onSend = o.onSend
        return {
          connected: true,
          start() {},
          stop: async () => {},
          send: async () => {},
          setState: (whatsapp, verified) => calls.push(['state', whatsapp, verified]),
          setPairing: p => calls.push(['pairing', p]),
        }
      },
      sleep: async () => {},
    },
    () => {},
  )
  const upd = async (u: object) => {
    socks.at(-1)!.ev.emit('connection.update', u)
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
  }
  const close = { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } }
  const clear = ['pairing', { qr: null, code: null }]
  await upd({ qr: 'qr-1' })
  await upd({ connection: 'open' })
  lateCode('ABCD-1234') // too late: the socket is open, so it is not published
  await upd({})
  const tk = ticket()
  onSend(JSON.stringify(frame('lv1', A, T('lv1'), { time: Math.floor(Date.now() / 1000) })), tk)
  await waitFor(() => tk.reports.length === 1)
  assert.deepEqual(tk.reports, [['sent', 'S1']])
  await upd(close)
  await upd({ qr: 'qr-2' }) // the replacement socket pairs again
  await upd(close)
  await h.stop()
  assert.deepEqual(calls, [
    clear,
    ['state', 'connecting', false],
    ['pairing', { qr: 'qr-1' }],
    clear,
    ['state', 'open', false],
    ['state', 'open', true],
    clear,
    ['state', 'closed', false],
    clear,
    ['state', 'connecting', false],
    ['pairing', { qr: 'qr-2' }],
    ['pairing', { code: 'WXYZ-5678' }],
    clear,
    ['state', 'closed', false],
    clear,
    ['state', 'connecting', false],
  ])
})
