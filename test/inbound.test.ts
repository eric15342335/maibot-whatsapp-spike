import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WAMessage } from 'baileys'
import { Store } from '../src/store.ts'
import { A, B, BOT, C, HUMAN, HUMAN_LID, K, LID_ONLY, NOW_S, OTHER, SELF_LID, ext, msg, setup } from './helpers.ts'

test('ambient group message reaches planner boundary with full legacy schema', async () => {
  const { mai, emit } = setup()
  await emit([msg('m1', A, '普通群消息 hello')])
  assert.equal(mai.frames.length, 1)
  const f = mai.frames[0]
  assert.equal(f.account_id, BOT)
  assert.deepEqual(f.message_info, {
    platform: 'whatsapp',
    message_id: K(A, HUMAN, 'm1'),
    time: NOW_S,
    group_info: { platform: 'whatsapp', group_id: A, group_name: '测试群A' },
    user_info: { platform: 'whatsapp', user_id: HUMAN, user_nickname: '阿岚', user_cardname: null },
    additional_config: { platform_io_account_id: BOT },
  })
  assert.deepEqual(f.message_segment, { type: 'seglist', data: [{ type: 'text', data: '普通群消息 hello' }] })
})

test('extended text with mentions of self (via LID) and another member', async () => {
  const { mai, emit } = setup()
  await emit([msg('m2', A, '', { message: ext('@999 @222 在吗', { mentionedJid: [SELF_LID, OTHER, SELF_LID] }) })])
  assert.deepEqual(mai.frames[0].message_segment.data, [
    { type: 'at', data: BOT },
    { type: 'at', data: OTHER },
    { type: 'text', data: '在吗' },
  ])
})

test('participantAlt links LID to PN; later PN-addressed message is the same user', async () => {
  const { mai, emit, store } = setup()
  await emit([msg('l1', A, 'lid addressed', { participant: HUMAN_LID, participantAlt: HUMAN })])
  await emit([msg('p1', A, 'pn addressed', { participant: HUMAN })])
  assert.deepEqual(
    mai.frames.map(f => f.message_info.user_info.user_id),
    [HUMAN, HUMAN],
  )
  // Conflicting pair is refused; identity stays unchanged.
  await emit([msg('l2', A, 'conflict', { participant: HUMAN_LID, participantAlt: OTHER })])
  assert.equal(store.conflicts, 1)
  assert.equal(mai.frames[2].message_info.user_info.user_id, HUMAN)
  assert.equal(store.canonical(OTHER), OTHER)
})

test('LID seen first stays stable after a later verified mapping; no digit inference', async () => {
  const { mai, emit, wa, store } = setup()
  await emit([msg('x1', A, 'a', { participant: LID_ONLY })])
  await emit([msg('x2', A, 'b', { participant: '555@s.whatsapp.net' })])
  assert.deepEqual(
    mai.frames.map(f => f.message_info.user_info.user_id),
    [LID_ONLY, '555@s.whatsapp.net'],
  )
  // Both ids were already used as separate people, so a later official mapping does not merge them.
  wa.ev.emit('lid-mapping.update', { lid: LID_ONLY, pn: '555@s.whatsapp.net' })
  assert.equal(store.conflicts, 1)
  // Fresh LID first, mapping later: PN joins the LID identity.
  await emit([msg('y1', A, 'c', { participant: '777@lid' })])
  wa.ev.emit('lid-mapping.update', { lid: '777@lid', pn: '777@s.whatsapp.net' })
  await emit([msg('y2', A, 'd', { participant: '777@s.whatsapp.net' })])
  assert.deepEqual(
    mai.frames.slice(2).map(f => f.message_info.user_info.user_id),
    ['777@lid', '777@lid'],
  )
})

