# Design notes

Facts the adapter depends on, read from the pinned sources (MaiBot `03347c9`, Baileys `81345be`), plus what the code reviews found.

## MaiBot contracts

| Topic | What MaiBot does | What the adapter does |
| --- | --- | --- |
| Gateway | Route `/maim/<32-hex bot id>/ws`. The host forwards to the worker over a Unix socket, passing only the `authorization`, `platform`, `x-apikey`, `x-platform` and `x-uuid` headers | Sends the raw token in `authorization` and `whatsapp` in `platform` |
| Bad token | maim_message accepts the socket, then closes it with code 1008 | Treats 1008 as fatal |
| Routing | `RouteKeyFactory.from_message_dict` uses a top-level `account_id` when present. Otherwise it falls back to `additional_config.platform_io_account_id` and logs a warning | Sends a top-level `account_id`. Group and user ids are strings |
| Participation | `ChatBot.message_process` passes every group message to the planner. Nothing checks for mentions | Forwards every allowlisted group message, mentioned or not |
| Send route | `PlatformIOManager` builds a send driver for each `platform:account` entry in `bot.platforms` | Works only if the operator adds `whatsapp:<bot jid>` to `bot.platforms` |
| Send result | `send_message` returns true once the frame is written to the socket | Treats that as written, not delivered |
| Message id echo | `echo_message_process` replaces the stored message id with `content.actual_id`, in the database only. The planner's live history keeps MaiBot's id | Sends no echo. Inbound quotes of the bot's own messages carry MaiBot's id, found through the outbound reservation |
| Private chats | Inbound: no `group_info`. Outbound: no `group_info`, target in `receiver_info.user_info.user_id`, from `additional_config.platform_io_target_user_id` (`to_maim_message`) | Keys a DM by the sender's canonical id and sends to the jid the person last wrote from. Core gate covers the real send path |
| Group replies | `receiver_info.group_info` is the group, and `time` is when the message was created | Rejects a reply whose `receiver_info` names a different group, or whose `time` is missing, in the future or stale |

One bot account per adapter process. MaiBot's outbound frames can omit the account id, so the adapter cannot tell two accounts apart.

## Baileys behaviour

- `participantAlt` exists only at runtime and is lost when a message goes through protobuf. The store keeps verified LID and phone number pairs instead.
- `connection.update` can carry `reachoutTimeLock { isActive, timeEnforcementEnds }`. The adapter pauses sends until it ends.
- `getMessage` (used when a recipient asks for a resend) must look up by chat and message id together. Looking up by id alone could hand one group's message to another chat.

## Code review log (2026-11-13)

22 read-only reviews ran: 16 with gpt-6-luna at xhigh effort (one per file, plus the build) and 5 with gpt-6.1-sol at medium effort (security, protocol, durability, tests, operations). The raw outputs are in `logs/reviews/`, which git ignores.

### Fixed

1. **Resend lookup:** `getMessage` now looks up by chat and id, and returns nothing while the kill switch is on.
2. **Auth directory:** `secureDir` used to chmod every entry in an existing directory, `$HOME` included. It now refuses unexpected entries and symlinks.
3. **Kill switch:** checked again after the outbound pacing wait and after the inbound group name lookup.
4. **Outbound checks:** `time` is required and cannot be in the future. `receiver_info` must name the same group. Staleness is checked again after the wait. A reachout time lock pauses sends.
5. **Live session:** one pairing code per socket. An old socket is never attached. A metadata error during the group check restarts the socket instead of stopping the process. Listeners attach before the group check. The reconnect counter resets only after the check passes. Member lists are rebuilt from fresh metadata. Credential saves run in order and finish before shutdown. Shutdown waits at most 10 seconds.
6. **MaiBot client:** write timeout and ping heartbeat.
7. **Store:** the directory is fsynced after each rename. A newly learned LID and phone number pair is saved immediately.
8. **Logs:** runs of 6 or more digits are masked in error text and Baileys messages.
9. **Platform:** live mode is refused on Windows. A custom kill file name is allowed inside the state directory.
10. **Tests and build:** the network guards also cover DNS resolvers, ESM named imports and UDP. The bridge subprocess runs under the guard. e2e uses a free port and a minimal environment. The core gate rejects tampered frames. Base images are pinned by digest. Python moved to `pyproject.toml` and `uv.lock` with hashes.

### Not fixed, and why

