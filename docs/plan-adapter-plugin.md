# Plan: run the WhatsApp adapter as a MaiBot adapter plugin

Status: phases 0 to 5 built and reviewed; rehearsal on a copy of production passed; cutover (phase 6) waits for the signed commits. Written 2026-12-12 against MaiBot dev f24e0f976 (host 1.4.10, plugin SDK 2.24.0). Revised the same day after one review round (GPT-6.2 Sol xhigh and Opus 5.5); the review log is at the end.

## Why

Today the adapter talks to MaiBot over the legacy maim_message websocket. MaiBot still supports that route as a fallback, and the pinned tree does not say it will go away. But every adapter upstream bundles (QQ official, Telegram, WeChat) is a plugin with `"plugin_type": "adapter"`, and the WebUI adapter panel lists only those plugins. So our adapter works but is invisible in the WebUI, has no settings or status there, and sits on the route upstream's own adapters no longer use.

Goals:

- The adapter appears in the WebUI adapter panel with a live connection indicator and a settings form.
- Messages flow through MaiBot's plugin gateway.
- Nothing users see gets worse: same features, same tests passing, no duplicate or lost replies, and a rehearsed rollback.

Non-goals: rewriting Baileys handling, publishing to the plugin market (possible later), new WhatsApp features.

## Facts the design rests on

MaiBot paths are relative to the f24 `src/` tree.

- **Panel listing.** The adapter panel filters `GET /api/webui/plugins/installed` to plugins whose manifest has `plugin_type == "adapter"` (`dashboard/src/routes/plugin-config/hooks/usePluginList.ts:219-221`). Its green dot means "plugin loaded", not "connected". A live indicator needs `runtime.set_status_badges` (`plugin_runtime/capabilities/components.py:97`).
- **Plugin shape.** An adapter plugin is a `MaiBotPlugin` subclass with `on_load`, `on_unload` and `on_config_update`, plus a manifest validated by `plugin_runtime/runner/manifest_validator.py:618-644`.
- **Where it runs.** Adapter plugins run in the "builtin" supervisor: a separate Python subprocess that talks to the host over msgpack on a Unix socket, with a 32 MiB frame limit. There is no sandbox. Telegram's plugin binds an aiohttp server on 127.0.0.1 (`plugins/built_in/telegram_adapter/avatar.py:41`). aiohttp is already a MaiBot dependency.
- **Outbound.** A method decorated with `@MessageGateway(route_type="duplex", platform="whatsapp", timeout_ms=...)` receives `(message, route, metadata)`.
  - The RPC timeout defaults to 60 s (`plugin_runtime/host/component_timeout.py:6`). A timeout counts as a failed send.
  - The method returns `{"success": True, "external_message_id"?, "metadata"?}` or `{"success": False, "error"}`.
  - When an external id is returned, MaiBot renames its stored message to it (`services/send_service.py:766-786`). When none is returned, MaiBot keeps its internal id.
  - A failed send is not stored, and the reply tool reports failure to the planner, which may then reply again.
- **Inbound.** `ctx.gateway.route_message(...)` returns `accepted`.
  - The host accepts only messages whose platform and account match the route last declared with `ctx.gateway.update_state(...)`. If the gateway is not ready, the message is rejected (`plugin_runtime/host/supervisor.py:1915-1923`).
  - `accepted` means the host has scheduled delivery, not that the message is stored. Dedupe is in memory, 300 s, per driver.
  - The host converter keeps `message_info.additional_config` (`plugin_runtime/host/message_utils.py:533`), so the manual-self fields of patch 2 survive.
- **Message dict.** The gateway message dict differs from our seglist frames:
  - Image, emoji and voice bytes go in `binary_data_base64`.
  - File bytes go in `file.data.base64`.
  - `at` is `data.target_user_id`. A native quote is a `reply` segment with `data.target_message_id`; `reply_to` is only a context anchor.
  - Outbound, `message_info.user_info` is the bot itself. The DM target is in `additional_config.platform_io_target_user_id`.
  - Outbound files carry a MaiBot download `url`, built from MaiBot's advertised base URL (`platform_io/drivers/plugin_driver.py:140-151`).
