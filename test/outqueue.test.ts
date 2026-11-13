import test from 'node:test'
import assert from 'node:assert/strict'
import { A, B, C, HUMAN, NOW_S, frame, msg, setup, waitFor } from './helpers.ts'

const T = (id: string) => [{ type: 'text', data: id }]
const pframe = (id: string, user: string) => ({
  message_info: {
    platform: 'whatsapp',
    message_id: id,
    time: NOW_S,
    receiver_info: { user_info: { platform: 'whatsapp', user_id: user } },
  },
  message_segment: { type: 'seglist', data: T(id) },
})

/** Make sends to `group` wait until `release()` is called. Other chats send normally. */
function hangGroup(wa: ReturnType<typeof setup>['wa'], group: string) {
  const real = wa.sendMessage
  let release!: () => void
  const gate = new Promise<void>(r => (release = r))
  wa.sendMessage = async (g, content, opts) => {
    if (g === group) await gate
    return real(g, content, opts)
  }
  return () => release()
}

test('a send stalled in one group does not delay another group or a private chat', async () => {
  const { a, wa, emit } = setup({ privateChats: true, groups: [A, B], sendTimeoutMs: 60_000 })
  await emit([msg('d1', HUMAN, 'hi')])
  const release = hangGroup(wa, A)
  a.onFrame(JSON.stringify(frame('s1', A, T('a1'))))
  a.onFrame(JSON.stringify(frame('s2', B, T('b1'))))
  a.onFrame(JSON.stringify(pframe('s3', HUMAN)))
  await waitFor(() => wa.sends.length === 2, 'B and the private chat sent')
  assert.deepEqual(wa.sends.map(s => s.g).toSorted(), [B, HUMAN].toSorted())
  release()
  await a.idle()
  assert.equal(wa.sends.length, 3)
})

test('order inside one chat stays first in, first out, even while another chat stalls', async () => {
  const { a, wa } = setup({ sendTimeoutMs: 60_000 })
  const release = hangGroup(wa, B)
  a.onFrame(JSON.stringify(frame('o0', B, T('b0'))))
  for (const id of ['o1', 'o2', 'o3']) a.onFrame(JSON.stringify(frame(id, A, T(id))))
  await waitFor(() => wa.sends.length === 3, 'chat A sent three')
  assert.deepEqual(
    wa.sends.map(s => s.content.text),
    ['o1', 'o2', 'o3'],
  )
  release()
  await a.idle()
  assert.equal(wa.sends.length, 4)
})

test('the queue cap of 100 counts frames across all chats', async () => {
  const { a, wa, logs } = setup({ groups: [A, B, C], sendTimeoutMs: 60_000, sendMaxPerMinute: 60 })
  a.sendsEnabled.add(C)
  const groups = [A, B, C]
  const releases = groups.map(g => hangGroup(wa, g))
  const accepted: boolean[] = []
  for (let i = 0; i < 101; i++) accepted.push(a.onFrame(JSON.stringify(frame(`c${i}`, groups[i % 3]!, T('x')))))
  assert.equal(accepted.filter(Boolean).length, 100)
  assert.equal(accepted[100], false)
  assert.equal(a.dropped.queue, 1)
  assert.deepEqual(
    logs.filter(l => l.event === 'drop'),
    [{ event: 'drop', reason: 'queue-full' }],
  )
  for (const r of releases) r()
  await a.idle()
})

test('the per-minute cap is shared by all chats', async () => {
  const { a, wa } = setup({ sendMaxPerMinute: 2 })
  for (const [i, g] of [A, B, A].entries()) a.onFrame(JSON.stringify(frame(`m${i}`, g, T('x'))))
  await a.idle()
  assert.equal(wa.sends.length, 2)
  assert.equal(a.dropped.rate, 1)
})

test('the minimum interval is shared: concurrent chats reserve separate slots', async () => {
  const { a, wa, sleeps } = setup({ groups: [A, B, C], sendMinIntervalMs: 1500 })
  a.sendsEnabled.add(C)
  for (const [i, g] of [A, B, C].entries()) a.onFrame(JSON.stringify(frame(`i${i}`, g, T('x'))))
  await a.idle()
  assert.equal(wa.sends.length, 3)
  assert.deepEqual(sleeps, [1500, 3000])
})

test('a chat queue is removed when it is empty', async () => {
  const { a } = setup()
  a.onFrame(JSON.stringify(frame('e1', A, T('x'))))
  a.onFrame(JSON.stringify(frame('e2', B, T('x'))))
  a.onFrame('not json')
  assert.equal(a.chatQueues, 3)
  await a.idle()
  assert.equal(a.chatQueues, 0)
})
