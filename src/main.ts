// Entry point. `--list-groups` pairs and prints group ids. `--live` runs the adapter. Both need WA_LIVE_ACK.
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConfigError, LIVE_ACK, loadConfig, loadProxyConfig, PN_JID } from './config.ts'
import { redact, type Log } from './adapter.ts'
import { useProxyForBunFetch } from './proxy.ts'

/** JSON lines on stderr. Callers pass event names, counts, group JIDs and reasons. Message text and tokens stay out. */
export const log: Log = (event, fields = {}) => {
  process.stderr.write(JSON.stringify({ t: new Date().toISOString(), event, ...fields }) + '\n')
}

const printPairingCode = (code: string): void => {
  process.stderr.write(`Pairing code (enter on the phone under Linked devices): ${code}\n`)
}

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const listOnly = argv.includes('--list-groups')
  if (!argv.includes('--live') && !listOnly) {
    log('refused', { reason: 'needs --live or --list-groups; offline tests: bun run test' })
    return 2
  }
  if (process.platform === 'win32') {
    // Auth dir protection relies on POSIX modes. Windows ACLs are not checked, so live mode is Linux/macOS only.
    log('refused', { reason: 'live mode needs a POSIX host (run it in Linux or Docker)' })
    return 78
  }
  if (listOnly) {
    // Needs only the account and the auth dir, so it can run before the group ids are known.
    const botJid = env.WA_BOT_JID ?? ''
    const authDir = env.WA_AUTH_DIR ?? ''
    if (!PN_JID.test(botJid) || !isAbsolute(authDir) || env.WA_LIVE_ACK !== LIVE_ACK) {
      log('refused', { reason: `--list-groups needs WA_BOT_JID, an absolute WA_AUTH_DIR and WA_LIVE_ACK=${LIVE_ACK}` })
      return 78
    }
    let proxy
    try {
      proxy = loadProxyConfig(env)
      useProxyForBunFetch(proxy, process.env)
    } catch (e) {
      if (e instanceof ConfigError) {
        log('config-invalid', { reason: e.message })
        return 78
      }
      throw e
    }
    const { listGroups } = await import('./groups.ts')
    const baileys = await import('baileys')
    return listGroups(
      { botJid, authDir, proxy },
      {
        makeWASocket: baileys.makeWASocket as any,
        useMultiFileAuthState: baileys.useMultiFileAuthState as any,
        fetchLatestWaWebVersion: baileys.fetchLatestWaWebVersion,
        onPairingCode: printPairingCode,
      },
      log,
      line => process.stdout.write(line + '\n'),
    )
  }
  let cfg
  try {
    cfg = loadConfig(env)
    useProxyForBunFetch(cfg.proxy, process.env)
  } catch (e) {
    if (e instanceof ConfigError) {
      log('config-invalid', { reason: e.message })
      return 78
    }
    throw e
  }
  if (env.WA_LIVE_ACK !== LIVE_ACK) {
    log('refused', { reason: `set WA_LIVE_ACK=${LIVE_ACK} after operator approval and informed group consent` })
    return 78
  }
  // Imported here so the offline paths above do not load the socket factory.
  const { runLive } = await import('./live.ts')
  const baileys = await import('baileys')
  const handle = await runLive(
    cfg,
    {
      makeWASocket: baileys.makeWASocket as any,
      useMultiFileAuthState: baileys.useMultiFileAuthState as any,
      downloadMediaMessage: baileys.downloadMediaMessage as any,
      fetchLatestWaWebVersion: baileys.fetchLatestWaWebVersion,
      onPairingCode: code => process.stderr.write(`Pairing code (enter on the phone under Linked devices): ${code}\n`),
    },
    log,
  )
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void handle.stop())
  const reason = await handle.done
  return reason === 'shutdown' ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(
    code => process.exit(code),
    e => {
      log('fatal', { reason: redact(String(e?.message ?? e)) })
      process.exit(1)
    },
  )
}
