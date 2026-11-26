// Durable state: identity mapping, group members, dedupe keys and outbound reservations.
// Message text is not stored here. Each save writes a temp file, fsyncs it and renames it over state.json (mode 0600).
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LID_JID, PN_JID } from './config.ts'
import { isUserJid as isUser, type Directory } from './translate.ts'

// failed: the send promise rejected after the adapter had given up waiting, so WhatsApp did not post it.
export type OutboundStatus = 'reserved' | 'sent' | 'uncertain' | 'failed'
// byMid: MaiBot knows this message by its own id. Records written before that change were echoed, so MaiBot's
// database holds the WhatsApp key for them instead.
// retried: the one allowed retry of this frame has been started. It stays set across restarts.
type Outbound = { status: OutboundStatus; actual?: string; at: number; byMid?: true; retried?: true }

type State = {
  v: 1
  account: string
  selfLids?: string[] // verified LIDs belonging to the bot's own account, independent of canon conflicts
  canon: Record<string, string> // jid -> stable canonical id (first assignment wins)
  pairs: Record<string, string> // lid -> pn (verified only)
  members: Record<string, Record<string, string>> // group -> canonical -> raw jid in group addressing mode
  seen: Record<string, number> // message key -> first seen ms
  outbound: Record<string, Outbound> // "<chat>|<mai message id>" -> reservation; chat is a group jid or a canonical user id
  dms?: Record<string, string> // canonical user -> jid they last messaged the bot from (private replies go there)
}

const SEEN_TTL_MS = 2 * 24 * 3600 * 1000
const OUTBOUND_TTL_MS = 7 * 24 * 3600 * 1000
const MAX_SEEN = 20000
const MAX_OUTBOUND = 5000
const MAX_DMS = 5000
const MAX_MEMBER_GROUPS = 500

export class Store implements Directory {
  readonly file: string | null
  private s: State
  private now: () => number
  conflicts = 0

