// A send that times out is uncertain, but the adapter keeps watching the promise for a late result.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { A, BOT, K, NOW, NOW_S, SELF_LID, frame, msg, setup, waitFor } from './helpers.ts'
import { Store } from '../src/store.ts'

type Deferred = { resolve: (m: any) => void; reject: (e: Error) => void }

/** Makes the first sendMessage hang until the test settles it. Later calls go to `then`. */
function hangFirst(wa: ReturnType<typeof setup>['wa'], then?: (n: number) => Promise<any>) {
  const real = wa.sendMessage
  const d = {} as Deferred
  let calls = 0
  wa.sendMessage = (g: string, content: any, opts?: any) => {
    calls++
    if (calls === 1) {
      wa.sends.push({ g, content, opts: opts ?? {} })
      return new Promise((resolve, reject) => Object.assign(d, { resolve, reject }))
    }
    return then ? then(calls) : real(g, content, opts)
  }
  return { d, calls: () => calls }
}
const tick = () => new Promise(r => setTimeout(r, 30))
const events = (logs: Record<string, unknown>[], e: string) => logs.filter(l => l.event === e)
const f1 = () => frame('late-1', A, [{ type: 'text', data: 'secret body' }])

test('hang then fail: exactly one retry, recorded as sent', async () => {
  const { wa, out, a, store, logs } = setup({ sendTimeoutMs: 20 })
  const h = hangFirst(wa)
  await out(f1())
  assert.equal(store.outbound(`${A}|late-1`)?.status, 'uncertain')
  h.d.reject(new Error('Connection Closed'))
  await waitFor(() => store.outbound(`${A}|late-1`)?.status === 'sent', 'retry sent')
  await a.idle()
  assert.equal(h.calls(), 2)
  assert.equal(wa.sends.length, 2)
  assert.ok(store.outbound(`${A}|late-1`)?.retried)
  assert.deepEqual(
    ['send-uncertain', 'send-failed-late', 'send-retry', 'sent'].map(e => events(logs, e).length),
    [1, 1, 1, 1],
  )
  assert.equal(events(logs, 'sent')[0]!.retry, true)
  assert.ok(!JSON.stringify(logs).includes('secret body'))
  // The same frame again is a duplicate, never a second retry.
  await out(f1())
  assert.equal(h.calls(), 2)
})

test('hang then succeed: real id recorded, no retry, later quote resolves', async () => {
  const { wa, out, a, store, logs, emit, mai } = setup({ sendTimeoutMs: 20 })
  const h = hangFirst(wa)
  await out(f1())
  h.d.resolve(msg('LATE1', A, 'secret body', { fromMe: true, participant: BOT }))
  await waitFor(() => store.outbound(`${A}|late-1`)?.status === 'sent', 'late sent')
  await tick()
  await a.idle()
  assert.equal(store.outbound(`${A}|late-1`)?.actual, K(A, BOT, 'LATE1'))
  assert.equal(h.calls(), 1)
  assert.deepEqual(events(logs, 'sent-late'), [
    { event: 'sent-late', group: A, mentions: 0, quoted: false, latency_ms: 0, queue_ms: 0 },
  ])
  assert.equal(events(logs, 'send-retry').length, 0)
  assert.ok(!JSON.stringify(logs).includes('secret body'))
  // MaiBot quotes it by its own id, and a human quotes it on WhatsApp.
  await out(
    frame('late-2', A, [
      { type: 'reply', data: 'late-1' },
      { type: 'text', data: 'again' },
    ]),
  )
  assert.equal(wa.sends.at(-1)!.opts.quoted.key.id, 'LATE1')
  await emit([
    msg('in9', A, '', {
      message: { extendedTextMessage: { text: 'hi', contextInfo: { stanzaId: 'LATE1', participant: SELF_LID } } },
    }),
  ])
  assert.ok(JSON.stringify(mai.frames.at(-1)).includes('"late-1"'), 'the quote reaches MaiBot as its own id')
})

