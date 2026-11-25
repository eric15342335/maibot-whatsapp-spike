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
| Heartbeat test, readline timeout in the core bridge, `waitFor` timeout, apt package pins, LID-only lookup through Baileys' mapping store | Low value. Skipped at the user's request. The LID gap is listed under Limitations in the README |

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

Review of this change (fix9a reports in `logs/reviews/`): four reviewers noted that MaiBot itself logs message text (HeartFlow at INFO, and the banned-word filter), so the quote reaches MaiBot's logs like every other message body. This is not changed: the adapter never logs it, and MaiBot's logging is outside the adapter. A core test now covers the frame shape.

## Group send stalls: metadata cache and LID bootstrap (fix 1)

Evidence (2026-11-13, 15:10 to 15:18): 6 group sends hit the 20 s timeout (`send-uncertain reason=send timeout`), and one group lost 4 of 12 sends. Each timeout was followed about 10 s later by Baileys `transaction failed, rolling back error=internal-server-error` (`Utils/auth-utils.js:257`). Baileys 7.0.0-rc14 also warned at every start that disabling all sync prevents it from reading the initial LID mappings. Two causes in the adapter: `shouldSyncHistoryMessage` refused every type, and no `cachedGroupMetadata` was passed, so each group send fetched the group metadata first (`Socket/messages-send.js:501`).

Changes:

- `Adapter` keeps one metadata cache (`cacheGroup`, `cachedGroupMetadata`), for allowlisted groups only, with a 30 minute expiry. The group-name lookup and the membership check at connect fill it, so the metadata is fetched once. `live.ts` passes `cachedGroupMetadata` to `makeWASocket`.
- `groups.update` and `group-participants.update` drop the entry and refetch in the background. A failed refetch leaves the entry empty, and Baileys then fetches by itself. Detaching the socket clears the cache and makes in-flight fetches stale. A miss (empty or expired) is fetched by the adapter, one fetch shared by concurrent sends. `chats.update` with a new disappearing timer also refreshes the entry.
- `shouldSyncHistoryMessage` accepts only `INITIAL_BOOTSTRAP`. Baileys extracts `phoneNumberToLidMappings` from every history type but WhatsApp sends them with the bootstrap (`Utils/history.js:44-49`), and they are stored at `Utils/process-message.js:264-268`. The warning fires only when all of `PROCESSABLE_HISTORY_TYPES` (bootstrap, status v3, push name, recent, full, on demand, non-blocking data) return false (`Socket/socket.js:33-37`), so one accepted type removes it. RECENT stays off so no backlog is downloaded and the connection goes online at once (`Socket/chats.js:1077-1082`). `syncFullHistory` stays false.
- History messages leave Baileys only through `messaging-history.set`, which the adapter does not listen to. `messages.upsert` with `append` is ignored because only `notify` is handled (`Adapter.receive`). Tests cover both.

Whether the timeouts stop is not proven offline. After the next deploy, check that the `DISABLING ALL SYNC` line is gone and watch `send-uncertain` over a busy period.

## Fix 7: one outbound queue per chat

A send can hang for up to the 20 s send timeout. With one outbound queue, that stalled every other group and private chat behind it. Each destination chat (`g|<group jid>`, `p|<private canonical key>`, or one shared key for frames that name no chat) now has its own serial queue, so order inside a chat is still first in, first out. The cap of 100 queued frames is global across chats, and a frame over it is dropped with the same `drop` / `queue-full` log as before. A chat's queue is deleted when it empties.

The rate cap and the minimum interval stay shared. A send reserves its slot in one step before any await: `start = max(now, nextSlot)`, `nextSlot = start + interval`, and the start time goes into the per-minute list. Two chats cannot take the same slot. A chat waits only on its own reserved start time, so a stalled send in chat A holds no lock that chat B needs. A reserved slot that is then rejected (kill switch, stale, WhatsApp down) is not given back, so the cap errs on the safe side.

## MaiBot file logs looked empty (fix 5)

Every `/MaiMBot/logs/app_*.log.jsonl` was 0 bytes, but the logging was never broken. MaiBot's host process (`src.host.bootstrap`) imports `src/common/logger.py`, opens one file per start in its working directory `/MaiMBot/logs`, and during a normal run logs nothing through it (it can still write host warnings or errors, such as a forced bot stop). The bot runtime (`src.runtime`, started with `MAIBOT_INSTANCE_DIR=/MaiMBot/bots/<id>`) runs in the bot's own directory, so its handler writes `/MaiMBot/bots/<id>/logs/app_*.log.jsonl`. Those files are in the `maibot-bots` volume and held real DEBUG output (one of 1 MB had about 15,500 debug, 1,500 info, 31 warning and 13 error lines). Plugin runner processes write small files there too. The level is read from the `[log]` section of the bot's `config/bot_config.toml` (`file_log_level = "DEBUG"`, which is also the code default), merged with the retention settings of `/MaiMBot/host/config.toml`; rotation is 5 MiB per file, 30 files, 30 days. The host's own `config/bot_config.toml` does not exist, so the host uses the defaults.

