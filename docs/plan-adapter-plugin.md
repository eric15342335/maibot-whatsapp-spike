# Plan: run the WhatsApp adapter as a MaiBot adapter plugin

Status: proposal, not started. Written 2026-12-12 against MaiBot dev f24e0f976 (host 1.4.10, plugin SDK 2.24.0).

## Why

Today the adapter talks to MaiBot over the legacy maim_message websocket. MaiBot still supports that route, but only as a fallback. Every adapter that upstream bundles (QQ official, Telegram, WeChat) is now a plugin with `"plugin_type": "adapter"`, and the WebUI adapter panel lists only those plugins. So our adapter works but is invisible in the WebUI, has no settings form there, and depends on a route upstream no longer develops.

Goals:

- The adapter appears in the WebUI adapter panel with its connection status and a settings form.
- Messages flow through MaiBot's plugin gateway, the route upstream maintains.
- Nothing users see gets worse: same features, same tests passing, a clean rollback.

Non-goals: rewriting Baileys handling, publishing to the plugin market (possible later), new WhatsApp features.

## Facts the design rests on

MaiBot paths are relative to the f24 `src/` tree.

- The adapter panel filters `GET /api/webui/plugins/installed` to plugins whose manifest has `plugin_type == "adapter"` (`dashboard/src/routes/plugin-config/hooks/usePluginList.ts:219-221`). Connected websocket clients are never listed.
- An adapter plugin is a `MaiBotPlugin` subclass with `on_load`, `on_unload` and `on_config_update`, plus a manifest validated by `plugin_runtime/runner/manifest_validator.py:618-644`.
- Adapter plugins run in the "builtin" supervisor, a separate Python subprocess that talks to the host over msgpack on a Unix socket (32 MiB frame limit). There is no sandbox: Telegram's plugin runs `subprocess.run` and binds an aiohttp server on 127.0.0.1 (`plugins/built_in/telegram_adapter/avatar.py:41`).
- Outbound: a method decorated with `@MessageGateway(route_type="duplex", platform="whatsapp", ...)` receives `(message, route, metadata)`. It returns `{"success": True, "external_message_id": ...}` or `{"success": False, "error": ...}`. On success the external id replaces MaiBot's internal `message_id` (`services/send_service.py:766-786`).
- Inbound: `ctx.gateway.route_message(gateway_name, message, route_metadata, external_message_id, dedupe_key)` returns whether MaiBot accepted the message. The message's platform and account must match the route last declared with `ctx.gateway.update_state(gateway_name, ready, platform, account_id, scope, metadata)`.
- The gateway message dict differs from our seglist frames:
  - Media goes in `binary_data_base64`, not `data`.
  - Files arrive outbound as a MaiBot download `url` (`platform_io/drivers/plugin_driver.py:140-151`), not base64.
  - There is no ready-made seglist converter, so we write a small mapper.
- The gateway carries sends only. There are no hooks for typing, read receipts, recall or edit. Telegram does typing through the `maisaka.replyer.before_request` hook.
- Coexistence: an explicit plugin route always wins over the legacy driver for sends (`platform_io/manager.py:436`). Inbound messages from both routes are delivered and not deduplicated against each other, so only one route may be live at a time.
- WebUI status: plugins can expose `ConfigWidget`s of kind `qrcode`, `status` or `action` (`plugin_runtime/config_widgets.py:15-25`). Telegram uses them for its status card.

## Options

| Option | What it is | Verdict |
| --- | --- | --- |
| A. Bridge plugin | A small Python plugin inside MaiBot. The Bun adapter stays its own container and connects to the plugin over loopback. | **Recommended** |
| B. Plugin spawns Bun | The plugin starts the Bun adapter as a child process inside the MaiBot container. | Rejected. Bun and node_modules would have to go into the MaiBot image, and every plugin reload or config save would restart the WhatsApp socket. No upstream adapter does this. |
| C. Port to Python | Rewrite the adapter on a Python WhatsApp library. | Rejected. There is no maintained Python equivalent of Baileys, and it throws away 200+ tested behaviours. |

## Design (option A)

```
WhatsApp <-> Bun adapter (container, Baileys, store, queues)
               |  loopback websocket, token, today's frame shape + send acks
             WhatsApp bridge plugin (MaiBot builtin runner, Python)
               |  ctx.gateway.route_message / @MessageGateway / update_state
             MaiBot host
```

