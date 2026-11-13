import test from 'node:test'
import dgram from 'node:dgram'
import { resolve4, promises as dnsPromises } from 'node:dns'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { ConfigError, loadConfig, LIVE_ACK } from '../src/config.ts'
import { baileysLogger, MAX_RECONNECTS, runLive, type LiveDeps } from '../src/live.ts'
import { MaiClient } from '../src/maibot.ts'
import { main } from '../src/main.ts'
import { Store } from '../src/store.ts'
import { blocked } from './guard.ts'
import { A, B, BOT, HUMAN, HUMAN_LID, K, NOW_S, SELF_LID, ext, frame, msg, setup, waitFor } from './helpers.ts'

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))
const posix = process.platform !== 'win32'

test('restart: reservations, dedupe, identities and members survive; no re-post', async () => {
  const dir = tmp('wa-state-')
  const s1 = setup({ dir })
  await s1.emit([msg('in1', A, 'hello', { participant: HUMAN_LID, participantAlt: HUMAN })])
  await s1.out(frame('mai-1', A, [{ type: 'text', data: '第一次' }]))
  await s1.out(frame('mai-2', A, [{ type: 'text', data: 'x' }]))
  assert.equal(s1.wa.sends.length, 2)
  // New process on the same state dir.
  const s2 = setup({ dir })
  await s2.emit([msg('in1', A, 'hello', { participant: HUMAN_LID, participantAlt: HUMAN })]) // redelivery
  await s2.out(frame('mai-1', A, [{ type: 'text', data: '第一次' }]))
  await s2.emit([msg('in2', A, 'pn now', { participant: HUMAN })])
  await s2.out(
    frame('mai-3', A, [
      { type: 'at', data: HUMAN },
      { type: 'reply', data: K(A, HUMAN, 'in1') },
      { type: 'text', data: 'hi' },
    ]),
  )
  assert.equal(s2.wa.sends.length, 1, 'only the new frame is sent')
  assert.deepEqual(s2.wa.sends[0]!.content, { text: '@111 hi', mentions: [HUMAN] })
  assert.equal(s2.wa.sends[0]!.opts.quoted, undefined, 'quote cache is memory-only: degrades after restart')
  // A quote of the bot's pre-restart message still maps to the MaiBot id.
  await s2.emit([msg('in3', A, '', { message: ext('回', { stanzaId: 'OUT1', participant: BOT }) })])
  assert.deepEqual(s2.mai.frames.at(-1).message_segment.data[0], { type: 'reply', data: 'mai-1' })
  assert.deepEqual(
    s2.mai.frames.map(f => f.message_info.user_info.user_id),
    [HUMAN, HUMAN],
  )
  const raw = readFileSync(join(dir, 'state.json'), 'utf8')
  for (const body of ['hello', '第一次', 'pn now', 'hi'])
    assert.ok(!raw.includes(body), 'state stores no message bodies')
  if (posix) assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600)
  assert.throws(() => new Store(dir, '901@s.whatsapp.net'), /different account/)
})

test('ambiguous send survives restart as uncertain: never re-posted', async () => {
  const dir = tmp('wa-unc-')
  const s1 = setup({ dir, sendTimeoutMs: 20 })
  s1.wa.sendMessage = () => new Promise(() => {})
  await s1.out(frame('u', A, [{ type: 'text', data: 'x' }]))
  const s2 = setup({ dir })
  await s2.out(frame('u', A, [{ type: 'text', data: 'x' }]))
  assert.equal(s2.wa.sends.length, 0)
  assert.equal(s2.store.outbound(`${A}|u`)?.status, 'uncertain')
})

