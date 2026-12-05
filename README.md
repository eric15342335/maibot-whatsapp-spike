# MaiBot WhatsApp group adapter

This adapter connects allowlisted WhatsApp groups, and private chats when `WA_PRIVATE_CHATS=1`, to MaiBot's maim gateway through Baileys. It carries text, mentions, quotes, images and stickers in both directions. Messages that the account owner types on the phone go to MaiBot as the bot's own history and stop its pending replies in that chat.

To run it with MaiBot in Docker, follow [deploy/README.md](deploy/README.md). [docs/notes.md](docs/notes.md) explains the MaiBot contracts, delivery, queues, retries, media and the proxy.

## Quick start (offline, about 10 minutes)

1. Build the test image:

   ```bash
   docker build -f Dockerfile.test -t maibot-wa-test .
   ```

2. Run the Node checks (format, lint, types, unused code, unit and e2e tests):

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
| Python lint | 1 min | `docker run --rm -v "$PWD:/work" maibot-wa-core sh -c 'ruff check test deploy && ruff format --check test deploy && mypy test deploy && pylint test && pyscn check test'` |
| Mutation testing (report in `logs/`) | 5 to 30 min | `docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test bun run mutate` |

Stryker skips `test/e2e.test.ts`, and its `tsconfigFile` names a file that does not exist, so it leaves `tsconfig.json` alone (Node runs the `.ts` files directly).

`bun run check` also runs an e2e test against the real MaiBot gateway code on loopback. Every test blocks connections to anything other than loopback (`test/guard.ts` for Node, `test/fixtures/netguard.py` for Python).

## Layout

| Path | Role |
| --- | --- |
| `src/translate.ts` | Converts between WhatsApp messages and MaiBot frames, and checks outbound frames. No I/O |
| `src/store.ts` | State on disk: phone number and LID pairs, group members, dedupe keys, outbound reservations |
| `src/adapter.ts` | Inbound and outbound flow, queues, rate limits, kill switch |
| `src/maibot.ts` | WebSocket client for the maim gateway |
| `src/proxy.ts` | Outbound HTTP and HTTPS proxy transport for WhatsApp sockets and fetch |
| `src/live.ts` | Baileys session: auth directory, pairing, identity and group checks, reconnects |
| `src/groups.ts` | One-off pairing and group listing helper (`--list-groups`) |
| `src/main.ts` | Entry point. Exits unless given `--live` or `--list-groups` and `WA_LIVE_ACK` |
| `test/` | Offline tests |
| `test/core/` | Core gate |
| `test/fixtures/server.py` | Test-only MaiBot gateway with a fake brain. Do not deploy it |
| `docs/notes.md` | MaiBot and Baileys contracts the adapter relies on, and how the adapter works inside |
| `deploy/` | Docker pilot: `compose.yml`, `wa.sh` control script, `AGENTS.md` for AI agents, `maibot_patches.py` local MaiBot fixes |

## Running the standalone adapter

1. Copy `.env.example` to a file outside the repo, run `chmod 600` on it, and fill in the real values. A config error names the invalid variable without printing its value.
2. Start MaiBot with token auth on, the gateway bound to loopback, and the bot account in `bot.platforms` (for example `["whatsapp:<bot digits>@s.whatsapp.net"]`). Without that entry MaiBot drops every reply.
3. Create `WA_AUTH_DIR` and `WA_STATE_DIR` as empty directories on a local disk, owned by the service user. The adapter refuses directories that hold unrelated files.
4. Start the adapter on Linux or in Docker (it refuses Windows, where it cannot protect `WA_AUTH_DIR` with file modes). Unofficial clients can get a WhatsApp account restricted, so it also needs `WA_LIVE_ACK`:

   ```bash
   set -a; . /path/outside/repo/maibot-wa.env; set +a; export WA_LIVE_ACK=account-may-be-restricted
   bun src/main.ts --live
   ```

5. On first start, enter the logged pairing code on the phone under WhatsApp > Linked devices > Link with phone number instead.

The adapter logs JSON to stderr. It stops if the paired account is not `WA_BOT_JID`, or if the bot is in no allowlisted group while private chats are off. Exit code `2` means that `--live` or `--list-groups` was missing. Exit code `78` means invalid config or a missing `WA_LIVE_ACK`.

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
- Logs hold event names, group ids and counts. Message text, tokens and the ids of people in private chats are not logged.

## Limitations

- A crash at the wrong moment can lose a message. A send that times out is not retried, but a send that fails late gets one retry, which in rare cases could post the same reply twice.
- Video, audio, documents, reactions, edits, view-once, disappearing, status, broadcast, channel and Note to Self messages are dropped.
- In private chats the bot can reply only to people who wrote to it first.
- Quotes of older messages, rate limits and reconnect counts reset on restart, because they live in memory.
- A sender known only by LID can show up as two users once their phone number appears.
- The tests use fake Baileys sockets, and the core gate runs no planner or LLM.
