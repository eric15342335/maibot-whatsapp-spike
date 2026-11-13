import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listGroups } from '../src/groups.ts'
import { blocked } from './guard.ts'
import { A, B, BOT } from './helpers.ts'

type Fake = EventEmitter & {
  ev: EventEmitter
  user?: { id: string }
  authState: { creds: { registered: boolean } }
  ended: number
  pairingFor: string[]
  sent: number
  requestPairingCode(phone: string): Promise<string>
  groupFetchAllParticipating(): Promise<Record<string, { subject?: string; participants?: unknown[] }>>
  end(): void
}

function fake(registered: boolean): Fake {
  const s = new EventEmitter() as Fake
  s.ev = new EventEmitter()
  s.authState = { creds: { registered } }
  s.ended = 0
  s.pairingFor = []
  s.sent = 0
  s.requestPairingCode = async phone => {
    s.pairingFor.push(phone)
    return 'ABCD-EFGH'
  }
  s.groupFetchAllParticipating = async () => ({
    [B]: { subject: 'Zeta', participants: [1, 2, 3] },
    [A]: { subject: 'Alpha', participants: [1] },
  })
  s.end = () => {
    s.ended++
  }
  return s
}

function run(socks: Fake[], timeoutMs = 2000) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-groups-'))
  const lines: string[] = []
  const codes: string[] = []
  const events: string[] = []
  let saves = 0
  let i = 0
  const result = listGroups(
    { botJid: BOT, authDir: join(dir, 'auth'), timeoutMs },
    {
      useMultiFileAuthState: async () => ({
        state: {},
        saveCreds: async () => {
          saves++
        },
      }),
      makeWASocket: () => socks[i++]!,
      onPairingCode: c => codes.push(c),
    },
    e => events.push(e),
    l => lines.push(l),
  )
  return { result, lines, codes, events, dir, saves: () => saves }
}

const tick = () => new Promise(r => setImmediate(r))

test('list-groups: pairs, survives the post-pairing restart, prints groups sorted by name, sends nothing', async () => {
  const first = fake(false)
  const second = fake(true)
  const r = run([first, second])
  await tick()
  first.ev.emit('connection.update', { qr: 'q' })
  await tick()
  first.ev.emit('creds.update')
  first.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  })
  await tick()
  second.user = { id: '900:3@s.whatsapp.net' }
  second.ev.emit('connection.update', { connection: 'open' })
  assert.equal(await r.result, 0)
  assert.deepEqual(r.codes, ['ABCD-EFGH'])
  assert.deepEqual(first.pairingFor, ['900'])
  assert.deepEqual(r.lines, ['WA_GROUPS id\tmembers\tname', `${A}\t1\tAlpha`, `${B}\t3\tZeta`])
  assert.equal(second.ended, 1)
  assert.equal(r.saves(), 1)
  if (process.platform !== 'win32') assert.equal(statSync(join(r.dir, 'auth')).mode & 0o777, 0o700)
  assert.equal(blocked.length, 0)
})

test('list-groups: wrong account, other close codes and timeouts fail without listing', async () => {
  const wrong = fake(true)
  const r1 = run([wrong])
  await tick()
  wrong.user = { id: '901@s.whatsapp.net' }
  wrong.ev.emit('connection.update', { connection: 'open' })
  assert.equal(await r1.result, 1)
  assert.deepEqual(r1.lines, [])
  assert.ok(r1.events.includes('identity-mismatch'))

  const closed = fake(true)
  const r2 = run([closed])
  await tick()
  closed.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  })
  assert.equal(await r2.result, 1)

  const r3 = run([fake(true)], 20)
  assert.equal(await r3.result, 1)
  assert.ok(r3.events.includes('timeout'))
})
