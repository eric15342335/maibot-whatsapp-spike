// Live runtime. main.ts calls it only for `--live`, after the config passed validation.
// The Baileys factories are passed in so tests can drive reconnects with a fake socket.
import { chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { generateMessageIDV2, jidNormalizedUser, proto, type WAMessage } from 'baileys'
import { Adapter, redact, type GroupMeta, type Log, type MediaDownloader, type WaSocket } from './adapter.ts'
import type { Config } from './config.ts'
import { MaiClient } from './maibot.ts'
import { createWaProxyTransport } from './proxy.ts'
import { Store } from './store.ts'

// Baileys DisconnectReason codes that stop the process. Reconnecting after these would fail again or fight another session.
const FATAL = new Map([
  [401, 'logged-out'],
  [403, 'forbidden'],
  [440, 'connection-replaced'],
  [411, 'multidevice-mismatch'],
  [500, 'bad-session'],
])
const RESTART_REQUIRED = 515
const OUTDATED_CLIENT = 405 // WhatsApp refuses the WhatsApp Web version the socket claims
export const MAX_RECONNECTS = 8

/** Errors that stop the runtime instead of triggering a reconnect. */
class Fatal extends Error {}
const STOP_GRACE_MS = 10_000
/** On a normal shutdown, how long queued replies get to go out before WhatsApp is closed. */
const DRAIN_MS = 30_000
const VERSION_TIMEOUT_MS = 10_000

type LiveSocket = Omit<WaSocket, 'groupMetadata'> & {
  user?: { id: string; lid?: string }
  authState?: { creds?: { registered?: boolean } }
  groupMetadata(jid: string): Promise<GroupMeta>
  updateMediaMessage?(msg: WAMessage): Promise<WAMessage>
  requestPairingCode?(phone: string): Promise<string>
  end(err?: Error): void
}

type MediaStream = AsyncIterable<Uint8Array> & {
  destroy?: (err?: Error) => void
  on?: (event: string, fn: (...args: unknown[]) => void) => unknown
}

type DownloadMediaFn = (
  message: WAMessage,
  type: 'stream',
  options: Record<string, unknown>,
  ctx?: { logger: unknown; reuploadRequest: (m: WAMessage) => Promise<WAMessage> },
) => Promise<MediaStream>

export type LiveDeps = {
  useMultiFileAuthState(dir: string): Promise<{ state: unknown; saveCreds(): Promise<void> }>
  makeWASocket(opts: Record<string, unknown>): LiveSocket
  downloadMediaMessage?: DownloadMediaFn
  maiClient?: (
    o: ConstructorParameters<typeof MaiClient>[0],
  ) => Pick<MaiClient, 'connected' | 'send' | 'start' | 'stop'>
  sleep?: (ms: number) => Promise<void>
  /** Test hook: shutdown drain bound in ms. */
  drainMs?: number
  /** Test hook: how long to wait for in-flight work after the drain. */
  closeGraceMs?: number
  onPairingCode?: (code: string) => void
  /** Baileys' fetchLatestWaWebVersion. Without it the socket uses Baileys' built-in WhatsApp Web version. */
  fetchLatestWaWebVersion?: (options: Record<string, unknown>) => Promise<{ version: unknown; isLatest: boolean }>
}

/**
 * WhatsApp closes the connection with 405 when the client claims an outdated WhatsApp Web version, and the version
 * built into Baileys goes stale between releases. Ask web.whatsapp.com for the current one, through the WhatsApp proxy
 * (on Bun, fetch takes the proxy from HTTPS_PROXY instead of the dispatcher). Returns {} to keep the built-in version.
 */
export async function waWebVersion(
  fetchVersion: LiveDeps['fetchLatestWaWebVersion'],
  proxy: ReturnType<typeof createWaProxyTransport>,
  log: Log,
): Promise<{ version?: number[] }> {
  if (!fetchVersion) return {}
  const r = await fetchVersion({
    ...(proxy ? { dispatcher: proxy.dispatcher } : {}),
    redirect: 'error', // a redirect to an http:// URL could leave the proxy
    signal: AbortSignal.timeout(VERSION_TIMEOUT_MS),
  }).catch(() => undefined)
  const v = r?.version
  if (
    r?.isLatest === true &&
    Array.isArray(v) &&
    v.length === 3 &&
    v.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff)
  ) {
    log('whatsapp-version', { source: 'web', version: v.join('.') })
    return { version: v }
  }
  log('whatsapp-version', { source: 'built-in' })
  return {}
}

