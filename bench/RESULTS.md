# Node vs Bun for the adapter (2026-12-01)

Question: does running the adapter on Bun instead of Node cut its memory use without breaking anything?

Short answer: Bun uses about 50 MB less memory when idle (77 vs 127 MB RSS) and about 12% less CPU under load. Everything the tests and the benchmark exercise works the same, except one thing: with `WA_PROXY` set, Bun sends Baileys' HTTP traffic (media downloads and uploads, history sync, app-state patches) directly instead of through the proxy. The WhatsApp WebSocket itself still goes through the proxy.

Update, same day: that proxy gap is fixed (see "Proxy fix for Bun" below). With an http or https proxy, every WhatsApp request now goes through the proxy on Bun too. A SOCKS proxy makes the adapter refuse to start on Bun.

## What was tested

Code: commit `763be1e`, adapter code from `27d4bc0`. It is byte-identical to the server (per-file sha256 lists match; fingerprint `136def670b4900d4` once Git Bash's `*` binary marker is removed).
Images: `Dockerfile.adapter` (Node 22.23.4, production) and `Dockerfile.adapter.bun` (Bun 1.4.4, same dependency stage). Baileys 7.0.0-rc14, ws 8.22.1.

### Compatibility

| Check                                                                               | Node          | Bun                      |
| ----------------------------------------------------------------------------------- | ------------- | ------------------------ |
| `bun run check` (format, lint, typecheck, knip, 185 tests)                          | pass          | not applicable           |
| 185 tests under the Bun runtime (`bun test`, one process per file, no network)      | 185 pass      | 179 pass, 6 fail (below) |
| Crypto and encoding, 18 fixed-input outputs (`bench/compat.ts`)                     | identical     | identical                |
| Signal pairwise and group messages encrypted on one runtime, decrypted on the other | pass          | pass                     |
| Entry point exit codes (no args 2, bad config 78, no ack 78)                        | same          | same                     |
| Auth state files (useMultiFileAuthState), dir 0700, files 0600                      | 123 files, ok | 123 files, ok            |
| SIGTERM: drain, close, exit code 0                                                  | 41 to 63 ms   | 41 to 61 ms              |
| Proxy routing (`bench/probe-proxy.ts`): ws agent, https agent, fetch dispatcher     | all via proxy | fetch goes direct        |

The 6 Bun test failures:

- 5 in `test/proxy.test.ts`: Bun's `fetch` ignores the undici `dispatcher` option, so requests skip the proxy (and the test CA passed through the dispatcher). Baileys uses that path for media downloads, history sync and app-state patches (`node_modules/baileys/lib/Utils/messages-media.js:297-301`). Baileys also switches uploads to `fetch` when it is not on Node (`messages-media.js:530-641`) and passes the agent only if it is an undici dispatcher, so uploads skip the proxy too. The adapter's `fetchAgent` is an `https.Agent`.
- 1 in `test/lifecycle.test.ts`: the offline guard (`test/guard.ts`) patches `net.Socket`, but Bun's `ws` without an agent opens its own socket, so the guard does not see it. Under Bun, tests are only offline when the container has no network (`--network none`).

### Proxy fix for Bun

Bun's `fetch` reads `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` at each request, supports only http and https proxies (`socks5://` fails with `UnsupportedProxyProtocol`), and leaves `node:http`/`https` requests that pass their own agent alone. So `useProxyForBunFetch` in `src/proxy.ts`, called from `src/main.ts` in both modes, does this on Bun when a proxy is set:

- copies the adapter's proxy URLs, normalized, into `HTTPS_PROXY` and `HTTP_PROXY`, and removes the other proxy variables;
- passes `NO_PROXY` on without entries that contain spaces or a CIDR range. Bun honors those (measured), but the adapter's `shouldBypassProxy` treats them as matching nothing. Exact hosts, `.domain`, `*.domain`, `host:port`, `*` and IP addresses matched the same in both. Loopback is not added: a media URL taken from a message must not reach local services directly. MaiBot's own connection uses a direct agent and needs no entry;
- refuses a SOCKS proxy with a config error (exit 78).

On Node it does nothing. After the fix, `bench/probe-proxy.ts` on Bun shows the WebSocket, `https.request`, `fetch` with a dispatcher and a plain `fetch` upload all going through the proxy. A smoke run of both runtimes with a dead `WA_PROXY` gives the same result: MaiBot connects, text flows, and the 6 image downloads fail at the proxy. Tests: 187 of 187 on Node, including two that start a real `bun` child process. Under `bun test`, 181 of 187 pass; the 6 failures above remain because they test the dispatcher and the guard, which are Node-only.

### Memory and CPU

Workload, identical for every run (`bench/peers.ts`, `bench/harness.ts`): 20 s start-up, 60 s idle, 180 s load, 90 s cool-down, then SIGTERM. Load: 3 group messages per second plus a 15-message burst every 30 s, 615 messages in 3 groups of 151 members, 17 of them images of 120 KB. The fake MaiBot answers about 30% of messages, some with a mention or an image; the adapter's 6-per-minute cap lets 18 replies out. Each run had 4 dedicated cores (`--cpuset-cpus`). RSS is sampled from `/proc` once a second. Two rounds; both shown as round 1 / round 2.

| Config                                    | Idle RSS  | Load median | Peak RSS  | After load | Heap max | CPU under load  |
| ----------------------------------------- | --------- | ----------- | --------- | ---------- | -------- | --------------- |
| Node (production)                         | 128 / 127 | 138 / 153   | 152 / 156 | 151 / 153  | 42       | 8.2 s / 8.2 s   |
| Node `--max-old-space-size=96`            | 125 / 122 | 135 / 136   | 159 / 159 | 148 / 149  | 38       | 8.1 s / 7.6 s   |
| Node cap + `--max-semi-space-size=1`      | 128 / 125 | 138 / 130   | 139 / 141 | 139 / 131  | 36       | 10.8 s / 11.3 s |
| Node cap + semi 1 + `--optimize-for-size` | 129 / 128 | 130 / 130   | 139 / 139 | 131 / 131  | 34       | 10.5 s / 9.6 s  |
| Bun                                       | 77 / 78   | 99 / 101    | 131 / 126 | 97 / 95    | 21       | 7.1 s / 7.3 s   |
| Bun `--smol`                              | 76 / 77   | 97 / 98     | 132 / 134 | 93 / 95    | 21       | 7.2 s / 7.0 s   |

All values in MB except CPU. CPU is user plus system time for the 180 s load phase (615 messages). Idle CPU was under 0.1 s per minute for all.

Notes:

- The heap cap does nothing here: Node's heap never passed 42 MB, so a 96 MB cap never binds. Most of Node's RSS is outside the JS heap: 55 MB of file-backed pages (the node binary) and about 73 MB anonymous at idle.
- A 1 MB young generation (`--max-semi-space-size=1`) lowers Node's peak by about 15 MB but costs 25 to 35% more CPU.
- Bun `--smol` made no measurable difference.
- Neither runtime returns the memory gained under load during the 90 s cool-down (Node about +25 MB, Bun about +18 MB anonymous).

## What this benchmark does not cover

- The real Baileys socket. Baileys checks WhatsApp's noise certificate against WhatsApp's public key (`Utils/noise-handler.js:153-162`), so it cannot connect to a fake server. The harness replaces only `makeWASocket` and does the per-message Baileys work itself: stream AES-GCM, binary node decoding, sender-key decryption, protobuf decoding, sender-key encryption for sends, and media encryption. Not covered: the noise handshake, keep-alives, app-state sync, the history bootstrap, prekey uploads, pairwise sessions per member device, and Baileys' own caches. Production RSS will be higher on both runtimes.
- A live connection on either runtime (needs a separate test number).
- The N100's slower cores. CPU seconds are from this machine; the ratio should carry over better than the absolute values.
- Long runs (hours or days) and growth of the auth directory over time.

## Memory sinks in the code

- `src/store.ts:205-240`: `save()` writes the whole state (up to 20,000 dedupe keys and 5,000 outbound records) with `JSON.stringify` and two fsyncs. It runs on every forwarded message (`src/adapter.ts:621`) and every send (`:830`, `:878`, `:916`, `:978`). Bounded, but it allocates a full copy each time and is the largest per-message cost in adapter code.
- `src/store.ts:66`: `partner()` scans all LID-to-phone pairs for each phone-number lookup. CPU, not memory.
- `src/adapter.ts:26-27`, `:246-247`: two caches of up to 500 entries each hold full `WAMessage` objects (quotes) and message bodies (own sends) for 6 hours.
- `src/adapter.ts:33`, `:224`, `:320`: up to 500 groups of metadata with full participant lists. With `WA_GROUPS=*` and large groups this is the biggest bounded cache.
- `src/adapter.ts:25`: queued replies may hold up to 32 MB. `src/translate.ts:9-11`: an inbound image can be 8 MB, and its MaiBot frame up to 16 MB of base64. `src/live.ts:72` `readBoundedMedia` holds the chunks and the joined buffer at once, so one large image briefly costs several copies.
- History sync is already limited: `src/live.ts:269` (`syncFullHistory: false`) and `:279` (only the initial bootstrap is accepted).
- Baileys keeps its own TTL caches (for example `Socket/messages-recv.js:28-38`, `Socket/messages-send.js:25`, `Utils/message-retry-manager.js:33-55`). They are bounded by time and size.

## Reproduce

```bash
docker build -f Dockerfile.adapter -t maibot-wa-adapter:node .
docker build -f Dockerfile.adapter.bun -t maibot-wa-adapter:bun .
PEERS_CPUSET=12-23 bench/run.sh node-r1 maibot-wa-adapter:node 0-3 node bench/harness.ts
PEERS_CPUSET=12-23 bench/run.sh bun-r1 maibot-wa-adapter:bun 4-7 bun bench/harness.ts
node bench/summarize.ts
```

`BENCH_SCALE=0.1` shortens every phase for a smoke test. Crypto check: `node bench/compat.ts write /tmp/n.json`, then `bun bench/compat.ts verify /tmp/n.json`, and the reverse. Proxy probe: `bun bench/probe-proxy.ts` in a container with `--network none`.