test('concurrent events and frames are serialized; queue overflow bounded', async () => {
  const { wa, a, mai } = setup()
  for (let i = 0; i < 20; i++) {
    wa.ev.emit('messages.upsert', { type: 'notify', messages: [msg('c' + i, i % 2 ? A : B, 't' + i)] })
    a.onFrame(JSON.stringify(frame('f' + i, A, [{ type: 'text', data: 'o' + i }])))
  }
  await a.idle()
  assert.equal(mai.frames.filter(f => f.message_info).length, 20)
  assert.equal(wa.sends.length, 6, 'per-minute cap applies under burst')
  let release!: () => void
  const gate = new Promise<void>(r => {
    release = r
  })
  const s = setup()
  s.mai.send = async () => {
    await gate
  }
  for (let i = 0; i < 150; i++) s.wa.ev.emit('messages.upsert', { type: 'notify', messages: [msg('o' + i, A, 'x')] })
  assert.ok(s.a.dropped.queue >= 49)
  release()
  await s.a.idle()
})

// live lifecycle with a fake Baileys socket
type FakeSock = ReturnType<typeof fakeSock>
function fakeSock(user = { id: '900:3@s.whatsapp.net', lid: '999:3@lid' }, members = [BOT, HUMAN]) {
  const ev = new EventEmitter()
  return {
    ev,
    user,
    ended: 0,
    pairing: 0,
    authState: { creds: { registered: false } },
    groupMetadata: async (g: string) => ({ subject: g, participants: members.map(id => ({ id })) }),
    sent: [] as string[],
    async sendMessage(this: { sent: string[] }, g: string, c: { text: string }) {
      this.sent.push(g)
      return msg('S1', g, c.text, { fromMe: true, participant: BOT })
    },
    requestPairingCode: async function (this: { pairing: number }) {
      this.pairing++
      return 'ABCD-1234'
    },
    end(this: { ended: number }) {
      this.ended++
    },
  }
}
function liveEnv(dir: string) {
  return {
    WA_BOT_JID: BOT,
    WA_GROUPS: `${A},${B}`,
    MAIBOT_URL: `ws://127.0.0.1:8001/maim/${'a'.repeat(32)}/ws`,
    MAIBOT_TOKEN: 'synthetic-test-token',
    WA_AUTH_DIR: join(dir, 'auth'),
    WA_STATE_DIR: join(dir, 'state'),
  }
}
type LiveOpts = {
  socks?: FakeSock[]
  make?: () => FakeSock
  dir?: string
  env?: Record<string, string>
  saveCreds?: () => Promise<void>
  drainMs?: number
  closeGraceMs?: number
}
async function startLive(opts: LiveOpts = {}) {
  const dir = opts.dir ?? tmp('wa-live-')
  const cfg = loadConfig({ ...liveEnv(dir), ...opts.env })
  const sockOpts: Record<string, any>[] = []
  let onFrame: ((d: Buffer) => void) | undefined
  const socks: FakeSock[] = opts.socks ?? []
  const sleeps: number[] = []
  const logs: Record<string, unknown>[] = []
  const frames: any[] = []
  const codes: string[] = []
  const deps: LiveDeps = {
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: opts.saveCreds ?? (async () => {}) }),
    makeWASocket: o => {
      sockOpts.push(o)
      const s = opts.make?.() ?? fakeSock()
      socks.push(s)
      return s as any
    },
    maiClient: o => {
      onFrame = o.onFrame
      return {
        connected: true,
        start() {},
        stop: async () => {},
        send: async (f: object) => {
          frames.push(f)
        },
      }
    },
    sleep: async ms => {
      sleeps.push(ms)
    },
    drainMs: opts.drainMs,
    closeGraceMs: opts.closeGraceMs,
    onPairingCode: c => codes.push(c),
  }
  const h = await runLive(cfg, deps, (event, f) => logs.push({ event, ...f }))
  /** Push a MaiBot reply frame into the adapter, as the MaiBot socket would. */
  const deliver = async (group: string, id: string) => {
    onFrame?.(
      Buffer.from(
        JSON.stringify(frame(id, group, [{ type: 'text', data: id }], { time: Math.floor(Date.now() / 1000) })),
      ),
    )
    for (let i = 0; i < 20; i++) await tick()
  }
  return { h, socks, sleeps, logs, frames, codes, dir, cfg, sockOpts, deliver }
}
const tick = () => new Promise(r => setImmediate(r))
const upd = async (s: FakeSock, u: object) => {
  s.ev.emit('connection.update', u)
  for (let i = 0; i < 10; i++) await tick()
}
const closeWith = (code: number) => ({
  connection: 'close',
  lastDisconnect: { error: { output: { statusCode: code } } },
})