- **Who listens.** The plugin binds a websocket server on 127.0.0.1 (aiohttp, already in MaiBot's environment, so no new deps). The adapter stays a client: `MAIBOT_URL` points at the plugin instead of `/maim/<id>/ws`. The adapter's reconnect, heartbeat and fatal-close logic in `src/maibot.ts` stays as it is. The two containers already share a network namespace (`network_mode: service:maibot`), so loopback works and nothing new is published.
- **Frame shape.** The bridge speaks today's seglist frames. The plugin maps them to and from the gateway dict in Python. This keeps `src/translate.ts` and most of the 208 Node tests unchanged. A later phase may move the mapping into the adapter, but only if it pays off.
- **Send acks (new).** The plugin's gateway method has to return a real result, so the bridge gains one frame type: `{"type": "send_result", "message_id", "success", "external_message_id"?, "error"?}`. The adapter sends it after Baileys accepts or refuses the send. Late sends, pacing and takeover checks keep their logic but now report an outcome. MaiBot stops counting rejected replies as sent, which fixes the limitation recorded in `README.md`.
- **Message ids.** On success the adapter returns the `wa1|...` key of the stanza it sent, so MaiBot's own-send ids become the same keys it already sees on inbound messages. `store.ownActual` stays for one release so replies to older MaiBot ids still resolve.
- **Readiness.** The adapter sends a `state` frame on `whatsapp-open` and on close. The plugin turns these into `update_state(ready, platform="whatsapp", account_id=<bot jid>)`. While the adapter is down the gateway is not ready, so MaiBot fails sends fast instead of writing to a dead socket.
- **Read receipts** move from "frame written" to "route_message returned accepted", a truer signal.
- **Files.** The plugin fetches the outbound file from MaiBot's download URL over loopback, enforces the 8 MiB cap, and hands base64 to the adapter in today's `file` segment. The `SENDER_*` blocks of patch 8 (legacy sender only) are dropped. The `FILES_*` blocks (8 MiB and empty refusals in `FileService.send`) stay.
- **Settings form** (`PluginConfigBase`): enabled, listen port, bridge token (password widget), send timeout. A status widget shows the WhatsApp connection, the account and the last error. The token is stored in plaintext in the plugin config, as for every plugin. That is acceptable because the socket is loopback only.
- **Install.** `Dockerfile.maibot` copies the plugin into `src/plugins/built_in/whatsapp_adapter` in our patched image. It ships and rolls back with the image, and its config persists in the existing config volume (`config/builtin_plugins/`). The alternative, the third-party `plugins/` volume, would need a separate copy step on every deploy.

## Patches after the move

| Patch | Route-dependent? | Action |
| --- | --- | --- |
| 1, 7 reply fallback and anchoring | No (`reply.py`) | Keep. Re-run tests on the plugin route. Ids become `wa1|` keys, so check the anchor logic. |
| 2 manual self | Needs `additional_config.wa_manual_self` and `platform_io_target_user_id` to survive gateway dict → SessionMessage | **Verify first (spike).** If they are dropped, the mapper or a small patch must carry them. |
| 4 typing time | No | Keep. Optionally add real WhatsApp "typing..." presence through the `before_request` hook later. |
| 5 sanitizer, 6 stored text | No | Keep. |
| 8 file bytes | `SENDER_*` legacy only; `FILES_*` both | Drop `SENDER_*`, keep `FILES_*`. |

## Phases

Each phase ends with the Node check, the core gate and lint passing, and lands as small Conventional Commits. Phases 2 to 5 go through the Codex review step in `AGENTS.md` (the owner picks reviewer and round counts).

0. **Spike (throwaway, local core image only).** A minimal plugin that loads, appears in the panel, calls `update_state`, routes one inbound message carrying `wa_manual_self`, and logs one outbound dict, including a file and a reply. Go/no-go questions:
   - Does `additional_config` survive?
   - What exact outbound dict arrives for quotes and mentions?
   - Does `external_message_id` break patches 1 and 7?
   - Does a plugin reload drop the bridge cleanly?
   Record the answers in `docs/notes.md`.
1. **Plugin skeleton.** Manifest, config model, status widget, the websocket server with token check, readiness from `state` frames. Python unit tests with a fake `ctx`.
2. **Inbound.** Seglist → gateway dict mapper, `route_message`, dedupe key = message key, receipts after accepted. Port `test_manual_self` and `test_reply_fallback` frame builders.
3. **Outbound.** Gateway dict → seglist mapper, `send_result` acks in the adapter (`src/adapter.ts`, `src/maibot.ts`), the `wa1|` external id, timeout handling. Node tests for acks and late sends. Rework `test_core_integration` to run on the plugin driver.
4. **Files.** URL fetch in the plugin, drop the patch 8 `SENDER_*` blocks, port `test_outbound_send`.
5. **Deploy wiring.**
   - `Dockerfile.maibot`: copy the plugin.
   - `configure_maibot.py`: plugin config, keep `maim_message` enabled for rollback.
   - `.env`: the new `MAIBOT_URL` form.
   - `wa.sh`: change `wait_maibot` to wait for the plugin's listen line.
   - Update the docs: README, `docs/notes.md` contract table, `deploy/AGENTS.md`.
6. **Cutover.**
   - Rehearse on a copy of the production volumes, as for the f24 upgrade.
   - Back up the volumes, deploy, and check that the panel shows the adapter as online.
   - Check that live group and private messages, a quote, a file and an owner manual message all work.
   - Rollback: point `MAIBOT_URL` back to `/maim/<id>/ws` and use the previous image. Both are kept for one week.
7. **Cleanup (after a quiet week).** Remove the legacy-only code paths and tests, including `ownActual` for old MaiBot ids if no longer hit. Set `maim_message.enabled = false`.

## Effort and risk

- Size: a Python plugin of about 500 to 700 lines plus tests, about 150 changed lines in the adapter, and small deploy changes. Roughly 4 to 6 working sessions including reviews and the rehearsed cutover.
- Risks:
  - The plugin SDK is younger than the maim_message protocol and may change between upstream commits. Each MaiBot upgrade then also checks the manifest version range and the gateway API.
  - Patch 2 depends on `additional_config` surviving the gateway route, which is unverified until phase 0.
  - Plugin reloads from the WebUI restart the bridge server. The adapter reconnects, but messages in flight during a reload need a test.
  - Gateway calls have an RPC timeout, so the slowest paced send must fit inside it.

## Decisions for the owner

1. Go ahead with option A (bridge plugin), and start with the phase 0 spike?
2. Install the plugin inside our patched image (recommended) or into the third-party `plugins/` volume?
3. Ack semantics: report a send as failed when Baileys refuses it or when it cannot be sent before the timeout (recommended), or keep "written = sent"?
4. In scope or later: WhatsApp pairing by QR code in the WebUI (the `qrcode` widget exists), and real "typing..." presence.
