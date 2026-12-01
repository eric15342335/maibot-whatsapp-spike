// One-off helper for setup: pair the account if needed, print the groups it belongs to, then disconnect.
// It sends no messages and does not talk to MaiBot. Run it before the adapter to find the WA_GROUPS ids.
import { jidNormalizedUser } from 'baileys'
import { redact, type Log } from './adapter.ts'
import type { ProxyConfig } from './config.ts'
import { AUTH_FILES, baileysLogger, secureDir, waWebVersion, type LiveDeps } from './live.ts'
import { createWaProxyTransport } from './proxy.ts'

type GroupsSocket = {
  ev: { on(event: string, fn: (u: any) => unknown): void }
  user?: { id: string }
  authState?: { creds?: { registered?: boolean } }
  requestPairingCode?(phone: string): Promise<string>
  groupFetchAllParticipating(): Promise<Record<string, { subject?: string; participants?: unknown[] }>>
  end(err?: Error): void
}

type GroupsDeps = Pick<LiveDeps, 'useMultiFileAuthState' | 'onPairingCode' | 'fetchLatestWaWebVersion'> & {
  makeWASocket(opts: Record<string, unknown>): GroupsSocket
}

const RESTART_REQUIRED = 515 // WhatsApp closes the socket once right after pairing and expects a reconnect
const MAX_RESTARTS = 3

/** Resolves to an exit code: 0 after printing the groups, 1 on any failure. */
export async function listGroups(
  o: { botJid: string; authDir: string; timeoutMs?: number; proxy?: ProxyConfig },
  deps: GroupsDeps,
  log: Log,
  print: (line: string) => void,
): Promise<number> {
  const prevUmask = process.umask(0o077)
  let proxy: ReturnType<typeof createWaProxyTransport>
  let sock: GroupsSocket | null = null
  let saving: Promise<void> = Promise.resolve()
  let timer: NodeJS.Timeout | undefined
  try {
    secureDir(o.authDir, AUTH_FILES)
    const { state, saveCreds } = await deps.useMultiFileAuthState(o.authDir)
    const saveSecure = async (): Promise<void> => {
      await saveCreds()
      secureDir(o.authDir, AUTH_FILES)
    }
    proxy = o.proxy ? createWaProxyTransport(o.proxy) : undefined
    const waVersion = await waWebVersion(deps.fetchLatestWaWebVersion, proxy, log)
    let restarts = 0
    let finish!: (code: number) => void
    const done = new Promise<number>(r => {
      finish = r
    })

    const connect = (): void => {
      const s = deps.makeWASocket({
        auth: state,
        logger: baileysLogger(log),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        ...waVersion,
        ...(proxy
          ? { agent: proxy.agent, fetchAgent: proxy.fetchAgent, options: { dispatcher: proxy.dispatcher } }
          : {}),
      })
      sock = s
      let paired = false
      s.ev.on('creds.update', () => {
        saving = saving.then(saveSecure).catch(e => log('error', { message: redact(String(e)) }))
      })
      s.ev.on('connection.update', async (u: any) => {
        try {
          if (u?.qr && !paired && !s.authState?.creds?.registered && s.requestPairingCode) {
            paired = true
            deps.onPairingCode?.(await s.requestPairingCode(o.botJid.split('@')[0]!))
          }
          if (u?.connection === 'open') {
            const self = s.user?.id ? jidNormalizedUser(s.user.id) : ''
            if (self !== o.botJid) {
              log('identity-mismatch', {})
              return finish(1)
            }
            const groups = await s.groupFetchAllParticipating()
            const rows = Object.entries(groups).toSorted(([, a], [, b]) =>
              (a.subject ?? '').localeCompare(b.subject ?? ''),
            )
            print(rows.length ? 'WA_GROUPS id\tmembers\tname' : 'This account is in no groups.')
            for (const [id, g] of rows) print(`${id}\t${g.participants?.length ?? 0}\t${g.subject ?? ''}`)
            finish(0)
          }
          if (u?.connection === 'close' && sock === s) {
            const code = Number(u?.lastDisconnect?.error?.output?.statusCode) || 0
            if (code === RESTART_REQUIRED && ++restarts <= MAX_RESTARTS) return connect()
            log('whatsapp-closed', { code })
            finish(1)
          }
        } catch (e) {
          log('error', { message: redact(e instanceof Error ? e.message : String(e)) })
          finish(1)
        }
      })
    }

    connect()
    timer = setTimeout(() => {
      log('timeout', { reason: 'no connection within the time limit; run again for a new pairing code' })
      finish(1)
    }, o.timeoutMs ?? 300_000)
    return await done
  } finally {
    clearTimeout(timer)
    const last = sock as GroupsSocket | null
    sock = null // a close event after this point is ours, not a failure
    try {
      last?.end(undefined)
    } catch {
      /* already closed */
    }
    proxy?.destroy()
    await saving
    process.umask(prevUmask)
  }
}