test('live: verifies identity + membership, then forwards; pairing code once; secure dirs', async () => {
  const L = await startLive({ make: () => fakeSock(undefined, [BOT, HUMAN]) })
  const s = L.socks[0]!
  await upd(s, { qr: 'qr-data' })
  await upd(s, { qr: 'qr-data-2' })
  assert.deepEqual(L.codes, ['ABCD-1234'])
  await upd(s, { connection: 'open' })
  s.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [msg('n1', A, 'hi', { ts: Math.floor(Date.now() / 1000) })],
  })
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(L.frames.length, 1)
  if (posix) for (const d of ['auth', 'state']) assert.equal(statSync(join(L.dir, d)).mode & 0o777, 0o700)
  await L.h.stop()
  assert.equal(await L.h.done, 'shutdown')
  assert.equal(s.ended, 1)
  assert.equal(s.ev.listenerCount('messages.upsert'), 0, 'listeners cleaned up')
})

test('live: refuses a shared auth or state dir and locks its own files to 0600', { skip: !posix }, async () => {
  for (const [sub, name, kind] of [
    ['state', 'notes.txt', 'file'],
    ['auth', 'keys', 'dir'],
    ['auth', 'creds.json', 'link'],
  ] as const) {
    const dir = tmp('wa-shared-')
    const d = join(dir, sub)
    mkdirSync(d)
    if (kind === 'dir') mkdirSync(join(d, name))
    else if (kind === 'link') symlinkSync(join(dir, 'elsewhere'), join(d, name))
    else writeFileSync(join(d, name), 'x', { mode: 0o644 })
    await assert.rejects(startLive({ dir }), /unexpected entry/, `${sub}/${name}`)
    if (kind === 'file') assert.equal(lstatSync(join(d, name)).mode & 0o777, 0o644, 'foreign file left untouched')
  }
  const dir = tmp('wa-own-')
  mkdirSync(join(dir, 'auth'))
  writeFileSync(join(dir, 'auth', 'creds.json'), '{}', { mode: 0o644 })
  writeFileSync(join(dir, 'auth', 'app-state-sync-key-AB+c=.json'), '{}', { mode: 0o644 })
  const L = await startLive({ dir })
  for (const f of ['creds.json', 'app-state-sync-key-AB+c=.json'])
    assert.equal(statSync(join(dir, 'auth', f)).mode & 0o777, 0o600)
  await L.h.stop()
})

test('live: wrong connected identity is fatal before any send is enabled', async () => {
  const L = await startLive({ make: () => fakeSock({ id: '901@s.whatsapp.net', lid: '1@lid' }) })
  await upd(L.socks[0]!, { connection: 'open' })
  assert.match(await L.h.done, /identity/)
})

test('live: not a member of any group is fatal; partial membership enables only that group', async () => {
  const L = await startLive({ make: () => fakeSock(undefined, [HUMAN]) })
  await upd(L.socks[0]!, { connection: 'open' })
  assert.match(await L.h.done, /not a member/)
  const dir = tmp('wa-part-')
  const sock = fakeSock()
  sock.groupMetadata = async (g: string) => ({
    subject: g,
    participants: (g === A ? [SELF_LID + ''] : [HUMAN]).map(id => ({ id })),
  })
  const L2 = await startLive({ make: () => sock })
  await upd(sock, { connection: 'open' })
  assert.ok(L2.logs.some(l => l.event === 'group-not-member' && l.group === B))
  await L2.deliver(B, 'toB')
  await L2.deliver(A, 'toA')
  assert.deepEqual(sock.sent, [A], 'only the verified group receives sends')
  await L2.h.stop()
  void dir
})