test('every ignored input logs a drop line with its reason: history, DMs, other groups, malformed, edits, reactions, stale', async () => {
  const { mai, emit, a, logs } = setup()
  await emit([
    msg('bad-fromme', A, 'mismatched pn', { fromMe: true, participant: HUMAN }),
    msg('dm', HUMAN, 'dm'),
    msg('blocked', C, 'other group'),
    msg('bad id!', A, 'bad id'),
    msg('nop', A, 'no participant', { participant: 'not-a-jid' }),
    msg('edit', A, '', { message: { protocolMessage: { type: 14 } } }),
    msg('edit2', A, '', { message: { editedMessage: { message: { conversation: 'secret edit' } } } }),
    msg('react', A, '', { message: { reactionMessage: { text: '👍' } } }),
    msg('loc', A, '', { message: { locationMessage: { degreesLatitude: 22.3 } } }),
    msg('mixed', A, '', { message: { conversation: 'x', imageMessage: {} } }),
    msg('empty', A, '   '),
    msg('old', A, 'stale', { ts: NOW_S - 121 }),
    msg('future', A, 'future', { ts: NOW_S + 3600 }),
    msg('status', 'status@broadcast', 'status post'),
  ])
  await emit([msg('hist', A, 'history'), msg('hist2', A, 'history')], 'append')
  // Baileys echoes each bot send as an append upsert. An echo is not a dropped message, so it is not counted.
  await emit([msg('echo', A, 'reply', { fromMe: true, participant: BOT })], 'append')
  await emit([msg('echo2', A, 'reply', { fromMe: true, participant: BOT }), msg('hist3', A, 'history')], 'append')
  for (const bad of [null, {}, { type: 'notify' }, { type: 'notify', messages: [null, { key: null }] }]) {
    await a.receive(bad)
  }
  assert.equal(mai.frames.length, 0)
  assert.equal(a.dropped.stale, 1)
  assert.deepEqual(
    logs.filter(l => l.event === 'drop'),
    [
      { event: 'drop', reason: 'foreign-from-me', group: A },
      { event: 'drop', reason: 'private-off', chat: 'private' },
      { event: 'drop', reason: 'group-not-allowed', group: C },
      { event: 'drop', reason: 'bad-id' },
      { event: 'drop', reason: 'not-a-user', group: A },
      { event: 'drop', reason: 'unsupported', group: A, type: 'protocolMessage' },
      { event: 'drop', reason: 'unsupported', group: A, type: 'editedMessage' },
      { event: 'drop', reason: 'unsupported', group: A, type: 'reactionMessage' },
      { event: 'drop', reason: 'unsupported', group: A, type: 'locationMessage' },
      { event: 'drop', reason: 'unsupported', group: A, type: 'mixed' },
      { event: 'drop', reason: 'empty', group: A },
      { event: 'drop', reason: 'stale', group: A },
      { event: 'drop', reason: 'bad-time', group: A },
      { event: 'drop', reason: 'status' },
      { event: 'drop', reason: 'not-notify', count: 2 },
      { event: 'drop', reason: 'not-notify', count: 1 },
      { event: 'drop', reason: 'bad-id' },
      { event: 'drop', reason: 'bad-id' },
    ],
  )
  assert.ok(!JSON.stringify(logs).includes('secret'), 'no message text in logs')
})

test('disappearing, view-once and long texts reach MaiBot like ordinary ones (the Bot Test incident)', async () => {
  const { mai, emit, logs } = setup()
  const timer = { expiration: 604800, ephemeralSettingTimestamp: NOW_S - 100, disappearingMode: { initiator: 0 } }
  await emit([
    // A group with disappearing messages on: every message carries contextInfo.expiration.
    msg('exp', A, '', {
      message: { extendedTextMessage: { text: 'bot test', contextInfo: timer }, messageContextInfo: {} },
    }),
    msg('eph', A, '', {
      message: { ephemeralMessage: { message: { extendedTextMessage: { text: '限时', contextInfo: timer } } } },
    }),
    msg('vo', A, '', { message: { viewOnceMessage: { message: { conversation: '一次' } } } }),
    msg('long', A, 'x'.repeat(4001)),
  ])
  assert.deepEqual(
    mai.frames.map(f => f.message_segment.data),
    [
      [{ type: 'text', data: 'bot test' }],
      [{ type: 'text', data: '限时' }],
      [{ type: 'text', data: '一次' }],
      [{ type: 'text', data: 'x'.repeat(4001) }],
    ],
  )
  assert.equal(logs.filter(l => l.event === 'inbound' && l.group === A).length, 4)
  assert.equal(logs.filter(l => l.event === 'drop').length, 0)
})

test('an exact repeat of a forwarded message logs a duplicate drop', async () => {
  const { emit, logs } = setup()
  const same = msg('d1', A, 'one')
  await emit([same, same])
  assert.deepEqual(
    logs.filter(l => l.event === 'drop'),
    [{ event: 'drop', reason: 'duplicate', group: A }],
  )
})

