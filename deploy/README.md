# Pilot deployment (Docker)

MaiBot and the adapter run as two containers. The LLM server stays on the host. Every task goes through one script:

```bash
deploy/wa.sh help
```

Commands marked LIVE reach real WhatsApp groups.

## Check on the bot

| Want | Command |
| --- | --- |
| Is it up, which groups, is the LLM reachable | `deploy/wa.sh status` |
| Follow adapter events (messages in and out) | `deploy/wa.sh logs adapter -f` |
| Follow MaiBot's thinking (Chinese) | `deploy/wa.sh logs maibot -f` |
| Recent errors only | `deploy/wa.sh errors` |
| Last 200 lines instead of 50 | `deploy/wa.sh logs maibot 200` |

Press Ctrl+C to stop following.

## Stop, pause, undo

| Want | Command |
| --- | --- |
| Pause messages, keep running | `deploy/wa.sh pause` (undo: `resume`) |
| Stop the adapter | `deploy/wa.sh stop` |
| Stop everything (data kept) | `deploy/wa.sh down` |
| Stop serving one group | `deploy/wa.sh remove-group <id>@g.us` |
| Log the bot out | `deploy/wa.sh unpair`, then remove the device on the phone under Linked devices |

## Add a group (about 2 minutes)

1. Add the bot's number to the group in WhatsApp.
2. List the ids:

   ```bash
   deploy/wa.sh groups
   ```

3. Allow the one you want. This is LIVE:

   ```bash
   deploy/wa.sh add-group <id>@g.us
   ```

## Change the model, nickname or reasoning effort

1. Edit the secrets file. Its path is in `deploy/.env`; the default is `~/.maibot-wa/adapter.env`.
2. Apply the change (about 1 minute):

   ```bash
   deploy/wa.sh configure
   ```

## New machine (about 20 minutes)

1. `deploy/wa.sh init` creates the secrets file.
2. Set `WA_BOT_JID` in it, for example `85291234567@s.whatsapp.net`.
3. `deploy/wa.sh build` builds the images (about 10 minutes).
4. `deploy/wa.sh configure`
5. `deploy/wa.sh groups` prints a pairing code. On the phone, open WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, and enter it.
6. `deploy/wa.sh add-group <id>@g.us` (LIVE)
7. `deploy/wa.sh up` (LIVE)

## Where data lives

| Item | Location |
| --- | --- |
| Secrets and settings | file named in `deploy/.env`, outside the repo |
| WhatsApp session keys | Docker volume `maibot-wa_wa-auth` |
| Adapter state | Docker volume `maibot-wa_wa-state` |
| MaiBot config, data, logs | Docker volumes `maibot-wa_maibot-*` |
| MaiBot WebUI | http://127.0.0.1:18001 (`deploy/wa.sh webui` shows the password) |

The adapter does not restart by itself. If it stops, run `deploy/wa.sh errors` first.
