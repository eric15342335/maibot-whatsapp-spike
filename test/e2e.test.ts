// Runs the actual MaiBot host gateway (/maim/<id>/ws), its Unix-socket IPC and the actual maim_message server.
// The brain and the Baileys socket are fakes. Messages are real protobuf objects. Everything binds to loopback.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { Adapter } from '../src/adapter.ts'
import { DEFAULT_LIMITS } from '../src/config.ts'
import { MaiClient } from '../src/maibot.ts'
import { Store } from '../src/store.ts'
import { A, B, BOT, HUMAN, HUMAN_LID, K, SELF_LID, ext, fakeWa, msg } from './helpers.ts'

// Ask the OS for a free loopback port, so the test talks only to its own fixture.
const PORT = await new Promise<number>(resolve => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as { port: number }
    s.close(() => resolve(port))
  })
})
const BASE = `http://127.0.0.1:${PORT}`
const GATEWAY_URL = `ws://127.0.0.1:${PORT}/maim/${'a'.repeat(32)}/ws`
const observed = () => fetch(`${BASE}/observed`).then(r => r.json() as Promise<{ received: any[]; echoes: any[] }>)
const now = () => Math.floor(Date.now() / 1000)
const post = (body: object) =>
  fetch(`${BASE}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(r => r.json() as Promise<{ sent: boolean }>)

async function until<T>(fn: () => Promise<T | false> | T | false, what: string): Promise<T> {
  for (let i = 0; i < 250; i++) {
    const v = await fn()
    if (v) return v
    await sleep(20)
  }
  throw new Error('timeout: ' + what)
}

test('actual gateway: ambient, reactive quote+mention, proactive push, bot quote, isolation', async t => {
  const server = spawn('python', ['test/fixtures/server.py'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Only what the fixture needs. The runner's other variables stay out of the child.
    env: {
      PATH: process.env.PATH,
      PYTHONPATH: process.env.PYTHONPATH,
      PYTHONDONTWRITEBYTECODE: '1',
      TEST_PORT: String(PORT),
    },
  })
  let stderr = ''
  server.stderr.on('data', b => {
    stderr += b
  })
  t.after(async () => {
    server.kill()
    await once(server, 'exit').catch(() => {})
  })
  await until(async () => {
    if (server.exitCode !== null) throw new Error('fixture exited: ' + stderr)
    try {
      return await observed()
    } catch {
      return false
    }
  }, 'fixture start ' + stderr)

  // Wrong token is rejected by the real auth path (1008) and treated as fatal.
  let fatal = ''
  const bad = new MaiClient({
    url: GATEWAY_URL,
    token: 'wrong-token',
    onFrame: () => {},
    onFatal: r => {
      fatal = r
    },
  })
  bad.start()
  await until(() => fatal, 'auth rejection')
  assert.equal(fatal, 'maibot-auth-rejected')

  const store = new Store(null, BOT, { selfLid: SELF_LID })
  const wa = fakeWa()
  let adapter!: Adapter
  const rejects: string[] = []
  const mai = new MaiClient({
    url: GATEWAY_URL,
    token: 'test-token',
    onFrame: d => adapter.onFrame(d),
    minBackoffMs: 50,
  })
  adapter = new Adapter({
    ...DEFAULT_LIMITS,
    sendMinIntervalMs: 0,
    account: BOT,
    groups: [A, B],
    store,
    mai,
    sleep: async () => {},
    log: (event, f) => {
      if (event === 'reject') rejects.push(String(f?.reason))
    },
  })
  adapter.attach(wa)
  adapter.sendsEnabled.add(A)
  adapter.sendsEnabled.add(B)
  mai.start()
  t.after(() => mai.stop())
  await until(() => mai.connected, 'maibot connect')
  const emit = async (m: ReturnType<typeof msg>[]) => {
    wa.ev.emit('messages.upsert', { type: 'notify', messages: m })
    await adapter.idle()
  }

  // Ambient messages reach MaiBot (no mention required); same stanza id in two groups stays isolated.
  await emit([msg('shared', A, '普通群消息', { ts: now() }), msg('shared', B, 'ordinary English chat', { ts: now() })])
  let s = await until(async () => {
    const o = await observed()
    return o.received.length === 2 && o
  }, 'ambient')
  assert.deepEqual(
    s.received.map(r => r.message_info.message_id).toSorted(),
    [K(A, HUMAN, 'shared'), K(B, HUMAN, 'shared')].toSorted(),
  )
  assert.ok(s.received.every(r => r.account_id === BOT))
  assert.equal(wa.sends.length, 0)

  // Reactive: LID-addressed sender with participantAlt, mentions the bot via its LID.
  await emit([
    msg('cmd', A, '', {
      participant: HUMAN_LID,
      participantAlt: HUMAN,
      ts: now(),
      message: ext('测试回复', { stanzaId: 'shared', participant: HUMAN, mentionedJid: [SELF_LID] }),
    }),
  ])
  await until(() => wa.sends.length === 1, 'reactive send')
  s = await observed()
  assert.equal(s.received[2].message_info.user_info.user_id, HUMAN)
  assert.deepEqual(s.received[2].message_segment.data, [
    { type: 'reply', data: K(A, HUMAN, 'shared') },
    { type: 'at', data: BOT },
    { type: 'text', data: '测试回复' },
  ])
  assert.equal(wa.sends[0]!.g, A)
  assert.deepEqual(
    wa.sends[0]!.content,
    { text: '@321 鲸鱼收到！', mentions: [HUMAN_LID] },
    'mention keeps LID addressing of the group',
  )
  assert.equal(wa.sends[0]!.opts.quoted.key.id, 'cmd')
  assert.deepEqual(s.echoes, [], 'no message_id_echo: MaiBot would rename only its database copy')

  // Proactive push from MaiBot through the actual server. Only allowlisted group B receives it.
  const pushed = {
    message_info: {
      platform: 'whatsapp',
      message_id: 'proactive',
      time: now(),
      group_info: { platform: 'whatsapp', group_id: B, group_name: '测试群B' },
      user_info: { platform: 'whatsapp', user_id: BOT, user_nickname: '小鲸' },
    },
    message_segment: { type: 'seglist', data: [{ type: 'text', data: '主动搭话' }] },
  }
  assert.equal((await post(pushed)).sent, true)
  await until(() => wa.sends.length === 2, 'proactive')
  assert.deepEqual([wa.sends[1]!.g, wa.sends[1]!.content.text], [B, '主动搭话'])
  // Same id again: no second post. Blocked group: nothing.
  assert.equal((await post(pushed)).sent, true)
  assert.equal(
    (
      await post({
        ...pushed,
        message_info: {
          ...pushed.message_info,
          message_id: 'blocked',
          group_info: { platform: 'whatsapp', group_id: '120363000003@g.us', group_name: 'x' },
        },
      })
    ).sent,
    true,
  )
  await until(() => rejects.includes('duplicate') && rejects.includes('group'), 'duplicate and blocked rejected')
  await adapter.idle()
  assert.equal(wa.sends.length, 2)

  // Human quotes the bot's message: the reply id is the id MaiBot assigned to that message.
  await emit([msg('quote-bot', A, '', { ts: now(), message: ext('回鱼', { stanzaId: 'OUT1', participant: BOT }) })])
  s = await until(async () => {
    const o = await observed()
    return o.received.length === 4 && o
  }, 'bot quote')
  assert.equal(s.received[3].message_segment.data[0].data, 'mai-1')
})