No code change was needed. Offline check with the `maibot-core` image, `--network none` and fresh volumes: the host file stayed at 0 bytes while the bot directory had a 98 KB log after one minute. `deploy/AGENTS.md` now says where to read the logs. Docker's own logs (`docker logs`, `wa.sh logs`) had no size limit, so `deploy/compose.yml` now sets `json-file` with `max-size: 10m` and `max-file: 5` on both services, pinned by `test/core/test_compose_logging.py`. The option applies to a service when its container is recreated (`docker compose up -d`), not to a plain restart.

## Fix 2: late send results

A send that hits the 20 s timeout is marked `uncertain` and its id is never sent again. The adapter now keeps watching the original send promise for up to 10 minutes (`LATE_WATCH_MS`), in memory only:

- It resolves late with a usable id: the record becomes `sent` with the real WhatsApp key, the quote cache and own-message cache are filled exactly as in a normal send, and `sent-late` is logged. No retry ever follows.
- It rejects late: WhatsApp did not post it. The record becomes `failed` (new state), `send-failed-late` is logged, and the frame is retried once.
- It never settles within the bound, or the process restarts: the record stays `uncertain`. After a restart nothing watches the old promise, so no old record is retried. A late result only acts while the record is still `uncertain`, so a resolve can never be followed by a retry.

The retry joins the tail of the same chat's queue and goes through the same rate cap and minimum interval (`#transmit` is shared). So it cannot delay other chats and it keeps that chat's order first in, first out, but it can land after newer replies from the same chat; that is the price of not blocking the queue while waiting for a failure that may never come. Before it runs, and again when its turn comes, it checks the same gates as a first send (kill switch, sends enabled, account restriction), that the frame is not stale (`isStale`), and that a socket is attached. It uses whatever socket is attached then, not necessarily the one that failed: a rejection such as `Connection Closed` usually arrives right after the old socket closed, and the message was not posted, so a reconnected socket is the right place. If no socket is attached (closed, stopped or detached), no retry happens and `send-retry-skipped` is logged.

At most one retry per frame, including across restarts: the retry is made only from `failed` and the record's persisted `retried` flag is set when the retry starts. The retry itself is never watched, so if it times out the record stays `uncertain` and a late result from it is ignored (a possible duplicate-free miss, accepted). Immediate send failures (before the timeout) stay `uncertain` and are not retried, as before.

Cost: if a late rejection does not mean "not posted" (a failure after the relay reached WhatsApp), the retry could post a duplicate. Baileys rejects before relaying in the failure cases seen so far (`transaction failed`, `Connection Closed`), which is why the retry is limited to one.

## Fix: drain queued replies on shutdown

Evidence (2026-11-13, 15:11:32): 6 queued replies were rejected as `whatsapp-down` during a restart, because shutdown closed WhatsApp while replies were still queued.

On a normal stop (`reason` is `shutdown`, from SIGTERM or SIGINT), `stop()` in `src/live.ts` now does this in order: log `stopping`; call `adapter.stopInbound()`, which removes the WhatsApp event listeners but keeps the socket attached; wait up to 30 s (`DRAIN_MS`) for `adapter.idle()` while WhatsApp and the MaiBot link stay open; log `shutdown-drain` with `left` (replies still queued or in flight) and `waited_ms`; then detach, close WhatsApp, wait up to 10 s for saves, stop the MaiBot client as before. Fatal stops (logged out, replaced, MaiBot fatal) skip the drain because the socket is already unusable.

Choice on inbound: new WhatsApp messages are not read during the drain. They would only make MaiBot produce replies that arrive after the close, and unread messages are simply not seen, as in any restart gap. Frames MaiBot had already sent keep arriving through the open MaiBot link and are queued and sent. The late-send watchers (10 minutes) are not waited for; they are dropped as before. Replies still queued after the bound are rejected as before, and the one `shutdown-drain` line gives their count (no ids, no text).

Docker: the adapter's `stop_grace_period` is 50 s in `deploy/compose.yml` (30 s drain, 10 s close grace, margin). `deploy/wa.sh` passes no `-t` to `docker compose stop`, so it follows the compose value. A second signal is not caught (the handlers use `process.once`), so it kills the process at once and ends the wait, as before.

## Fix: reply latency in the sent log

