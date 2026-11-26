// All-groups mode (WA_GROUPS=*): config parsing, inbound/outbound routing, metadata caching, and live startup.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Adapter } from '../src/adapter.ts'
import { ConfigError, DEFAULT_LIMITS, loadConfig } from '../src/config.ts'
import { runLive } from '../src/live.ts'
import { Store } from '../src/store.ts'
import { parseOutbound, type OutboundPolicy } from '../src/translate.ts'
import { A, BOT, C, HUMAN, NOW, NOW_S, OTHER, SELF_LID, fakeMai, frame, msg, setup, waitFor } from './helpers.ts'

const BASE = {
  WA_BOT_JID: BOT,
  WA_GROUPS: A,
  MAIBOT_URL: `ws://127.0.0.1:8000/maim/${'a'.repeat(32)}/ws`,
  MAIBOT_TOKEN: 'secret-token-1',
  WA_AUTH_DIR: '/srv/wa/auth',
  WA_STATE_DIR: '/srv/wa/state',
}

test('config: WA_GROUPS=* enables allGroups with an empty explicit list', () => {
  const c = loadConfig({ ...BASE, WA_GROUPS: ' * ' })
  assert.equal(c.allGroups, true)
  assert.deepEqual(c.groups, [])

  const explicit = loadConfig(BASE)
  assert.equal(explicit.allGroups, false)
  assert.deepEqual(explicit.groups, [A])
})

test('config: wildcard combined with other entries is rejected', () => {
  for (const val of [`*,${A}`, `${A},*`, '*,*']) {
    assert.throws(
      () => loadConfig({ ...BASE, WA_GROUPS: val }),
      (e: unknown) => e instanceof ConfigError && /WA_GROUPS/.test(e.message),
      val,
    )
  }
})

test('parseOutbound: allGroups accepts any valid group JID and rejects non-group JIDs', () => {
  const policy: OutboundPolicy = {
    account: BOT,
    groups: new Set(),
    allGroups: true,
    maxTextLength: 4000,
    maxAgeSec: 120,
    nowSec: NOW_S,
    memberJid: () => undefined,
    ownActual: () => undefined,
  }
  const okRes = parseOutbound(JSON.stringify(frame('M_OK', C, [{ type: 'text', data: 'hello' }])), policy)
  assert.equal(okRes.ok, true)
  if (okRes.ok) {
    assert.equal(okRes.value.group, C)
    assert.equal(okRes.value.to, C)
  }

  for (const bad of [HUMAN, 'status@broadcast', 'not-a-group', '123@g.us']) {
    const res = parseOutbound(JSON.stringify(frame('M_BAD', bad, [{ type: 'text', data: 'hello' }])), policy)
    assert.deepEqual(res, { ok: false, reason: 'group' }, bad)
  }
})

test('adapter: constructor rejects allGroups combined with explicit groups', () => {
  const store = new Store(null, BOT, { selfLid: SELF_LID, now: () => NOW })
  assert.throws(
    () =>
      new Adapter({
        ...DEFAULT_LIMITS,
        account: BOT,
        groups: [A],
        allGroups: true,
        store,
        mai: fakeMai(),
      }),
    /invalid adapter config/,
  )
})

test('adapter: allGroups verifies membership on demand, blocks non-member groups, and reconciles mentions', async () => {
  const { a, store, wa, mai, logs, emit, out } = setup({ groups: [], allGroups: true })
  a.sendsEnabled.clear()
  const nonMemberGroup = '120363000099@g.us'
  wa.groupMetadata = async (g: string) =>
    g === C
      ? { subject: 'Group C', participants: [{ id: BOT }, { id: HUMAN }, { id: OTHER }] }
      : { subject: 'Other', participants: [{ id: HUMAN }] }

  await emit([msg('M1', C, 'hello from C')])
  assert.equal(mai.frames.length, 1)
  assert.equal(mai.frames[0].message_info.group_info.group_id, C)

  // Silent current member OTHER can be mentioned after metadata reconciliation.
  await out(
    frame('OUT_C1', C, [
      { type: 'at', data: OTHER },
      { type: 'text', data: 'reply to C' },
    ]),
  )
  assert.equal(wa.sends.length, 1)
  assert.equal(wa.sends[0]!.g, C)
  assert.deepEqual(wa.sends[0]!.content.mentions, [OTHER])

  // Group where bot is not a member is rejected without sending or reserving.
  await out(frame('OUT_NM', nonMemberGroup, [{ type: 'text', data: 'should not send' }]))
  assert.equal(wa.sends.length, 1)
  assert.equal(store.outbound(`${nonMemberGroup}|OUT_NM`), undefined)
  assert.ok(logs.some(l => l.event === 'reject' && l.reason === 'sends-disabled'))

  // Unverified connection still blocks sends.
  a.whatsappVerified = false
  await out(frame('OUT_C2', C, [{ type: 'text', data: 'blocked' }]))
  assert.equal(wa.sends.length, 1)
})

test('adapter: allGroups caches metadata on demand and clears names/cache on detach', async () => {
  const { a, wa, mai, emit } = setup({ groups: [], allGroups: true })
  let calls = 0
  wa.groupMetadata = async (g: string) => {
    calls++
    return { subject: calls === 1 ? `Group ${g}` : `Renamed ${g}`, participants: [{ id: BOT }, { id: HUMAN }] }
  }

  await emit([msg('M1', C, 'first')])
  assert.equal(mai.frames[0].message_info.group_info.group_name, `Group ${C}`)
  assert.equal(calls, 1)

  // Non-group JID is not fetched by the cache.
  assert.equal(await a.cachedGroupMetadata(HUMAN), undefined)
  assert.equal(calls, 1)

  // detach() clears cache and names so next inbound message gets the updated name.
  a.detach()
  a.attach(wa)
  await emit([msg('M2', C, 'second')])
  assert.equal(mai.frames[1].message_info.group_info.group_name, `Renamed ${C}`)
  assert.equal(calls, 2)
})

test('live: allGroups connects without preloading groups and logs groups=all', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mwa-all-groups-'))
  const authDir = join(root, 'auth')
  const stateDir = join(root, 'state')
  const cfg = loadConfig({
    ...BASE,
    WA_GROUPS: '*',
    WA_AUTH_DIR: authDir,
    WA_STATE_DIR: stateDir,
  })
  const logs: Record<string, unknown>[] = []
  const ev = new EventEmitter()
  let metaCalls = 0
  const sock = {
    ev,
    user: { id: BOT, lid: SELF_LID },
    authState: { creds: { registered: true } },
    groupMetadata: async (g: string) => {
      metaCalls++
      return { subject: `Group ${g}`, participants: [{ id: BOT }] }
    },
    sendMessage: async () => undefined,
    end: () => {},
  }
  const mai = {
    connected: true,
    send: async () => {},
    start: () => {},
    stop: async () => {},
  }

  const live = await runLive(
    cfg,
    {
      useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
      makeWASocket: () => sock,
      maiClient: () => mai,
      drainMs: 10,
      closeGraceMs: 10,
    },
    (event, f) => logs.push({ event, ...f }),
  )

  ev.emit('connection.update', { connection: 'open' })
  await waitFor(() => logs.some(l => l.event === 'whatsapp-open'), 'whatsapp-open')
  assert.equal(metaCalls, 0)
  const openLog = logs.find(l => l.event === 'whatsapp-open')
  assert.equal(openLog?.groups, 'all')

  await live.stop()
  await live.done
})