| Finding | Reason |
| --- | --- |
| 1008 arrives only after the socket is accepted | That is how maim_message works, and e2e confirms the adapter handles it |
| Pruned `uncertain` reservations allow a resend | Pruning happens after 7 days. By then the frame's `time` is stale and the resend is rejected |
| Pairing code printed to stderr | The code only links this adapter's session. Reading it does not give access to the account |
| e2e uses an in-memory store, has no `fromMe` echo, and its fixture skips MaiBot core | The lifecycle, inbound and core gate tests cover these |
| ws 8.22.1 instead of the plan's 8.18.3 | The user asked for current dependencies |
| Stryker leaves out e2e | e2e needs the Python fixture |
| Heartbeat test, readline timeout in the core bridge, `waitFor` timeout, apt package pins, LID-only lookup through Baileys' mapping store | Deferred as low-return items; the LID gap is documented in README Limitations |

## Review 2026-11-13: quote fix and private chats

Seven read-only Codex runs: `gpt-6-luna` at xhigh on adapter.ts, translate.ts, store.ts and config wiring, and `gpt-6.1-sol` at medium on privacy, protocol and tests. Reports are in `logs/reviews/`. The protocol review found the inbound DM and private reply shapes match MaiBot's source.

### Fixed (commit 732ee2d)

1. Short WhatsApp ids in send error text reached the logs. Error text now masks any `digits@domain`.
2. A private frame naming `toString` or `__proto__` read an inherited value as the route. DM routes are now own keys only and must be user jids.
3. A DM quote whose `remoteJid` was a known alias of the sender, but not the current chat jid, was dropped. It now resolves through the canonical id.
4. Private replies waited for the group checks after connect, and the adapter exited when it was in no allowlisted group. Private replies now need only the verified identity, and with DMs on the adapter keeps running with no group.

### Not fixed, and why

| Finding | Reason |
| --- | --- |
| Legacy reservations should return MaiBot's id | MaiBot restarted after the fix and reloaded its history from the database, which holds the WhatsApp ids the old echo wrote. The WhatsApp key is correct for those messages, and they age out in 7 days |
| No test drives MaiBot's planner history lookup | That needs the whole Maisaka runtime. The live DM test showed the id round trip working |

## Review 2026-11-13: MaiBot reply fallback patch

`gpt-6-luna` at xhigh and `gpt-6.1-sol` at medium reviewed `deploy/maibot_patches.py` (reports `logs/reviews/patch-*.md`). Fixed:

1. The fallback could pick a notification. It now skips `is_notify` messages, as the planner does.
2. In Focus mode one planner sees several chats, so an id from another chat could become a reply in this one. The fallback is off in Focus mode (`focus_mode` is false in this deployment).
3. The tests stopped right after the lookup, so they did not prove the new id was used. They now read the id the reply extensions receive.

## Reply fallback: no quote in groups (fix 8)

The fallback reply (unknown `msg_id`, sent to the newest user message) happened 13 times live. In a group that message can belong to someone else, so quoting it would credit the wrong person. `deploy/maibot_patches.py` now sets a local flag when the fallback fires in a group chat, and the reply tool skips `_resolve_reply_quote` and sends with `set_quote` false. Private chats keep the normal quote decision, and a valid `msg_id` in a group is untouched. No quote frequency setting changed. A later segment that sets `quote_previous` still quotes the bot's own earlier segment, which is not a wrong-person quote. `test/core/test_reply_fallback.py` checks what the send call receives for the three cases.

## Send rate cap (fix 6)

`WA_SEND_MAX_PER_MIN` now accepts 1 to 60 (it was 1 to 30). The default stays 6. The live pilot env file sets `WA_SEND_MAX_PER_MIN=60` and `WA_SEND_MIN_INTERVAL_MS=1000`, which takes effect at the next adapter restart.

## LLM reasoning effort default: low

On `max` effort the utils model hit its token limit 12 times in the live logs (2026-11-13 audit), so `LLM_REASONING_EFFORT` now defaults to `low` in `deploy/configure_maibot.py` and in the env file template that `wa.sh` writes. `none` still drops the parameter. Secrets files made from the old template keep `max` until edited. `test/core/test_configure_defaults.py` pins the default.

## Quotes of unknown messages

When an inbound message quotes a message the adapter never handled, the reply segment used to be dropped and MaiBot never saw what was quoted. The adapter now reads `contextInfo.quotedMessage` (`conversation` or `extendedTextMessage.text`, other types ignored), cuts it at 200 code points with `…`, and puts `[回复了一条作者未核验的消息: <text>] ` before the message text. This is the wording MaiBot's `process_reply_component` uses when it has text but no verified author. The adapter keeps no names for quoted people, so it never names the author. Known targets still get the reply segment only. The quoted text is not logged.

