import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.ts'
import {
  A,
  B,
  BOT,
  HUMAN,
  HUMAN_LID,
  K,
  NOW,
  NOW_S,
  OTHER,
  PNG_BYTES,
  SELF_LID,
  ext,
  frame,
  msg,
  setup,
  waitFor,
} from './helpers.ts'

const T = (text: string) => [{ type: 'text', data: text }]
const pframe = (id: string, user: string, text: string, time = NOW_S) => ({
  message_info: {
    platform: 'whatsapp',
    message_id: id,
    time,
    receiver_info: { user_info: { platform: 'whatsapp', user_id: user } },
  },
  message_segment: { type: 'seglist', data: T(text) },
})

test('manual fromMe message in an allowlisted group is forwarded as self without a read receipt', async () => {
  const { mai, wa, emit, logs } = setup()
  await emit([
    msg('m1', A, '我来回答吧', { fromMe: true, participant: BOT, pushName: '主人' }),
    msg('m2', A, '另一个设备发的', { fromMe: false, participant: SELF_LID, pushName: '主人' }),
  ])
  assert.equal(mai.frames.length, 2)
  assert.equal(wa.reads.length, 0, 'never send read receipts on own messages')
  for (const f of mai.frames) {
    assert.equal(f.message_info.user_info.user_id, BOT)
    assert.equal(f.message_info.group_info.group_id, A)
    assert.equal(f.message_info.additional_config.wa_manual_self, true)
  }
  assert.equal(mai.frames[0].message_info.message_id, K(A, BOT, 'm1'))
  assert.equal(mai.frames[1].message_info.message_id, K(A, BOT, 'm2'))
  assert.ok(logs.filter(l => l.event === 'inbound').every(l => l.manual === true))
})

test('group fromMe naming another member by LID (mapped or participantAlt) is rejected', async () => {
  const { mai, store, emit } = setup()
  store.link(HUMAN_LID, HUMAN)
  await emit([
    msg('bad1', A, 'spoofed lid', { fromMe: true, participant: HUMAN_LID }),
    msg('bad2', A, 'spoofed alt', { fromMe: true, participant: '777@lid', participantAlt: OTHER }),
  ])
  assert.equal(mai.frames.length, 0)
})

test('manual fromMe DM targets the peer without enabling bot DMs for strangers or linking self as peer alt', async () => {
  const { mai, wa, store, emit, out, logs } = setup({ privateChats: true })
  // Baileys may put sender_pn (BOT) into remoteJidAlt on fromMe DMs.
  await emit([msg('dm-self', HUMAN_LID, '我亲自回你', { fromMe: true, remoteJidAlt: BOT })])
  assert.equal(mai.frames.length, 1)
  assert.equal(wa.reads.length, 0)
  const info = mai.frames[0].message_info
  assert.equal(info.group_info, undefined)
  assert.equal(info.user_info.user_id, BOT)
  assert.equal(info.additional_config.wa_manual_self, true)
  assert.equal(info.additional_config.platform_io_target_user_id, HUMAN_LID)
  assert.equal(store.pairOf(HUMAN_LID), undefined, 'must not link peer LID to BOT PN')
  assert.equal(store.dmJid(HUMAN_LID), undefined, 'manual DM does not unlock bot DMs for someone who never wrote first')
  await out(pframe('bot-dm', HUMAN_LID, 'bot reply', NOW_S + 5))
  assert.equal(wa.sends.length, 0)
  assert.ok(logs.some(l => l.event === 'reject' && l.reason === 'private'))
})

test('note-to-self DM and ambiguous fromMe LID DM before selfLid is known are ignored', async () => {
  const { mai, emit } = setup({ privateChats: true })
  await emit([msg('s1', BOT, 'note', { fromMe: true }), msg('s2', SELF_LID, 'note lid', { fromMe: true })])
  assert.equal(mai.frames.length, 0)

  // Store with no selfLid yet must hold/refuse ambiguous fromMe LID DMs so a Note-to-Self LID cannot leak.
  const noLidStore = new Store(null, BOT, { now: () => NOW })
  const s2 = setup({ privateChats: true, store: noLidStore })
  await s2.emit([msg('s3', SELF_LID, 'secret note', { fromMe: true, remoteJidAlt: BOT })])
  assert.equal(s2.mai.frames.length, 0)
  // Once selfLid is set (even if canonical had an earlier entry), isSelf recognizes it.
  noLidStore.setSelfLid(SELF_LID)
  assert.equal(noLidStore.isSelf(SELF_LID), true)
})

