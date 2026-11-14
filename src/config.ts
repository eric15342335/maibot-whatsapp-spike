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

export type Config = Limits & {
  botJid: string
  botLid?: string
  groups: string[]
  maibotUrl: string
  maibotToken: string
  authDir: string
  stateDir: string
  killFile: string
  /** Forward private chats to MaiBot and let it reply to people who messaged the bot first. */
  privateChats: boolean
  /** Send WhatsApp read receipts for messages forwarded to MaiBot. */
  readReceipts: boolean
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

/** Parse the environment. Error messages name the bad variable and leave out its value. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const errors: string[] = []
  const botJid = env.WA_BOT_JID ?? ''
  if (!PN_JID.test(botJid)) errors.push('WA_BOT_JID must be an exact canonical <digits>@s.whatsapp.net JID')
  const botLid = env.WA_BOT_LID || undefined
  if (botLid !== undefined && !LID_JID.test(botLid)) errors.push('WA_BOT_LID must be <digits>@lid when set')
  const groups = (env.WA_GROUPS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  if (groups.length === 0) errors.push('WA_GROUPS must list at least one explicit group JID')
  for (const g of groups) if (!GROUP_JID.test(g)) errors.push('WA_GROUPS contains an invalid group JID')
  if (new Set(groups).size !== groups.length) errors.push('WA_GROUPS contains duplicates')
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
  if (errors.length) throw new ConfigError(errors.join('; '))
  const privateChats = pc === '1'
  return {
    ...limits,
    botJid,
    botLid,
    groups,
    maibotUrl,
    maibotToken,
    authDir,
    stateDir,
    killFile,
    privateChats,
    readReceipts: rr !== '0',
  }
}
