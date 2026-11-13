import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { runLive, type LiveDeps } from '../src/live.ts'
import { A, B, BOT, C, HUMAN, NOW, msg, setup, waitFor } from './helpers.ts'

const meta = (subject: string, ids: string[] = [BOT, HUMAN]) => ({ subject, participants: ids.map(id => ({ id })) })
const ticks = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r))
}

function countingWa(wa: ReturnType<typeof setup>['wa'], current: { m: ReturnType<typeof meta> }) {
  const calls = { n: 0 }
  wa.groupMetadata = (async () => {
    calls.n++
    return current.m
  }) as any
  return calls
}

test('group metadata is fetched once and then served from the cache', async () => {
  const s = setup()
  const calls = countingWa(s.wa, { m: meta('名字') })
  await s.emit([msg('c1', A, 'hi')])
  assert.equal(calls.n, 1)
  const got = (await s.a.cachedGroupMetadata(A)) as { subject: string; participants: unknown[] }
  assert.equal(got.subject, '名字')
  assert.equal(got.participants.length, 2)
  assert.equal(calls.n, 1, 'serving the cache does not fetch')
})

test('only allowlisted groups are cached', async () => {
  const s = setup()
  s.a.cacheGroup(C, meta('不在名单'))
  assert.equal(await s.a.cachedGroupMetadata(C), undefined)
  s.a.cacheGroup(A, meta('名单内'))
  assert.ok(await s.a.cachedGroupMetadata(A))
})

test('the cache is dropped when the socket detaches', async () => {
  const s = setup()
  s.a.cacheGroup(A, meta('x'))
  s.a.detach()
  assert.equal(await s.a.cachedGroupMetadata(A), undefined)
})

for (const event of ['groups.update', 'group-participants.update']) {
  test(`${event} refetches the group and refreshes the cache`, async () => {
    const s = setup()
    const current = { m: meta('旧名') }
    const calls = countingWa(s.wa, current)
    await s.emit([msg('r1', A, 'hi')])
    assert.equal(calls.n, 1)
    current.m = meta('新名', [BOT, HUMAN, '333@s.whatsapp.net'])
    s.wa.ev.emit(
      event,
      event === 'groups.update' ? [{ id: A, subject: 'x' }] : { id: A, action: 'add', participants: [] },
    )
    await waitFor(() => calls.n === 2, 'refetch')
    await ticks()
    const got = (await s.a.cachedGroupMetadata(A)) as { subject: string; participants: unknown[] }
    assert.equal(got.subject, '新名')
    assert.equal(got.participants.length, 3)
  })
}

test('chats.update with a new disappearing timer refetches the group', async () => {
  const s = setup()
  const current = { m: meta('旧名') }
  const calls = countingWa(s.wa, current)
  await s.emit([msg('e1', A, 'hi')])
  s.wa.ev.emit('chats.update', [{ id: A, unreadCount: 1 }])
  s.wa.ev.emit('chats.update', [{ id: A, ephemeralExpiration: 86400 }])
  await waitFor(() => calls.n === 2, 'refetch')
})

test('the cache entry expires after 30 minutes and is fetched again, then lives another 30', async () => {
  let t = NOW
  const s = setup({ now: () => t })
  const calls = countingWa(s.wa, { m: meta('x') })
  s.a.cacheGroup(A, meta('x'))
  t = NOW + 1_799_999
  assert.ok(await s.a.cachedGroupMetadata(A))
  assert.equal(calls.n, 0)
  t = NOW + 1_800_000
  assert.ok(await s.a.cachedGroupMetadata(A), 'the miss is fetched and cached by the adapter')
  assert.equal(calls.n, 1)
  t = NOW + 1_800_000 + 1_799_999
  await s.a.cachedGroupMetadata(A)
  assert.equal(calls.n, 1, 'new lifetime started at the refetch')
})

test('concurrent cache misses share one fetch', async () => {
  const s = setup()
  const calls = countingWa(s.wa, { m: meta('x') })
  await Promise.all([s.a.cachedGroupMetadata(A), s.a.cachedGroupMetadata(A)])
  assert.equal(calls.n, 1)
})

function deferred() {
  let resolve!: (v: ReturnType<typeof meta>) => void
  const promise = new Promise<ReturnType<typeof meta>>(r => (resolve = r))
  return { promise, resolve }
}

test('a fetch that an update overtook does not overwrite the newer metadata', async () => {
  const s = setup()
  const first = deferred()
  const queue = [first.promise, Promise.resolve(meta('新', [BOT, HUMAN, '333@s.whatsapp.net']))]
  s.wa.groupMetadata = (async () => queue.shift()) as any
  const old = s.a.cachedGroupMetadata(A) // starts the slow fetch
  s.wa.ev.emit('group-participants.update', { id: A, action: 'add', participants: [] })
  await ticks()
  first.resolve(meta('旧'))
  await old
  await ticks()
  const got = (await s.a.cachedGroupMetadata(A)) as { subject: string }
  assert.equal(got.subject, '新')
})

test('a fetch still running at detach does not refill the cache', async () => {
  const s = setup()
  const slow = deferred()
  s.wa.groupMetadata = (async () => slow.promise) as any
  const p = s.a.cachedGroupMetadata(A)
  s.a.detach()
  slow.resolve(meta('x'))
  await p
  await ticks()
  assert.equal(await s.a.cachedGroupMetadata(A), undefined)
})