Review of this change (fix9a reports in `logs/reviews/`): four reviewers noted that MaiBot logs message text (HeartFlow at INFO and the banned-word filter), so quoted text reaches MaiBot logs like any other message body. The adapter excludes quoted text from its own logs, while MaiBot logging remains in MaiBot core. A core test covers the frame shape.

## Group send stalls: metadata cache and LID bootstrap (fix 1)

Evidence (2026-11-13, 15:10 to 15:18): 6 group sends hit the 20 s timeout (`send-uncertain reason=send timeout`), and one group lost 4 of 12 sends. Each timeout was followed about 10 s later by Baileys `transaction failed, rolling back error=internal-server-error` (`Utils/auth-utils.js:257`). Baileys 7.0.0-rc14 also warned at every start that disabling all sync prevents it from reading the initial LID mappings. Two causes in the adapter: `shouldSyncHistoryMessage` refused every type, and no `cachedGroupMetadata` was passed, so each group send fetched the group metadata first (`Socket/messages-send.js:501`).

Changes:

- `Adapter` keeps one metadata cache (`cacheGroup`, `cachedGroupMetadata`), for allowlisted groups only, with a 30 minute expiry. The group-name lookup and the membership check at connect fill it, so the metadata is fetched once. `live.ts` passes `cachedGroupMetadata` to `makeWASocket`.
- `groups.update` and `group-participants.update` drop the entry and refetch in the background. A failed refetch leaves the entry empty, and Baileys then fetches by itself. Detaching the socket clears the cache and makes in-flight fetches stale. A miss (empty or expired) is fetched by the adapter, one fetch shared by concurrent sends. `chats.update` with a new disappearing timer also refreshes the entry.
- `shouldSyncHistoryMessage` accepts only `INITIAL_BOOTSTRAP`. Baileys extracts `phoneNumberToLidMappings` from every history type but WhatsApp sends them with the bootstrap (`Utils/history.js:44-49`), and they are stored at `Utils/process-message.js:264-268`. The warning fires only when all of `PROCESSABLE_HISTORY_TYPES` (bootstrap, status v3, push name, recent, full, on demand, non-blocking data) return false (`Socket/socket.js:33-37`), so one accepted type removes it. RECENT stays off so no backlog is downloaded and the connection goes online at once (`Socket/chats.js:1077-1082`). `syncFullHistory` stays false.
- History messages leave Baileys only through `messaging-history.set`, which the adapter does not listen to. `messages.upsert` with `append` is ignored because only `notify` is handled (`Adapter.receive`). Tests cover both.

Offline tests verify caching and history filtering against fake sockets; confirm live timeout reduction by checking that `DISABLING ALL SYNC` disappears from adapter logs and tracking `send-uncertain` over busy periods.

## Fix 7: one outbound queue per chat

A send can hang for up to the 20 s send timeout. With a single shared queue, that stalled every other group and private chat behind it. Each destination chat (`g|<group jid>`, `p|<private canonical key>`, or one shared key for frames that name no chat) now has its own serial queue, keeping in-chat order first in, first out. The 100-frame queue limit applies globally across chats, dropping overflow frames with `drop` / `queue-full` logs. A chat's queue is deleted when it empties.

The rate cap and minimum interval stay shared. A send reserves its slot before awaiting: `start = max(now, nextSlot)`, `nextSlot = start + interval`, adding the start time to the per-minute window. Because slots are reserved synchronously, two chats take distinct slots, and a stalled send in chat A affects only chat A. A slot consumed by a subsequently rejected send (kill switch, stale, WhatsApp down) stays counted toward the cap.

## MaiBot file logs looked empty (fix 5)

Host log files at `/MaiMBot/logs/app_*.log.jsonl` were 0 bytes because MaiBot routes bot runtime logs to per-instance files. MaiBot's host process (`src.host.bootstrap`) imports `src/common/logger.py`, opens one file per start in its working directory `/MaiMBot/logs`, and leaves it empty unless host warnings or errors occur (such as a forced bot stop). The bot runtime (`src.runtime`, started with `MAIBOT_INSTANCE_DIR=/MaiMBot/bots/<id>`) runs in the bot's own directory, so its handler writes `/MaiMBot/bots/<id>/logs/app_*.log.jsonl`. Those files sit in the `maibot-bots` volume and hold full DEBUG output (a 1 MB sample held about 15,500 debug, 1,500 info, 31 warning and 13 error lines). Plugin runner processes write small files there too. The level comes from `[log]` in the bot's `config/bot_config.toml` (`file_log_level = "DEBUG"` by default), merged with retention settings from `/MaiMBot/host/config.toml` (5 MiB per file, 30 files, 30 days; the host uses defaults because its own `bot_config.toml` is absent).

