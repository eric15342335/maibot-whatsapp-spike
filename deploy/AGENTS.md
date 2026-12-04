# Deploy: agent guide

Everything goes through `deploy/wa.sh`. Run `deploy/wa.sh help` for the command list. Use `docker compose` directly only when the script lacks the command.

## Rules

- Commands marked LIVE in `help` (`up`, `add-group`, `restart`, `groups`) connect to the live WhatsApp account. Run them when asked to deploy, pair, or operate the bot. Ask first only when the target group ID is ambiguous or when the request is limited to offline work. `groups` pauses a running adapter while fetching the group list and restarts it afterward.
- Keep the secrets file, `MAIBOT_TOKEN`, and chat text from logs out of git and chat replies. `wa.sh logs maibot` hides the WebUI password; run `wa.sh webui` when asked for the login.
- Only one WhatsApp connection may use a session at once, so do not run concurrent `groups` commands.
- Where a setting changes:
  - `configure` is for first setup only. Running it again rewrites everything it sets (model providers, task models, nickname, context size, chat prompts, `/clear` users, personality library), including WebUI changes to them.
  - After setup, change models, providers and other MaiBot settings in the MaiBot WebUI.
  - MaiBot settings the repo owns live in `deploy/maibot_overrides.toml`: edit it, then run `wa.sh apply`. No restart needed.
  - Adapter settings live in the secrets file: edit it, then run `wa.sh restart`.

## Common tasks

| User asks | Run |
| --- | --- |
| "Is it working?" | `wa.sh status`, then `wa.sh logs adapter 20` |
| "Show logs" | `wa.sh logs adapter -f` or `wa.sh logs maibot -f` |
| "Something broke" | `wa.sh errors` |
| "Add the new group" | `wa.sh groups`, then `wa.sh add-group <id>` |
| "Stop the bot now" | `wa.sh pause` (instant), or `wa.sh stop` |
| "Change model / nickname / reasoning" | in the MaiBot WebUI (`wa.sh webui` gives the address and password) |
| "Add or edit a personality" | in the MaiBot WebUI > 人格. On first setup, `configure` adds each `deploy/personality_<name>.toml` to the library unselected |
| "Let someone use /clear" | add their id to the `core.clear` command permission in the MaiBot WebUI. On first setup, `configure` reads `BOT_CLEAR_USERS` |
| Fresh machine | `init`, edit `WA_BOT_JID`, `build`, `configure`, `groups` (enter the pairing code on the phone), `add-group`, `up` |

## Where things are