test('live: with private chats on, no group membership is not fatal and private replies may go out', async () => {
  const L = await startLive({ make: () => fakeSock(undefined, [HUMAN]), env: { WA_PRIVATE_CHATS: '1' } })
  await upd(L.socks[0]!, { connection: 'open' })
  assert.ok(L.logs.some(l => l.event === 'whatsapp-open' && l.groups === 0))
  await L.h.stop()
})

test('live: transient close reconnects with bounded backoff, drops stale replays, then gives up', async () => {
  const L = await startLive()
  await upd(L.socks[0]!, { connection: 'open' })
  await upd(L.socks[0]!, closeWith(428))
  assert.equal(L.socks.length, 2)
  assert.equal(L.socks[0]!.ev.listenerCount('messages.upsert'), 0)
  const s2 = L.socks[1]!
  await upd(s2, { connection: 'open' })
  s2.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [msg('offline', A, 'old', { ts: Math.floor(Date.now() / 1000) - 3600 })],
  })
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(L.frames.length, 0, 'stale event after reconnect not replayed')
  await upd(s2, closeWith(515))
  for (let i = 0; i < MAX_RECONNECTS; i++) await upd(L.socks.at(-1)!, closeWith(408))
  assert.equal(await L.h.done, 'reconnect-limit')
  assert.equal(L.socks.length, MAX_RECONNECTS + 2, 'counter resets after a successful open')
  assert.ok(L.sleeps.every(ms => ms <= 60000))
  assert.equal(L.sleeps[1], 0, 'restartRequired reconnects immediately')
})

test('live: each replacement socket may pair again; members reload from fresh metadata', async () => {
  const members = [[BOT, HUMAN], [BOT]]
  const L = await startLive({ make: () => fakeSock(undefined, members.shift() ?? [BOT]) })
  const s1 = L.socks[0]!
  await upd(s1, { qr: 'q1' })
  await upd(s1, { qr: 'q1b' })
  await upd(s1, { connection: 'open' })
  const state = () => JSON.parse(readFileSync(join(L.dir, 'state', 'state.json'), 'utf8'))
  assert.ok(state().members[A][HUMAN], 'listed member stored')
  await upd(s1, closeWith(408))
  const s2 = L.socks[1]!
  await upd(s2, { qr: 'q2' })
  assert.deepEqual(L.codes, ['ABCD-1234', 'ABCD-1234'], 'one code per socket')
  await upd(s2, { connection: 'open' })
  assert.equal(state().members[A]?.[HUMAN], undefined, 'member who left can no longer be mentioned')
  await L.h.stop()
})

test('live: a socket replaced during verification is never attached', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => {
    release = r
  })
  let n = 0
  const L = await startLive({
    make: () => {
      const s = fakeSock()
      if (n++ === 0) {
        const meta = s.groupMetadata
        s.groupMetadata = async (g: string) => {
          await gate
          return meta(g)
        }
      }
      return s
    },
  })
  const [s1] = L.socks
  await upd(s1!, { connection: 'open' }) // verify now waits on metadata
  await upd(s1!, closeWith(408))
  const s2 = L.socks[1]!
  await upd(s2, { connection: 'open' })
  release()
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(s1!.ev.listenerCount('messages.upsert'), 0, 'old socket stays detached')
  assert.equal(s2.ev.listenerCount('messages.upsert'), 1, 'new socket keeps the listener')
  await L.h.stop()
})

test('live: socket options keep history off and wire getMessage', async () => {
  const L = await startLive()
  const o = L.sockOpts[0]!
  assert.equal(o.syncFullHistory, false)
  assert.equal(o.markOnlineOnConnect, false)
  assert.equal(o.shouldSyncHistoryMessage({}), false)
  assert.equal(typeof o.getMessage, 'function')
  await L.h.stop()
})

