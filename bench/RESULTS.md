# Node versus Bun for the adapter (2026-12-01)

Question: does the adapter use less memory on Bun than on Node, without breaking anything?

Decision: the live adapter runs on Bun 1.4.4 (`Dockerfile.adapter`). The tests still run on Node. The benchmark harness is in commit `ba921c3` under `bench/`. The runs used Node 22.23.4 and Baileys 7.0.0-rc14.

## Results

Every run had the same workload: 20 s start-up, 60 s idle, 180 s load and 90 s cool-down. The load was 3 group messages per second plus a burst of 15 messages every 30 s: 615 messages in 3 groups of 151 members, and 17 of them were images of 120 KB. Each run had 4 dedicated CPU cores. There were two rounds, shown as round 1 / round 2.

| Config                                    | Idle RSS  | Load median | Peak RSS  | After load | Heap max | CPU under load  |
| ----------------------------------------- | --------- | ----------- | --------- | ---------- | -------- | --------------- |
| Node                                      | 128 / 127 | 138 / 153   | 152 / 156 | 151 / 153  | 42       | 8.2 s / 8.2 s   |
| Node `--max-old-space-size=96`            | 125 / 122 | 135 / 136   | 159 / 159 | 148 / 149  | 38       | 8.1 s / 7.6 s   |
| Node cap + `--max-semi-space-size=1`      | 128 / 125 | 138 / 130   | 139 / 141 | 139 / 131  | 36       | 10.8 s / 11.3 s |
| Node cap + semi 1 + `--optimize-for-size` | 129 / 128 | 130 / 130   | 139 / 139 | 131 / 131  | 34       | 10.5 s / 9.6 s  |
| Bun                                       | 77 / 78   | 99 / 101    | 131 / 126 | 97 / 95    | 21       | 7.1 s / 7.3 s   |
| Bun `--smol`                              | 76 / 77   | 97 / 98     | 132 / 134 | 93 / 95    | 21       | 7.2 s / 7.0 s   |

All values are in MB except CPU. CPU is user plus system time for the 180 s load phase. Idle CPU was under 0.1 s per minute for every config.

- Bun used about 50 MB less memory when idle and about 12% less CPU under load.
- Node's heap never grew past 42 MB, so a heap cap did not help. Bun `--smol` made no measurable difference.
- Crypto output, Signal messages encrypted on one runtime and decrypted on the other, exit codes, auth file modes and the SIGTERM drain were the same on both runtimes.

## Bun caveats that still apply

- Bun's `fetch` ignores the agents that the adapter passes to Baileys. It reads `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` instead, and it supports only http and https proxies. So `useProxyForBunFetch` in `src/proxy.ts` copies the adapter's proxy settings into those variables. It leaves out `NO_PROXY` entries with spaces or CIDR ranges, because the adapter's own matching ignores them but Bun would honor them.
- `test/guard.ts` patches Node's `net.Socket`. Bun's `ws` opens its own sockets, so the guard does not see them. A test run under Bun is offline only in a container with `--network none`.

## What the benchmark does not cover

- The real Baileys socket. The harness replaced `makeWASocket` and did the per-message Baileys work itself (decryption, decoding, encryption and media encryption). It did not cover the noise handshake, keep-alives, app-state sync, the history bootstrap or Baileys' own caches, so production memory is higher on both runtimes.
- A live connection, the server's slower N100 CPU cores, and runs of hours or days.
