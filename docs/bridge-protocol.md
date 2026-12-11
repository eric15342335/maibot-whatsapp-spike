# Bridge protocol: Bun adapter and the MaiBot WhatsApp plugin

This is the contract between the adapter (`src/`) and the bridge plugin (`deploy/maibot-plugin/whatsapp_adapter/`) in plugin mode. Legacy mode (the maim_message websocket) is unchanged and described in `docs/notes.md`. The plan behind it is `docs/plan-adapter-plugin.md`.

## Transport

- The plugin listens on `ws://127.0.0.1:<port>/wa-bridge`. The default port is 8095, set in the plugin config.
- The adapter connects as a client. It picks plugin mode when `MAIBOT_URL` has the path `/wa-bridge`, and legacy mode when the path is `/maim/<32 hex>/ws`. Both modes accept loopback hosts only.
- The adapter sends the shared token in the `authorization` header. It comes from `WA_BRIDGE_TOKEN` (plugin side) and `MAIBOT_TOKEN` (adapter side), both filled from the same secret.
- The plugin compares tokens in constant time. A wrong token closes the socket with 1008, and the adapter stops (fatal).
- When the plugin unloads or reloads, it closes the socket with 1012. The adapter reconnects with backoff.
- Only one adapter connection is served at a time. A new authenticated connection replaces the old one, and the plugin closes the old one with 1012.
- Size limits:
  - The plugin accepts frames up to 24 MiB (aiohttp `max_msg_size`). A 16 MiB voice note is about 21.3 MiB in base64.
  - The adapter accepts frames up to 16 MiB (`MAX_MEDIA_FRAME_BYTES`). An 8 MiB file is about 10.7 MiB in base64.
- Every frame is one JSON text message with a string field `op`. Unknown ops are logged and ignored.

## Frames

| op | From | Fields | Meaning |
| --- | --- | --- | --- |
| `hello` | adapter | `v: 1`, `account` (bot JID), `whatsapp` (`"open"`, `"connecting"` or `"closed"`), `verified` (bool) | First frame on every connection. |
| `welcome` | plugin | `v: 1`, `instance` (random string per plugin load) | Answer to `hello`. If `v` is unsupported, the plugin closes with 1008 instead. |
| `state` | adapter | `whatsapp`, `verified` | The WhatsApp socket or the identity and group check changed. |
| `pairing` | adapter | `qr` (string or null), `code` (string or null) | Pairing data for the WebUI. Null clears it. Sent while the account is not linked, and cleared once WhatsApp opens. |
| `inbound` | adapter | `id` (the message key), `frame` (a legacy inbound frame, see `inboundFrame` in `src/translate.ts`) | One WhatsApp message for MaiBot. |
| `inbound_result` | plugin | `id`, `result` (`"accepted"`, `"refused"` or `"unknown"`), `reason?` | What MaiBot did with it. |
| `send` | plugin | `id` (MaiBot message id), `deadline` (epoch ms), `frame` (a legacy outbound frame, as `parseOutbound` reads it) | One reply to send. |
| `send_result` | adapter | `id`, `result` (`"sent"`, `"refused"` or `"unknown"`), `reason?`, `stanza?` | The outcome of a `send`. |
| `cancel` | plugin | `id` | MaiBot stopped waiting for this send (reload or shutdown). Drop it if it has not reached Baileys. |

## Readiness

- The plugin calls `update_state(ready=True, platform="whatsapp", account_id=<account>, scope="")` when the connection is authenticated, `hello` has arrived, and `whatsapp` is `"open"`.
- It calls `update_state(ready=False, ...)` when `whatsapp` leaves `"open"`, when the connection closes, and in `on_unload`.
- A close event from a connection that has already been replaced is ignored.
- Readiness does not wait for `verified`. Inbound and private traffic must keep flowing while group membership is being checked, and per-group send gating stays in the adapter.

## Inbound

- The adapter marks the message seen before it sends `inbound`. Delivery is at most once, as in legacy mode.
- It waits up to 15 s for `inbound_result`.
  - `accepted`: the adapter sends the read receipt, with the existing exclusions (manual-self, broadcast lists, receipts disabled).
  - `refused`, `unknown`, a timeout or a disconnect: the adapter sends no receipt and logs `drop` with the reason `maibot-refused` or `maibot-unknown`.
- The plugin maps `frame` to the gateway message dict and calls `ctx.gateway.route_message(..., external_message_id=id, dedupe_key=id)`.
  - `True` maps to `accepted`.
  - `False` maps to `refused`.
  - An exception maps to `refused` when the gateway is not ready, and to `unknown` otherwise.

## Sends

### Plugin side