Offline checks with the `maibot-core` image, `--network none` and fresh volumes confirmed the host file stayed at 0 bytes while the bot directory gained a 98 KB log after one minute. `deploy/AGENTS.md` documents the bot log path. Because Docker's own logs (`docker logs`, `wa.sh logs`) had no size limit, `deploy/compose.yml` configures `json-file` rotation (`max-size: 10m`, `max-file: 5`) on both services, enforced by `test/core/test_compose_logging.py`. Rotation applies when a container is recreated (`docker compose up -d`).

## Fix 2: late send results

A send that hits the 20 s timeout is marked `uncertain` so its original attempt is left untouched. The adapter watches the original send promise in memory for up to 10 minutes (`LATE_WATCH_MS`):

- Resolves late with a usable id: the record becomes `sent` with the real WhatsApp key, the quote and own-message caches update normally, `sent-late` is logged, and no retry runs.
- Rejects late: WhatsApp did not post the message. The record becomes `failed`, `send-failed-late` is logged, and one retry is queued.
- Remains pending past the bound or across restarts: the record stays `uncertain` and is dropped on restart. Late handlers act only while the record is `uncertain`, preventing a retry after resolution.

The retry joins the tail of the same chat's queue and uses the same rate cap and minimum interval (`#transmit` is shared). Other chats stay unblocked and FIFO order within the chat stays intact, allowing later replies in the same chat to send before a delayed retry finishes. Both at enqueue and when its turn runs, the retry checks the kill switch, `sendsEnabled`, reachout restriction, `isStale`, and an attached socket. It sends over whichever socket is open then, since errors like `Connection Closed` typically land right as the old socket closes and a reconnected socket can send cleanly. Without an attached socket, it logs `send-retry-skipped` and stops.

Retries happen at most once per frame across restarts: only `failed` records qualify, and the persisted `retried` flag is set when the retry begins. A retry promise is unwatched so a second timeout stays `uncertain`. Immediate rejections before the initial timeout stay `uncertain` without retrying.

The retry cap of one bounds duplicate risk in case a post-relay failure rejects; in the observed failure cases (`transaction failed`, `Connection Closed`), Baileys rejects before relaying.

## Fix: drain queued replies on shutdown

Evidence (2026-11-13, 15:11:32): 6 queued replies were rejected as `whatsapp-down` during a restart because shutdown closed WhatsApp before the outbound queue drained.

On a normal stop (`reason` is `shutdown`, from SIGTERM or SIGINT), `stop()` in `src/live.ts` logs `stopping`, calls `adapter.stopInbound()` to drop WhatsApp event listeners while keeping the socket attached, waits up to 30 s (`DRAIN_MS`) for `adapter.idle()` while WhatsApp and the MaiBot link stay open, logs `shutdown-drain` with `left` and `waited_ms`, and then detaches, closes WhatsApp, waits up to 10 s for saves, and stops the MaiBot client. Fatal exits (`logged-out`, `connection-replaced`, MaiBot fatal) skip the drain because the socket is already unusable.

Stopping inbound readers during drain drops new WhatsApp messages once shutdown begins; unread messages behave as in any restart gap. Frames MaiBot already dispatched continue arriving over the open link and queue normally, while the 10-minute late-send watchers stop immediately. Frames remaining queued past the drain bound log as rejected, and `shutdown-drain` reports their count without ids or text.

In `deploy/compose.yml`, the adapter's `stop_grace_period` is 50 s (30 s drain, 10 s close grace, plus margin). `deploy/wa.sh` omits `-t` on `docker compose stop` so Docker follows Compose. A second SIGTERM or SIGINT is uncaught (`process.once`) and exits immediately.

## Fix: reply latency in the sent log

