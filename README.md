# MaiBot WhatsApp group adapter

Connects allowlisted WhatsApp groups (via Baileys) to MaiBot's maim gateway. Text, mentions and quotes only.

**Status: pilot candidate, not production-ready.** All verification so far is offline. No WhatsApp session has been opened. See [Limitations](#limitations).

## Pinned versions

| Component | Version |
| --- | --- |
| Node | 22.23.4 (runs `.ts` directly via type stripping) |
| bun | 1.4.4 (package manager, `minimumReleaseAge` 7 days) |
| uv | 0.13.7 (`uv.lock`, `exclude-newer` 7 days) |
| Python | 3.12 |
| Baileys | npm `7.0.0-rc14`, source read at `81345beb67ca3fb0eb79a2c20cd4ac24da517929` |
| ws | 8.22.1 |
| MaiBot | `03347c9b8f6fa2208e763da3cd4713db22af87bf` |
| TypeScript | 7.0.2 (`tsc --noEmit` only) |

Locks: `bun.lock` (Node) and `uv.lock` (Python). `pyproject.toml` has the e2e fixture deps as project dependencies, plus two groups: `core` (MaiBot's `requirements.txt` at the pinned commit) and `lint`. Docker base images are pinned by digest. To refresh the Python lock: `uv lock` inside `maibot-wa-test`.

## Layout

| Path | Role |
| --- | --- |
| `src/translate.ts` | Pure WhatsApp ↔ MaiBot frame conversion and outbound checks |
| `src/store.ts` | Durable state: PN/LID identity, members, dedupe keys, outbound reservations |
| `src/adapter.ts` | Inbound and outbound flow, queues, rate limits, kill switch |
| `src/maibot.ts` | WebSocket client for the maim gateway |
| `src/live.ts` | Baileys session: auth dir, pairing, identity and group checks, reconnects |
| `src/main.ts` | Entry point. Refuses to run without `--live` and `WA_LIVE_ACK` |
| `test/` | Offline tests. `test/guard.ts` (Node) and `test/fixtures/netguard.py` (Python) block any non-loopback connection |
| `test/core/` | Core gate: the real MaiBot routing code with the real adapter |
| `test/fixtures/server.py` | Test-only MaiBot gateway with a fake brain. Do not deploy |

## Install and test (offline)

Everything runs in Docker. Nothing here opens a WhatsApp session.

```bash
docker build -f Dockerfile.test -t maibot-wa-test .
```

```bash
docker build -f Dockerfile.core -t maibot-wa-core .
```

```bash
docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test sh -c 'bun install --frozen-lockfile && bun run check'
```

`bun run check` = oxfmt, oxlint, tsc, knip, and the Node suite (unit, inbound, outbound, lifecycle, and an e2e run against the real MaiBot gateway code on loopback).

Core gate (real `MessageBase`, `RouteKeyFactory`, `SessionMessage`, `PlatformIOManager` and `LegacyPlatformDriver`), then MaiBot's own gateway tests:

```bash
docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-core python -m pytest -q test/core
```

```bash
docker run --rm maibot-wa-core sh -c 'cd /opt/MaiBot && python -m pytest -q pytests/host/test_maim_gateway.py'
```

Python lint:

```bash
docker run --rm -v "$PWD:/work" maibot-wa-core sh -c 'ruff check test && ruff format --check test && mypy test && pylint test && pyscn check test'
```

Mutation testing (about 5 minutes, report in `logs/`):

```bash
docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test bun run mutate
```

On Git Bash for Windows, set `MSYS_NO_PATHCONV=1` and use `$(pwd -W)` in place of `$PWD`.

## Configuration

Copy `.env.example` to a file **outside the repo**, `chmod 600` it, and fill in real values. The adapter reads only the process environment. It never reads a file in the repo. Config errors name the variable and never print its value.

MaiBot side: add the bot account to `bot.platforms`, for example `["whatsapp:<bot digits>@s.whatsapp.net"]`. Without it MaiBot creates no WhatsApp send route and replies go nowhere.

## Live pilot (operator only)

Use a dedicated test number and one test group whose members have agreed. WhatsApp may restrict accounts that run unofficial clients.

0. Run it on Linux (or in Docker). `main.ts` refuses live mode on Windows because auth-dir protection relies on POSIX modes.
1. Start MaiBot with `bot.platforms` set, maim token auth on, bound to loopback.
2. Create `WA_AUTH_DIR` and `WA_STATE_DIR` as new, empty directories on a local disk, owned by the service user. The adapter sets them to 0700 and its files to 0600, and refuses a directory that holds anything else.
3. Load the env file: `set -a; . /path/outside/repo/maibot-wa.env; set +a`
4. Set `WA_LIVE_ACK=account-may-be-restricted`.
5. Run `node src/main.ts --live`. On first start it logs a pairing code. Enter it in WhatsApp > Linked devices > Link with phone number.
6. Watch the JSON log on stderr. The adapter exits if the paired account differs from `WA_BOT_JID`, or if the bot belongs to none of `WA_GROUPS`.

Exit codes: `2` no `--live`; `78` bad config or missing `WA_LIVE_ACK`.

### Kill switch and rollback

- **Stop traffic now**: `touch "$WA_STATE_DIR/KILL"` (or `WA_KILL_FILE`). Inbound and outbound stop on the next message. The process keeps running.
- **Stop the process**: SIGINT or SIGTERM.
- **Roll back**: stop the process, remove `whatsapp:...` from `bot.platforms`, and unlink the device in WhatsApp > Linked devices.
- **Forget everything**: delete `WA_AUTH_DIR` (session keys) and `WA_STATE_DIR` (state.json).

## Data kept on disk

- `WA_AUTH_DIR`: Baileys session keys. Treat as a password. 0700 directory, 0600 files.
- `WA_STATE_DIR/state.json`: identity pairs, group member ids, dedupe keys (2 days, max 20000), outbound reservations (7 days, max 5000). It holds no message text.
- Logs: JSON on stderr with event names, group ids and counts. Message text and tokens are not logged.

## Delivery semantics

- **Inbound** is at most once. The dedupe key is saved before the frame goes to MaiBot. A crash or a MaiBot outage in between loses that message.
- **Outbound** is at most once. The reservation is saved before the send. A timeout or unclear result is marked `uncertain` and never retried. The echo to MaiBot goes out only after WhatsApp confirms a message id.

## Limitations

- No live run yet. The Baileys session code (`src/live.ts`) is tested only against fakes.
- Text, mentions and quotes only. Media, reactions, edits, view-once and disappearing messages are dropped. Private chats are ignored.
- The quote cache lives in memory. After a restart, replies to older messages go out without the quote.
- Rate-limit state lives in memory and resets on restart.
- The reconnect counter resets after each verified connection, so a link that verifies and then drops repeatedly is slowed only by backoff.
- While WhatsApp reports a reachout time lock, sends are refused. Inbound still flows.
- A sender seen only by LID, with no alt id, group metadata or lid-mapping event, gets the LID as identity. A later PN for the same person may then count as a second identity (mentions still fail closed).
- The MaiBot planner and LLM were not run. The core gate covers routing and the send pipeline only.
- Socket write success is not an end-to-end delivery receipt.
