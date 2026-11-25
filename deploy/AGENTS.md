# Deploy: agent guide

Everything goes through `deploy/wa.sh`. Run `deploy/wa.sh help` for the command list. Do not call `docker compose` directly unless the script lacks the command.

## Rules

- Commands marked LIVE in `help` (`up`, `add-group`, `restart`, `groups`) connect to real WhatsApp. Get the user's explicit OK first (naming the group for `up` / `add-group`, or noting that `groups` connects to the WhatsApp account to pair or list groups and temporarily pauses and restores a running adapter).
- Never print or commit the secrets file. Never paste `MAIBOT_TOKEN` into chat. `wa.sh logs maibot` already hides the WebUI password; only `wa.sh webui` shows it, and only when the user asks.
- Only one WhatsApp connection per session: `groups` stops the adapter while it runs. Do not run two `groups` at once.
- To change any setting: edit the secrets file, then run `configure` (MaiBot settings) and/or `restart` (adapter settings).

## Common tasks

| User asks | Run |
| --- | --- |
| "Is it working?" | `wa.sh status`, then `wa.sh logs adapter 20` |
| "Show logs" | `wa.sh logs adapter -f` or `wa.sh logs maibot -f` |
| "Something broke" | `wa.sh errors` |
| "Add the new group" | `wa.sh groups`, pick the id with the user, then `wa.sh add-group <id>` (LIVE) |
| "Stop the bot now" | `wa.sh pause` (instant), or `wa.sh stop` |
| "Change model / nickname / reasoning" | edit `LLM_*` or `BOT_NICKNAME` in the secrets file, then `wa.sh configure` |
| "Add or edit a personality" | edit or add `deploy/personality_<name>.toml`, then `wa.sh configure`. It joins the WebUI profile library unselected; switch in WebUI > 人格. WebUI edits to it are lost on the next `configure` |
| "Let someone use /clear" | add their id to `BOT_CLEAR_USERS` in the secrets file, then `wa.sh configure` |
| Fresh machine | `init`, edit `WA_BOT_JID`, `build`, `configure`, `groups` (user enters the pairing code on the phone), `add-group`, `up` |

## Where things are

| Item | Location |
| --- | --- |
| Secrets and settings | path in `deploy/.env` (default `~/.maibot-wa/adapter.env`); keys listed below |
| WhatsApp session, adapter state | Docker volumes `maibot-wa_wa-auth`, `maibot-wa_wa-state` |
| MaiBot patches | `deploy/maibot_patches.py`, applied by `Dockerfile.maibot` (image `maibot-core:03347c9-wa`) and by the core gate's `conftest.py` |
| MaiBot config | volume `maibot-wa_maibot-bots`, file `/MaiMBot/bots/<id>/config/bot_config.toml`; models in `/MaiMBot/host/model_catalog.toml` |
| MaiBot file logs | volume `maibot-wa_maibot-bots`, `/MaiMBot/bots/<id>/logs/app_*.log.jsonl` (DEBUG, JSON lines, 5 MiB per file, 30 files). The bot runtime's file of the current run is the biggest recent one (small files are plugin runners): `docker compose exec maibot sh -c 'cd /MaiMBot/bots/*/logs && tail -n 50 "$(ls -S app_*.jsonl \| head -1)"'` (run from `deploy/`). The files in `/MaiMBot/logs` (volume `maibot-logs`) belong to the host process and are normally empty (host warnings and errors can land there). These files contain chat text, so do not paste them |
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

- Planner latency is about 17.5 s per 1k output tokens, and prompt size barely matters (fit over 58 calls, prompts 2.9k to 9.1k tokens). That is why `BOT_MAX_CONTEXT` went from 50 to 200: 50 messages covered only about 11 minutes of a busy group.
- `max_tokens` counts reasoning. At 8192, the utils task (person fact writeback) hit the limit on 9 of 47 calls. Limits now: replyer and learner 16384, planner and utils 32768 (`deploy/configure_maibot.py`).
- On `max` reasoning effort the utils model hit its token limit 12 times in the live logs (2026-11-13 audit), so `LLM_REASONING_EFFORT` defaults to `low`. Secrets files created from the old template still say `max` and override the default, so change that line to `low` before running `wa.sh configure`. Raise it only with a reason.

## Known gotchas

- Since fix 1 the adapter passes cached group metadata to Baileys and accepts the initial bootstrap history sync, so the start-up warning `DISABLING ALL SYNC BY shouldSyncHistoryMsg` should no longer appear in `wa.sh logs adapter`. If it returns, the history predicate in `src/live.ts` was changed. `transaction failed, rolling back error=internal-server-error` means a Signal key write failed while sending (Baileys `Utils/auth-utils.js`) and the send was lost; it usually follows a `send-uncertain reason=send timeout` by about 10 s. A few per day is WhatsApp being slow. A burst means look at the metadata cache and the network first.
- `host.docker.internal` must not be added with `extra_hosts: host-gateway` in `deploy/compose.yml` on Docker Desktop: that adds an IPv6 entry the LLM client tries first and fails. Native Linux Docker Engine uses the isolated `deploy/compose.linux.yml` override automatically via `deploy/wa.sh` (or explicit `WA_LINUX_HOST_GATEWAY=1` / `0`), putting runtime `extra_hosts` on `maibot` only because `adapter` shares `maibot`'s network namespace and `/etc/hosts`.
- Docker daemon proxy settings do not populate `docker build` containers automatically. Export `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` in the shell (pointing at `host.docker.internal:<port>` or a host bridge IP) before running `deploy/wa.sh build`; the script forwards set variable names via `--build-arg VAR` without echoing credentials.
- Building MaiBot from a Windows git checkout needs `core.autocrlf=false`, or its entrypoint fails with "no such file or directory". `wa.sh build` handles this.
- The model often calls `reply` with a msg_id that is not in its context (made-up aliases like `m4jqqga`, or `待定`, `last`). Measured 2026-11-13: 19 of 114 reply calls. MaiBot runs with a local patch (`deploy/maibot_patches.py`, built by `Dockerfile.maibot`) that sends such replies to the newest user message instead of failing. In a group chat that fallback reply is sent without a quote (the newest message may be from someone else); private chats keep the normal quote. MaiBot logs `reply 的 msg_id 不在上下文中` when it does. `未找到要回复的目标消息` now only appears when the chat has no user message at all. If the id looks like `wa1|...`, it is an adapter bug.
- The send cap (`WA_SEND_MAX_PER_MIN`, default 6, now 60 with `WA_SEND_MIN_INTERVAL_MS=1000`; allowed range 1 to 60) is shared by all chats, as is the minimum interval (each chat has its own outbound queue, so a hung send in one chat does not delay the others, but sends still start at least one interval apart). A `reject` with `rate-cap` is a lost reply. It is not queued or retried.
- `configure` restarts MaiBot, which replaces the network the adapter shares. It restarts the adapter too when the adapter was running. After any other MaiBot restart, run `wa.sh restart`, or the adapter logs `ECONNREFUSED 127.0.0.1:8001` forever.
- `configure` removes MaiBot's default content-avoidance line (`请不要输出违法违规内容...`) from the chat prompts, at the operator's request.
- `stop` and `restart` give the adapter up to 50 s (`stop_grace_period`): first up to 30 s to send queued replies (`shutdown-drain`), then up to 10 s to finish saves and close. A second SIGTERM or SIGINT ends the process at once. Fatal stops (logged out, replaced) skip the drain.
- The adapter does not restart by itself. That is deliberate: a logged-out session should stay down until someone looks.
