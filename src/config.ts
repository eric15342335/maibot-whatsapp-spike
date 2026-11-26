// Runtime configuration, read from the environment and checked before any connection opens.
import { isAbsolute, join } from 'node:path'

export const PN_JID = /^\d{1,20}@s\.whatsapp\.net$/
export const LID_JID = /^\d{1,25}@lid$/
export const GROUP_JID = /^\d{5,25}(?:-\d{5,15})?@g\.us$/
const MAIBOT_URL = /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/maim\/[0-9a-f]{32}\/ws$/
export const LIVE_ACK = 'account-may-be-restricted'

export type Limits = {
  maxAgeSec: number
  sendMinIntervalMs: number
  sendMaxPerMinute: number
  sendTimeoutMs: number
  maxTextLength: number
}

export type ProxyConfig = {
  /** Proxy URL for WhatsApp wss:// and https:// traffic (WA_PROXY, HTTPS_PROXY or ALL_PROXY). */
  httpsProxy?: string
  /** Proxy URL for WhatsApp http:// traffic (WA_PROXY, HTTP_PROXY or ALL_PROXY). */
  httpProxy?: string
  /** Lowercased NO_PROXY / no_proxy host patterns. */
  noProxy: string[]
}

export type Config = Limits & {
  botJid: string
  botLid?: string
  groups: string[]
  /** Allow every WhatsApp group the account belongs to (set via WA_GROUPS=*). */
  allGroups: boolean
  maibotUrl: string
  maibotToken: string
  authDir: string
  stateDir: string
  killFile: string
  /** Forward private chats to MaiBot and let it reply to people who messaged the bot first. */
  privateChats: boolean
  /** Send WhatsApp read receipts for messages forwarded to MaiBot. */
  readReceipts: boolean
  /** Outbound proxy settings for WhatsApp connections only (never used for MaiBot loopback traffic). */
  proxy: ProxyConfig
}

export const DEFAULT_LIMITS: Limits = {
  maxAgeSec: 120,
  sendMinIntervalMs: 2000,
  sendMaxPerMinute: 6,
  sendTimeoutMs: 20000,
  maxTextLength: 4000,
}

export class ConfigError extends Error {}

function int(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number, errors: string[]): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return def
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) errors.push(`${name} must be an integer in [${min}, ${max}]`)
  return n
}

const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasControlOrSpace(s: string): boolean {
  return /\s/.test(s) || hasControl(s)
}

function validateProxyUrl(raw: string, name: string, errors: string[]): string | undefined {
  const errMsg = `${name} must be a valid http, https, socks5 or socks5h proxy URL`
  if (hasControlOrSpace(raw)) {
    errors.push(errMsg)
    return undefined
  }
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    errors.push(errMsg)
    return undefined
  }
  if (!PROXY_SCHEMES.has(u.protocol) || !u.hostname) {
    errors.push(errMsg)
    return undefined
  }
  const isSocks = u.protocol === 'socks5:' || u.protocol === 'socks5h:'
  // WHATWG non-special URL parsing preserves percent escapes in SOCKS hostnames, which net.connect cannot resolve.
  if (isSocks && u.hostname.includes('%')) {
    errors.push(errMsg)
    return undefined
  }
  if (u.port !== '') {
    const port = Number(u.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(errMsg)
      return undefined
    }
  }
  if ((u.pathname !== '' && u.pathname !== '/') || u.search !== '' || u.hash !== '') {
    errors.push(errMsg)
    return undefined
  }
  let user = ''
  let pass = ''
  try {
    user = u.username ? decodeURIComponent(u.username) : ''
    pass = u.password ? decodeURIComponent(u.password) : ''
  } catch {
    errors.push(errMsg)
    return undefined
  }
  const hasAuth = user !== '' || pass !== ''
  if (isSocks) {
    if (
      hasAuth &&
      (Buffer.byteLength(user, 'utf8') < 1 ||
        Buffer.byteLength(user, 'utf8') > 255 ||
        Buffer.byteLength(pass, 'utf8') < 1 ||
        Buffer.byteLength(pass, 'utf8') > 255)
    ) {
      errors.push(errMsg)
      return undefined
    }
  } else if (hasAuth && (user.includes(':') || hasControl(user) || hasControl(pass))) {
    errors.push(errMsg)
    return undefined
  }
  return raw
}

function firstEnv(env: NodeJS.ProcessEnv, names: readonly string[]): [string, string] | undefined {
  for (const name of names) {
    const val = env[name]
    if (val !== undefined && val !== '') return [name, val]
  }
  return undefined
}