test('live: metadata failure during verify restarts the socket instead of stopping', async () => {
  let n = 0
  const L = await startLive({
    make: () => {
      const s = fakeSock()
      if (n++ === 0)
        s.groupMetadata = async () => {
          throw new Error('timed out')
        }
      return s
    },
  })
  const s1 = L.socks[0]!
  await upd(s1, { connection: 'open' })
  assert.equal(s1.ended, 1, 'socket closed so the normal reconnect path runs')
  assert.ok(L.logs.some(l => l.event === 'verify-failed'))
  await upd(s1, closeWith(428))
  await upd(L.socks[1]!, { connection: 'open' })
  assert.ok(L.logs.some(l => l.event === 'whatsapp-open'))
  await L.h.stop()
  assert.equal(await L.h.done, 'shutdown')
})

test('live: account restriction pauses sends until lifted', async () => {
  const L = await startLive()
  const s = L.socks[0]!
  await upd(s, { connection: 'open' })
  await upd(s, { reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date(Date.now() + 3600_000) } })
  await L.deliver(A, 'blocked')
  assert.deepEqual(s.sent, [])
  assert.ok(L.logs.some(l => l.event === 'reject' && l.reason === 'account-restricted'))
  await upd(s, { reachoutTimeLock: { isActive: false } })
  await L.deliver(A, 'after')
  assert.deepEqual(s.sent, [A])
  await L.h.stop()
})

test('live: shutdown sends queued replies before closing WhatsApp', async () => {
  const L = await startLive({ drainMs: 5000 })
  const s = L.socks[0]!
  await upd(s, { connection: 'open' })
  const order: string[] = []
  const gate = Promise.withResolvers<void>()
  s.sendMessage = async function (this: FakeSock, g: string, c: { text: string }) {
    await gate.promise
    order.push('sent')
    this.sent.push(g)
    return msg('S1', g, c.text, { fromMe: true, participant: BOT })
  } as any
  s.end = () => {
    order.push('closed')
    s.ended++
  }
  await L.deliver(A, 'q1')
  await L.deliver(A, 'q2')
  const stopped = L.h.stop()
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(s.ended, 0, 'still open while replies are queued')
  gate.resolve()
  await stopped
  assert.deepEqual(order, ['sent', 'sent', 'closed'])
  const drain = L.logs.find(l => l.event === 'shutdown-drain')
  assert.equal(drain?.left, 0)
  assert.equal(L.logs.filter(l => l.event === 'shutdown-drain').length, 1)
})

test('live: a queue that does not drain is cut off at the bound and the leftover count is logged', async () => {
  const L = await startLive({ drainMs: 60, closeGraceMs: 50 })
  const s = L.socks[0]!
  await upd(s, { connection: 'open' })
  s.sendMessage = (() => new Promise(() => {})) as any
  await L.deliver(A, 'q1')
  await L.deliver(A, 'q2')
  await L.deliver(B, 'q3')
  const t0 = Date.now()
  await L.h.stop()
  assert.ok(Date.now() - t0 < 3000)
  assert.equal(s.ended, 1)
  const drains = L.logs.filter(l => l.event === 'shutdown-drain')
  assert.equal(drains.length, 1)
  assert.equal(drains[0]!.left, 3)
  assert.ok((drains[0]!.waited_ms as number) >= 50)
  assert.deepEqual(Object.keys(drains[0]!).toSorted(), ['event', 'left', 'waited_ms'])
})

test('live: shutdown with nothing queued does not wait, and new inbound stops being forwarded', async () => {
  const L = await startLive({ drainMs: 60_000 })
  const s = L.socks[0]!
  await upd(s, { connection: 'open' })
  const t0 = Date.now()
  await L.h.stop()
  assert.ok(Date.now() - t0 < 2000)
  const drain = L.logs.find(l => l.event === 'shutdown-drain')
  assert.equal(drain?.left, 0)
  s.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [msg('late', A, 'hi', { ts: Math.floor(Date.now() / 1000) })],
  })
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(L.frames.length, 0)
})