`sent` and `sent-late` include `latency_ms` (current time minus the frame's `message_info.time` in seconds times 1000) and `queue_ms` (current time minus `onFrame` arrival time). Both are non-negative integers clamped at 0 to handle minor positive clock skew allowed by `FUTURE_SKEW_SEC`. Together they separate MaiBot delay (`latency_ms - queue_ms`) from adapter delay (`queue_ms`). `queue_ms` comes directly from `onFrame` passing its arrival timestamp into `deliver`, and retries preserve the original arrival time. A third field for inbound message timestamp is omitted because inbound time exists only for quoted replies and MaiBot's frame time already reflects it. The percentile command sits in `deploy/AGENTS.md` under "Reading logs".

## Feature: read receipts

The adapter sends read receipts (`sock.readMessages`, blue ticks) after MaiBot's link accepts inbound frames. `receive()` gathers the original keys (`WAMessageKey`, including `participant` for groups) of forwarded messages in an upsert batch and issues one `readMessages` call per upsert once the batch finishes. Dropped messages (stale, `maibot-down`, other chat, private chats disabled, own messages, duplicates, kill switch, failed MaiBot send) receive no receipt, and `receive()` re-checks the kill switch before calling `readMessages`. Errors are caught in a fire-and-forget handler so receipts wait on nothing and never block forwarding; failures log one `receipt-failed` event per outage with redacted `reason` and message `count` (no ids). `WA_READ_RECEIPTS` (`1` or empty by default, `0` off) validates like `WA_PRIVATE_CHATS`. A socket without `readMessages` is a no-op. Batching one call per upsert trades per-message immediacy on the final item for a single WhatsApp request.

## Feature: outbound WhatsApp proxy and native Linux Docker override

Verified against pinned Baileys 7.0.0-rc14, ws 8.22.1 and Node 22.23.4:

- Baileys opens WhatsApp WebSockets via `new WebSocket(url, { agent: config.agent })` (`Socket/Client/websocket.js`). In Node 22, `http.ClientRequest` uses `agent.addRequest` when an `agent` is supplied, invoking `agent.createConnection(options, cb)` even though `ws` sets a fallback `createConnection`.
- Baileys Node media uploads call `https.request({ agent: fetchAgent })` (`Utils/messages-media.js:uploadWithNodeHttp`), while history sync (`INITIAL_BOOTSTRAP`), app-state patches (`md-app-state`) and other downloads call native `fetch(url, { dispatcher: config.options.dispatcher })` (`Utils/messages-media.js:getHttpStream`).
- `src/proxy.ts` implements `ProxyHttpsAgent` (HTTP CONNECT, HTTPS CONNECT and SOCKS5 RFC 1928/1929 with remote domain resolution `ATYP=0x03`) and an undici-compatible `FetchDispatcher` using Node 22 built-ins only, with zero external dependencies. `runLive` (`src/live.ts`) and `listGroups` (`src/groups.ts`) pass `agent`, `fetchAgent` and `options: { dispatcher }` when a proxy is configured and destroy the transport on shutdown.
- `loadProxyConfig` (`src/config.ts`) validates `WA_PROXY` first, falling back to `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`, `all_proxy` (and `HTTP_PROXY` / `http_proxy` for plain HTTP) plus `NO_PROXY` / `no_proxy`. Both `--live` and `--list-groups` validate proxy settings before opening sockets, naming only the invalid variable without echoing values or credentials. `redact()` in `src/adapter.ts` masks URL userinfo and `Authorization` / `Proxy-Authorization` headers alongside WhatsApp JIDs and long digit runs.
- `MaiClient` (`src/maibot.ts`) uses a dedicated direct `http.Agent` and avoids `NODE_USE_ENV_PROXY`, keeping loopback traffic to `MAIBOT_URL` direct when proxy environment variables are present.
- `deploy/compose.yml` stays free of `extra_hosts: host-gateway` to preserve Docker Desktop IPv4 resolution. `deploy/compose.linux.yml` adds `host.docker.internal:host-gateway` to `maibot` (shared with `adapter` via `network_mode: service:maibot`, since Docker rejects runtime `extra_hosts` on a container sharing another container's network namespace) and to both `build.extra_hosts`. `deploy/wa.sh` applies `compose.linux.yml` automatically on native Linux Docker Engine (or via `WA_LINUX_HOST_GATEWAY=1|0`, refusing `1` on Docker Desktop) and forwards shell proxy variable names via `--build-arg VAR` during `wa.sh build`.

Review of this change (three GPT-6.2 Astra medium Codex passes plus an independent read-only Gemini 4 Neon subagent review, reports in `logs/reviews/`): fixed origin/path authority separation in `createFetchDispatcher` (`//` paths stay bound to the parsed origin), TLS `host` preservation for IP-literal targets and proxy SNI for HTTPS forward proxies, dedicated direct `http.Agent` in `MaiClient`, persistent error guard across tunnel handshakes and handoff, pre-aborted/mid-flight signal and backpressure cleanup, in-flight socket/request tracking on `destroy()`, single-chunk CONNECT header size cap, IP-aware `NO_PROXY` matching, SOCKS5/Basic credential validation edge cases, broadened `redact()` for raw/Digest/JSON auth headers, startup/reconnect cleanup in `live.ts` and `groups.ts`, and `wa.sh` hardening (Desktop guard, `umask 077` on `init`, trace-safe `${!v:+x}` check, `groups` exit code and LIVE marking, last-group removal under `pipefail`).

## Feature: manual owner messages (`fromMe`) and image/sticker support

Verified against pinned MaiBot `03347c9` and Baileys `7.0.0-rc14`:

- **Manual `fromMe` handling:** Baileys unwraps `deviceSentMessage` on linked-device sends (`Utils/decode-wa-message.js:269`) and emits live sends from other devices as `messages.upsert` with `type: 'notify'`, while the adapter's own `sendMessage` emits `'append'` (`Socket/messages-send.js:1137`). In live mode the adapter pre-allocates outgoing stanza IDs via `generateMessageIDV2` and stores them on the `reserved` outbound record before calling `sendMessage`, so any `notify` echo arriving mid-flight or after a timeout is ignored via `store.isOwnActual`. Valid manual owner messages in allowlisted groups and non-self DMs suppress stale queued/in-flight replies immediately on upsert admission (per-chat `manualGen` counter and `lastManualAt` timestamp, logged as `human-takeover`), skip read receipts and `noteDm`, refuse ambiguous `fromMe` LID DMs until `selfLid` is known, and forward with `additional_config.wa_manual_self = true` (plus `platform_io_target_user_id` for private chats).
- **MaiBot patches (`deploy/maibot_patches.py`):** Routes explicitly marked `whatsapp` + `wa_manual_self` frames from the routed bot account to the real group or private peer session without clobbering peer nicknames in `chat_manager`, persists them to SQLite, resolves any pending `wait` tool call, flushes buffered `message_cache` entries chronologically before appending the manual message via `append_sent_message_to_chat_history(..., source_kind="guided_reply")`, clears Focus pending entries/waits for that chat, interrupts in-flight planners, and checks `_turn_manual_self_seq` across `reasoning_engine.py` and `reply.py` so stale replies abort before sending.
- **Images and stickers:** Inbound `imageMessage` (with optional caption, quotes, mentions) and non-Lottie `stickerMessage` download decrypted bytes via `downloadMediaMessage(..., 'stream', ...)` through `readBoundedMedia` with a 15 s timeout, an 8 MiB streaming byte cap, magic-byte validation (JPEG, PNG, GIF, WebP), and proxy dispatcher forwarding. View-once and disappearing images (including quoted fallback captions) are rejected. Outbound `image` and `emoji` segments decode and validate strict base64 magic bytes up to 8 MiB (`MAX_MEDIA_FRAME_BYTES = 16 MiB`, `MaiClient` `maxPayload = 16 MiB`, aggregate outbound queue byte cap 32 MiB); standalone WebP `emoji` segments send as WhatsApp stickers, and other formats or captioned/mentioned media send as WhatsApp images. A GIF is converted with sharp to a PNG of its first frame (input capped at 4096 x 4096 pixels, output at 8 MiB), because WhatsApp clients do not display GIF image messages.

Review of this change (three read-only GPT-6.2 Astra medium Codex passes: `astra-fromme-media-src.md`, `astra-fromme-media-protocol.md`, `astra-fromme-media-tests.md`): fixed Note-to-Self LID tracking (`selfLids` independent of canonical-id conflicts + refusing ambiguous `fromMe` LID DMs before `selfLid` is known), guarded late-opened stream destruction without unhandled `'error'` events, added a 32 MiB aggregate outbound queue byte cap, added synchronous upsert-admission takeover scanning, pre-allocated outgoing stanza IDs before sending, hardened group `fromMe` LID mismatch checks, switched takeover suppression to per-chat generations + strict `<`, released media buffers on `#watchLate` expiry, blocked view-once/expiring quoted captions, replaced raw media error text with safe categories/status codes, forwarded fallback manual text frames when owner media download fails, narrowed MaiBot's `wa_manual_self` predicate to WhatsApp + routed account, closed the planner-to-replyer takeover window in `reasoning_engine.py` + `reply.py`, resolved standalone pending `wait` calls cleanly, cleared Focus pending/wait state for the chat, hardened patch idempotency checks, and expanded adapter and core-gate regression tests.
