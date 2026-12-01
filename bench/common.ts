// Shared by the benchmark peers and harness: synthetic ids, the fake WhatsApp stream framing, and a key store.
import {
  addTransactionCapability,
  aesDecryptGCM,
  aesEncryptGCM,
  decodeBinaryNode,
  DEFAULT_CONNECTION_CONFIG,
  encodeBinaryNode,
} from 'baileys'

export const BOT = '900@s.whatsapp.net'
export const BOT_LID = '999@lid'
export const GROUPS = ['120363000001@g.us', '120363000002@g.us', '120363000003@g.us']
export const MEMBERS_PER_GROUP = 150
export const MAI_PORT = 18001
export const WA_PORT = 18002
export const MEDIA_PORT = 18003
export const MAI_PATH = `/maim/${'b'.repeat(32)}/ws`
export const MAI_TOKEN = 'bench-token-not-secret'

/** Synthetic member i of group g: a LID and a phone-number JID, neither a real account. */
export const member = (g: number, i: number) => ({
  lid: `${4000000 + g * 1000 + i}@lid`,
  pn: `${10000000000 + g * 1000 + i}@s.whatsapp.net`,
})

export const quiet: any = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
quiet.child = () => quiet

/** Stand-in for the noise transport: AES-256-GCM with a fixed key and a per-direction counter IV, as Baileys frames it. */
const STREAM_KEY = Buffer.alloc(32, 7)
const iv = (n: number) => {
  const b = Buffer.alloc(12)
  b.writeUInt32BE(n, 8)
  return b
}
export function streamCodec() {
  let tx = 0,
    rx = 0
  return {
    seal: (node: unknown): Buffer =>
      aesEncryptGCM(encodeBinaryNode(node as any), STREAM_KEY, iv(tx++), Buffer.alloc(0)),
    open: async (frame: Buffer): Promise<any> =>
      decodeBinaryNode(aesDecryptGCM(frame, STREAM_KEY, iv(rx++), Buffer.alloc(0))),
  }
}

/**
 * In-memory SignalKeyStore wrapped like makeWASocket wraps auth.keys.
 * `data` is the raw content by key type and id, so a store can be saved to a file and loaded again.
 */
export function memKeyStore(data: Record<string, Record<string, unknown>> = {}) {
  const store = {
    async get(type: string, ids: string[]) {
      const out: Record<string, unknown> = {}
      for (const id of ids) if (data[type]?.[id] !== undefined) out[id] = data[type]![id]
      return out
    },
    async set(d: Record<string, Record<string, unknown>>) {
      for (const [type, items] of Object.entries(d))
        for (const [id, v] of Object.entries(items ?? {})) {
          data[type] ??= {}
          if (v == null) delete data[type]![id]
          else data[type]![id] = v
        }
    },
  }
  return { data, keys: addTransactionCapability(store as any, quiet, DEFAULT_CONNECTION_CONFIG.transactionOpts) }
}

/** A Baileys Signal repository (pairwise sessions and group sender keys) over the given credentials and keys. */
export const signalRepository = (creds: unknown, keys: unknown) =>
  DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds, keys } as any, quiet, async () => [])

/** Deterministic PRNG so every runtime sees the same workload. */
export function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