| Item | Location |
| --- | --- |
| Secrets and settings | path in `deploy/.env` (default `~/.maibot-wa/adapter.env`); keys listed below |
| WhatsApp session, adapter state | Docker volumes `maibot-wa_wa-auth`, `maibot-wa_wa-state` |
| MaiBot patches | `deploy/maibot_patches.py`, applied by `Dockerfile.maibot` on top of the pinned MaiBot commit (`MAIBOT_COMMIT` in `deploy/wa.sh`) and by the core gate's `conftest.py` |
| MaiBot config | volume `maibot-wa_maibot-bots`, file `/MaiMBot/bots/<id>/config/bot_config.toml`; models in `/MaiMBot/host/model_catalog.toml`; keys the repo owns in `deploy/maibot_overrides.toml` |
| MaiBot file logs | volume `maibot-wa_maibot-bots`, `/MaiMBot/bots/<id>/logs/app_*.log.jsonl` (DEBUG, JSON lines, 5 MiB per file, 30 files). The bot runtime's log for the current run is the largest recent file (small files belong to plugin runners): `docker compose exec maibot sh -c 'cd /MaiMBot/bots/*/logs && tail -n 50 "$(ls -S app_*.jsonl \| head -1)"'` (run from `deploy/`). Files in `/MaiMBot/logs` (volume `maibot-logs`) belong to the host process and stay empty outside host errors. Keep chat text from these files out of replies |
| Docker logs | `docker logs` and `wa.sh logs` rotate: 5 files of 10 MB per service (`logging` in `compose.yml`, applied when the container is recreated) |
| MaiBot WebUI | http://127.0.0.1:18001 |
| LLM | on the host; containers reach it at `host.docker.internal` |

Secrets file keys:

| Key | Meaning |
| --- | --- |
| `WA_BOT_JID` | The bot's WhatsApp account, such as `85291234567@s.whatsapp.net` |
| `WA_GROUPS` | Allowed group ids, comma-separated |
| `MAIBOT_URL` | Set by `configure` |
| `MAIBOT_TOKEN`, `WA_LIVE_ACK` | Set by `init` |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | The LLM server, read by `configure` only |
| `LLM_REASONING_EFFORT` | Read by `configure` only. Default `low`, because higher effort made the utils model hit its token limit. `none` drops the parameter |
| `BOT_NICKNAME` | Read by `configure` only |
| `BOT_MAX_CONTEXT` | Chat history messages the planner sees, read by `configure` only. Default 200, because planner latency follows output tokens, not prompt size |
| `BOT_CLEAR_USERS` | WhatsApp ids, comma-separated, that may send `/clear` to reset the bot's short-term context in a chat. Others get 你没有权限使用此命令. Read by `configure` only |
| `WA_SEND_MAX_PER_MIN`, `WA_SEND_MIN_INTERVAL_MS` | Sends per minute across all chats (1 to 60, default 6) and the gap between sends in ms (500 to 600000, default 2000) |
| `WA_PRIVATE_CHATS` | `1` lets anyone message the bot privately. The bot can reply only to people who wrote first. Empty or `0` turns it off |
| `WA_READ_RECEIPTS` | `1` or empty (the default) marks forwarded messages as read (blue ticks). `0` turns that off |
| `WA_PROXY` | Optional `http://` or `https://` proxy for WhatsApp only (see "Proxy" in `docs/notes.md`) |

## Reading logs

Adapter log lines are JSON. Events that matter:

| Event | Meaning |
| --- | --- |
| `whatsapp-open` | connected; `groups` = allowlisted groups the bot is in |
| `inbound` / `sent` | message to MaiBot / reply posted. `sent` and `sent-late` also carry `latency_ms` and `queue_ms` (see below) |
| `receipt-failed` | marking messages read failed (`reason`, `count`). The messages were still forwarded; no ids are logged |
| `drop`, `reject` | message ignored or reply refused; `reason` says why |
| `send-uncertain` | WhatsApp did not confirm a send. `reason=send timeout` may still resolve into `sent-late` or `send-failed-late`; other reasons are final and never retried |
| `sent-late` | a send that had timed out was confirmed later; the real id is recorded and it is not retried |
| `send-failed-late` | a send that had timed out failed later, so it was not posted; `reason` is the error. One retry follows if allowed |
| `send-retry` | the single retry of a `send-failed-late` frame starts (`group`). It then logs `sent` with `retry=true`, or `send-uncertain` |
| `send-retry-skipped` | no retry: `reason` is `stale`, `kill-switch`, `whatsapp-down`, `sends-disabled`, `account-restricted`, `rate-cap`, `queue-full` or `not-failed` |
| `maibot-close`, `maibot-error` | link to MaiBot dropped; the adapter reconnects |
| `whatsapp-reconnect` | link dropped, retrying |
| `stopping` | process exiting; `reason` says why (`logged-out` means pair again) |
| `shutdown-drain` | normal stop only (see "Shutdown drain" in `docs/notes.md`). `left` is how many replies were still queued and are lost (they log as rejected), and `waited_ms` is how long the drain took |
| `whatsapp-restricted` | WhatsApp is limiting the account; sends paused |

Reply latency: `latency_ms` is whole milliseconds from the MaiBot frame time (`message_info.time`, so it includes MaiBot's thinking time) to the moment WhatsApp confirmed the send. `queue_ms` is from the frame reaching the adapter to that moment, so it is the adapter's own share (chat queue, pacing, WhatsApp). Both are integers, never negative, and numbers only. On `sent-late` they reflect the late confirmation. A retry counts from the original frame. Median and p90 of the last 5000 log lines:

```bash
deploy/wa.sh logs adapter 5000 | grep '"event":"sent"' | grep -o '"latency_ms":[0-9]*' | cut -d: -f2 | sort -n | awk '{a[NR]=$1} END{print "n="NR, "median="a[int((NR+1)/2)], "p90="a[int(NR*0.9+0.99)]}'
```

Use `queue_ms` in the `grep -o` to measure the adapter alone. Replies sent before this field existed are skipped.

MaiBot logs are Chinese. `检测到新的@消息` means it saw a mention, `工具=wait` means it chose not to reply yet, and `Traceback` or `错误` means an error.

## Known gotchas

- Passing cached group metadata and accepting the initial bootstrap history sync prevents the start-up warning `DISABLING ALL SYNC BY shouldSyncHistoryMsg` in `wa.sh logs adapter`. If it reappears, inspect the history predicate in `src/live.ts`. `transaction failed, rolling back error=internal-server-error` means a Signal key write failed while sending (Baileys `addTransactionCapability`) and the send failed; it usually follows a `send-uncertain reason=send timeout` by about 10 s. Isolated occurrences reflect WhatsApp latency; bursts point to the metadata cache or network.
- Keep `extra_hosts: host-gateway` out of `deploy/compose.yml` because Docker Desktop adds an IPv6 entry that breaks host LLM connections. On native Linux Docker Engine, `deploy/wa.sh` applies `deploy/compose.linux.yml` automatically (or via explicit `WA_LINUX_HOST_GATEWAY=1` or `0`), setting runtime `extra_hosts` on `maibot` only because `adapter` shares its network namespace and `/etc/hosts`.
- Docker daemon proxy settings do not reach `docker build` containers. To build behind a proxy, follow "Proxied Linux hosts" in `deploy/README.md`.
- Building MaiBot from a Windows git checkout requires `core.autocrlf=false` so the entrypoint keeps LF line endings. `wa.sh build` sets this during archive.
- The model often calls `reply` with a `msg_id` outside its context (made-up aliases like `m4jqqga`, `待定`, or `last`). `deploy/maibot_patches.py` (built by `Dockerfile.maibot`) falls back to the newest user message. Group fallback replies omit the quote because the newest message may belong to someone else; private chats keep quoting. MaiBot logs `reply 的 msg_id 不在上下文中` when fallback fires, while `未找到要回复的目标消息` occurs only when the chat has no user message. A `wa1|...` id indicates an adapter bug.
- The pilot secrets file sets `WA_SEND_MAX_PER_MIN=60` and `WA_SEND_MIN_INTERVAL_MS=1000`. The cap and the interval apply across all chats, and a `rate-cap` reject is dropped, not retried (see "Outbound queue and pacing" in `docs/notes.md`).
- `configure` restarts MaiBot and replaces the network namespace shared with the adapter; it restarts the adapter when running. After any manual MaiBot restart, run `wa.sh restart`, or the adapter loops on `ECONNREFUSED 127.0.0.1:8001`.
- `configure` strips MaiBot's default content-avoidance line (`请不要输出违法违规内容...`) from the chat prompts.
- `stop` and `restart` let the adapter send its queued replies before it closes (see "Shutdown drain" in `docs/notes.md`).
- The adapter uses `restart: "no"` so a logged-out or restricted session stays stopped until inspected.
- Embedding setup and the 403-while-stopped case are in `deploy/README.md`.