test('duplicate stanza ids across groups and senders stay isolated; exact repeats deduped', async () => {
  const { mai, emit } = setup()
  const same = msg('dup', A, 'one')
  await emit([same, same, msg('dup', B, 'two'), msg('dup', A, 'three', { participant: OTHER })])
  await emit([same])
  assert.deepEqual(
    mai.frames.map(f => f.message_info.message_id),
    [K(A, HUMAN, 'dup'), K(B, HUMAN, 'dup'), K(A, OTHER, 'dup')],
  )
})

test('quotes: same-group known target only; unknown or cross-group quotes dropped', async () => {
  const { mai, emit } = setup()
  await emit([msg('q0', A, 'original'), msg('qb', B, 'in B')])
  await emit([
    msg('q1', A, '', { message: ext('reply ok', { stanzaId: 'q0', participant: HUMAN }) }),
    msg('q2', A, '', { message: ext('unknown', { stanzaId: 'nope', participant: HUMAN }) }),
    msg('q3', A, '', { message: ext('other group remote', { stanzaId: 'qb', participant: HUMAN, remoteJid: B }) }),
    msg('q4', A, '', { message: ext('B id in A', { stanzaId: 'qb', participant: HUMAN }) }),
  ])
  const segs = mai.frames.slice(2).map(f => f.message_segment.data)
  assert.deepEqual(segs[0], [
    { type: 'reply', data: K(A, HUMAN, 'q0') },
    { type: 'text', data: 'reply ok' },
  ])
  for (const s of segs.slice(1))
    assert.deepEqual(
      s.map((x: any) => x.type),
      ['text'],
    )
})

test('PN-addressed sender with LID alt is linked, and the pair is saved even when the message is dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-alt-'))
  const { mai, emit } = setup({ dir })
  await emit([msg('i1', A, '', { participant: HUMAN, participantAlt: HUMAN_LID, message: { reactionMessage: {} } })])
  assert.equal(mai.frames.length, 0, 'reaction dropped')
  assert.equal(new Store(dir, BOT).pairOf(HUMAN_LID), HUMAN, 'pair persisted before the drop')
  await emit([msg('p2', A, 'pn', { participant: HUMAN, participantAlt: HUMAN_LID })])
  await emit([msg('l3', A, 'lid', { participant: HUMAN_LID })])
  assert.deepEqual(
    mai.frames.map(f => f.message_info.user_info.user_id),
    [HUMAN, HUMAN],
  )
})

test('quote naming another group is dropped even when the same sender and stanza id exist here', async () => {
  const { mai, emit } = setup()
  await emit([msg('same', A, 'in A'), msg('same', B, 'in B')])
  await emit([msg('c1', A, '', { message: ext('collide', { stanzaId: 'same', participant: HUMAN, remoteJid: B }) })])
  assert.deepEqual(mai.frames.at(-1).message_segment.data, [{ type: 'text', data: 'collide' }])
})

test('a malformed entry does not stop valid messages later in the same batch', async () => {
  const { mai, emit } = setup()
  await emit([{} as WAMessage, msg('ok1', A, 'after junk')])
  assert.deepEqual(
    mai.frames.map(f => f.message_segment.data[0].data),
    ['after junk'],
  )
})

test('group message without a usable participant is dropped', async () => {
  const { mai, emit } = setup()
  await emit([msg('np1', A, 'who', { participant: '' }), msg('np2', A, 'who', { participant: 'garbage' })])
  assert.equal(mai.frames.length, 0)
})

test('kill switch pulled during the group-name lookup stops the forward', async () => {
  const kill = join(mkdtempSync(join(tmpdir(), 'wa-ikill-')), 'KILL')
  const { mai, wa, emit } = setup({ killFile: kill })
  wa.groupMetadata = async () => {
    writeFileSync(kill, '')
    return { subject: 'x' }
  }
  await emit([msg('k1', A, 'hello')])
  assert.equal(mai.frames.length, 0)
})

test('an unknown quote adds its text to the frame, and the text never reaches the logs', async () => {
  const { mai, emit, logs } = setup()
  const secret = '被引用的秘密内容'
  await emit([
    msg('uq1', A, '', {
      message: ext('回应', { stanzaId: 'unknown1', participant: HUMAN, quotedMessage: { conversation: secret } }),
    }),
  ])
  assert.deepEqual(mai.frames[0].message_segment.data, [
    { type: 'text', data: `[回复了一条作者未核验的消息: ${secret}] 回应` },
  ])
  assert.ok(!JSON.stringify(logs).includes(secret))
})
