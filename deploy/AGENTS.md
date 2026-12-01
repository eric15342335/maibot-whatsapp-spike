# Deploy: agent guide

Everything goes through `deploy/wa.sh`. Run `deploy/wa.sh help` for the command list. Use `docker compose` directly only when the script lacks the command.

## Rules

- Commands marked LIVE in `help` (`up`, `add-group`, `restart`, `groups`) connect to the live WhatsApp account. Run them when asked to deploy, pair, or operate the bot. Ask first only when the target group ID is ambiguous or when the request is limited to offline work. `groups` pauses a running adapter while fetching the group list and restarts it afterward.
- Keep the secrets file, `MAIBOT_TOKEN`, and chat text from logs out of git and chat replies. `wa.sh logs maibot` hides the WebUI password; run `wa.sh webui` when asked for the login.
- Only one WhatsApp connection may use a session at once, so do not run concurrent `groups` commands.
- When changing settings, edit the secrets file, then run `configure` (MaiBot settings) and/or `restart` (adapter settings).

## Common tasks

| User asks | Run |
| --- | --- |
| "Is it working?" | `wa.sh status`, then `wa.sh logs adapter 20` |
| "Show logs" | `wa.sh logs adapter -f` or `wa.sh logs maibot -f` |
| "Something broke" | `wa.sh errors` |
| "Add the new group" | `wa.sh groups`, then `wa.sh add-group <id>` |
| "Stop the bot now" | `wa.sh pause` (instant), or `wa.sh stop` |
| "Change model / nickname / reasoning" | edit `LLM_*` or `BOT_NICKNAME` in the secrets file, then `wa.sh configure` |
| "Add or edit a personality" | edit or add `deploy/personality_<name>.toml`, then `wa.sh configure`. It joins the WebUI profile library unselected; switch in WebUI > 人格. WebUI edits to it are lost on the next `configure` |
| "Let someone use /clear" | add their id to `BOT_CLEAR_USERS` in the secrets file, then `wa.sh configure` |
| Fresh machine | `init`, edit `WA_BOT_JID`, `build`, `configure`, `groups` (enter the pairing code on the phone), `add-group`, `up` |

## Where things are