- **No extra hooks.** The gateway carries sends only: no typing, read receipts, recall or edit.
- **Coexistence.** An explicit plugin route wins over the legacy driver for sends. An unregistered or unresolved gateway can fall back to legacy while `bot.platforms` lists WhatsApp (`platform_io/manager.py:430-489`). Inbound messages from both routes are delivered and not deduplicated against each other, so only one route may carry traffic at a time.
- **Session ids.** These do not depend on the route as long as platform, account and scope (`None`) stay the same (`common/utils/utils_session.py:32`).

## Options

| Option | What it is | Verdict |
| --- | --- | --- |
| A. Bridge plugin | A small Python plugin inside MaiBot. The Bun adapter stays its own container and connects to the plugin over loopback. | **Recommended** |
| B. Plugin spawns Bun | The plugin starts the Bun adapter as a child process inside the MaiBot container. | Rejected. Bun and node_modules would join the MaiBot image, and the WhatsApp socket's life would be tied to plugin reloads and `/offline`. It is possible but buys nothing over A. |
| C. Port to Python | Rewrite the adapter on a Python WhatsApp library. | Rejected. There is no maintained Python equivalent of Baileys. |

## Design (option A)

```
WhatsApp <-> Bun adapter (container, Baileys, store, queues)
               |  loopback websocket: today's message frames + hello, state, results, cancel
             WhatsApp bridge plugin (MaiBot builtin runner, Python)
               |  ctx.gateway.route_message / @MessageGateway / update_state
             MaiBot host
```

### Connection and modes

- **Who listens.** The plugin binds a websocket server on 127.0.0.1 with aiohttp (`max_msg_size` set explicitly; the 4 MiB default is too small). The adapter stays a client. The containers already share a network namespace, so nothing new is published.
- **Two modes.** The adapter supports two modes, chosen by the URL form: `legacy` (`/maim/<id>/ws`, as today) and `plugin` (`/wa-bridge`, loopback only, strictly validated). Rollback is a URL change, not a code change.
- **Token.** The bridge token comes from the external secret file through `deploy/.env` and the MaiBot container's environment. It is not a WebUI field: the config endpoints return field values in plaintext, and editing the token live would drop the adapter.
- **Close codes.** Auth failure closes with 1008, which stops the adapter (fatal, as today). A plugin reload or unload closes with 1012 ("service restart"), and the adapter reconnects.

### Bridge protocol

Message frames keep today's seglist shape, so `src/translate.ts` and most Node tests stay. The plugin maps them to and from the gateway dict in Python. New control frames, each versioned and correlated by id:

| Frame | Direction | Purpose |
| --- | --- | --- |
| `hello` | adapter → plugin, on **every** connect | Protocol version, account JID, WhatsApp connection state. The plugin answers with its instance id. |
| `state` | adapter → plugin | WhatsApp socket opened or closed. |
| `inbound_result` | plugin → adapter | `accepted`, `refused` or `unknown` for one inbound message. |
| `send` | plugin → adapter | An outbound frame plus its correlation id and absolute deadline. |
| `send_result` | adapter → plugin | One outcome from the table below. |
| `cancel` | plugin → adapter | Drop a queued send that has not been handed to Baileys. |

### Readiness

- The gateway is ready when three things hold: the bridge is authenticated, `hello` has arrived, and the WhatsApp socket is connected.
- Ready does not wait for `whatsapp-open`, which follows the group membership checks. Inbound and private traffic must keep flowing in that window, as today. Per-group send gating stays in Bun.
- The plugin calls `update_state(ready=False)` when the socket closes and in `on_unload`. It ignores the close of a stale socket after a newer one has connected.
- While not ready, sends may resolve to the legacy driver, which has no adapter connected. Phase 0 checks that this fails fast and does not hang.

### Send outcomes

The core rule: **report failure only when the adapter guarantees the message will never be sent.** Otherwise the planner may reply again and the user sees the answer twice.