test('live: shutdown waits for a pending credential save', async () => {
  let saved = false
  const L = await startLive({
    saveCreds: async () => {
      await new Promise(r => setTimeout(r, 30))
      saved = true
    },
  })
  L.socks[0]!.ev.emit('creds.update', {})
  await L.h.stop()
  assert.ok(saved, 'creds written before stop resolved')
})

test('live: a custom kill file inside the state dir does not block restart', { skip: !posix }, async () => {
  const dir = tmp('wa-killname-')
  mkdirSync(join(dir, 'state'))
  writeFileSync(join(dir, 'state', 'STOP'), '')
  const L = await startLive({ dir, env: { WA_KILL_FILE: join(dir, 'state', 'STOP') } })
  await upd(L.socks[0]!, { connection: 'open' })
  await L.deliver(A, 'killed')
  assert.deepEqual(L.socks[0]!.sent, [], 'kill file honoured')
  await L.h.stop()
})

test('live: logged out / replaced is fatal, no reconnect', async () => {
  for (const [code, reason] of [
    [401, 'logged-out'],
    [440, 'connection-replaced'],
  ] as const) {
    const L = await startLive()
    await upd(L.socks[0]!, { connection: 'open' })
    await upd(L.socks[0]!, closeWith(code))
    assert.equal(await L.h.done, reason)
    assert.equal(L.socks.length, 1)
  }
})

// MaiBot client
test('MaiBot client: raw token header, reconnect after drop, auth rejection is fatal', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  const port = (wss.address() as net.AddressInfo).port
  const headers: Record<string, unknown>[] = []
  let mode: 'drop' | 'ok' | 'reject' = 'drop'
  wss.on('connection', (ws, req) => {
    headers.push({ authorization: req.headers.authorization, platform: req.headers.platform })
    if (mode === 'drop') {
      mode = 'ok'
      ws.terminate()
    } else if (mode === 'reject') ws.close(1008, 'bad token')
    else ws.on('message', d => ws.send(d))
  })
  const got: string[] = []
  let fatal = ''
  const c = new MaiClient({
    url: `ws://127.0.0.1:${port}/maim/${'a'.repeat(32)}/ws`,
    token: 'synthetic-token',
    minBackoffMs: 10,
    onFrame: d => got.push(d.toString()),
    onFatal: r => {
      fatal = r
    },
  })
  c.start()
  await waitFor(() => c.connected && headers.length >= 2)
  assert.ok(c.connected)
  for (const h of headers) assert.deepEqual(h, { authorization: 'synthetic-token', platform: 'whatsapp' })
  await c.send({ ping: 1 })
  await waitFor(() => got.length > 0)
  assert.deepEqual(got, ['{"ping":1}'])
  mode = 'reject'
  for (const ws of wss.clients) ws.terminate()
  await waitFor(() => fatal !== '')
  assert.equal(fatal, 'maibot-auth-rejected')
  await assert.rejects(c.send({}), /not connected/)
  await c.stop()
  wss.close()
})

// entry point, config, logs, guard
test('entry point refuses without --live or --list-groups, bad config, or missing acknowledgement before any network', async () => {
  const dir = tmp('wa-main-')
  const err = process.stderr.write
  const lines: string[] = []
  process.stderr.write = ((s: string) => {
    lines.push(String(s))
    return true
  }) as typeof process.stderr.write
  try {
    assert.equal(await main([], liveEnv(dir)), 2)
    assert.equal(await main(['--live'], { ...liveEnv(dir), MAIBOT_URL: 'ws://203.0.113.5:8001/maim/x/ws' }), 78)
    assert.equal(await main(['--live'], liveEnv(dir)), 78)
    assert.equal(await main(['--live'], { ...liveEnv(dir), WA_LIVE_ACK: 'yes' }), 78, 'only the exact phrase counts')
    assert.equal(await main(['--list-groups'], liveEnv(dir)), 78, 'listing groups also needs the acknowledgement')
    assert.equal(await main(['--list-groups'], { ...liveEnv(dir), WA_LIVE_ACK: LIVE_ACK, WA_AUTH_DIR: 'rel' }), 78)
  } finally {
    process.stderr.write = err
  }
  assert.equal(blocked.length, 0)
  assert.ok(!lines.join('').includes('synthetic-test-token'))
  assert.throws(() => readdirSync(join(dir, 'auth')), /ENOENT/, 'no credential dir created when refused')
  void LIVE_ACK
})