| Item | Location |
| --- | --- |
| Secrets and settings | path in `deploy/.env` (default `~/.maibot-wa/adapter.env`); keys listed below |
| WhatsApp session, adapter state | Docker volumes `maibot-wa_wa-auth`, `maibot-wa_wa-state` |
| MaiBot patches | `deploy/maibot_patches.py`, applied by `Dockerfile.maibot` (image `maibot-core:03347c9-wa`) and by the core gate's `conftest.py` |
| MaiBot config | volume `maibot-wa_maibot-bots`, file `/MaiMBot/bots/<id>/config/bot_config.toml`; models in `/MaiMBot/host/model_catalog.toml` |
| MaiBot file logs | volume `maibot-wa_maibot-bots`, `/MaiMBot/bots/<id>/logs/app_*.log.jsonl` (DEBUG, JSON lines, 5 MiB per file, 30 files). The bot runtime's log for the current run is the largest recent file (small files belong to plugin runners): `docker compose exec maibot sh -c 'cd /MaiMBot/bots/*/logs && tail -n 50 "$(ls -S app_*.jsonl \| head -1)"'` (run from `deploy/`). Files in `/MaiMBot/logs` (volume `maibot-logs`) belong to the host process and stay empty outside host errors. Keep chat text from these files out of replies |
| Docker logs | `docker logs` and `wa.sh logs` rotate: 5 files of 10 MB per service (`logging` in `compose.yml`, applied when the container is recreated) |
| MaiBot WebUI | http://127.0.0.1:18001 |
| LLM | on the host; containers reach it at `host.docker.internal` |

Secrets file keys: `WA_BOT_JID`, `WA_GROUPS` (comma-separated), `MAIBOT_URL` (set by `configure`), `MAIBOT_TOKEN`, `WA_LIVE_ACK`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_REASONING_EFFORT` (default `low`; `none` drops the parameter), `BOT_NICKNAME`, `BOT_MAX_CONTEXT` (chat history messages the planner sees, default 200), `BOT_CLEAR_USERS` (comma-separated WhatsApp ids, such as `85291234567@s.whatsapp.net`, that may send `/clear` to reset the bot's short-term context in a chat; others get 你没有权限使用此命令), `WA_SEND_MAX_PER_MIN` (sends per minute across all chats, 1 to 60, `WA_SEND_MIN_INTERVAL_MS` 500 to 600000), `WA_PRIVATE_CHATS` (`1` lets anyone DM the bot and get replies; the bot can only reply to people who messaged it first), `WA_READ_RECEIPTS` (`1` or empty, the default, marks forwarded messages read on WhatsApp so the sender sees blue ticks; `0` turns that off), `WA_PROXY` (optional `http://`, `https://`, `socks5://` or `socks5h://` outbound proxy URL for WhatsApp only; falls back to `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` and honors `NO_PROXY`; MaiBot loopback traffic is always direct).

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
| `shutdown-drain` | normal stop (SIGTERM or SIGINT) only: queued replies had up to 30 s to go out before WhatsApp closed. `left` is how many were still queued, `waited_ms` how long the wait took. `left` above 0 means those replies were lost (they log as rejected) |
| `whatsapp-restricted` | WhatsApp is limiting the account; sends paused |

Reply latency: `latency_ms` is whole milliseconds from the MaiBot frame time (`message_info.time`, so it includes MaiBot's thinking time) to the moment WhatsApp confirmed the send. `queue_ms` is from the frame reaching the adapter to that moment, so it is the adapter's own share (chat queue, pacing, WhatsApp). Both are integers, never negative, and numbers only. On `sent-late` they reflect the late confirmation. A retry counts from the original frame. Median and p90 of the last 5000 log lines:

```bash
deploy/wa.sh logs adapter 5000 | grep '"event":"sent"' | grep -o '"latency_ms":[0-9]*' | cut -d: -f2 | sort -n | awk '{a[NR]=$1} END{print "n="NR, "median="a[int((NR+1)/2)], "p90="a[int(NR*0.9+0.99)]}'
```

Use `queue_ms` in the `grep -o` to measure the adapter alone. Replies sent before this field existed are skipped.

MaiBot logs are Chinese. `检测到新的@消息` means it saw a mention, `工具=wait` means it chose not to reply yet, and `Traceback` or `错误` means an error.

## Tuning evidence (2026-11-13)

- Across 58 measured calls (prompts 2.9k to 9.1k tokens), planner latency tracks output tokens at about 17.5 s per 1k tokens, with prompt size having minimal effect. `BOT_MAX_CONTEXT` was raised from 50 to 200 to retain more group history (50 messages covered about 11 minutes in a busy group).
- `max_tokens` counts reasoning. At 8192, the utils task (person fact writeback) hit the limit on 9 of 47 calls. Limits in `deploy/configure_maibot.py`: replyer and learner 16384, planner and utils 32768.
- On `max` reasoning effort, the utils model hit its token limit 12 times in live logs (2026-11-13 audit), so `LLM_REASONING_EFFORT` defaults to `low`. Secrets files created from the older template retain `max` until edited. Keep `low` unless a task requires higher reasoning.

## Known gotchas

- Passing cached group metadata and accepting the initial bootstrap history sync prevents the start-up warning `DISABLING ALL SYNC BY shouldSyncHistoryMsg` in `wa.sh logs adapter`. If it reappears, inspect the history predicate in `src/live.ts`. `transaction failed, rolling back error=internal-server-error` means a Signal key write failed while sending (Baileys `Utils/auth-utils.js`) and the send failed; it usually follows a `send-uncertain reason=send timeout` by about 10 s. Isolated occurrences reflect WhatsApp latency; bursts point to the metadata cache or network.
- Keep `extra_hosts: host-gateway` out of `deploy/compose.yml` because Docker Desktop adds an IPv6 entry that breaks host LLM connections. On native Linux Docker Engine, `deploy/wa.sh` applies `deploy/compose.linux.yml` automatically (or via explicit `WA_LINUX_HOST_GATEWAY=1` or `0`), setting runtime `extra_hosts` on `maibot` only because `adapter` shares its network namespace and `/etc/hosts`.
- Docker daemon proxy settings do not populate `docker build` containers. Export `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, or `NO_PROXY` in the shell (pointing at `host.docker.internal:<port>` or a host bridge IP) before running `deploy/wa.sh build`; the script forwards set variable names via `--build-arg VAR` without echoing credentials.
- Building MaiBot from a Windows git checkout requires `core.autocrlf=false` so the entrypoint keeps LF line endings. `wa.sh build` sets this during archive.
- The model often calls `reply` with a `msg_id` outside its context (made-up aliases like `m4jqqga`, `待定`, or `last`; 19 of 114 reply calls on 2026-11-13). `deploy/maibot_patches.py` (built by `Dockerfile.maibot`) falls back to the newest user message. Group fallback replies omit the quote because the newest message may belong to someone else; private chats keep quoting. MaiBot logs `reply 的 msg_id 不在上下文中` when fallback fires, while `未找到要回复的目标消息` occurs only when the chat has no user message. A `wa1|...` id indicates an adapter bug.
- The send cap (`WA_SEND_MAX_PER_MIN`, default 6, set to 60 in pilot configs with `WA_SEND_MIN_INTERVAL_MS=1000`; allowed range 1 to 60) and minimum interval apply across all chats. Each chat keeps its own outbound queue so a stalled send in one chat holds back only its own FIFO order, while all sends start at least one interval apart. Rejected `rate-cap` frames are dropped without queueing or retry.
- `configure` restarts MaiBot and replaces the network namespace shared with the adapter; it restarts the adapter when running. After any manual MaiBot restart, run `wa.sh restart`, or the adapter loops on `ECONNREFUSED 127.0.0.1:8001`.
- `configure` strips MaiBot's default content-avoidance line (`请不要输出违法违规内容...`) from the chat prompts.
- `stop` and `restart` give the adapter up to 50 s (`stop_grace_period`): up to 30 s to drain queued replies (`shutdown-drain`), then up to 10 s to finish saves and close. A second SIGTERM or SIGINT exits immediately. Fatal exits (logged out, connection replaced) skip the drain.
- The adapter uses `restart: "no"` so a logged-out or restricted session stays stopped until inspected.
- Embeddings come from the EmbeddingGemma 2 service in `/root/ai-stack` (`embed`), reachable from MaiBot at `http://172.17.0.1:8090/v1`, model `embeddinggemma-2`, 768 dimensions. Use the IP, not `host.docker.internal`: image embeddings are only sent over HTTPS or to private IP literals (patch 3). For the `image_embedding` task, set the model's `extra_params.image_embedding_input` to `[{"content": [{"type": "image_url", "image_url": {"url": "{data_uri}"}}]}]`. `a_memorix.embedding.dimension` must be 768, and switching models means the memory vectors have to be rebuilt. MaiBot's model setup lives in its WebUI; `configure` rewrites the whole model catalog, so set these in the WebUI.
- A bot stopped from the WebUI stays stopped (registry `desired_state=stopped`), and the adapter then logs `maibot-error 403` every 30 s. That is not a crash; start the bot again from the WebUI.