test('an echo of an in-flight or confirmed bot-sent message is ignored without triggering takeover', async () => {
  let resolveSend!: (v: any) => void
  const sendGate = new Promise(r => {
    resolveSend = r
  })
  let sendEntered!: () => void
  const entered = new Promise<void>(r => {
    sendEntered = r
  })
  const { a, mai, wa, out, logs } = setup({ nextMessageId: () => 'PREALLOC1' })
  const realSend = wa.sendMessage
  let first = true
  wa.sendMessage = async (g, content, opts) => {
    if (first) {
      first = false
      assert.equal(opts?.messageId, 'PREALLOC1')
      sendEntered()
      await sendGate
      return msg('PREALLOC1', g, '', { fromMe: true, participant: BOT })
    }
    return realSend(g, content, opts)
  }

  a.onFrame(JSON.stringify(frame('mai-1', A, T('机器人发的'))))
  await entered
  // Deliver matching notify echo BEFORE sendMessage resolves.
  await a.receive({ type: 'notify', messages: [msg('PREALLOC1', A, '机器人发的', { fromMe: true, participant: BOT })] })
  resolveSend(undefined)
  await a.idle()
  assert.equal(mai.frames.length, 0, 'in-flight bot echo must not re-enter MaiBot')
  assert.ok(logs.some(l => l.event === 'drop' && l.reason === 'own-echo' && l.group === A))
  // Next reply in the same chat is NOT falsely suppressed by human-takeover.
  await out(frame('mai-2', A, T('下一句')))
  assert.equal(wa.sends.length, 1)
})

test('the append echo of a bot send logs nothing, but an offline owner reply in an append is still counted', async () => {
  const { a, wa, out, logs } = setup()
  await out(frame('mai-1', A, T('机器人发的')))
  assert.equal(wa.sends.length, 1)
  const echo = msg('OUT1', A, '机器人发的', { fromMe: true, participant: BOT })
  await a.receive({ type: 'append', messages: [echo] })
  const offline = msg('offline1', A, '主人离线时回复', { fromMe: true, participant: BOT })
  const malformed = [null, { key: null }, { key: { fromMe: 'true', id: 'OUT1', remoteJid: A } }]
  await a.receive({ type: 'append', messages: [echo, offline, ...malformed] })
  assert.deepEqual(
    logs.filter(l => l.reason === 'not-notify'),
    [{ event: 'drop', reason: 'not-notify', count: 4 }],
  )
  assert.ok(!JSON.stringify(logs).includes('主人离线时回复'), 'no message text in logs')
})

test('quotes of a manual fromMe message round-trip by its wa1 id in both directions', async () => {
  const { mai, wa, emit, out } = setup()
  await emit([msg('man1', A, '主人先说', { fromMe: true, participant: BOT })])
  // Another member quotes the manual message.
  await emit([msg('u1', A, '', { message: ext('同意', { stanzaId: 'man1', participant: SELF_LID }) })])
  assert.deepEqual(mai.frames[1].message_segment.data[0], { type: 'reply', data: K(A, BOT, 'man1') })
  // Later (after manualAt), the bot quotes that manual message natively on WhatsApp.
  await out(frame('mai-2', A, [{ type: 'reply', data: K(A, BOT, 'man1') }, ...T('补充一下')], { time: NOW_S + 2 }))
  assert.equal(wa.sends.length, 1)
  assert.equal(wa.sends[0]!.opts.quoted?.key.id, 'man1')
})

