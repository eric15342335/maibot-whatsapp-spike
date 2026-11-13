# Deploy: agent guide

Everything goes through `deploy/wa.sh`. Run `deploy/wa.sh help` for the command list. Do not call `docker compose` directly unless the script lacks the command.

## Rules

- Commands marked LIVE in `help` (`up`, `add-group`, `restart`) put the bot into real WhatsApp groups. Get the user's explicit OK first, naming the group.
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
| Fresh machine | `init`, edit `WA_BOT_JID`, `build`, `configure`, `groups` (user enters the pairing code on the phone), `add-group`, `up` |

## Where things are

| Item | Location |
| --- | --- |
| Secrets and settings | path in `deploy/.env` (default `~/.maibot-wa/adapter.env`); keys listed below |
| WhatsApp session, adapter state | Docker volumes `maibot-wa_wa-auth`, `maibot-wa_wa-state` |
| MaiBot config | volume `maibot-wa_maibot-bots`, file `/MaiMBot/bots/<id>/config/bot_config.toml`; models in `/MaiMBot/host/model_catalog.toml` |
| MaiBot WebUI | http://127.0.0.1:18001 |
| LLM | on the host; containers reach it at `host.docker.internal` |

Secrets file keys: `WA_BOT_JID`, `WA_GROUPS` (comma-separated), `MAIBOT_URL` (set by `configure`), `MAIBOT_TOKEN`, `WA_LIVE_ACK`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_REASONING_EFFORT` (`none` drops the parameter), `BOT_NICKNAME`, `BOT_MAX_CONTEXT` (group history messages the planner sees, default 200).

## Reading logs

Adapter log lines are JSON. Events that matter:

| Event | Meaning |
| --- | --- |
| `whatsapp-open` | connected; `groups` = allowlisted groups the bot is in |
| `inbound` / `sent` | message to MaiBot / reply posted |
| `drop`, `reject` | message ignored or reply refused; `reason` says why |
| `send-uncertain` | WhatsApp did not confirm a send; it is not retried |
| `maibot-close`, `maibot-error` | link to MaiBot dropped; the adapter reconnects |
| `whatsapp-reconnect` | link dropped, retrying |
| `stopping` | process exiting; `reason` says why (`logged-out` means pair again) |
| `whatsapp-restricted` | WhatsApp is limiting the account; sends paused |

MaiBot logs are Chinese. `检测到新的@消息` means it saw a mention, `工具=wait` means it chose not to reply yet, and `Traceback` or `错误` means an error.

## Known gotchas

- `host.docker.internal` must not be added with `extra_hosts: host-gateway` on Docker Desktop: that adds an IPv6 entry the LLM client tries first and fails.
- Building MaiBot from a Windows git checkout needs `core.autocrlf=false`, or its entrypoint fails with "no such file or directory". `wa.sh build` handles this.
- The adapter does not restart by itself. That is deliberate: a logged-out session should stay down until someone looks.