function parseProxyEnv(env: NodeJS.ProcessEnv, errors: string[]): ProxyConfig {
  const noProxyRaw = env.NO_PROXY || env.no_proxy || ''
  const noProxy = noProxyRaw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)

  const explicit = env.WA_PROXY
  if (explicit !== undefined && explicit !== '') {
    const validated = validateProxyUrl(explicit, 'WA_PROXY', errors)
    return { ...(validated ? { httpsProxy: validated, httpProxy: validated } : {}), noProxy }
  }

  const httpsCand = firstEnv(env, ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'])
  const httpCand = firstEnv(env, ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'])
  const httpsProxy = httpsCand ? validateProxyUrl(httpsCand[1], httpsCand[0], errors) : undefined
  const httpProxy = httpCand
    ? httpsCand && httpCand[0] === httpsCand[0]
      ? httpsProxy
      : validateProxyUrl(httpCand[1], httpCand[0], errors)
    : undefined
  return {
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(httpProxy ? { httpProxy } : {}),
    noProxy,
  }
}

/** Parse and validate outbound proxy environment variables without echoing values on error. */
export function loadProxyConfig(env: NodeJS.ProcessEnv): ProxyConfig {
  const errors: string[] = []
  const proxy = parseProxyEnv(env, errors)
  if (errors.length) throw new ConfigError(errors.join('; '))
  return proxy
}

/** Parse the environment. Error messages name the bad variable and leave out its value. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const errors: string[] = []
  const botJid = env.WA_BOT_JID ?? ''
  if (!PN_JID.test(botJid)) errors.push('WA_BOT_JID must be an exact canonical <digits>@s.whatsapp.net JID')
  const botLid = env.WA_BOT_LID || undefined
  if (botLid !== undefined && !LID_JID.test(botLid)) errors.push('WA_BOT_LID must be <digits>@lid when set')
  const rawGroups = (env.WA_GROUPS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const allGroups = rawGroups.length === 1 && rawGroups[0] === '*'
  const groups = allGroups ? [] : rawGroups
  if (!allGroups) {
    if (groups.length === 0) errors.push('WA_GROUPS must list at least one explicit group JID, or be *')
    else if (groups.includes('*'))
      errors.push('WA_GROUPS must be * alone or a comma-separated list of explicit group JIDs')
    else {
      for (const g of groups) if (!GROUP_JID.test(g)) errors.push('WA_GROUPS contains an invalid group JID')
      if (new Set(groups).size !== groups.length) errors.push('WA_GROUPS contains duplicates')
    }
  }
  const maibotUrl = env.MAIBOT_URL ?? ''
  const m = MAIBOT_URL.exec(maibotUrl)
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535)
    errors.push('MAIBOT_URL must be ws://<loopback>:<port>/maim/<32-hex bot id>/ws')
  const maibotToken = env.MAIBOT_TOKEN ?? ''
  if (maibotToken.trim().length < 8) errors.push('MAIBOT_TOKEN must be set (>= 8 chars) in the environment')
  const authDir = env.WA_AUTH_DIR ?? ''
  const stateDir = env.WA_STATE_DIR ?? ''
  if (!isAbsolute(authDir)) errors.push('WA_AUTH_DIR must be an absolute path')
  if (!isAbsolute(stateDir)) errors.push('WA_STATE_DIR must be an absolute path')
  if (authDir && authDir === stateDir) errors.push('WA_AUTH_DIR and WA_STATE_DIR must differ')
  const killFile = env.WA_KILL_FILE || (stateDir ? join(stateDir, 'KILL') : '')
  const limits: Limits = {
    maxAgeSec: int(env, 'WA_MAX_AGE_SEC', DEFAULT_LIMITS.maxAgeSec, 10, 3600, errors),
    sendMinIntervalMs: int(env, 'WA_SEND_MIN_INTERVAL_MS', DEFAULT_LIMITS.sendMinIntervalMs, 500, 600000, errors),
    sendMaxPerMinute: int(env, 'WA_SEND_MAX_PER_MIN', DEFAULT_LIMITS.sendMaxPerMinute, 1, 60, errors),
    sendTimeoutMs: int(env, 'WA_SEND_TIMEOUT_MS', DEFAULT_LIMITS.sendTimeoutMs, 1000, 120000, errors),
    maxTextLength: DEFAULT_LIMITS.maxTextLength,
  }
  const pc = env.WA_PRIVATE_CHATS ?? ''
  if (!['', '0', '1'].includes(pc)) errors.push('WA_PRIVATE_CHATS must be 0 or 1')
  const rr = env.WA_READ_RECEIPTS ?? ''
  if (!['', '0', '1'].includes(rr)) errors.push('WA_READ_RECEIPTS must be 0 or 1')
  const proxy = parseProxyEnv(env, errors)
  if (errors.length) throw new ConfigError(errors.join('; '))
  const privateChats = pc === '1'
  return {
    ...limits,
    botJid,
    botLid,
    groups,
    allGroups,
    maibotUrl,
    maibotToken,
    authDir,
    stateDir,
    killFile,
    privateChats,
    readReceipts: rr !== '0',
    proxy,
  }
}