test('manual fromMe message suppresses a reply already inside pacing sleep, stale arrivals, and late retries', async () => {
  let now = NOW
  let releaseSleep!: () => void
  const sleepGate = new Promise<void>(r => {
    releaseSleep = r
  })
  let enteredSleep!: () => void
  const inSleep = new Promise<void>(r => {
    enteredSleep = r
  })
  let sleepCalls = 0
  const { a, wa, out, logs } = setup({
    now: () => now,
    sendMinIntervalMs: 1000,
    sleep: async ms => {
      sleepCalls++
      if (sleepCalls === 1) {
        enteredSleep()
        await sleepGate
      }
      now += ms
    },
  })
  // First reply sends immediately and reserves the next pacing slot.
  await out(frame('r0', A, T('earlier'), { time: NOW_S }))
  assert.equal(wa.sends.length, 1)

  // Queue a second reply in A and wait until it is actually inside pacing sleep.
  a.onFrame(JSON.stringify(frame('r-stale-queued', A, T('stale queued'), { time: NOW_S })))
  await inSleep
  now += 200
  // Human sends a manual message in A while r-stale-queued is paused in sleep.
  await a.receive({
    type: 'notify',
    messages: [msg('man-a', A, '我亲自回', { fromMe: true, participant: BOT, ts: Math.floor(now / 1000) })],
  })
  releaseSleep()
  await a.idle()

  // Stale reply created before manualAt arriving slightly later is also suppressed.
  await out(frame('r-stale-late', A, T('stale late'), { time: NOW_S }))
  // Reply in another group B is NOT suppressed.
  await out(frame('r-other-group', B, T('other group ok'), { time: NOW_S }))
  // Fresh reply in A created AFTER manualAt IS allowed.
  now += 2000
  await out(frame('r-fresh', A, T('fresh reply'), { time: Math.floor(now / 1000) }))

  assert.deepEqual(
    wa.sends.map(s => [s.g, s.content.text ?? '']),
    [
      [A, 'earlier'],
      [B, 'other group ok'],
      [A, 'fresh reply'],
    ],
  )
  assert.equal(logs.filter(l => l.event === 'reject' && l.reason === 'human-takeover').length, 2)
})

// An animated sticker without a usable thumbnail, sent by the owner. It is not forwarded to MaiBot.
const bareLottie = (id: string, chat: string, ts = NOW_S) =>
  msg(id, chat, '', {
    fromMe: true,
    participant: BOT,
    ts,
    message: { lottieStickerMessage: { message: { stickerMessage: { isLottie: true, directPath: '/s' } } } },
  })

test('an owner animated sticker without a thumbnail still takes over a reply waiting for pacing', async () => {
  let now = NOW
  let releaseSleep!: () => void
  const sleepGate = new Promise<void>(r => {
    releaseSleep = r
  })
  let enteredSleep!: () => void
  const inSleep = new Promise<void>(r => {
    enteredSleep = r
  })
  const { a, mai, wa, out, logs } = setup({
    now: () => now,
    sendMinIntervalMs: 1000,
    sleep: async ms => {
      enteredSleep()
      await sleepGate
      now += ms
    },
  })
  await out(frame('r0', A, T('earlier'), { time: NOW_S }))
  a.onFrame(JSON.stringify(frame('r-waiting', A, T('waiting'), { time: NOW_S })))
  await inSleep
  now += 200
  // Received directly, so only the inbound handler sees it.
  await a.receive({ type: 'notify', messages: [bareLottie('man-lottie', A, Math.floor(now / 1000))] })
  // An old one is not a takeover.
  await a.receive({ type: 'notify', messages: [bareLottie('old-lottie', B, NOW_S - 3600)] })
  releaseSleep()
  await a.idle()
  await out(frame('r-b', B, T('other group ok'), { time: NOW_S }))
  assert.deepEqual(
    wa.sends.map(s => s.content.text),
    ['earlier', 'other group ok'],
  )
  assert.equal(mai.frames.length, 0)
  assert.ok(logs.some(l => l.event === 'reject' && l.reason === 'human-takeover'))
  assert.ok(logs.some(l => l.event === 'drop' && l.reason === 'unsupported' && l.type === 'lottieStickerMessage'))
})

test('the upsert pre-scan counts an owner animated sticker without a thumbnail as a takeover', async () => {
  let releaseDownload!: () => void
  const dlGate = new Promise<void>(r => {
    releaseDownload = r
  })
  let dlStarted!: () => void
  const started = new Promise<void>(r => {
    dlStarted = r
  })
  const { a, wa, logs } = setup({
    downloadMedia: async () => {
      dlStarted()
      await dlGate
      return PNG_BYTES
    },
  })
  // A slow download in chat A holds the inbound queue, so only the pre-scan can act on chat B.
  wa.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [msg('slow-a', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })],
  })
  await started
  try {
    wa.ev.emit('messages.upsert', { type: 'notify', messages: [bareLottie('man-lottie-b', B)] })
    a.onFrame(JSON.stringify(frame('stale-b', B, T('stale'), { time: NOW_S - 1 })))
    await waitFor(() => logs.some(l => l.event === 'reject' && l.reason === 'human-takeover'), 'human-takeover reject')
    assert.equal(wa.sends.length, 0)
  } finally {
    releaseDownload()
    await a.idle()
  }
})