- The gateway method is declared with `timeout_ms=180000`.
- It sets `deadline = now + 120 s` and sends `send`. Then it waits for `send_result` until `deadline + 40 s`. The 40 s covers the adapter's Baileys send timeout (20 s by default) plus margin.
- If the wait is cancelled (reload or shutdown), it sends `cancel` if the socket is still open, then lets the cancellation propagate.
- If no adapter is connected when the send arrives, it returns a failure (`wa:bridge-down`) at once.

### Adapter side

- Before every first Baileys call, the adapter checks two things:
  - the deadline has not passed, otherwise it refuses with `deadline`;
  - the bridge is connected to the same plugin instance that sent the frame, otherwise it refuses with `bridge-down`.
- A `cancel` for a send that has not reached Baileys refuses it with `cancelled`.
- The single late retry after an `unknown` result is exempt from the deadline. MaiBot already counts that message as sent.
- If the bridge is down when a result is ready, the adapter keeps the result in an outbox:
  - `welcome` with the same instance: flush the outbox.
  - `welcome` with a different instance: drop the outbox, and refuse every queued send from the old instance without reporting it.

### Mapping `send_result` to the gateway result

| send_result | Gateway result |
| --- | --- |
| `sent` | `{"success": True, "metadata": {"wa_stanza": stanza}}`. No `external_message_id`, so MaiBot keeps its internal id. |
| `unknown`, or no result by `deadline + 40 s` | `{"success": True, "metadata": {"uncertain": True}}`, logged. |
| `refused` with a policy reason | `{"success": True, "metadata": {"wa_refused": reason}}`. The planner does not retry, which matches legacy mode, where such frames counted as sent. |
| `refused` with any other reason | `{"success": False, "error": "wa:" + reason}` |

Policy reasons: `human-takeover`, `kill-switch`, `account-restricted`, `rate-cap`, `queue-full`, `duplicate`, `stale`, `custom`. Every other reason is a real failure: parse errors such as `file-too-large`, plus `whatsapp-down`, `sends-disabled`, `deadline`, `bridge-down` and `cancelled`.

## Outbound frame built by the plugin

The plugin turns the gateway dict into the legacy outbound shape, so `parseOutbound` stays the single validator:

- `message_info.platform` is `"whatsapp"`.
- `message_info.message_id` is the dict's `message_id`.
- `message_info.time` is `float(timestamp)`.
- `message_info.additional_config.platform_io_account_id` is the route's `account_id`.
- Groups: `message_info.group_info.group_id` comes from `message_info.group_info.group_id`, or else from `additional_config.platform_io_target_group_id`.
- DMs: `message_info.receiver_info.user_info.user_id` comes from `additional_config.platform_io_target_user_id`. It is never taken from `message_info.user_info`, which is the bot.
- `message_segment` is `{"type": "seglist", "data": [...]}`, with each `raw_message` segment converted:
  - `text` stays the same.
  - `at`: `{"type": "at", "data": {"target_user_id": ...}}`.
  - `reply`: `{"type": "reply", "data": target_message_id}`. The top-level `reply_to` is ignored.
  - `image` and `emoji`: `{"type": ..., "data": binary_data_base64}`.
  - `file`: `{"type": "file", "data": {"name", "size", "mime_type", "base64"}}`, with the bytes fetched as described below.
  - Anything else is passed through unchanged, so `parseOutbound` rejects or skips it as it does today.

### File fetch

- The plugin keeps only the path of `file.data.url` and fetches it from `http://127.0.0.1:<maibot_port>`. The default port is 8001, set in the plugin config.
- The fetch uses no proxy (`trust_env=False`), follows no redirects, and times out after 30 s.
- It reads at most 8 MiB + 1 bytes. A body over 8 MiB, or one that differs from `size`, fails the send with `wa:file-too-large` or `wa:file-invalid`.
- The adapter still runs every check in `parseOutbound`.

## Inbound dict built by the plugin

From a legacy inbound frame:

- Top level:
  - `message_id` is the frame's message id.
  - `timestamp` is `str(time)`.
  - `platform` is `"whatsapp"`.
  - `account_id` is the bot JID.
  - `scope` is `None`.
- `message_info`:
  - `user_info`: `user_id`, `user_nickname` and `user_cardname`.
  - `group_info`: `group_id` and `group_name`, or `None` for a DM.
  - `additional_config` is copied unchanged, including `wa_manual_self` and `platform_io_target_user_id`.
- `raw_message` is converted per segment:
  - `text` stays the same.
  - `at`: `data.target_user_id`.
  - `reply`: `data.target_message_id`.
  - `image`, `emoji` and `voice`: `binary_data_base64`, with an empty `data`.
  - `file`: `data` with `name`, `size`, `mime_type` and `base64` when present.
- The spike showed that this gives the same session ids as the legacy path for groups, DMs and manual-self messages.