  constructor(dir: string | null, account: string, opts: { now?: () => number; selfLid?: string } = {}) {
    this.file = dir ? join(dir, 'state.json') : null
    this.now = opts.now ?? Date.now
    this.s = { v: 1, account, canon: {}, pairs: {}, members: {}, seen: {}, outbound: {} }
    if (this.file) {
      let text: string | null = null
      try {
        text = readFileSync(this.file, 'utf8')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
      if (text !== null) {
        const loaded = JSON.parse(text) as State
        if (loaded.v !== 1) throw new Error('state.json: unsupported version')
        // Identity decisions belong to one WhatsApp account. Refuse a file written for another.
        if (loaded.account !== account) throw new Error('state.json belongs to a different account; move it aside')
        this.s = loaded
      }
    }
    this.s.canon[account] = account
    if (opts.selfLid) this.setSelfLid(opts.selfLid)
  }

  // identity
  private partner(jid: string): string | undefined {
    if (LID_JID.test(jid)) return this.s.pairs[jid]
    for (const [lid, pn] of Object.entries(this.s.pairs)) if (pn === jid) return lid
    return undefined
  }

  /** Stable id for a user JID. The first answer sticks: the PN when a verified pair is already known, else the JID itself. */
  canonical(jid: string): string {
    const known = this.s.canon[jid]
    if (known) return known
    const p = this.partner(jid)
    const c = (p && this.s.canon[p]) || (p && PN_JID.test(p) ? p : jid)
    this.s.canon[jid] = c
    if (p && !this.s.canon[p]) this.s.canon[p] = c
    return c
  }

  /** Record a verified LID and PN pair from Baileys alt fields, lid-mapping.update or group metadata. Returns false on conflict. */
  link(lid: string, pn: string): boolean {
    if (!LID_JID.test(lid) || !PN_JID.test(pn)) return false
    const oldPn = this.s.pairs[lid]
    const oldLid = this.partner(pn)
    if ((oldPn && oldPn !== pn) || (oldLid && oldLid !== lid)) {
      this.conflicts++
      return false
    }
    const cl = this.s.canon[lid],
      cp = this.s.canon[pn]
    if (cl && cp && cl !== cp) {
      this.conflicts++
      return false
    } // both ids already in use as separate people; merging would rewrite history
    this.s.pairs[lid] = pn
    if (cl && !cp) this.s.canon[pn] = cl
    if (cp && !cl) this.s.canon[lid] = cp
    return true
  }

  pairOf(lid: string): string | undefined {
    return this.s.pairs[lid]
  }

  /** Record a verified LID for our own account, independent of canonical-id conflicts. */
  setSelfLid(lid: string): void {
    if (!LID_JID.test(lid)) return
    const list = (this.s.selfLids ??= [])
    if (!list.includes(lid)) list.push(lid)
    this.link(lid, this.s.account)
  }

  hasSelfLid(): boolean {
    return (this.s.selfLids?.length ?? 0) > 0 || this.partner(this.s.account) !== undefined
  }

  isSelf(jid: string): boolean {
    return (
      jid === this.s.account ||
      (this.s.selfLids?.includes(jid) ?? false) ||
      this.s.canon[jid] === this.s.account ||
      this.partner(jid) === this.s.account
    )
  }

  // members
  addMember(group: string, raw: string): string {
    const c = this.canonical(raw)
    const cur = this.s.members[group] ?? {}
    delete this.s.members[group] // re-insert so oldest groups are trimmed first
    cur[c] = raw
    this.s.members[group] = cur
    return c
  }
  /** Drop a group's members before reloading them from metadata, so people who left can no longer be mentioned. */
  resetMembers(group: string): void {
    delete this.s.members[group]
  }
  memberJid(group: string, canonical: string): string | undefined {
    return this.s.members[group]?.[canonical]
  }

  // private chats
  /** Remember where a person messaged the bot from. Only these people can get a private reply. */
  noteDm(canonical: string, raw: string): void {
    const dms = (this.s.dms ??= {})
    delete dms[canonical] // re-insert so the oldest entries are first when the cap trims
    dms[canonical] = raw
  }
  dmJid(canonical: string): string | undefined {
    const dms = this.s.dms
    // Own keys only, so a frame naming `toString` or `__proto__` cannot pick up an inherited value.
    const raw = isUser(canonical) && dms && Object.hasOwn(dms, canonical) ? dms[canonical] : undefined
    return isUser(raw) ? raw : undefined
  }

  // dedupe
  seen(key: string): boolean {
    return key in this.s.seen
  }
  markSeen(key: string): void {
    this.s.seen[key] = this.now()
  }

  // outbound reservations
  outbound(key: string): Outbound | undefined {
    return this.s.outbound[key]
  }
  setOutbound(key: string, status: OutboundStatus, actual?: string, retried?: true): void {
    const was = this.s.outbound[key]?.retried
    this.s.outbound[key] = {
      status,
      at: this.now(),
      byMid: true,
      ...(actual ? { actual } : {}),
      ...(retried || was ? { retried: true as const } : {}),
    }
  }
  /** WhatsApp key of a message this adapter sent to the chat for MaiBot id `mid`, once WhatsApp confirmed it. */
  ownActual(chat: string, mid: string): string | undefined {
    const o = this.s.outbound[`${chat}|${mid}`]
    return o?.status === 'sent' ? o.actual : undefined
  }

  /** True if this WhatsApp key belongs to a message this adapter sent to `chat`. */
  isOwnActual(chat: string, key: string): boolean {
    const prefix = `${chat}|`
    for (const [k, o] of Object.entries(this.s.outbound)) {
      if (o.actual === key && k.startsWith(prefix)) return true
    }
    return false
  }

  /** The id MaiBot uses for a message with this WhatsApp key, or undefined if this adapter never forwarded or sent it. */
  replyTarget(chat: string, key: string): string | undefined {
    if (this.seen(key)) return key
    const prefix = `${chat}|`
    for (const [k, o] of Object.entries(this.s.outbound)) {
      if (o.actual === key && k.startsWith(prefix)) return o.byMid ? k.slice(prefix.length) : key
    }
    return undefined
  }

  save(): void {
    const now = this.now()
    prune(
      this.s.seen,
      v => now - v > SEEN_TTL_MS,
      MAX_SEEN,
      v => v,
    )
    prune(
      this.s.outbound,
      v => now - v.at > OUTBOUND_TTL_MS,
      MAX_OUTBOUND,
      v => v.at,
    )
    const dms = Object.keys(this.s.dms ?? {})
    for (const k of dms.slice(0, Math.max(0, dms.length - MAX_DMS))) delete this.s.dms![k]
    const groups = Object.keys(this.s.members)
    for (const g of groups.slice(0, Math.max(0, groups.length - MAX_MEMBER_GROUPS))) delete this.s.members[g]
    if (!this.file) return
    const tmp = this.file + '.tmp'
    const fd = openSync(tmp, 'w', 0o600)
    try {
      writeSync(fd, JSON.stringify(this.s))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.file)
    // Sync the directory too, so the rename itself survives a power cut. Windows cannot open a directory this way.
    if (process.platform === 'win32') return
    const dirFd = openSync(dirname(this.file), 'r')
    try {
      fsyncSync(dirFd)
    } finally {
      closeSync(dirFd)
    }
  }
}

function prune<T>(rec: Record<string, T>, expired: (v: T) => boolean, max: number, age: (v: T) => number): void {
  for (const [k, v] of Object.entries(rec)) if (expired(v)) delete rec[k]
  const keys = Object.keys(rec)
  if (keys.length <= max) return
  keys.sort((a, b) => age(rec[a]!) - age(rec[b]!))
  for (const k of keys.slice(0, keys.length - max)) delete rec[k]
}