test('late retry after a send timeout is skipped if the owner took over meanwhile', async () => {
  let rejectSend!: (e: Error) => void
  let attempts = 0
  const { a, wa, logs } = setup({ sendTimeoutMs: 25 })
  wa.sendMessage = () => {
    attempts++
    return new Promise((_, rej) => {
      rejectSend = rej
    })
  }
  a.onFrame(JSON.stringify(frame('late-1', A, T('timed out'))))
  await waitFor(() => logs.some(l => l.event === 'send-uncertain'), 'send timeout')
  // Owner manually sends a message before the timed-out send rejects late.
  await a.receive({ type: 'notify', messages: [msg('man-late', A, '我来回', { fromMe: true, participant: BOT })] })
  rejectSend(new Error('Connection Closed'))
  await waitFor(() => logs.some(l => l.event === 'send-retry-skipped'), 'retry skipped')
  await a.idle()
  assert.equal(attempts, 1)
  assert.ok(logs.some(l => l.event === 'send-retry-skipped' && l.reason === 'human-takeover'))
})

test('manual takeover in chat B takes effect immediately even while chat A has a slow inbound media download', async () => {
  let releaseDownload!: () => void
  const dlGate = new Promise<void>(r => {
    releaseDownload = r
  })
  let dlStarted!: () => void
  const started = new Promise<void>(r => {
    dlStarted = r
  })
  const { a, wa, logs } = setup({
    downloadMedia: async () => {
      dlStarted()
      await dlGate
      return PNG_BYTES
    },
  })
  // Start a slow inbound image download in chat A (blocks #inQ).
  wa.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [msg('slow-a', A, '', { message: { imageMessage: { mimetype: 'image/png' } } })],
  })
  await started
  try {
    // Owner sends a manual message in chat B via upsert while #inQ is still blocked on A.
    wa.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [msg('man-b', B, '我亲自回B', { fromMe: true, participant: BOT })],
    })
    // Stale reply for B must be suppressed immediately, BEFORE A's download finishes.
    a.onFrame(JSON.stringify(frame('stale-b', B, T('stale'), { time: NOW_S - 1 })))
    await waitFor(() => logs.some(l => l.event === 'reject' && l.reason === 'human-takeover'), 'human-takeover reject')
    assert.equal(wa.sends.length, 0)
  } finally {
    releaseDownload()
    await a.idle()
  }
})

test('manual fromMe image suppresses stale replies immediately and still sends MaiBot its metadata and caption if download fails', async () => {
  let rejectDl!: (e: Error) => void
  let dlEntered!: () => void
  const entered = new Promise<void>(r => {
    dlEntered = r
  })
  const { a, mai, wa, logs } = setup({
    downloadMedia: () =>
      new Promise((_, rej) => {
        dlEntered()
        rejectDl = rej
      }),
  })
  wa.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      msg('man-img', A, '', {
        fromMe: true,
        participant: BOT,
        message: { imageMessage: { mimetype: 'image/png', caption: '看这张图' } },
      }),
    ],
  })
  await entered
  let rejected = false
  try {
    // Stale reply is suppressed while download is still pending.
    a.onFrame(JSON.stringify(frame('stale-during-dl', A, T('stale'), { time: NOW_S - 1 })))
    await waitFor(() => logs.some(l => l.event === 'reject' && l.reason === 'human-takeover'), 'human-takeover reject')
    assert.equal(wa.sends.length, 0)
    // Even if the image download fails, MaiBot still gets a fallback manualSelf frame to interrupt planning.
    rejected = true
    rejectDl(new Error('cdn failure'))
    await a.idle()
  } finally {
    if (!rejected) {
      rejectDl(new Error('cleanup'))
      await a.idle()
    }
  }
  assert.equal(mai.frames.length, 1)
  assert.equal(mai.frames[0].message_info.additional_config.wa_manual_self, true)
  assert.deepEqual(mai.frames[0].message_segment.data, [
    { type: 'file', data: { name: 'image', mime_type: 'image/png' } },
    { type: 'text', data: '看这张图' },
  ])
})
