# Deploy: agent guide

Everything goes through `deploy/wa.sh`. Run `deploy/wa.sh help` for the command list. Use `docker compose` directly only when the script lacks the command.

## Rules

- Commands marked LIVE in `help` (`up`, `add-group`, `restart`, `groups`) connect to the live WhatsApp account. Run them when asked to deploy, pair, or operate the bot. Ask first only when the target group ID is ambiguous or when the request is limited to offline work. `groups` pauses a running adapter while fetching the group list and restarts it afterward.
- Keep the secrets file, `MAIBOT_TOKEN`, `WA_BRIDGE_TOKEN`, and chat text from logs out of git and chat replies. `wa.sh logs maibot` hides the WebUI password; run `wa.sh webui` when asked for the login.
- Only one WhatsApp connection may use a session at a time, so do not run concurrent `groups` commands.
- Where to change settings:
  - `configure` is for first setup only. Running it again rewrites everything it sets (model providers, task models, nickname, context size, chat prompts, `/clear` users, and the personality library), including WebUI changes to them.
  - After setup, change models, providers, and other MaiBot settings in the MaiBot WebUI.
  - MaiBot settings that the repository owns are in `deploy/maibot_overrides.toml`: edit the file, then run `wa.sh apply`. No restart is needed.
  - Adapter settings are in the secrets file: edit the file, then run `wa.sh restart`.

## Common tasks

| User asks | Run |
| --- | --- |
| "Is it working?" | `wa.sh status`, then `wa.sh logs adapter 20` |
| "Show logs" | `wa.sh logs adapter -f` or `wa.sh logs maibot -f` |
| "Something broke" | `wa.sh errors` |
| "Add the new group" | `wa.sh groups`, then `wa.sh add-group <id>` |
| "Stop the bot now" | `wa.sh pause` (instant), or `wa.sh stop` |
| "Change model / nickname / reasoning" | Change them in the MaiBot WebUI (`wa.sh webui` shows the address and password) |
| "Add or edit a personality" | Change it in the MaiBot WebUI > 人格. On first setup, `configure` adds each `deploy/personality_<name>.toml` to the library unselected |
| "Let someone use /clear" | Add their ID to the `core.clear` command permission in the MaiBot WebUI. On first setup, `configure` reads `BOT_CLEAR_USERS` |
| Fresh machine | `init`, edit `WA_BOT_JID`, `build`, `configure`, `groups` (enter the pairing code on the phone), `add-group`, `up` |
| "Show the adapter in the WebUI" / roll that back | `wa.sh mode plugin` / `wa.sh mode legacy` (restarts MaiBot and the adapter; `wa.sh status` shows the current `link`) |

## Where things are