test('a failed refetch leaves the cache empty so Baileys fetches itself', async () => {
  const s = setup()
  s.a.cacheGroup(A, meta('x'))
  s.wa.groupMetadata = (async () => {
    throw new Error('boom')
  }) as any
  s.wa.ev.emit('groups.update', [{ id: A }])
  await ticks()
  assert.equal(await s.a.cachedGroupMetadata(A), undefined)
})

test('updates for groups outside the allowlist trigger no fetch', async () => {
  const s = setup()
  const calls = countingWa(s.wa, { m: meta('x') })
  s.wa.ev.emit('groups.update', [{ id: C }])
  s.wa.ev.emit('group-participants.update', { id: C, action: 'add', participants: [] })
  await ticks()
  assert.equal(calls.n, 0)
})

test('append upserts and history sync events never reach MaiBot', async () => {
  const s = setup()
  await s.emit([msg('h1', A, 'old')], 'append')
  s.wa.ev.emit('messaging-history.set', { messages: [msg('h2', A, 'older')], chats: [], contacts: [], syncType: 0 })
  await s.a.idle()
  assert.equal(s.mai.frames.length, 0)
  await s.emit([msg('h3', A, 'new')])
  assert.equal(s.mai.frames.length, 1)
})

// live wiring
function liveSock(calls: { n: number }) {
  const ev = new EventEmitter()
  return {
    ev,
    user: { id: '900:3@s.whatsapp.net', lid: '999:3@lid' },
    authState: { creds: { registered: true } },
    groupMetadata: async (g: string) => {
      calls.n++
      return { subject: g, participants: [{ id: BOT }, { id: HUMAN }] }
    },
    sendMessage: async () => undefined,
    end() {},
  }
}
async function startLive() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-gc-'))
  const cfg = loadConfig({
    WA_BOT_JID: BOT,
    WA_GROUPS: `${A},${B}`,
    MAIBOT_URL: `ws://127.0.0.1:8001/maim/${'a'.repeat(32)}/ws`,
    MAIBOT_TOKEN: 'synthetic-test-token',
    WA_AUTH_DIR: join(dir, 'auth'),
    WA_STATE_DIR: join(dir, 'state'),
  })
  const opts: Record<string, any>[] = []
  const calls = { n: 0 }
  const frames: unknown[] = []
  let sock: ReturnType<typeof liveSock> | undefined
  const deps: LiveDeps = {
    useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
    makeWASocket: o => {
      opts.push(o)
      sock = liveSock(calls)
      return sock as any
    },
    maiClient: () => ({
      connected: true,
      start() {},
      stop: async () => {},
      send: async (f: object) => {
        frames.push(f)
      },
    }),
    sleep: async () => {},
  }
  const h = await runLive(cfg, deps, () => {})
  return { h, opts, calls, frames, sock: sock! }
}

test('live: cachedGroupMetadata is passed and serves the groups loaded at open', async () => {
  const L = await startLive()
  const o = L.opts[0]!
  assert.equal(typeof o.cachedGroupMetadata, 'function')
  assert.equal(await o.cachedGroupMetadata(A), undefined, 'empty before the socket opens')
  L.sock.ev.emit('connection.update', { connection: 'open' })
  await waitFor(() => L.calls.n >= 2, 'group load')
  await ticks()
  const before = L.calls.n
  const got = await o.cachedGroupMetadata(A)
  assert.equal(got.participants.length, 2)
  assert.equal(L.calls.n, before, 'no extra fetch')
  assert.equal(await o.cachedGroupMetadata(C), undefined)
  await L.h.stop()
})

test('live: history sync allows only the bootstrap type, which carries the LID mappings', async () => {
  const L = await startLive()
  const pred = L.opts[0]!.shouldSyncHistoryMessage as (m: { syncType: number }) => boolean
  // proto.HistorySync.HistorySyncType: INITIAL_BOOTSTRAP 0, INITIAL_STATUS_V3 1, FULL 2, RECENT 3, PUSH_NAME 4, NON_BLOCKING_DATA 5, ON_DEMAND 6
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map(t => pred({ syncType: t })),
    [true, false, false, false, false, false, false],
  )
  assert.equal(L.opts[0]!.syncFullHistory, false)
  await L.h.stop()
})

test('live: append upserts and history events are not forwarded', async () => {
  const L = await startLive()
  L.sock.ev.emit('connection.update', { connection: 'open' })
  await waitFor(() => L.calls.n >= 2, 'group load')
  await ticks()
  const ts = Math.floor(Date.now() / 1000) // fresh, so only the type decides
  const m = msg('lh1', A, 'old', { ts })
  L.sock.ev.emit('messages.upsert', { type: 'append', messages: [m] })
  L.sock.ev.emit('messaging-history.set', { messages: [m], chats: [], contacts: [], syncType: 0 })
  await ticks()
  assert.equal(L.frames.length, 0)
  L.sock.ev.emit('messages.upsert', { type: 'notify', messages: [msg('lh2', A, 'new', { ts })] })
  await waitFor(() => L.frames.length === 1, 'positive control')
  await L.h.stop()
})
