# MaiBot WhatsApp group adapter

Bridges allowlisted WhatsApp groups, and private chats when `WA_PRIVATE_CHATS=1`, to MaiBot's maim gateway through Baileys. It carries text, mentions, quotes, images, stickers, and manual messages typed by the account owner.

**Status: pilot candidate, not production-ready.** Every test so far ran offline. No WhatsApp session has been opened. See [Limitations](#limitations).

## Quick start (offline, about 10 minutes)

1. Build the test image:

   ```bash
   docker build -f Dockerfile.test -t maibot-wa-test .
   ```

2. Run the Node checks (format, lint, types, unused code, 159 tests):

   ```bash
   docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test sh -c 'bun install --frozen-lockfile && bun run check'
   ```

On Git Bash for Windows, set `MSYS_NO_PATHCONV=1` and use `$(pwd -W)` in place of `$PWD`.

## More checks

Each needs the core image first:

```bash
docker build -f Dockerfile.core -t maibot-wa-core .
```

| Check | Time | Command |
| --- | --- | --- |
| Core gate: the adapter against MaiBot's real routing and send code | 1 min | `docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-core python -m pytest -q test/core` |
| MaiBot's own gateway tests | 1 min | `docker run --rm maibot-wa-core sh -c 'cd /opt/MaiBot && python -m pytest -q pytests/host/test_maim_gateway.py'` |
| Python lint | 1 min | `docker run --rm -v "$PWD:/work" maibot-wa-core sh -c 'ruff check test && ruff format --check test && mypy test && pylint test && pyscn check test'` |
| Mutation testing (report in `logs/`) | 5 to 30 min | `docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test bun run mutate` |

`bun run check` also runs an e2e test against the real MaiBot gateway code on loopback. Every test blocks connections to anything other than loopback (`test/guard.ts` for Node, `test/fixtures/netguard.py` for Python).

## Pinned versions

| Component | Version |
| --- | --- |
| Node | 22.23.4 (runs `.ts` files directly) |
| bun | 1.4.4, installs only packages at least 7 days old |
| uv | 0.13.7, `exclude-newer` set 7 days back |
| Python | 3.12 |
| Baileys | npm `7.0.0-rc14`, source read at `81345beb67ca3fb0eb79a2c20cd4ac24da517929` |
| ws | 8.22.1 |
| MaiBot | `03347c9b8f6fa2208e763da3cd4713db22af87bf` |
| TypeScript | 7.0.2, type check only |

Lock files: `bun.lock` for Node, `uv.lock` for Python. In `pyproject.toml`, the project dependencies are what the e2e fixture needs. The `core` group holds MaiBot's `requirements.txt` at the pinned commit, and the `lint` group holds the Python linters. Docker base images are pinned by digest. To refresh the Python lock, run `uv lock` inside `maibot-wa-test`.

## Layout

| Path | Role |
| --- | --- |
| `src/translate.ts` | Converts between WhatsApp messages and MaiBot frames, and checks outbound frames. No I/O |
| `src/store.ts` | State on disk: phone number and LID pairs, group members, dedupe keys, outbound reservations |
| `src/adapter.ts` | Inbound and outbound flow, queues, rate limits, kill switch |
| `src/maibot.ts` | WebSocket client for the maim gateway |
| `src/proxy.ts` | Outbound HTTP, HTTPS and SOCKS5 proxy transport for WhatsApp sockets and fetch |
| `src/live.ts` | Baileys session: auth directory, pairing, identity and group checks, reconnects |
| `src/groups.ts` | One-off pairing and group listing helper (`--list-groups`) |
| `src/main.ts` | Entry point. Exits unless given `--live` or `--list-groups` and `WA_LIVE_ACK` |
| `test/` | Offline tests |
| `test/core/` | Core gate |
| `test/fixtures/server.py` | Test-only MaiBot gateway with a fake brain. Do not deploy it |
| `docs/notes.md` | MaiBot and Baileys contracts the adapter relies on, and the code review log |
| `deploy/` | Docker pilot: `compose.yml`, `wa.sh` control script, `AGENTS.md` for AI agents, `maibot_patches.py` local MaiBot fixes |

## Configuration

1. Copy `.env.example` to a file outside the repo.
2. Run `chmod 600` on it and fill in the real values.
3. In MaiBot, add the bot account to `bot.platforms`, for example `["whatsapp:<bot digits>@s.whatsapp.net"]`. Without this entry MaiBot has no WhatsApp send route and replies are dropped.

The adapter reads only the process environment, never a file in the repo. A config error names the variable but not its value.

To route WhatsApp connections through an outbound proxy (both `--live` and `--list-groups`), set `WA_PROXY` to an `http://`, `https://`, `socks5://` or `socks5h://` URL. When `WA_PROXY` is unset or empty, the adapter falls back to standard `HTTPS_PROXY` / `https_proxy` / `ALL_PROXY` / `all_proxy` (and `HTTP_PROXY` / `http_proxy` for plain HTTP) and honors `NO_PROXY` / `no_proxy`. The loopback connection to MaiBot (`MAIBOT_URL`) is always direct and never uses a proxy.

## Live pilot (operator only, about 30 minutes)

For the Docker setup with MaiBot included, use [deploy/README.md](deploy/README.md) and `deploy/wa.sh`. The steps below are for running the adapter on its own.

Use a dedicated test number and one test group whose members have agreed. WhatsApp may restrict accounts that run unofficial clients.

1. Use Linux or Docker. `main.ts` refuses live mode on Windows because protecting the auth directory needs POSIX file modes.
2. Start MaiBot with `bot.platforms` set, maim token auth on, and the gateway bound to loopback.
3. Create `WA_AUTH_DIR` and `WA_STATE_DIR` as new, empty directories on a local disk, owned by the service user. The adapter sets the directories to 0700 and their files to 0600. It refuses a directory that holds anything else.
4. Load the env file and acknowledge the risk:

   ```bash
   set -a; . /path/outside/repo/maibot-wa.env; set +a; export WA_LIVE_ACK=account-may-be-restricted
   ```

5. Start the adapter:

   ```bash
   node src/main.ts --live
   ```

6. On first start it logs a pairing code. Enter it on the phone under WhatsApp > Linked devices > Link with phone number.
7. Watch the JSON log on stderr. The adapter exits if the paired account is not `WA_BOT_JID`, or if the bot belongs to none of `WA_GROUPS`.

Exit code `2` means `--live` was missing. Exit code `78` means bad config or no `WA_LIVE_ACK`.

### Kill switch and rollback

| Goal | Action |
| --- | --- |
| Stop traffic, keep the process | `touch "$WA_STATE_DIR/KILL"` (or the path in `WA_KILL_FILE`). Takes effect on the next message |
| Stop the process | SIGINT or SIGTERM |
| Roll back | Stop the process, remove the `whatsapp:...` entry from `bot.platforms`, then unlink the device in WhatsApp > Linked devices |
| Delete all local data | Delete `WA_AUTH_DIR` (session keys) and `WA_STATE_DIR` (`state.json`) |

## Data on disk

- `WA_AUTH_DIR` holds the Baileys session keys. Treat them like a password.
- `WA_STATE_DIR/state.json` holds identity pairs, group member ids, dedupe keys (kept 2 days, up to 20000), outbound reservations (kept 7 days, up to 5000) and, for private chats, the jid each person last wrote from (up to 5000). It holds no message text.
- Logs go to stderr as JSON: event names, group ids and counts. Message text, tokens and the ids of people in private chats are not logged.

## Delivery

Both directions deliver each message at most once.

- **Inbound:** the dedupe key is saved before the frame goes to MaiBot. If the process crashes or MaiBot is down between those two steps, that message is lost.
- **Outbound:** a reservation is saved before the send. A timeout or unclear result is marked `uncertain` and not retried. The adapter does not send MaiBot a message id echo: MaiBot would rename the message only in its database, and the planner could then not find the ids that quotes carry. When someone quotes the bot, the adapter passes MaiBot's own id for that message.

## Limitations

- The Baileys session code (`src/live.ts`) has run only against fakes.
- Text, mentions, quotes, raster images (JPEG, PNG, GIF, WebP up to 8 MiB), and non-Lottie stickers are forwarded; video, audio, documents, reactions, edits, view-once, disappearing, status, broadcast and channel messages are dropped. Outbound frames carry text, mentions, quotes, images, and emojis (standalone WebP emojis go out as WhatsApp stickers; other formats go out as images). Private chats are off unless `WA_PRIVATE_CHATS=1`. With it on, anyone can DM the bot, and the bot replies only to people who messaged it first (it remembers up to 5000).
- Manual messages typed by the human behind the bot's WhatsApp account (from the phone or WhatsApp Web) in an allowlisted group or private chat are forwarded to MaiBot as self history (`wa_manual_self: true`) without sending read receipts or triggering a self-reply loop, and suppress stale in-flight or queued bot replies for that chat. Note-to-Self DMs remain ignored.
- The bot sends read receipts (blue ticks) for every message it forwards to MaiBot, in groups and private chats. Set `WA_READ_RECEIPTS=0` to turn that off. Dropped messages are never marked read.
- When someone quotes a message the adapter does not know, the quoted text (plain or extended text only, cut at 200 characters) is put in front of the message as `[回复了一条作者未核验的消息: <text>] `, MaiBot's own wording for a reply whose author it cannot verify. The text is never logged.
- The quote cache is in memory. After a restart, replies to older messages go out without the quote.
- Rate-limit state is in memory and resets on restart.
- The reconnect counter resets after each verified connection. A link that verifies and then keeps dropping is slowed only by the backoff.
- While WhatsApp reports a reachout time lock, sends are refused. Inbound keeps working.
- A sender seen only by LID, with no alt id, group metadata or lid-mapping event, gets the LID as identity. If the same person later appears by phone number, they may count as two people. Mentions of them are refused.
- The MaiBot planner and LLM were not run. The core gate covers routing and sending only.
- A successful socket write does not prove the message reached the group.