| Situation | Adapter result | Gateway result |
| --- | --- | --- |
| Baileys confirmed the send | `sent` + stanza key | success; stanza key in `metadata` |
| Refused by policy or pacing: takeover, kill switch, restriction, rate cap, queue full, duplicate, stale | `refused` + reason code | success with `metadata.wa_refused`, as legacy mode counted these as sent |
| Refused for any other reason: invalid content, deadline passed, WhatsApp not open, bridge down, cancelled | `refused` + reason code | failure with that code |
| Handed to Baileys, no confirmation (timeout, socket drop) | `unknown` | success with `metadata.uncertain = true`, logged (same as today's "written = sent") |
| No result by deadline + grace | none | success, uncertain, logged |

How deadlines and bridge loss are handled:

- **One deadline.** The plugin sets a deadline below the decorator's `timeout_ms`. That deadline covers file fetch, queue wait, pacing and the send. The adapter checks it immediately before every Baileys call, including its one retry. After the deadline the adapter will not send, so a late post after a reported failure cannot happen.
- **Bridge loss.** Pending sends survive a reconnect to the same plugin instance; results are reported on the new socket. If the new `hello` answer shows a different instance id (plugin reload or restart), the adapter drops every send not yet handed to Baileys.
- **Reply loop.** The reply tool stops sending later segments after a failure, and it never sees the error text (spike, `send_service.py:1026`). Policy refusals are therefore reported as sent, so the planner does not retry a takeover or a rate cap, and patch 1 needs no change.
- **Latency.** The planner now waits for adapter pacing on each segment. Measure the delay in the rehearsal and set `timeout_ms` from it.

### Message ids

MaiBot keeps its own internal ids. The gateway result carries the stanza key in `metadata`, not in `external_message_id`. This keeps `store.replyTarget` and `ownActual` correct, keeps quotes working across cutover and rollback, and needs no change to patches 1 and 7. The pre-send stanza reservation and `isOwnActual` echo handling stay as they are.

### Inbound and receipts

- The adapter keeps marking a message seen before forwarding it. That is at-most-once delivery, the same loss window as today. A durable acceptance point is out of scope.
- Read receipts move from "frame written" to `inbound_result: accepted`. The existing exclusions stay: no receipts for manual-self messages, broadcast lists, or when receipts are disabled.

### Mapper contract

The plugin's mapper is the riskiest new code, so its contract is written down and covered by fixtures:

- Inbound:
  - top-level `account_id`, `scope = None`, timestamps in seconds;
  - `at` mapped to `data.target_user_id`;
  - a `reply` segment mapped to `data.target_message_id`;
  - image, emoji and voice bytes in `binary_data_base64`;
  - file bytes in `file.data.base64`, or metadata only.
- Outbound:
  - the DM target is read from `additional_config.platform_io_target_user_id` into `receiver_info.user_info.user_id`, never from the sender field;
  - only a `reply` segment becomes a WhatsApp quote, never `reply_to`;
  - `at` is read from `data.target_user_id`.
- Fixtures: a group message, an ordinary DM, a broadcast-list DM, a manual owner message, a reply that deliberately has no native quote, and each media type at its size limit.

### Files

The plugin fetches outbound files itself:

- It ignores the URL's origin and fetches the transfer path from a fixed loopback origin (127.0.0.1:8001).
- It uses no proxy (`trust_env=False`) and follows no redirects.
- It streams with the 8 MiB cap and a timeout.
- The one-file, empty-file, length and blocked-extension checks stay in the adapter.

Websocket limits are set per direction: about 24 MiB toward the plugin (a 16 MiB voice note is about 21.3 MiB as base64) and about 12 MiB toward the adapter. Both are under the 32 MiB IPC frame. Large base64 encoding runs in a thread.

### WebUI

- A status badge (`set_status_badges`) on the adapter list shows connected or disconnected.
- A status widget shows details: account, WhatsApp state, last error.
- The settings form holds only non-secret fields, such as enabled and listen port.
- The send timeout is fixed in code, because the decorator sets the RPC timeout.

### Install

- `Dockerfile.maibot` copies `deploy/maibot-plugin/` into `src/plugins/built_in/whatsapp_adapter` in our patched image, so the plugin ships and rolls back with the image.
- Its config lives in the bot instance's `config/builtin_plugins/` (persisted). `apply_overrides` sets plugin config only after the plugin has created it.
- Installing into the third-party `plugins/` volume would also work, because adapter plugins run in the builtin supervisor either way. It is not chosen because the image copy keeps plugin and patches versioned together.
- `/offline` and `/online` will unload and reload the plugin. The adapter reconnects (close 1012).

## Patches after the move

| Patch | Route-dependent? | Action |
| --- | --- | --- |
| 1, 7 reply fallback and anchoring | No | Keep. Internal ids are unchanged, so the anchor logic holds. Add: treat the `takeover` refusal as answered. |
| 2 manual self | No; fields survive (`message_utils.py:533`) | Keep. We configure no adapter allow/deny policy. Add a test that an owner DM passes with no policy. Document that a private allowlist would need an owner exception, because the sender of a manual owner DM is the bot's own JID. |
| 4 typing time | No | Keep. Real "typing..." presence through the `before_request` hook is a possible later addition. |
| 5 sanitizer, 6 stored text | No | Keep. |
| 8 file bytes | `SENDER_*` legacy only; `FILES_*` both | Keep both until cleanup (phase 7), so legacy rollback still sends files. |

## Phases

Each phase ends with the Node check, the core gate and lint passing, and lands as small Conventional Commits. The lint commands and the maibot image build context must include `deploy/maibot-plugin/`. Phases 1 to 5 go through the Codex review step in `AGENTS.md`; the owner picks reviewer and round counts.

0. **Spike (throwaway, local only).**
   - One real integration case: the plugin loaded by the real runner, the bridge connected to a fake WhatsApp, one inbound and one outbound message through the host.
   - Answer:
     - Exact outbound dicts for a quote, a mention, a file and a DM.
     - Does a result with only `metadata` keep the internal id?
     - Does a reload close cleanly with 1012?
     - What pacing delay does the planner see?
   - Record the answers in `docs/notes.md`.
1. **Plugin skeleton.** Manifest, config model, status badge and widget, websocket server with token check, `hello` and `state`, readiness rules. Python unit tests with a fake `ctx`.
2. **Inbound.** The inbound mapper, `route_message`, `inbound_result`, receipts after acceptance, dedupe key = message key. A parity test builds the same frame through the legacy path and the plugin path and compares the resulting `SessionMessage`.
3. **Outbound.**
   - The outbound mapper.
   - `send`, `send_result` and `cancel` in the adapter (`src/adapter.ts`, `src/maibot.ts`), with deadlines and the outcome table.
   - The patch 1 takeover handling.
   - Tests for a lost result, plugin reload with queued sends, late sends, and refusals.
   - Run `test_core_integration` on both drivers.
4. **Files.** URL fetch with origin pinning, limits per direction, tests at each media size limit.
5. **Deploy wiring.**
   - `Dockerfile.maibot` copy and build context.
   - The bridge token in the secret flow and compose env.
   - `configure_maibot.py` writes the plugin config and keeps `maim_message` enabled.
   - `.env`: the `MAIBOT_URL` mode.
   - `wa.sh`: keep the host startup wait, then wait for the bridge handshake after config.
   - Docs: README, `docs/notes.md` contract table, `deploy/AGENTS.md`.
6. **Cutover.**
   - Before the first build, retag the current images (for example `maibot-core:f24e0f9-wa-legacy` and `maibot-wa-adapter:legacy`). Save the matching compose file, `wa.sh` and env.
   - Rehearse on a copy of the production volumes, with a fake link or a separate test WhatsApp account; never run the production session twice.
   - Rehearse the rollback too: set the plugin's enabled to false, point `MAIBOT_URL` back at `/maim/<id>/ws`, and `wa.sh up`. Then verify a DM, a quote and a file on the legacy path.
   - Then back up, deploy, and check:
     - the badge shows connected;
     - a group message, a DM, a quote, a file and an owner manual message all work;
     - no duplicate replies appear in an hour of traffic.
   - Keep the rollback images and files for one week.
7. **Cleanup (after a quiet week).** Remove legacy mode, the patch 8 `SENDER_*` blocks and the legacy-only tests. Set `maim_message.enabled = false`. Until then both paths stay in the test suite.

Later, optional: hand inbound files to MaiBot by reference (`adapter.files.resolve`) instead of base64, so the database stops growing with file bytes.

## Effort and risk

- Size: a Python plugin of about 700 to 900 lines plus tests, about 400 changed lines in the adapter (modes, control frames, deadlines, cancel), and small deploy changes. Roughly 6 to 8 working sessions, including reviews and the rehearsed cutover.
- Risks:
  - **SDK churn.** The plugin SDK is younger than the maim_message protocol and may change between upstream commits. Each MaiBot upgrade then also checks the manifest version range and the gateway API.
  - **Send outcomes.** The outcome table is the main defence against duplicate replies. If MaiBot changes how a failed send is handled, revisit it.
  - **Inbound loss window.** It stays as wide as today (at-most-once).

## Decisions (owner, 2026-12-12)

1. Option A, starting with the phase 0 spike.
2. The plugin ships inside our patched image.
3. Failure only for guaranteed non-sends; unknown results count as sent.
4. WhatsApp pairing by QR code in the WebUI is in scope. Typing presence and inbound files by reference are later.
5. Reviews: two GPT-6.2 Sol xhigh reviewers and one Opus 5.5 reviewer, one round, after phases 1 to 5.
6. Production: rehearse, then cut over. Phase 7 waits a week.

## Phase 0 results

The spike ran the real plugin runtime in the offline core image (2 tests, about 23 s). Nothing blocks the design. Facts it added:

- Outbound dicts match the mapper contract in `docs/bridge-protocol.md`. A file carries `file_ref`, `name`, `size`, `mime_type` and a transfer `url`, with no bytes.
- A success with only `metadata` keeps MaiBot's internal id and stores the message as sent. A failure is not stored, and its error text reaches only a log line, never the reply tool.
- A reload, `/offline` or a save that flips `enabled` runs `on_unload` with the socket still open, so the adapter sees close 1012. A new instance listens about 40 ms later. A send in flight is cancelled first and recorded as failed (`E_SHUTTING_DOWN`). A config save that leaves `enabled` alone fires only `on_config_update`.
- `timeout_ms` has no upper limit. A host timeout does not cancel the plugin coroutine, so the plugin's own deadline is the only real limit.
- With the gateway not ready, a send falls to the legacy driver and fails in 1 to 2 ms.
- `set_status_badges` must not be called inside `on_load`. Widgets are pull-only, and a badge change makes the WebUI refetch them.
- A builtin plugin without a config starts disabled, and a config without `plugin.config_version` fails to load. The runner inherits environment variables, so the token comes from the environment.
- Session ids from the plugin path equal the legacy ones for groups, DMs and manual-self messages, and `additional_config` survives.
- Known risk kept: a send already handed to Baileys when a reload cancels it is reported as failed, so the planner may reply again. The window is a few milliseconds per reload.

## Review log (round 1)

Reviewers: GPT-6.2 Sol (xhigh, Codex) and Opus 5.5. Both said "proceed after listed fixes". Reports: `logs/reviews/plugin-plan-sol.md` and `plugin-plan-opus.md` (local, not committed).

Accepted:

- Sends posting after a reported failure (both, high): one deadline, the outcome table, `cancel`, the instance id on reconnect.
- Readiness only on `whatsapp-open` (both, high): `hello` on every connect, ready on socket open, ready false on close and unload.
- `external_message_id` breaking quotes of new bot replies (both, high): keep internal ids, put the stanza key in metadata. Sol's simpler fix was chosen over Opus's (store the acked id in `replyTarget`), because it needs no store change and survives rollback.
- Rollback not real (both, high): retag images, dual-mode adapter, keep `SENDER_*` until cleanup, rehearse rollback, never run the production session twice.
- Inbound ack contract (Sol high, Opus medium): `inbound_result`, receipt exclusions kept, at-most-once stated.
- Mapper contract (Sol): written down with fixtures.
- Owner DM and adapter policy (Sol): no policy configured; test plus documented caveat.
- File URL and websocket size limits (both): origin pinning, no proxy, no redirects, limits per direction, aiohttp `max_msg_size`.
- Startup, token and close codes (both): two modes, secret flow, 1012 on reload, `wa.sh` wait order.
- Real runner test in phase 0, both paths in the suite until cleanup, lint and build context (Sol, Opus).
- Status badge for the list (Sol).
- Takeover refusal in patch 1 and pacing latency (Opus).
- Spike question on `additional_config` already answered (Opus): replaced by a parity test.
- Fact fixes and narrower claims about upstream direction and option B (both).
- Effort raised (Opus).
- Inbound files by reference listed as a later option (Opus).

Rejected: none.

## Code review log (round 1)

Reviewers: two GPT-6.2 Sol (xhigh, Codex) and one Opus 5.5, on the whole change after phases 1 to 5. All three said to fix the high and medium findings before cutover. Reports: `logs/reviews/plugin-code-sol1.md`, `plugin-code-sol2.md`, `plugin-code-opus.md` (local).

Accepted and fixed:

- A reload with a send already in WhatsApp's hands was recorded as failed (both Sol, high): MaiBot patch 9 records such an interrupted WhatsApp send as sent, uncertain.
- `wait_adapter` failed a healthy start when WhatsApp opened first, and accepted `maibot-open` in plugin mode (all three): it now keeps waiting and requires `bridge-welcome` in plugin mode.
- A failed `wa.sh mode` blocked a retry (all three): the switch checks the image first, stops the adapter, restores the old URL on failure, and redoes every step when run again. The adapter restarts once.
- Results lost across a reconnect (both Sol): `result_ack`, with unacknowledged results replayed to the same plugin instance.
- An adapter restart left sends waiting 160 s (Opus): `hello` carries a `session`; a new one settles pending sends at once.
- Frames over the adapter's 16 MiB limit and multi-file replies (Opus, Sol): refused before writing.
- Write errors after a write started, and cancellation during a write (Opus, Sol): no longer reported as a guaranteed non-send; `cancel` covers both.
- `update_state` never retried and could be cut off halfway (Opus, Sol): one readiness task with retries and reconciliation.
- Frames from a replaced connection, inbound id mismatch, stale pairing data, QR expiry, plugin-mode URL hosts, the WebUI port field (all low or medium): fixed as described in `docs/bridge-protocol.md`.
- The file fetch could read other local routes and skipped the checksum (Sol): only MaiBot's transfer route, with the `ETag` SHA-256 checked.
- Reply ids built in the same millisecond collided (both Sol): MaiBot patch 10 adds a random suffix.
- The bridge token equalled the legacy token, which the WebUI shows, and reached MaiBot in legacy mode (Sol, Opus): a separate `WA_BRIDGE_TOKEN`, passed only in plugin mode.
- A deadline check before a slow disk write (Sol): checked again just before the Baileys call.

Not fixed, with reasons:

- A cancelled send still waits out its pacing slot (Sol, medium): the pacing interval in production is 2 s.
- One slow `inbound_result` delays the inbound queue by up to 15 s (Sol, medium): the plugin answers at once unless it is wedged, and then every route is down anyway.
- Binary websocket frames are accepted as JSON (Sol, low): both peers are ours and send text.
- Scanning the WebUI QR with another phone links the wrong account and the identity check then stops the adapter on every start (Opus, low): the WebUI needs the owner's password; recovery is `wa.sh unpair`.
- An adapter restart loses its unacknowledged results (both Sol): MaiBot counts those sends as sent, uncertain, as legacy mode always did.

## Rehearsal (2026-12-12, N100)

On a copy of the production MaiBot volumes, with the rehearsal image and a fake adapter (no WhatsApp account involved):

- The image built with the plugin. The plugin started disabled, `apply_overrides` in plugin mode enabled it, and after a restart MaiBot loaded it.
- A wrong token was refused with 1008. A synthetic DM was accepted, and the real planner's replies reached the fake adapter with the right DM target, per-attempt ids and `result_ack`.
- Readiness went down on disconnect and up again on reconnect. The rehearsal MaiBot used about 570 MiB next to production's 1.1 GiB.
- MaiBot logs one "配置变更同步失败" error when the plugin's `enabled` flips while it runs; the following restart in `wa.sh apply` makes it harmless.
