# MaiBot WhatsApp group adapter

This adapter connects allowlisted WhatsApp groups (and private chats when `WA_PRIVATE_CHATS=1`) to MaiBot through Baileys. It reaches MaiBot in one of two modes: through the WhatsApp bridge plugin inside MaiBot (plugin mode, listed in the WebUI adapter panel, see [docs/bridge-protocol.md](docs/bridge-protocol.md)), or through MaiBot's legacy maim gateway (legacy mode). It sends and receives text, mentions, quotes, images, and stickers in both directions, and sends MaiBot's files as WhatsApp documents. Messages that the account owner types on the phone go to MaiBot as the bot's own history and stop the bot's pending replies in that chat.

To run the adapter with MaiBot in Docker, follow [deploy/README.md](deploy/README.md). [docs/notes.md](docs/notes.md) explains the MaiBot contracts, delivery, queues, retries, media, and the proxy.

## Quick start (offline, about 10 minutes)

1. Build the test image:

   ```bash
   docker build -f Dockerfile.test -t maibot-wa-test .
   ```

2. Run the Node checks (formatting, linting, types, unused code, and unit and end-to-end (e2e) tests):

   ```bash
   docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test sh -c 'bun install --frozen-lockfile && bun run check'
   ```

On Git Bash for Windows, set `MSYS_NO_PATHCONV=1` and use `$(pwd -W)` instead of `$PWD`.

## More checks

The core gate, MaiBot's tests and Python lint need the core image first:

```bash
docker build -f Dockerfile.core -t maibot-wa-core .
```

| Check | Time | Command |
| --- | --- | --- |
| Core gate: tests the adapter against MaiBot's real routing and send code | 1 minute | `docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-core python -m pytest -q test/core` |
| MaiBot's own tests for the patched code (routing, Maisaka, send) | 1 minute | `docker run --rm -v "$PWD:/work" maibot-wa-core sh -c 'python /work/deploy/maibot_patches.py /opt/MaiBot && cd /opt/MaiBot && python -m pytest -q pytests/platform_io pytests/maisaka pytests/services'` |
| Python lint | 1 minute | `docker run --rm -v "$PWD:/work" maibot-wa-core sh -c 'ruff check test deploy && ruff format --check test deploy && mypy test deploy && pylint test && pyscn check test'` |
| Mutation testing (report in `logs/`) | 5 to 30 minutes | `docker run --rm -v "$PWD:/work" -v mwa-node-modules:/work/node_modules maibot-wa-test bun run mutate` |

Stryker skips `test/e2e.test.ts`. Its `tsconfigFile` points to a file that does not exist, so it leaves `tsconfig.json` unchanged (Node runs the `.ts` files directly).

`bun run check` also runs an e2e test against the real MaiBot gateway code on loopback. Every test blocks connections to any address other than loopback (`test/guard.ts` for Node, `test/fixtures/netguard.py` for Python).

## Layout

| Path | Role |
| --- | --- |
| `src/translate.ts` | Converts between WhatsApp messages and MaiBot frames, and validates outbound frames. No input/output (I/O) |
| `src/store.ts` | State on disk: phone number and LID pairs, group members, deduplication keys, and outbound reservations |
| `src/adapter.ts` | Inbound and outbound flow, queues, rate limits, and the kill switch |
| `src/maibot.ts` | WebSocket client for the maim gateway, with reconnects. Plugin mode reuses it |
| `src/bridge.ts` | Plugin mode: the bridge protocol on top of that client (handshake, inbound results, send tickets, result outbox) |
| `src/proxy.ts` | Outbound HTTP and HTTPS proxy transport for WhatsApp sockets and fetch |
| `src/live.ts` | Baileys session: authentication directory, pairing, identity and group checks, and reconnects |
| `src/groups.ts` | One-time pairing and group listing helper (`--list-groups`) |
| `src/main.ts` | Entry point. Exits unless `--live` or `--list-groups` is passed with `WA_LIVE_ACK` |
| `test/` | Offline tests |
| `test/core/` | Core gate |
| `test/fixtures/server.py` | Test-only MaiBot gateway with a fake brain. Do not deploy it |
| `docs/notes.md` | MaiBot and Baileys contracts the adapter depends on, and how the adapter works internally |
| `deploy/` | Docker pilot: `compose.yml`, `wa.sh` control script, `AGENTS.md` for AI agents, and `maibot_patches.py` local MaiBot fixes |
| `deploy/maibot-plugin/whatsapp_adapter/` | The MaiBot bridge plugin (Python), shipped in the MaiBot image |
| `docs/bridge-protocol.md` | The contract between the adapter and the bridge plugin |

## Running the standalone adapter

