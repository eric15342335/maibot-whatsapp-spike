// Entry point. `--list-groups` pairs and prints group ids. `--live` runs the adapter. Both need WA_LIVE_ACK.
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConfigError, LIVE_ACK, loadConfig, loadProxyConfig, PN_JID, type ProxyConfig } from './config.ts'
import { redact, type Log } from './adapter.ts'
import { useProxyForBunFetch } from './proxy.ts'

/** JSON lines on stderr. Callers pass event names, counts, group JIDs and reasons. Message text and tokens stay out. */
export const log: Log = (event, fields = {}) => {
  process.stderr.write(JSON.stringify({ t: new Date().toISOString(), event, ...fields }) + '\n')
}

const printPairingCode = (code: string): void => {
  process.stderr.write(`Pairing code (enter on the phone under Linked devices): ${code}\n`)
}

/** Runs a config loader. Logs any ConfigError and returns undefined so the caller exits with code 78. */
function loadOrLog<T>(load: () => T): T | undefined {
  try {
    return load()
  } catch (e) {
    if (e instanceof ConfigError) {
      log('config-invalid', { reason: e.message })
      return undefined
    }
    throw e
  }
}

/**
 * On Node, Baileys' fetch requests (media, history sync, and app-state patches) ignore the proxy agents and
 * connect directly, so a configured proxy needs Bun. Returns true after logging config-invalid if it must be refused.
 */
function proxyNeedsBun(proxy: ProxyConfig): boolean {
  if ((!proxy.httpsProxy && !proxy.httpProxy) || process.versions.bun !== undefined) return false
  log('config-invalid', { reason: 'a proxy needs Bun; on Node, Baileys fetch requests would skip it' })
  return true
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
    const proxy = loadOrLog(() => loadProxyConfig(env))
    if (!proxy || proxyNeedsBun(proxy)) return 78
    useProxyForBunFetch(proxy, process.env)
    const { listGroups } = await import('./groups.ts')
    const baileys = await import('baileys')
    return listGroups(
      { botJid, authDir, proxy },
      {
        makeWASocket: baileys.makeWASocket as any,
        useMultiFileAuthState: baileys.useMultiFileAuthState as any,
        onPairingCode: printPairingCode,
      },
      log,
      line => process.stdout.write(line + '\n'),
    )
  }
  const cfg = loadOrLog(() => loadConfig(env))
  if (!cfg || proxyNeedsBun(cfg.proxy)) return 78
  useProxyForBunFetch(cfg.proxy, process.env)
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
      onPairingCode: printPairingCode,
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