`sent` and `sent-late` carry `latency_ms` (now minus the frame's `message_info.time`, which is in seconds, so times 1000) and `queue_ms` (now minus the time `onFrame` received the frame). Both are integers clamped at 0, so a frame time slightly in the future (allowed by `FUTURE_SKEW_SEC`) logs 0. Together they split MaiBot delay (`latency_ms - queue_ms`) from the adapter's own (chat queue, pacing, WhatsApp). `queue_ms` is the cheap one: `onFrame` passes its arrival time to `deliver`, which stores it on the plan. A retry keeps the original arrival, so its values include the failed attempt. A third field for the inbound message's time was left out: it is known only for quoted replies, and the frame time already starts at MaiBot's side of that inbound message. The percentile one-liner is in `deploy/AGENTS.md`, "Reading logs".

## Feature: read receipts

The adapter marks messages read (`sock.readMessages`, blue ticks) once MaiBot's link has accepted their frame. `receive()` collects the original keys (as Baileys delivered them, with `participant` for groups) of the messages `#receiveOne` forwarded, then sends one `readMessages` call per upsert after the whole batch is handled. Dropped messages (stale, maibot-down, other chat, private chats off, own messages, duplicates, kill switch, a failed send to MaiBot) never get a receipt, and the kill switch is checked again right before the call. The call is fire and forget with a catch, so it never delays the inbound queue and a failure never affects forwarding. A failure logs one `receipt-failed` line with a redacted `reason` and the message `count`, no ids. `WA_READ_RECEIPTS` (empty or `1` on, `0` off) is validated like `WA_PRIVATE_CHATS`. A socket without `readMessages` simply sends none. The receipt is sent after the batch rather than per message so a burst costs one WhatsApp call, at the price of the last message's tick waiting for the earlier ones in the same upsert.

## Feature: outbound WhatsApp proxy and native Linux Docker override

Verified against pinned Baileys 7.0.0-rc14, ws 8.22.1 and Node 22.23.4:

- Baileys opens WhatsApp WebSockets via `new WebSocket(url, { agent: config.agent })` (`Socket/Client/websocket.js`). In Node 22, `http.ClientRequest` uses `agent.addRequest` when an `agent` is supplied, invoking `agent.createConnection(options, cb)` even though `ws` sets a fallback `createConnection`.
- Baileys Node media uploads call `https.request({ agent: fetchAgent })` (`Utils/messages-media.js:uploadWithNodeHttp`), while history sync (`INITIAL_BOOTSTRAP`), app-state patches (`md-app-state`) and other downloads call native `fetch(url, { dispatcher: config.options.dispatcher })` (`Utils/messages-media.js:getHttpStream`).
- `src/proxy.ts` implements `ProxyHttpsAgent` (HTTP CONNECT, HTTPS CONNECT and SOCKS5 RFC 1928/1929 with remote domain resolution `ATYP=0x03`) and an undici-compatible `FetchDispatcher` using Node 22 built-ins only, with zero new npm dependencies. `runLive` (`src/live.ts`) and `listGroups` (`src/groups.ts`) pass `agent`, `fetchAgent` and `options: { dispatcher }` when a proxy is configured and destroy the transport on shutdown.
- `loadProxyConfig` (`src/config.ts`) validates `WA_PROXY` first, falling back to `HTTPS_PROXY`/`https_proxy`/`ALL_PROXY`/`all_proxy` (and `HTTP_PROXY`/`http_proxy` for plain HTTP) plus `NO_PROXY`/`no_proxy`. Both `--live` and `--list-groups` validate proxy settings before opening sockets, naming only the bad variable and never echoing values or credentials. `redact()` in `src/adapter.ts` masks URL userinfo and `Authorization` / `Proxy-Authorization` headers in addition to WhatsApp JIDs and long digit runs.
- `MaiClient` (`src/maibot.ts`) receives no proxy agent and never enables `NODE_USE_ENV_PROXY`, so loopback traffic to `MAIBOT_URL` stays strictly direct even when proxy environment variables are present.
- `deploy/compose.yml` stays free of `extra_hosts: host-gateway` to preserve Docker Desktop IPv4 resolution. `deploy/compose.linux.yml` adds `host.docker.internal:host-gateway` to `maibot` (shared with `adapter` via `network_mode: service:maibot`, since Docker rejects runtime `extra_hosts` on a container sharing another container's network namespace) and to both `build.extra_hosts`. `deploy/wa.sh` applies `compose.linux.yml` automatically on native Linux Docker Engine (or via `WA_LINUX_HOST_GATEWAY=1|0`, refusing `1` on Docker Desktop) and forwards shell proxy variable names via `--build-arg VAR` during `wa.sh build`.

Review of this change (three GPT-6.2 Astra medium Codex passes plus an independent read-only Gemini 4 Neon subagent review, reports in `logs/reviews/`): fixed origin/path authority separation in `createFetchDispatcher` (`//` paths stay bound to the parsed origin), TLS `host` preservation for IP-literal targets and proxy SNI for HTTPS forward proxies, dedicated direct `http.Agent` in `MaiClient`, persistent error guard across tunnel handshakes and handoff, pre-aborted/mid-flight signal and backpressure cleanup, in-flight socket/request tracking on `destroy()`, single-chunk CONNECT header size cap, IP-aware `NO_PROXY` matching, SOCKS5/Basic credential validation edge cases, broadened `redact()` for raw/Digest/JSON auth headers, startup/reconnect cleanup in `live.ts` and `groups.ts`, and `wa.sh` hardening (Desktop guard, `umask 077` on `init`, trace-safe `${!v:+x}` check, `groups` exit code and LIVE marking, last-group removal under `pipefail`).
## Feature: manual owner messages (`fromMe`) and image/sticker support

Verified against pinned MaiBot `03347c9` and Baileys `7.0.0-rc14`:

- **Manual `fromMe` handling:** Baileys unwraps `deviceSentMessage` on linked-device sends (`Utils/decode-wa-message.js:269`) and emits live sends from other devices as `messages.upsert` with `type: 'notify'`, while the adapter's own `sendMessage` emits `'append'` (`Socket/messages-send.js:1137`). In live mode the adapter pre-allocates outgoing stanza IDs via `generateMessageIDV2` and stores them on the `reserved` outbound record before calling `sendMessage`, so any `notify` echo arriving mid-flight or after a timeout is ignored via `store.isOwnActual`. Valid manual owner messages in allowlisted groups and non-self DMs suppress stale queued/in-flight replies immediately on upsert admission (per-chat `manualGen` counter and `lastManualAt` timestamp, logged as `human-takeover`), skip read receipts and `noteDm`, refuse ambiguous `fromMe` LID DMs until `selfLid` is known, and forward with `additional_config.wa_manual_self = true` (plus `platform_io_target_user_id` for private chats).
- **MaiBot patches (`deploy/maibot_patches.py`):** Routes explicitly marked `whatsapp` + `wa_manual_self` frames from the routed bot account to the real group or private peer session without clobbering peer nicknames in `chat_manager`, persists them to SQLite, resolves any pending `wait` tool call, flushes buffered `message_cache` entries chronologically before appending the manual message via `append_sent_message_to_chat_history(..., source_kind="guided_reply")`, clears Focus pending entries/waits for that chat, interrupts in-flight planners, and checks `_turn_manual_self_seq` across `reasoning_engine.py` and `reply.py` so stale replies abort before sending.
- **Images and stickers:** Inbound `imageMessage` (with optional caption, quotes, mentions) and non-Lottie `stickerMessage` download decrypted bytes via `downloadMediaMessage(..., 'stream', ...)` through `readBoundedMedia` with a 15 s timeout, an 8 MiB streaming byte cap, magic-byte validation (JPEG, PNG, GIF, WebP), and proxy dispatcher forwarding. View-once and disappearing images (including quoted fallback captions) are rejected. Outbound `image` and `emoji` segments decode and validate strict base64 magic bytes up to 8 MiB (`MAX_MEDIA_FRAME_BYTES = 16 MiB`, `MaiClient` `maxPayload = 16 MiB`, aggregate outbound queue byte cap 32 MiB); standalone WebP `emoji` segments send as WhatsApp stickers, and other formats or captioned/mentioned media send as WhatsApp images.

Review of this change (three read-only GPT-6.2 Astra medium Codex passes: `astra-fromme-media-src.md`, `astra-fromme-media-protocol.md`, `astra-fromme-media-tests.md`): fixed Note-to-Self LID tracking (`selfLids` independent of canonical-id conflicts + refusing ambiguous `fromMe` LID DMs before `selfLid` is known), guarded late-opened stream destruction without unhandled `'error'` events, added a 32 MiB aggregate outbound queue byte cap, added synchronous upsert-admission takeover scanning, pre-allocated outgoing stanza IDs before sending, hardened group `fromMe` LID mismatch checks, switched takeover suppression to per-chat generations + strict `<`, released media buffers on `#watchLate` expiry, blocked view-once/expiring quoted captions, replaced raw media error text with safe categories/status codes, forwarded fallback manual text frames when owner media download fails, narrowed MaiBot's `wa_manual_self` predicate to WhatsApp + routed account, closed the planner-to-replyer takeover window in `reasoning_engine.py` + `reply.py`, resolved standalone pending `wait` calls cleanly, cleared Focus pending/wait state for the chat, hardened patch idempotency checks, and expanded adapter and core-gate regression tests.