test('late result without a usable id stays uncertain', async () => {
  const { wa, out, a, store, logs } = setup({ sendTimeoutMs: 20 })
  const h = hangFirst(wa)
  await out(f1())
  h.d.resolve(undefined)
  await tick()
  await a.idle()
  assert.equal(store.outbound(`${A}|late-1`)?.status, 'uncertain')
  assert.equal(h.calls(), 1)
  assert.ok(logs.some(l => l.event === 'send-uncertain' && l.reason === 'late-no-confirmed-id'))
})

test('hang then fail: no retry when stale, killed or WhatsApp is down', async () => {
  const kill = join(mkdtempSync(join(tmpdir(), 'wa-late-')), 'KILL')
  let t = 0
  const s = setup({ sendTimeoutMs: 20, killFile: kill, now: () => 1794560000_000 + t })
  const h = hangFirst(s.wa)
  await s.out(f1())
  t = 700_000 // older than the 10 minute floor of isStale
  h.d.reject(new Error('x'))
  await tick()
  await s.a.idle()
  assert.equal(h.calls(), 1)
  assert.equal(s.store.outbound(`${A}|late-1`)?.status, 'failed')
  assert.deepEqual(events(s.logs, 'send-retry-skipped'), [{ event: 'send-retry-skipped', reason: 'stale' }])

  const k = setup({ sendTimeoutMs: 20, killFile: kill })
  const hk = hangFirst(k.wa)
  await k.out(f1())
  writeFileSync(kill, '')
  hk.d.reject(new Error('x'))
  await tick()
  await k.a.idle()
  assert.equal(hk.calls(), 1)
  assert.deepEqual(events(k.logs, 'send-retry-skipped')[0], { event: 'send-retry-skipped', reason: 'kill-switch' })

  const d = setup({ sendTimeoutMs: 20 })
  const hd = hangFirst(d.wa)
  await d.out(f1())
  d.a.detach()
  hd.d.reject(new Error('Connection Closed'))
  await tick()
  await d.a.idle()
  assert.equal(hd.calls(), 1)
  assert.deepEqual(events(d.logs, 'send-retry-skipped')[0], { event: 'send-retry-skipped', reason: 'whatsapp-down' })
})

test('hang then fail after a reconnect: the retry goes out on the new socket', async () => {
  const { wa, out, a, store } = setup({ sendTimeoutMs: 20 })
  const h = hangFirst(wa)
  await out(f1())
  a.detach()
  const wa2 = setup().wa
  a.attach(wa2)
  h.d.reject(new Error('Connection Closed'))
  await waitFor(() => store.outbound(`${A}|late-1`)?.status === 'sent', 'retry on new socket')
  assert.equal(wa2.sends.length, 1)
  assert.equal(h.calls(), 1)
})

test('the retry failing or timing out never causes a second retry', async () => {
  const a1 = setup({ sendTimeoutMs: 20 })
  const h1 = hangFirst(a1.wa, async () => {
    throw new Error('again')
  })
  await a1.out(f1())
  h1.d.reject(new Error('x'))
  await waitFor(() => h1.calls() === 2, 'retry call')
  await tick()
  await a1.a.idle()
  assert.equal(h1.calls(), 2)
  assert.equal(a1.store.outbound(`${A}|late-1`)?.status, 'uncertain')
  assert.ok(a1.store.outbound(`${A}|late-1`)?.retried)

  const a2 = setup({ sendTimeoutMs: 20 })
  let rej!: (e: Error) => void
  const h2 = hangFirst(a2.wa, () => new Promise((_, r) => (rej = r)))
  await a2.out(f1())
  h2.d.reject(new Error('x'))
  await waitFor(() => h2.calls() === 2, 'retry call')
  await tick() // the retry times out
  rej(new Error('late again'))
  await tick()
  await a2.a.idle()
  assert.equal(h2.calls(), 2)
  assert.equal(a2.store.outbound(`${A}|late-1`)?.status, 'uncertain')
})