function destroyQuietly(stream: MediaStream | undefined): void {
  if (!stream) return
  stream.on?.('error', () => {})
  stream.destroy?.()
}

/** Read a decrypted media stream with strict byte and time bounds, destroying the stream cleanly on overflow or timeout. */
export async function readBoundedMedia(
  open: (signal: AbortSignal) => Promise<MediaStream>,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  const ac = new AbortController()
  let stream: MediaStream | undefined
  let timedOut = false
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      ac.abort()
      destroyQuietly(stream)
      reject(new Error('media download timeout'))
    }, timeoutMs)
  })
  const readAll = async (): Promise<Buffer> => {
    stream = await open(ac.signal)
    if (timedOut) {
      destroyQuietly(stream)
      throw new Error('media download timeout')
    }
    const chunks: Buffer[] = []
    let total = 0
    for await (const part of stream) {
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
      total += buf.length
      if (total > maxBytes) {
        destroyQuietly(stream)
        throw new Error('media exceeds size limit')
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks, total)
  }
  const reading = readAll()
  // Avoid unhandled rejections if destroying the stream rejects reading after timeout already won the race.
  reading.catch(() => {})
  try {
    return await Promise.race([reading, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// Files each directory may hold. Anything else means the path is shared, so the adapter refuses to chmod it.
export const AUTH_FILES = /^[^/]+\.json$/
const STATE_FILES = /^(state\.json(\.tmp)?|KILL)$/

/** Create the directory if needed and lock it to the current user (0700, files 0600). Refuses a directory with foreign entries. */
export function secureDir(dir: string, allowed: { test(name: string): boolean }): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  const st = lstatSync(dir)
  if (!st.isDirectory()) throw new Error(`${dir} is not a plain directory`)
  if (typeof process.getuid === 'function' && st.uid !== process.getuid())
    throw new Error(`${dir} not owned by current user`)
  const entries = readdirSync(dir)
  for (const f of entries) {
    if (!allowed.test(f) || !lstatSync(join(dir, f)).isFile())
      throw new Error(`${dir} holds an unexpected entry; use a dedicated directory`)
  }
  chmodSync(dir, 0o700)
  for (const f of entries) chmodSync(join(dir, f), 0o600)
}

/** Logger for Baileys. Keeps the message string and error text and drops the payload object, which can hold JIDs or message text. */
export function baileysLogger(log: Log): any {
  const emit = (level: string) => (obj: unknown, msg?: string) => {
    const err =
      obj instanceof Error
        ? obj
        : ((obj as { err?: unknown; error?: unknown })?.err ?? (obj as { error?: unknown })?.error)
    log('baileys', {
      level,
      msg: redact(typeof obj === 'string' ? obj : (msg ?? '')),
      ...(err instanceof Error ? { error: redact(err.message) } : {}),
    })
  }
  const l: any = { level: 'warn', trace() {}, debug() {}, info() {}, warn: emit('warn'), error: emit('error') }
  l.child = () => l
  return l
}

export async function runLive(
  cfg: Config,
  deps: LiveDeps,
  log: Log,
): Promise<{ stop(): Promise<void>; done: Promise<string> }> {
  const prevUmask = process.umask(0o077)
  let mai: Pick<MaiClient, 'connected' | 'send' | 'start' | 'stop'> | undefined
  let proxy: ReturnType<typeof createWaProxyTransport>
  try {
    secureDir(cfg.authDir, AUTH_FILES)
    // A custom kill file may sit in the state dir under its own name; allow that one name too.
    const killName = dirname(cfg.killFile) === cfg.stateDir ? basename(cfg.killFile) : 'KILL'
    secureDir(cfg.stateDir, { test: (f: string) => STATE_FILES.test(f) || f === killName })
    const store = new Store(cfg.stateDir, cfg.botJid, { selfLid: cfg.botLid })
    store.save()
    let finish!: (reason: string) => void
    const done = new Promise<string>(r => {
      finish = r
    })
    let stopping = false
    let sock: LiveSocket | null = null

    mai = (deps.maiClient ?? (o => new MaiClient(o)))({
      url: cfg.maibotUrl,
      token: cfg.maibotToken,
      log,
      onFrame: d => adapter.onFrame(d),
      onFatal: reason => void stop(reason),
    })
    proxy = createWaProxyTransport(cfg.proxy)
    const downloadMedia: MediaDownloader | undefined = deps.downloadMediaMessage
      ? (message, maxBytes, timeoutMs) => {
          const dl = deps.downloadMediaMessage!
          const cur = sock
          const ctx = cur?.updateMediaMessage
            ? { logger: baileysLogger(log), reuploadRequest: (m: WAMessage) => cur.updateMediaMessage!(m) }
            : undefined
          return readBoundedMedia(
            signal =>
              dl(message, 'stream', { options: { ...(proxy ? { dispatcher: proxy.dispatcher } : {}), signal } }, ctx),
            maxBytes,
            timeoutMs,
          )
        }
      : undefined
    const adapter: Adapter = new Adapter({
      ...cfg,
      account: cfg.botJid,
      groups: cfg.groups,
      killFile: cfg.killFile,
      store,
      mai,
      log,
      nextMessageId: () => generateMessageIDV2(cfg.botJid),
      ...(downloadMedia ? { downloadMedia } : {}),
    })

    const { state, saveCreds } = await deps.useMultiFileAuthState(cfg.authDir)
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
    let waVersion = await waWebVersion(deps.fetchLatestWaWebVersion, proxy, log)
    let attempts = 0
    let credsSaving: Promise<void> = Promise.resolve()
    const saveSecure = async (): Promise<void> => {
      await saveCreds()
      secureDir(cfg.authDir, AUTH_FILES)
    }

    // Identity: must be the configured account. A mismatch is fatal.
    const checkIdentity = (s: LiveSocket): void => {
      const self = s.user?.id ? jidNormalizedUser(s.user.id) : ''
      if (self !== cfg.botJid) throw new Fatal('connected identity does not match WA_BOT_JID')
      const selfLid = s.user?.lid ? jidNormalizedUser(s.user.lid) : undefined
      if (selfLid) store.setSelfLid(selfLid)
    }

    // Membership: reload each group's member list. Returns false if a newer socket took over meanwhile.
    const loadGroups = async (s: LiveSocket): Promise<boolean> => {
      const enabled = new Set<string>()
      for (const g of cfg.groups) {
        // One group at a time keeps metadata requests slow and polite.
        const version = adapter.metaVersion(g)
        // oxlint-disable-next-line no-await-in-loop
        const meta = await s.groupMetadata(g)
        if (stopping || sock !== s) return false
        adapter.cacheGroup(g, meta, version)
        store.resetMembers(g)
        let member = false
        for (const p of meta.participants ?? []) {
          const id = jidNormalizedUser(p.id)
          const lid = p.lid ? jidNormalizedUser(p.lid) : id.endsWith('@lid') ? id : undefined
          const pn = p.phoneNumber ? jidNormalizedUser(p.phoneNumber) : id.endsWith('@s.whatsapp.net') ? id : undefined
          if (lid && pn) store.link(lid, pn)
          if (store.isSelf(id)) member = true
          else store.addMember(g, id) // WhatsApp lists this member, so mentions may use it. Keep the id form the group uses (pn or lid).
        }
        if (member) enabled.add(g)
        else log('group-not-member', { group: g })
      }
      store.save()
      // With private chats or all-groups mode on, the bot does not need a static allowlist membership check.
      if (!enabled.size && !cfg.privateChats && !cfg.allGroups)
        throw new Fatal('bot is not a member of any allowlisted group')
      adapter.sendsEnabled.clear()
      for (const g of enabled) adapter.sendsEnabled.add(g)
      return true
    }

    const connect = (): void => {
      if (stopping) return
      const s = deps.makeWASocket({
        auth: state,
        logger: baileysLogger(log),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        ...waVersion,
        ...(proxy
          ? { agent: proxy.agent, fetchAgent: proxy.fetchAgent, options: { dispatcher: proxy.dispatcher } }
          : {}),
        // Baileys warns when every processable history type is refused (Socket/socket.js:33-37), because the initial
        // LID to phone number mappings arrive with the INITIAL_BOOTSTRAP sync (Utils/history.js:44-49, stored at
        // Utils/process-message.js:264-268). Accept that one type. RECENT, FULL and the others stay off, so no recent
        // or full backlog is requested, and Baileys still goes online at once (Socket/chats.js:1077-1082). The bootstrap
        // is sent only when a device is first linked, and it can carry some messages. The adapter never
        // reads messaging-history.set, and history messages never arrive as notify upserts.
        shouldSyncHistoryMessage: ({ syncType }: { syncType?: number | null }) =>
          syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
        cachedGroupMetadata: adapter.cachedGroupMetadata,
        getMessage: adapter.getMessage,
      })
      sock = s
      let paired = false // one pairing code per socket; a replacement socket may ask again
      s.ev.on('creds.update', () => {
        // Saves run one after another, and shutdown waits for the last one.
        credsSaving = credsSaving.then(() => saveSecure()).catch(e => log('error', { message: redact(String(e)) }))
      })
      s.ev.on('connection.update', async (u: any) => {
        try {
          if (u?.qr && !paired && !s.authState?.creds?.registered && s.requestPairingCode) {
            paired = true
            const code = await s.requestPairingCode(cfg.botJid.split('@')[0]!)
            deps.onPairingCode?.(code)
          }
          if (u?.reachoutTimeLock && sock === s) {
            const lock = u.reachoutTimeLock
            const ends =
              lock.timeEnforcementEnds instanceof Date ? lock.timeEnforcementEnds.getTime() : Date.now() + 60_000
            adapter.pausedUntil = lock.isActive ? ends : 0
            log(lock.isActive ? 'whatsapp-restricted' : 'whatsapp-restriction-lifted', { until: adapter.pausedUntil })
          }
          if (u?.connection === 'open') {
            if (stopping || sock !== s) return
            checkIdentity(s)
            adapter.sendsEnabled.clear() // no group sends until membership is confirmed on this socket
            adapter.whatsappVerified = true // checkIdentity passed, so private replies may go out during the group checks
            adapter.attach(s) // listen now, so messages arriving during the group checks are not lost
            let current: boolean
            try {
              current = await loadGroups(s)
            } catch (e) {
              if (e instanceof Fatal || stopping || sock !== s) throw e
              // Metadata failed, most likely a dropped link. Close this socket and let the close path reconnect.
              log('verify-failed', { error: redact(e instanceof Error ? e.message : String(e)) })
              s.end(e instanceof Error ? e : undefined)
              return
            }
            if (!current) return
            attempts = 0 // reset only after a verified connection, so a link that drops during checks still counts
            log('whatsapp-open', { groups: cfg.allGroups ? 'all' : adapter.sendsEnabled.size })
          }
          if (u?.connection === 'close') {
            if (sock !== s) return // an older socket; its replacement is already running
            adapter.detach()
            sock = null
            if (stopping) return
            const code = u?.lastDisconnect?.error?.output?.statusCode
            const fatal = FATAL.get(code)
            if (fatal) return void stop(fatal)
            if (++attempts > MAX_RECONNECTS) return void stop('reconnect-limit')
            const delay = code === RESTART_REQUIRED ? 0 : Math.min(60000, 1000 * 2 ** (attempts - 1))
            log('whatsapp-reconnect', { attempt: attempts, delay, code: Number(code) || 0 })
            await sleep(delay)
            // The version may have been stale from the start (lookup failed) or retired while running: ask again.
            if (code === OUTDATED_CLIENT) waVersion = await waWebVersion(deps.fetchLatestWaWebVersion, proxy, log)
            try {
              connect()
            } catch (e) {
              void stop(e instanceof Error ? redact(e.message) : 'reconnect-error')
            }
          }
        } catch (e) {
          if (sock !== s && !(e instanceof Fatal)) return
          void stop(e instanceof Fatal ? e.message : e instanceof Error ? redact(e.message) : 'connection-error')
        }
      })
    }

    async function stop(reason: string): Promise<void> {
      if (stopping) return
      stopping = true
      log('stopping', { reason })
      if (reason === 'shutdown') {
        // New WhatsApp messages would only create replies that cannot be sent in time. Frames MaiBot
        // already sent are queued and still go out while WhatsApp and the MaiBot link stay open.
        adapter.stopInbound()
        const t0 = Date.now()
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
          adapter.idle(),
          new Promise(r => {
            timer = setTimeout(r, deps.drainMs ?? DRAIN_MS)
            timer.unref()
          }),
        ])
        clearTimeout(timer)
        log('shutdown-drain', { left: adapter.queuedReplies, waited_ms: Date.now() - t0 })
      }
      adapter.detach()
      try {
        sock?.end(undefined)
      } catch {
        /* already closed */
      }
      sock = null
      proxy?.destroy()
      // Bounded so a stalled MaiBot write or credential save cannot block shutdown forever.
      await Promise.race([
        Promise.all([adapter.idle(), credsSaving]),
        new Promise(r => setTimeout(r, deps.closeGraceMs ?? STOP_GRACE_MS).unref()),
      ])
      await mai?.stop()
      store.save()
      process.umask(prevUmask)
      finish(reason)
    }

    mai.start()
    connect()
    return { stop: () => stop('shutdown'), done }
  } catch (e) {
    proxy?.destroy()
    await mai?.stop().catch(() => {})
    process.umask(prevUmask)
    throw e
  }
}