test('config validation is strict and never echoes the token', () => {
  const dir = tmp('wa-cfg-')
  const good = liveEnv(dir)
  assert.equal(loadConfig(good).groups.length, 2)
  const bad: Record<string, string>[] = [
    { WA_BOT_JID: '999@lid' },
    { WA_BOT_JID: '' },
    { WA_GROUPS: '' },
    { WA_GROUPS: `${A},${A}` },
    { WA_GROUPS: '123@s.whatsapp.net' },
    { MAIBOT_URL: 'ws://0.0.0.0:8001/maim/' + 'a'.repeat(32) + '/ws' },
    { MAIBOT_URL: 'ws://127.0.0.1:8000/ws' },
    { MAIBOT_URL: 'wss://example.com/maim/' + 'a'.repeat(32) + '/ws' },
    { MAIBOT_TOKEN: '' },
    { WA_AUTH_DIR: 'relative' },
    { WA_STATE_DIR: good.WA_AUTH_DIR },
    { WA_SEND_MAX_PER_MIN: '1000' },
    { WA_MAX_AGE_SEC: 'abc' },
  ]
  for (const b of bad) {
    assert.throws(
      () => loadConfig({ ...good, ...b, MAIBOT_TOKEN: b.MAIBOT_TOKEN ?? 'secret-token-value' }),
      (e: Error) => e instanceof ConfigError && !e.message.includes('secret-token-value'),
    )
  }
})

test('logs never contain message bodies or secrets; Baileys payload objects dropped', async () => {
  const s = setup()
  await s.emit([msg('lg1', A, '机密内容 secret body')])
  await s.out(frame('lg2', A, [{ type: 'text', data: '回复正文 reply body' }]))
  s.wa.sendMessage = async () => {
    throw new Error('boom')
  }
  await s.out(frame('lg3', A, [{ type: 'text', data: 'uncertain body' }]))
  const logged: Record<string, unknown>[] = []
  const bl = baileysLogger((event, f) => logged.push({ event, ...f }))
  bl.warn({ msg: { conversation: 'leaked body' }, jid: HUMAN }, 'decrypt failed')
  bl.child({}).error(new Error('x'))
  bl.info({ any: 'thing' }, 'ignored at info')
  const all = JSON.stringify([...s.logs, ...logged])
  for (const secret of ['secret body', 'reply body', 'uncertain body', 'leaked body', HUMAN])
    assert.ok(!all.includes(secret), secret)
  assert.equal(logged.length, 2)
})

test('offline guard blocks WhatsApp connectivity attempts', async () => {
  const before = blocked.length
  assert.throws(() => net.connect(443, 'web.whatsapp.com'), /offline test guard/)
  assert.equal(blocked.length, before + 1, 'direct TCP probe blocked')
  const ws = new WebSocket('wss://web.whatsapp.com/ws/chat')
  const [err] = await once(ws, 'error')
  assert.match(String(err), /offline test guard/, 'the guard, not DNS failure, stopped the socket')
  assert.equal(blocked.length, before + 2, 'WebSocket probe blocked')
  await assert.rejects(async () => dnsPromises.resolve4('web.whatsapp.com'), /offline test guard/)
  assert.throws(() => resolve4('web.whatsapp.com', () => {}), /offline test guard/)
  assert.throws(() => resolve4('localhost', () => {}), /offline test guard/, 'resolver query even for localhost')
  assert.throws(() => dgram.createSocket('udp4'), /offline test guard/)
  assert.equal(blocked.length, before + 6, 'resolver and UDP probes blocked')
  blocked.length = before // clear only the probes above; any other attempt still fails the run
  void NOW_S
})
