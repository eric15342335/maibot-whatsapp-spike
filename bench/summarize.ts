// Summarize bench/out/<label>.json runs into one table. Usage: node bench/summarize.ts [label-prefix...]
// Columns, all for the adapter process only:
//   start   RSS at the end of the 20 s start-up phase
//   idle    median RSS over the last 30 s of the idle phase (before any load)
//   load    median and max RSS during the 180 s load phase
//   after   median RSS over the last 30 s of the cool-down (does memory come back after load?)
//   peak    VmHWM, the highest RSS the kernel saw
//   heap    largest heapUsed the process reported (V8 heap on Node, JSC heap on Bun)
//   cpu     CPU seconds (user + system) at idle and under load, and CPU ms per inbound message under load
//   stop    ms from SIGTERM until the process exited
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(import.meta.dirname, 'out')
const prefixes = process.argv.slice(2)
type Sample = { t: number; phase: string; rssKb: number; hwmKb: number; cpuTicks: number }
const mb = (kb: number) => (kb / 1024).toFixed(0)
const median = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : NaN
}

const rows: string[][] = []
for (const file of readdirSync(dir)
  .filter(f => f.endsWith('.json') && !f.startsWith('smoke'))
  .toSorted()) {
  const label = file.replace(/\.json$/, '')
  if (prefixes.length && !prefixes.some(p => label.startsWith(p))) continue
  const run = JSON.parse(readFileSync(join(dir, file), 'utf8'))
  const samples: Sample[] = run.samples
  const b = run.bounds
  const window = (from: number, to: number) => samples.filter(s => s.t >= from && s.t < to)
  const cpuSeconds = (from: number, to: number) => {
    const w = window(from, to)
    return w.length > 1 ? (w.at(-1)!.cpuTicks - w[0]!.cpuTicks) / 100 : NaN
  }
  const heapUsed = readFileSync(join(dir, `${label}.log`), 'utf8')
    .split('\n')
    .filter(l => l.includes('"bench-mem"'))
    .map(l => JSON.parse(l).heapUsed as number)
  const load = window(b.idle, b.load).map(s => s.rssKb)
  const loadCpu = cpuSeconds(b.idle, b.load)
  rows.push([
    label,
    mb(window(0, b.warm).at(-1)?.rssKb ?? NaN),
    mb(median(window(b.idle - 30, b.idle).map(s => s.rssKb))),
    mb(median(load)),
    mb(Math.max(...load)),
    mb(median(window(b.cool - 30, b.cool).map(s => s.rssKb))),
    mb(Math.max(...samples.map(s => s.hwmKb))),
    (Math.max(...heapUsed) / 1048576).toFixed(0),
    cpuSeconds(b.warm, b.idle).toFixed(2),
    loadCpu.toFixed(1),
    ((loadCpu * 1000) / run.counts.waIn).toFixed(1),
    String(run.counts.waIn),
    String(run.exitMs),
  ])
}
const head = [
  'run',
  'start',
  'idle',
  'load med',
  'load max',
  'after',
  'peak',
  'heap max',
  'cpu idle s',
  'cpu load s',
  'cpu ms/msg',
  'msgs',
  'stop ms',
]
const widths = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)))
const line = (r: string[]) => '| ' + r.map((c, i) => c.padEnd(widths[i]!)).join(' | ') + ' |'
console.log('RSS and heap in MB.')
console.log(line(head))
console.log('|' + widths.map(w => '-'.repeat(w + 2)).join('|') + '|')
for (const r of rows) console.log(line(r))