1. Copy `.env.example` to a file outside the repository, run `chmod 600` on it, and fill in the real values. A configuration error names the invalid variable without printing its value.
2. Start MaiBot. In legacy mode, enable token authentication, bind the gateway to loopback, and list the bot account in `bot.platforms` (for example, `["whatsapp:<bot digits>@s.whatsapp.net"]`); without that entry, MaiBot drops every reply. In plugin mode, install and enable the bridge plugin and set the same `WA_BRIDGE_TOKEN` for MaiBot and the adapter; `MAIBOT_URL` is then `ws://127.0.0.1:8095/wa-bridge`.
3. Create `WA_AUTH_DIR` and `WA_STATE_DIR` as empty directories on a local disk, owned by the service user. The adapter refuses directories that contain unrelated files.
4. Start the adapter on Linux or in Docker. It refuses to run on Windows because it cannot protect `WA_AUTH_DIR` with file modes there. Unofficial clients can cause a WhatsApp account to be restricted, so the adapter also requires `WA_LIVE_ACK`:

   ```bash
   set -a; . /path/outside/repo/maibot-wa.env; set +a; export WA_LIVE_ACK=account-may-be-restricted
   bun src/main.ts --live
   ```

5. On the first start, enter the logged pairing code on the phone under WhatsApp > Linked devices > Link with phone number instead.

The adapter logs JSON to standard error (stderr). It stops if the paired account does not match `WA_BOT_JID`, or if the bot is not in any allowlisted group while private chats are off. Exit code `2` means `--live` or `--list-groups` was missing. Exit code `78` means the config is invalid or `WA_LIVE_ACK` is missing.

### Kill switch and rollback

| Goal | Action |
| --- | --- |
| Stop traffic while keeping the process running | `touch "$WA_STATE_DIR/KILL"` (or the path in `WA_KILL_FILE`). This takes effect on the next message |
| Stop the process | Send SIGINT or SIGTERM |
| Roll back | Stop the process, remove the `whatsapp:...` entry from `bot.platforms`, and unlink the device in WhatsApp > Linked devices |
| Delete all local data | Delete `WA_AUTH_DIR` (session keys) and `WA_STATE_DIR` (`state.json`) |

## Data on disk

- `WA_AUTH_DIR` holds the Baileys session keys. Treat them like a password.
- `WA_STATE_DIR/state.json` holds identity pairs, group member IDs, deduplication keys (kept for 2 days, up to 20000), outbound reservations (kept for 7 days, up to 5000), and for private chats, the JID each person last wrote from (up to 5000). It holds no message text.
- Logs hold event names, group IDs, and counts. Message text, tokens, and the IDs of people in private chats are not logged.

## Limitations

- A crash at the wrong moment can lose a message. A send that times out is not retried. A send that fails late gets one retry, which in rare cases could post the same reply twice.
- Every message type MaiBot has a segment for is forwarded, including disappearing and view-once messages: text, images, stickers, voice and audio (as `voice`), and video and documents (as `file`). Reactions, edits, deletions, locations, contacts and polls have no MaiBot segment and are dropped. So are status, channel and Note to Self messages.
- A message received through someone's broadcast list is treated as a private message from its sender (it needs `WA_PRIVATE_CHATS=1`), and the reply goes to the sender's private chat, never to the list. Broadcasts the owner sends are not forwarded.
- An animated (Lottie) sticker reaches MaiBot as its built-in PNG preview, as an `emoji`. One without a usable preview is dropped, but when the owner sends one it still stops the bot's pending replies in that chat.
- A video, document or other file over 2 MiB, a voice note over 16 MiB, an image or sticker over 8 MiB, or an attachment that fails to download reaches MaiBot as a `file` segment with its name, size and type but no bytes, plus its caption.
- Files MaiBot sends go out as WhatsApp documents of up to 8 MiB, with the reply text as their caption. MaiBot itself refuses a file over 8 MiB or an empty one before sending it; the model sees the error, and the adapter logs nothing.
- The adapter refuses a whole reply whose file has a name ending in a type that runs, installs or shows active content, such as `.exe`, `.apk`, `.js` or `.html` (`reject` with `file-blocked-type`), or whose bytes are missing, too large or invalid (`file-missing-data`, `file-too-large`, `file-invalid`). In legacy mode MaiBot still counts such a reply as sent; in plugin mode it records the send as failed.
- `sent` means Baileys relayed the message to WhatsApp, not that anyone has received it. The adapter's own routine log lines carry no file names.
- MaiBot keeps a forwarded file's base64 in memory and in its message database until the chat history is cleared, so files make MaiBot's database grow.
- In private chats, the bot can reply only to people who wrote to it first.
- Quotes of older messages, rate limits, and reconnect counts reset on restart because they are stored only in memory.
- A sender known only by LID can appear as two users once their phone number appears.
- The tests use fake Baileys sockets, and the core gate runs without a planner or large language model (LLM).
