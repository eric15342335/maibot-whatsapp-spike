# Pilot deployment (Docker)

MaiBot and the adapter run as two containers from `deploy/compose.yml`. The LLM server stays on the host and MaiBot reaches it at `host.docker.internal:8000`.

All commands run from the `deploy/` folder, in Git Bash or PowerShell.

## What lives where

| Item | Location |
| --- | --- |
| Adapter secrets (token, bot number, group ids) | `%USERPROFILE%\.maibot-wa\adapter.env`, outside the repo |
| Path to that file, for compose | `deploy/.env` (git ignores it) |
| WhatsApp session keys | Docker volume `maibot-wa_wa-auth` |
| Adapter state (`state.json`, `KILL`) | Docker volume `maibot-wa_wa-state` |
| MaiBot config, data and logs | Docker volumes `maibot-wa_maibot-*` |
| MaiBot WebUI | http://127.0.0.1:18001, this computer only |

## First start

1. Start MaiBot:

   ```bash
   docker compose up -d maibot
   ```

2. Fill in `WA_BOT_JID` in the adapter env file with the bot's number: country code plus number, digits only, then `@s.whatsapp.net`. Example: `85291234567@s.whatsapp.net`.

3. Pair the phone and list its groups (about 5 minutes):

   ```bash
   docker compose run --rm adapter node src/main.ts --list-groups
   ```

   It prints an 8-character pairing code. On the bot's phone open WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, and type the code. The command then prints every group the account is in, with its id.

4. Copy the id of the test group into `WA_GROUPS` in the env file.

5. Start the adapter and follow its log:

   ```bash
   docker compose up -d adapter
   ```

   ```bash
   docker compose logs -f adapter
   ```

   Look for `"event":"whatsapp-open"` with `"groups":1`.

6. Send a message in the test group. MaiBot decides by itself whether to answer. Its reasoning runs at max effort, so a reply can take a minute or more.

## Stop, pause, undo

| Goal | Command |
| --- | --- |
| Pause traffic, keep the process | `docker compose exec adapter touch /data/state/KILL` |
| Resume | `docker compose exec adapter rm /data/state/KILL` |
| Stop the adapter | `docker compose stop adapter` |
| Stop everything | `docker compose down` (keeps the volumes) |
| Log the bot out | Stop the adapter, then on the phone remove the device under Linked devices |
| Delete the WhatsApp session | `docker volume rm maibot-wa_wa-auth` (pair again afterwards) |

The adapter does not restart by itself. If it stops, read `docker compose logs adapter` first.