| Item | Location |
| --- | --- |
| Secrets and settings | Path in `deploy/.env` (default `~/.maibot-wa/adapter.env`); keys are listed below |
| WhatsApp session, adapter state | Docker volumes `maibot-wa_wa-auth` and `maibot-wa_wa-state` |
| MaiBot patches | `deploy/maibot_patches.py`, applied by `Dockerfile.maibot` on top of the pinned MaiBot commit (`MAIBOT_COMMIT` in `deploy/wa.sh`) and by the core gate's `conftest.py` |
| MaiBot config | Volume `maibot-wa_maibot-bots`, file `/MaiMBot/bots/<id>/config/bot_config.toml`; models are in `/MaiMBot/host/model_catalog.toml`; keys owned by the repository are in `deploy/maibot_overrides.toml` |
| MaiBot file logs | Volume `maibot-wa_maibot-bots`, `/MaiMBot/bots/<id>/logs/app_*.log.jsonl` (DEBUG, JSON lines, 5 MiB per file, 30 files). The bot runtime's log for the current run is the largest recent file (small files belong to plugin runners): `docker compose exec maibot sh -c 'cd /MaiMBot/bots/*/logs && tail -n 50 "$(ls -S app_*.jsonl \| head -1)"'` (run from `deploy/`). Files in `/MaiMBot/logs` (volume `maibot-logs`) belong to the host process and stay empty unless host errors occur. Keep chat text from these files out of replies |
| Docker logs | `docker logs` and `wa.sh logs` rotate across 5 files of 10 MB per service (`logging` in `compose.yml`, applied when the container is recreated) |
| MaiBot WebUI | http://127.0.0.1:18001 |
| MaiBot time zone | `TZ` in `compose.yml`, default `Asia/Hong_Kong`, so the bot tells local time. A `TZ` in the shell that runs `wa.sh` overrides it. The adapter logs UTC |
| Large language model (LLM) | Runs on the host; containers reach it at `host.docker.internal` |

Secrets file keys:

| Key | Meaning |
| --- | --- |
| `WA_BOT_JID` | The bot's WhatsApp account, such as `85291234567@s.whatsapp.net` |
| `WA_GROUPS` | Allowed group IDs, comma-separated |
| `MAIBOT_URL` | Set by `configure` (legacy mode). `mode plugin` changes it to `ws://127.0.0.1:8095/wa-bridge` and keeps the old value in `MAIBOT_LEGACY_URL` |
| `MAIBOT_TOKEN`, `WA_LIVE_ACK` | Set by `init`. `MAIBOT_TOKEN` is the legacy gateway token |
| `WA_BRIDGE_TOKEN` | Plugin mode only: created by the first `mode plugin`. `wa.sh` passes it to MaiBot only while in plugin mode |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | The LLM server, read by `configure` only |
| `LLM_REASONING_EFFORT` | Read by `configure` only. Default is `low` because higher effort made the utils model hit its token limit. `none` omits the parameter |
| `BOT_NICKNAME` | Read by `configure` only |
| `BOT_MAX_CONTEXT` | Number of chat history messages the planner sees, read by `configure` only. Default is 200 because planner latency follows output tokens rather than prompt size |
| `BOT_CLEAR_USERS` | Comma-separated WhatsApp IDs that may send `/clear` to reset the bot's short-term context in a chat. Other users get 你没有权限使用此命令. Read by `configure` only |
| `WA_SEND_MAX_PER_MIN`, `WA_SEND_MIN_INTERVAL_MS` | Sends per minute across all chats (1 to 60, default 6) and the gap between sends in milliseconds (ms) (500 to 600000, default 2000) |
| `WA_PRIVATE_CHATS` | `1` lets anyone message the bot privately. The bot can reply only to people who wrote first. Empty or `0` turns this off |
| `WA_READ_RECEIPTS` | `1` or empty (the default) marks forwarded messages as read (blue ticks). `0` turns this off |
| `WA_PROXY` | Optional `http://` or `https://` proxy for WhatsApp only (see "Proxy" in `docs/notes.md`) |

## Reading logs

Adapter log lines are JSON. Main events:

| Event | Meaning |
| --- | --- |
| `whatsapp-open` | Connected; `groups` lists the allowlisted groups the bot is in |
| `inbound` / `sent` | Message sent to MaiBot / reply relayed to WhatsApp by Baileys (not proof that anyone received it). `sent` and `sent-late` also carry `latency_ms` and `queue_ms` (see below) |
| `receipt-failed` | Marking messages as read failed (`reason`, `count`). The messages were still forwarded, and no IDs are logged |
| `drop`, `reject` | Message ignored or reply refused; `reason` gives the cause (inbound reasons below) |
| `send-uncertain` | WhatsApp did not confirm a send. `reason=send timeout` may still resolve into `sent-late` or `send-failed-late`; other reasons are final and never retried |
| `sent-late` | A send that had timed out was confirmed later; the real ID is recorded and it is not retried |
| `send-failed-late` | A send that had timed out failed later, so it was not posted; `reason` is the error. One retry follows if allowed |
| `send-retry` | The single retry of a `send-failed-late` frame starts (`group`). It then logs `sent` with `retry=true`, or `send-uncertain` |
| `send-retry-skipped` | No retry ran: `reason` is `stale`, `kill-switch`, `whatsapp-down`, `sends-disabled`, `account-restricted`, `rate-cap`, `queue-full`, or `not-failed` |
| `maibot-close`, `maibot-error` | Link to MaiBot dropped; the adapter reconnects. In plugin mode, `code=1012` is a plugin reload (normal) and `code=1008` a wrong token (the adapter stops) |
| `bridge-welcome` | Plugin mode: the bridge plugin answered the handshake. `new_instance=true` after a plugin reload, when queued sends from before it are dropped |
| `whatsapp-reconnect` | WhatsApp link dropped; the adapter is retrying |
| `stopping` | Process is exiting; `reason` gives the cause (`logged-out` means you must pair again) |
| `shutdown-drain` | Normal stop only (see "Shutdown drain" in `docs/notes.md`). `left` is how many replies were still queued and lost (they log as rejected), and `waited_ms` is how long the drain took |
| `whatsapp-restricted` | WhatsApp is limiting the account; sends are paused |

Every inbound message that does not reach MaiBot logs one `drop` line. A group drop carries `group`; a private one carries `chat=private` and no ID. The adapter's own routine log lines carry no text, captions or file names.

| `reason` | Cause |
| --- | --- |
| `unsupported` | MaiBot has no segment for it. `type` names the WhatsApp type, such as `reactionMessage`, `protocolMessage` (edit or delete), `editedMessage`, `locationMessage` or `mixed`. `lottieStickerMessage` is an animated sticker without a usable PNG preview |
| `stale`, `bad-time` | Older than `WA_MAX_AGE_SEC` (for example, a backlog after a reconnect), or a timestamp in the future |
| `empty` | Text that is only whitespace |
| `status`, `channel`, `other-chat` | Status post, channel, or an unknown kind of chat. Received broadcast-list messages are private chats, not drops |
| `own-broadcast` | A broadcast the owner sent to their own list; it has no single peer to reply to |
| `private-off`, `note-to-self`, `self-lid-unknown` | Private chats are off; a Note to Self message; a `fromMe` LID chat before the bot's own LID is known |
| `group-not-allowed` | Group not in `WA_GROUPS` |
| `not-a-user`, `foreign-from-me`, `bad-id` | Malformed sender, a `fromMe` message from another number, or a bad message ID |
| `duplicate`, `own-echo` | Already forwarded, or the echo of the bot's own reply |
| `kill-switch`, `maibot-down`, `maibot-write-failed`, `queue-full`, `not-notify` | Traffic paused; MaiBot link down; the write to MaiBot failed (`message`); inbound queue full; history or offline-delivered upserts (`count`; echoes of the bot's own sends are not counted) |
| `maibot-refused`, `maibot-unknown` | Plugin mode: MaiBot refused the message (for example the plugin was not ready), or no answer came within 15 s. No read receipt is sent |
| `media-too-large`, `media-unsupported`, `media-download-failed`, `media-invalid` | With `kept=metadata`: the message was still forwarded, but the attachment went as name, size and type only. Limits: files 2 MiB, voice 16 MiB, images and stickers 8 MiB. `category` and `status` explain a failed download |

Most `reject` reasons name the check that failed. These ones concern files MaiBot sends, which go out as WhatsApp documents of up to 8 MiB. In legacy mode MaiBot still counts a reply the adapter refused as sent. In plugin mode it records a failure, except for takeover, kill switch, restriction, rate cap, full queue, duplicate and stale refusals, which it still counts as sent so the planner does not retry them (`docs/bridge-protocol.md`). A file over 8 MiB or an empty one never gets this far: MaiBot refuses it before sending, the model sees the error, and the adapter logs nothing.

| `reason` | Cause |
| --- | --- |
| `file-blocked-type` | The file name ends in a type that runs, installs or shows active content, such as `.exe`, `.apk`, `.js`, `.sh` or `.html` (full list in `src/translate.ts`) |
| `file-missing-data` | The file segment carried no bytes |
| `file-too-large` | The file is over 8 MiB, so MaiBot sent no bytes or too many |
| `file-invalid` | The bytes are not strict base64, do not match the declared `size`, or the segment is malformed |
| `too-many-media` | The reply held more than one image, emoji or file |

Reply latency: `latency_ms` is the time in whole milliseconds from the MaiBot frame time (`message_info.time`, which MaiBot stamps after it generates the reply, so the model's thinking time is not included) to the moment Baileys relayed the message. `queue_ms` is the time from the frame reaching the adapter to that moment, so it measures only the adapter's share (chat queue, pacing, and WhatsApp). Both values are non-negative integers (numbers only). On `sent-late`, they reflect the late confirmation. A retry counts from the original frame. To get the median and 90th percentile (p90) of the last 5000 log lines:

```bash
deploy/wa.sh logs adapter 5000 | grep '"event":"sent"' | grep -o '"latency_ms":[0-9]*' | cut -d: -f2 | sort -n | awk '{a[NR]=$1} END{print "n="NR, "median="a[int((NR+1)/2)], "p90="a[int(NR*0.9+0.99)]}'
```

Use `queue_ms` in the `grep -o` command to measure the adapter alone. Replies sent before this field existed are skipped.

MaiBot logs are in Chinese. `检测到新的@消息` means it saw a mention, `工具=wait` means it chose not to reply yet, and `Traceback` or `错误` means an error.

## Known issues

- Passing cached group metadata and accepting the initial bootstrap history sync prevents the startup warning `DISABLING ALL SYNC BY shouldSyncHistoryMsg` in `wa.sh logs adapter`. If it reappears, inspect the history predicate in `src/live.ts`. `transaction failed, rolling back error=internal-server-error` means a Signal key write failed during a send (Baileys `addTransactionCapability`) and the send failed; it usually follows `send-uncertain reason=send timeout` by about 10 seconds. Isolated occurrences come from WhatsApp latency, while bursts point to the metadata cache or the network.
- Keep `extra_hosts: host-gateway` out of `deploy/compose.yml` because Docker Desktop adds an IPv6 entry that breaks host LLM connections. On native Linux Docker Engine, `deploy/wa.sh` applies `deploy/compose.linux.yml` automatically (or via explicit `WA_LINUX_HOST_GATEWAY=1` or `0`), setting runtime `extra_hosts` on `maibot` only because `adapter` shares its network namespace and `/etc/hosts`.
- Docker daemon proxy settings do not reach `docker build` containers. To build behind a proxy, follow "Proxied Linux hosts" in `deploy/README.md`.
- Building MaiBot from a Windows git checkout requires `core.autocrlf=false` so the entrypoint keeps line feed (LF) line endings. `wa.sh build` sets this when creating the archive.
- The model often calls `reply` with a `msg_id` outside its context (made-up aliases like `m4jqqga`, `待定`, or `last`). `deploy/maibot_patches.py` (built by `Dockerfile.maibot`) falls back to the newest user message. Group fallback replies omit the quote because the newest message may belong to someone else; private chats keep the quote. MaiBot logs `reply 的 msg_id 不在上下文中` when the fallback runs; its `target=` names the chosen message by its WhatsApp stanza id only. There is no fallback once the bot has replied to that newest user message or sent an unquoted reply after it, because the message may already be answered; the model then gets `未找到要回复的目标消息` and picks a `msg_id` itself. The same failure occurs when the chat has no user message. An empty `msg_id` sends a message to the chat without a quote (upstream behavior), unless the bot has already answered the newest message. Then the model gets `最新的消息已经回复过了。在出现新消息之前，不要再回复。` and stays silent until a new message arrives. The same refusal applies to the newest message's own `msg_id` when the bot answered it without a quote.
- The pilot secrets file sets `WA_SEND_MAX_PER_MIN=60` and `WA_SEND_MIN_INTERVAL_MS=1000`. The cap and the interval apply across all chats, and a frame rejected with `rate-cap` is dropped and not retried (see "Outbound queue and pacing" in `docs/notes.md`).
- `configure` restarts MaiBot and replaces the network namespace shared with the adapter; if the adapter is running, `configure` restarts it too. After any manual MaiBot restart, run `wa.sh restart`, or the adapter will loop on `ECONNREFUSED 127.0.0.1:8001`.
- `configure` removes MaiBot's default content-avoidance line (`请不要输出违法违规内容...`) from the chat prompts.
- `stop` and `restart` let the adapter send its queued replies before closing (see "Shutdown drain" in `docs/notes.md`).
- The adapter uses `restart: "no"` so a logged-out or restricted session stays stopped until you inspect it.
- Embedding setup and the 403-while-stopped case are documented in `deploy/README.md`.