test('restart in between: the old record is never retried and old-socket results do no harm', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-late-'))
  const s1 = setup({ dir, sendTimeoutMs: 20 })
  const h = hangFirst(s1.wa)
  await s1.out(f1())
  s1.a.detach() // the process is gone
  const s2 = setup({ dir })
  await s2.out(f1())
  assert.equal(s2.wa.sends.length, 0)
  assert.equal(s2.store.outbound(`${A}|late-1`)?.status, 'uncertain')
  h.d.reject(new Error('Connection Closed')) // the old socket reports late
  await tick()
  await s1.a.idle()
  await s2.a.idle()
  assert.equal(s2.wa.sends.length, 0)
  assert.equal(h.calls(), 1)
  // A restart after the failure was recorded does not retry either.
  const s3 = setup({ dir })
  await s3.out(f1())
  assert.equal(s3.wa.sends.length, 0)
  assert.equal(s3.logs.filter(l => l.reason === 'duplicate').length, 1)
})

test('late result after detach is recorded harmlessly', async () => {
  const s = setup({ sendTimeoutMs: 20 })
  const h = hangFirst(s.wa)
  await s.out(f1())
  s.a.detach()
  h.d.resolve(msg('LATE9', A, 'x', { fromMe: true, participant: BOT }))
  await waitFor(() => s.store.outbound(`${A}|late-1`)?.status === 'sent', 'late sent')
  assert.equal(h.calls(), 1)
})

test('the retried flag survives a state reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-late-'))
  const st = new Store(dir, BOT)
  st.setOutbound('k', 'reserved', undefined, true)
  st.setOutbound('k', 'uncertain')
  st.save()
  assert.equal(new Store(dir, BOT).outbound('k')?.retried, true)
})

// Reply latency fields: whole milliseconds, numbers only.
test('sent carries latency_ms and queue_ms from the frame time and the arrival time', async () => {
  let t = NOW
  const { out, logs, wa } = setup({ now: () => t })
  const fr = frame('lat-1', A, [{ type: 'text', data: 'secret body' }], { time: NOW_S - 12.5 })
  const real = wa.sendMessage
  wa.sendMessage = async (g: string, content: any, opts?: any) => {
    t += 800 // WhatsApp takes 0.8 s to confirm
    return real(g, content, opts)
  }
  await out(fr)
  const s = events(logs, 'sent')[0]!
  assert.equal(s.latency_ms, 13300)
  assert.equal(s.queue_ms, 800)
  assert.ok(!('since_inbound_ms' in s))
  for (const [k, v] of Object.entries(s)) if (k !== 'event' && k !== 'group') assert.notEqual(typeof v, 'string', k)
  for (const [k, v] of Object.entries(s)) if (k.endsWith('_ms')) assert.ok(Number.isInteger(v) && (v as number) >= 0)
})

test('latency fields clamp at 0 when the frame time is ahead of the clock', async () => {
  const { out, logs } = setup()
  await out(frame('lat-2', A, [{ type: 'text', data: 'hi' }], { time: NOW_S + 3 }))
  const s = events(logs, 'sent')[0]!
  assert.equal(s.latency_ms, 0)
  assert.equal(s.queue_ms, 0)
})

test('sent-late reflects the late confirmation time', async () => {
  let t = NOW
  const { wa, out, store, logs } = setup({ sendTimeoutMs: 20, now: () => t })
  const h = hangFirst(wa)
  await out(frame('lat-3', A, [{ type: 'text', data: 'hi' }], { time: NOW_S - 2 }))
  t += 60_000
  h.d.resolve(msg('LATE3', A, 'hi', { fromMe: true, participant: BOT }))
  await waitFor(() => store.outbound(`${A}|lat-3`)?.status === 'sent', 'late sent')
  const s = events(logs, 'sent-late')[0]!
  assert.equal(s.latency_ms, 62_000)
  assert.equal(s.queue_ms, 60_000)
  assert.ok(!JSON.stringify(logs).includes('hi"'))
})
