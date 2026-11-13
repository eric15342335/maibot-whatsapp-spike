// Loaded via `node --import`. Any non-loopback TCP/TLS connect, any DNS resolver query and any UDP socket throws and fails the run.
import dgram from 'node:dgram'
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1'])
const KEY = Symbol.for('maibot-wa.blockedNet')
const g = globalThis as { [KEY]?: string[] }
export const blocked: string[] = (g[KEY] ??= [])

function check(host: unknown): void {
  const h = typeof host === 'string' ? host.replace(/^\[|\]$/g, '') : 'localhost'
  if (!LOOPBACK.has(h)) {
    blocked.push(h)
    throw new Error(`offline test guard: blocked network connection to ${h}`)
  }
}

const connect = net.Socket.prototype.connect as (...a: unknown[]) => net.Socket
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const [first, b] = args
  const a = Array.isArray(first) ? first[0] : first // net.connect passes a normalized [options, cb] array
  if (typeof a === 'object' && a !== null) {
    const o = a as { path?: string; host?: string }
    if (!o.path) check(o.host)
  } else if (typeof a === 'number') check(typeof b === 'string' ? b : 'localhost')
  return connect.apply(this, args)
} as typeof net.Socket.prototype.connect

// DNS: lookup() goes through the OS resolver and is allowed for loopback names only.
// resolve*() and reverse() always query a DNS server, even for "localhost", so they are blocked outright.
type Fn = (this: unknown, ...a: unknown[]) => unknown
function deny(what: unknown): never {
  blocked.push(String(what))
  throw new Error(`offline test guard: blocked DNS query for ${String(what)}`)
}
function wrapDns(target: object): void {
  const t = target as Record<string, unknown>
  for (const name of Object.getOwnPropertyNames(target)) {
    const orig = t[name]
    if (typeof orig !== 'function') continue
    if (name === 'lookup' || name === 'lookupService')
      t[name] = function (this: unknown, host: unknown, ...rest: unknown[]) {
        check(host)
        return (orig as Fn).call(this, host, ...rest)
      }
    else if (name.startsWith('resolve') || name === 'reverse') t[name] = (host: unknown) => deny(host)
  }
}
for (const t of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) wrapDns(t)
// UDP: nothing in the adapter uses it, so any socket is an escape attempt.
;(dgram as { createSocket: unknown }).createSocket = () => {
  blocked.push('udp')
  throw new Error('offline test guard: blocked UDP socket')
}
syncBuiltinESMExports() // so `import { lookup } from 'node:dns'` sees the wrapped versions

process.on('exit', () => {
  if (blocked.length) {
    process.stderr.write(
      `offline test guard: ${blocked.length} blocked network attempt(s): ${[...new Set(blocked)].join(', ')}\n`,
    )
    process.exitCode = 1
  }
})
