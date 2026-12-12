# Pilot deployment (Docker)

MaiBot and the adapter run as two containers. The LLM server stays on the host. Every task goes through one script:

```bash
deploy/wa.sh help
```

Commands marked LIVE connect to the live WhatsApp account.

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

## Change a setting

| Setting | Where to change it |
| --- | --- |
| Model, provider, nickname, reasoning effort, personality, and other MaiBot settings | The MaiBot WebUI (`deploy/wa.sh webui` shows the address and password) |
| MaiBot settings owned by the repository | `deploy/maibot_overrides.toml`, then `deploy/wa.sh apply` (see below) |
| Adapter settings (`WA_*`) | The secrets file (its path is in `deploy/.env`), then `deploy/wa.sh restart` |

`deploy/wa.sh configure` is for first setup only. Running it again rewrites every setting it configures, including model providers and profiles added in the WebUI.

## Change a MaiBot setting the repository owns

`deploy/maibot_overrides.toml` holds the MaiBot settings that this repository applies after setup: reply splitting, telemetry, and the typo plugin. Edit the file, then run `deploy/wa.sh apply` (`up` runs it too). MaiBot reloads the changed files itself, so no restart is needed. A WebUI change to one of these keys lasts until the next apply.

## New machine (about 20 minutes)

1. `deploy/wa.sh init` creates the secrets file.
2. Set `WA_BOT_JID` in it, for example `85291234567@s.whatsapp.net`.
3. `deploy/wa.sh build` builds the images (about 10 minutes).
4. `deploy/wa.sh configure`
5. `deploy/wa.sh groups` prints a pairing code. On the phone, open WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, and enter it.
6. `deploy/wa.sh add-group <id>@g.us` (LIVE)
7. `deploy/wa.sh up` (LIVE)

## Proxied Linux hosts

On native Linux Docker Engine, `deploy/wa.sh` adds `deploy/compose.linux.yml` so containers reach the host at `host.docker.internal` (see "Proxy" in `docs/notes.md`). Set `WA_LINUX_HOST_GATEWAY=0` or `1` in the shell or in `deploy/.env` to override this detection.

If containers cannot reach WhatsApp directly:

1. Set `WA_PROXY` in the secrets file, for example `WA_PROXY=http://host.docker.internal:12345`. Make sure the host proxy accepts connections from the Docker bridge.
2. For `deploy/wa.sh build`, export `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, or `NO_PROXY` in the shell before running the command. The script forwards set proxy variable names to `docker build` and `docker compose build` without placing credentials on the command line. On a cold build (when the image of the pinned MaiBot commit, `MAIBOT_IMAGE` in `deploy/wa.sh`, does not exist yet), the host-side `git clone` also uses the shell proxy variables. In that case, use a proxy address reachable from both the host and build containers (for example, the Docker bridge host IP). When rebuilding only local images, you can use `host.docker.internal:<port>`.
3. Run `deploy/wa.sh restart` (or `deploy/wa.sh groups` when pairing) so the adapter loads the proxy setting. MaiBot loopback traffic stays direct.

## Embeddings (example host setup)

This example shows how the pilot host connects MaiBot to its own embedding server, the EmbeddingGemma 2 service from `/root/ai-stack` (`embed`), for text and images. Another host needs its own values. Set them in the MaiBot WebUI instead of `configure`, because `configure` rewrites the whole model catalog.

| Setting | Value |
| --- | --- |
| Provider base URL | `http://172.17.0.1:8090/v1` (MaiBot sends images only over HTTPS or to loopback, private or link-local addresses) |
| Model | `embeddinggemma-2`, 768 dimensions |
| `image_embedding` model `extra_params.image_embedding_input` | `[{"content": [{"type": "image_url", "image_url": {"url": "{data_uri}"}}]}]` |
| `a_memorix.embedding.dimension` | `768` |

After switching models, memory vectors must be rebuilt, and the sticker index refills itself in the background (4 stickers every `emoji.check_interval` minutes).

## Plugin mode (adapter in the WebUI)

By default the adapter reaches MaiBot over the legacy maim websocket. In plugin mode it connects to the WhatsApp bridge plugin that ships in the MaiBot image instead. The adapter then appears in the WebUI adapter panel with a connection badge, MaiBot learns whether each reply was really sent, and the WebUI shows a QR code while the account is not linked.

| Want | Command |
| --- | --- |
| Switch to plugin mode | `deploy/wa.sh mode plugin` |
| Go back to legacy mode | `deploy/wa.sh mode legacy` |
| See the current mode | `deploy/wa.sh status` (`link:`) |

Each switch rewrites `MAIBOT_URL` in the secrets file, turns the plugin on or off, and restarts MaiBot and the adapter (about a minute). Both modes use the same token, groups and WhatsApp session, and message ids stay MaiBot's own, so quotes keep working across a switch.

## Upgrading MaiBot

A new MaiBot pin can change its data for good. The move from 03347c9 to f24e0f9 migrates the bot database from schema v48 to v63, and the old version refuses to open it afterwards. It also drops the `expires_at` column from the host's `sessions.sqlite3`, which the old WebUI still expects. Back up the MaiBot volumes before the first start on a new pin.

Backup (both services stopped; `down` keeps the volumes):

```bash
deploy/wa.sh down
mkdir -p ~/maibot-backup
for v in bots host data plugin-data plugins logs; do
  docker run --rm -v "maibot-wa_maibot-$v:/v:ro" -v ~/maibot-backup:/b alpine tar -C /v -czf "/b/maibot-$v.tgz" .
done
```

Restore (keep the old `maibot-core:<old pin>` images, so no rebuild is needed):

```bash
deploy/wa.sh down
for v in bots host data plugin-data plugins logs; do
  docker run --rm -v "maibot-wa_maibot-$v:/v" -v ~/maibot-backup:/b alpine \
    sh -c "find /v -mindepth 1 -delete && tar -C /v -xzf /b/maibot-$v.tgz"
done
git checkout <commit before the upgrade> -- deploy/wa.sh deploy/Dockerfile.maibot deploy/compose.yml deploy/maibot_patches.py
deploy/wa.sh up
```

The last `git checkout` switches the image tags back to the old pin. The WhatsApp volumes (`maibot-wa_wa-*`) are not part of the backup, so the pairing survives.

## A stopped bot is not a crash

A bot stopped from the WebUI stays stopped (registry `desired_state=stopped`), and the adapter logs `maibot-error 403` every 30 s. Start the bot again from the WebUI.

## Where data is stored

| Item | Location |
| --- | --- |
| Secrets and settings | The file named in `deploy/.env`, outside the repository |
| WhatsApp session keys | Docker volume `maibot-wa_wa-auth` |
| Adapter state | Docker volume `maibot-wa_wa-state` |
| MaiBot config, data, logs | Docker volumes `maibot-wa_maibot-*` |
| MaiBot WebUI | http://127.0.0.1:18001 (`deploy/wa.sh webui` shows the password) |

`deploy/compose.yml` publishes port 18001 (the WebUI and the maim gateway) on all host interfaces on purpose. The gateway requires `MAIBOT_TOKEN`, and the WebUI requires its password.

The adapter uses `restart: "no"` and stops on fatal errors. If it stops, run `deploy/wa.sh errors` first.
