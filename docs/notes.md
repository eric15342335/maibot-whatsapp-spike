# Design notes

This document lists the facts that the adapter depends on, read from the pinned MaiBot commit (`MAIBOT_COMMIT` in `deploy/wa.sh`) and the Baileys version in `package.json`, and explains how the adapter handles them.

## MaiBot contracts

The table covers legacy mode (the maim gateway). In plugin mode the adapter talks to the bridge plugin instead; that contract, including how send results reach MaiBot, is in [bridge-protocol.md](bridge-protocol.md). The inbound and outbound frame shapes are the same in both modes.

| Topic | What MaiBot does | What the adapter does |
| --- | --- | --- |
| Gateway | Uses route `/maim/<32-hex bot id>/ws`. The host forwards requests to the worker over a Unix socket and passes only the `authorization`, `platform`, `x-apikey`, `x-platform`, and `x-uuid` headers | Sends the raw token in `authorization` and `whatsapp` in `platform` |
| Bad token | maim_message accepts the socket, then closes it with code 1008 | Treats code 1008 as fatal |
| Routing | `RouteKeyFactory.from_message_dict` uses a top-level `account_id` when present. Otherwise it falls back to `additional_config.platform_io_account_id` and logs a warning | Sends a top-level `account_id`. Group and user IDs are strings |
| Participation | `ChatBot.message_process` passes every group message to the planner and does not check for mentions | Forwards every allowlisted group message, whether mentioned or not |
| Send route | `PlatformIOManager` builds a send driver for each `platform:account` entry in `bot.platforms` | Works only if the operator adds `whatsapp:<bot jid>` to `bot.platforms` |
| Send result | `send_message` returns true once the frame is written to the socket | Treats that result as written, not delivered |
| Message ID echo | `echo_message_process` replaces the stored message ID with `content.actual_id` in the database only. The planner's live history keeps MaiBot's ID | Sends no echo. Inbound quotes of the bot's own messages carry MaiBot's ID, found through the outbound reservation |
| Private chats | Inbound frames have no `group_info`. Outbound frames have no `group_info` and put the target in `receiver_info.user_info.user_id`, taken from `additional_config.platform_io_target_user_id` (`to_maim_message`) | Keys a direct message (DM) by the sender's canonical ID and sends to the JID that the person last wrote from. The core gate covers the real send path |
| Group replies | `receiver_info.group_info` names the group, and `time` is when the message was created | Rejects a reply if `receiver_info` names a different group, or if `time` is missing, in the future, or stale |

Each adapter process supports one bot account. MaiBot's outbound frames can omit the account ID, so the adapter cannot distinguish between two accounts.

## Baileys behaviour

- `participantAlt` exists only at runtime and is lost when a message goes through protobuf. The store keeps verified LID and phone number pairs instead.
- `connection.update` can include `reachoutTimeLock { isActive, timeEnforcementEnds }`. The adapter pauses sends until the lock ends.
- `getMessage` (used when a recipient asks for a resend) must look up messages by chat and message ID together. Looking up by ID alone could return one group's message to another chat. It returns only messages the adapter sent, which Baileys 7.0.2 requires: it answers a retry receipt only with a message this device sent.

## Delivery

Both directions deliver each message at most once.

- Inbound: the adapter saves the deduplication key before sending the frame to MaiBot. If the process crashes or MaiBot is down between those two steps, that message is lost.
- Plugin mode adds acknowledgements: the read receipt waits for the plugin's `inbound_result`, and every send reports `sent`, `refused` or `unknown` to MaiBot (see [bridge-protocol.md](bridge-protocol.md)). Delivery stays at most once.
- Outbound: the adapter saves a reservation before sending. A send that fails before the send timeout, or that WhatsApp confirms without a usable message ID, is marked `uncertain` and is not retried. A send that times out and then fails late gets one retry (see "Late send results and the one retry").
- `sent` means that Baileys relayed the message, that is, finished writing it to its socket. At that point WhatsApp shows it as pending; the adapter waits for no delivery confirmation.
- The adapter does not send a message ID echo to MaiBot. An echo would update only MaiBot's database, while the planner's live history keeps the original ID that the planner needs when someone quotes the bot. When someone quotes the bot, the adapter passes MaiBot's own ID for that message, found through the outbound reservation.
- Old reservations are deleted after 7 days. By then the frame's `time` is stale, so a resend of the same frame is rejected.

## Outbound queue and pacing

- Each destination chat has its own serial queue: `g|<group jid>`, `p|<private canonical key>`, or one shared key for frames that name no chat. Messages inside a chat are sent first in, first out. A send that stalls until the send timeout blocks only its own chat. A chat's queue is deleted when it becomes empty.
- Queue limits apply across all chats: 100 frames and 32 MiB. A frame over the limit is dropped and logged as `drop` with `queue-full`.
- All chats share the rate cap (`WA_SEND_MAX_PER_MIN`, 1 to 60, default 6) and the minimum interval (`WA_SEND_MIN_INTERVAL_MS`). A send reserves its slot before waiting: `start = max(now, nextSlot)`, then `nextSlot = start + interval`, and the start time enters the per-minute window. Because each send reserves its slot in advance, two chats never take the same slot. A slot reserved by a send that is rejected later (because of the kill switch, a stale frame, or WhatsApp being down) still counts toward the cap. A frame rejected with `rate-cap` is dropped, and it is not queued or retried.

## Late send results and the one retry

A send that reaches the send timeout (`WA_SEND_TIMEOUT_MS`, default 20 seconds) is marked `uncertain`. The adapter keeps watching the original send in memory for up to 10 minutes (`LATE_WATCH_MS`):

- If the send resolves late with a usable ID, the record becomes `sent` with the real WhatsApp key, the quote caches update, `sent-late` is logged, and nothing is retried.
- If the send fails late, WhatsApp did not post the message. The record becomes `failed`, `send-failed-late` is logged, and one retry is queued.
- If the send is still pending after 10 minutes, or if the process restarts, the record stays `uncertain` and is never retried.

The retry joins the end of the same chat's queue and follows the same rate cap and interval, so it can be sent after newer replies in that chat. When the retry is queued, and again when its turn comes, the adapter checks the kill switch, whether sends are enabled, any reachout restriction, staleness, and whether a socket is attached. If any check fails, the adapter logs `send-retry-skipped` and stops. The retry sends on whichever socket is attached at that time. Only `failed` records qualify, and the saved `retried` flag is set when the retry starts, so a frame is retried at most once, even across restarts. A timeout on the retry itself is not watched. In the failures seen so far (`transaction failed`, `Connection Closed`), Baileys fails before relaying the message, so the retry does not post a duplicate. The one-retry limit reduces the risk if a failure ever happens after the relay.

## Shutdown drain

On a normal stop (SIGTERM or SIGINT, where `reason` is `shutdown`), `stop()` in `src/live.ts` runs these steps:

1. Logs `stopping` and calls `adapter.stopInbound()`, which removes the WhatsApp event listeners while keeping the socket open.
2. Waits up to 30 seconds (`DRAIN_MS`) for `adapter.idle()` while WhatsApp and the MaiBot link stay open, then logs `shutdown-drain` with `left` and `waited_ms`.
3. Detaches the socket, closes WhatsApp, waits up to 10 seconds for saves, and stops the MaiBot client.

New WhatsApp messages are dropped once shutdown starts. Frames that MaiBot already sent continue arriving and are queued as usual. Late-send watchers stop immediately. Frames still queued after the drain are logged as rejected. Fatal exits (`logged-out`, `connection-replaced`, and MaiBot fatal errors) skip the drain because the socket is already unusable. A second SIGTERM or SIGINT exits immediately.

In `deploy/compose.yml`, the adapter's `stop_grace_period` is 50 seconds: 30 seconds for the drain, 10 seconds for closing, and a margin. `deploy/wa.sh` does not pass `-t` to `docker compose stop`, so Docker uses that value.

## Group metadata cache and history sync

Without a cache, Baileys fetches a group's metadata before every group send. `relayMessage` checks `cachedGroupMetadata` first when the socket provides it.

- `Adapter` keeps one metadata cache (`cacheGroup`, `cachedGroupMetadata`) for allowed groups only, up to 500 groups, with a 30-minute expiry. The group-name lookup and the membership check at connection time populate the cache, so each group is fetched once. `live.ts` passes `cachedGroupMetadata` to `makeWASocket`.
- `groups.update` and `group-participants.update` delete the entry and fetch it again in the background. `chats.update` with a new disappearing-message timer does the same. A failed fetch leaves the entry empty, and Baileys then fetches the metadata on its own. On a cache miss, concurrent sends share one fetch. Detaching the socket clears the cache and marks in-flight fetches as stale.
- `shouldSyncHistoryMessage` accepts only `INITIAL_BOOTSTRAP`. WhatsApp sends the initial LID to phone-number mappings in that sync. Baileys reads them in `processHistoryMessage` and stores them in `processMessage`. When every history type is refused, `makeSocket` logs `DISABLING ALL SYNC BY shouldSyncHistoryMsg` at startup, so accepting this one type also removes that warning. RECENT stays off, so no backlog is downloaded and the connection goes online immediately. `syncFullHistory` stays false.
- History messages leave Baileys only through `messaging-history.set`, which the adapter does not listen to. `messages.upsert` events with type `append` are ignored because `Adapter.receive` handles only `notify`; each such upsert logs one `drop reason=not-notify` line with a `count`, unless the count is zero. Messages WhatsApp delivers while the adapter is offline, including other people's messages and the owner's own replies, also arrive as `append` and are counted. The echoes of the adapter's own sends are not counted: a `fromMe` message is left out only when `store.isOwnActual` finds its id, so an upsert holding only such echoes logs nothing.

## Quotes of unknown messages

When a message quotes another message that the adapter never handled, the adapter reads `contextInfo.quotedMessage` after removing the same wrappers as for inbound messages: `conversation`, `extendedTextMessage.text`, or the caption of an image, video, round video or document. Other types add nothing. It shortens the text to 200 code points, ending with `…`, and adds `[回复了一条作者未核验的消息: <text>] ` before the message text. MaiBot's `process_reply_component` uses the same wording when it has the quoted text but no verified author. The adapter stores no names for quoted people, so it never names the author. A quote of a known message gets only the reply segment. The adapter keeps quoted text out of its own logs, while MaiBot logs message text including this prefix.

## Manual owner messages

Baileys unwraps `deviceSentMessage` for messages that the owner sends from another device and emits them as `messages.upsert` with type `notify` when they arrive live. A message delivered while the adapter was offline arrives as `append` and is not forwarded. The adapter's own `sendMessage` calls emit `append` instead. In live mode, the adapter generates each outgoing message ID with `generateMessageIDV2` and saves it on the reservation before sending, so a `notify` echo of its own send is ignored through `store.isOwnActual`.

A manual message in an allowed group or private chat (excluding Note to Self):

- stops queued and in-flight bot replies for that chat as soon as the upsert arrives (tracked by the per-chat `manualGen` counter and `lastManualAt` time, and logged as `human-takeover`);
- gets no read receipt and does not change the private reply route (`noteDm`);
- is forwarded with `additional_config.wa_manual_self = true`, plus `platform_io_target_user_id` in a private chat.

A `fromMe` private message from a LID is refused until the bot's own LID is known. Patch 2 in `deploy/maibot_patches.py` describes the MaiBot side.

## Inbound message types

The rule: forward every message whose content MaiBot's parser accepts (`_parse_maim_message_segment_to_component` in `src/common/utils/utils_message.py`: text, image, emoji, voice, file, at, reply, dict), whatever else is true of it. Whether this deployment turns on voice transcription or file handling does not matter.

- `readInbound` first removes the `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage` and `lottieStickerMessage` wrappers. `contextInfo.expiration` and `viewOnce` are ignored, so disappearing and view-once messages travel like ordinary ones, and so do their captions when quoted. `editedMessage` and group status wrappers are not removed, so those stay unsupported.
- Text is forwarded at any length. The 4000-character `maxTextLength` limits only replies.
- Mapping: `imageMessage` becomes `image`, a non-Lottie `stickerMessage` becomes `emoji`, and `audioMessage` (voice notes and audio files) becomes `voice` with base64 data. `videoMessage`, `ptvMessage` (round video notes), `documentMessage` and images in a type MaiBot cannot read as an image become `file`, with `name` (the document's file name with control characters, bidirectional overrides and slashes removed, at most 255 characters, otherwise `video`, `image`, `sticker` or `document`), `size` (a decimal string, so MaiBot keeps a size of 0), `mime_type` and `base64`. MaiBot has no video segment. A caption follows as a text segment, and quotes and mentions work as for text.
- A Lottie sticker (`isLottie`, type `application/was`, or any sticker inside `lottieStickerMessage`) is an animation MaiBot cannot read. Its `pngThumbnail`, which the message carries inline, becomes an `emoji` segment, and nothing is downloaded. The thumbnail must start with the PNG signature followed by an `IHDR` chunk whose width and height are each 1 to 4096 pixels, and be at most 8 MiB. Without one, the sticker is dropped with `drop reason=unsupported type=lottieStickerMessage`. When the owner sends such a sticker, it still counts as a manual takeover (in the upsert pre-scan and in the inbound handler), so the bot's pending replies in that chat are suppressed, although MaiBot gets nothing. Before this rule, MaiBot got the animation as a `file` and answered it as a file.
- Downloads go through `readBoundedMedia` as a stream. Images and stickers have an 8 MiB limit, a 15-second timeout and a magic-byte check (JPEG, PNG, GIF or WebP). Voice has a 16 MiB limit (`MAX_VOICE_BYTES`), and every `file` segment (video, document and the rest) a 2 MiB limit (`MAX_FILE_BYTES`), both with a 60-second timeout. Frames stay far below MaiBot's 100 MiB websocket limit (`ws_max_size` in MaiBot's `src/common/http_service/server.py`), so MaiBot needs no patch. The file limit is low because MaiBot keeps a file's base64 in memory (the Maisaka runtime retains up to 200 messages per chat, `MAX_RETAINED_MESSAGE_CACHE_SIZE`) and in its database; at 16 MiB a few chats sharing videos could exhaust MaiBot's 1792 MB memory limit.
- Baileys builds the download address from the message's `directPath` and the host of its `url`. A sender controls both, so `downloadTarget` keeps the `url` only when it is `https` on a `whatsapp.net` host; otherwise Baileys uses its default media host. Baileys 7.0.2 applies the same rule itself and also checks the media MAC when the stream ends; a mismatch fails the stream, so `readBoundedMedia` returns nothing and the download counts as failed. It also hands Baileys the unwrapped message, because Baileys does not remove `lottieStickerMessage`. For the same reason, when the bot quotes a cached animated sticker, `quoteForSend` hands Baileys a copy without the sticker's own `contextInfo`, so the quote does not carry the sticker's quote and mentions along. Baileys removes `contextInfo` only from the outer quoted node.
- Ages are judged against the time the upsert arrived, not the time it leaves the inbound queue, so a slow download cannot make the messages behind it `stale`.
- An attachment that cannot be attached is still forwarded as a `file` segment with its name, size and type but no `base64`, plus its caption. That covers a declared size over the limit (checked before downloading), no downloader, a failed download, a download over the limit, and bad image bytes. Once MaiBot's link takes the frame, the adapter logs `drop` with the reason and `kept=metadata`, and `inbound` shows `media=file-meta`. If the frame never goes out, only the final reason (`maibot-down`, `maibot-write-failed`) is logged. The owner's manual messages follow the same path.
- MaiBot's `FileService.ingest` skips these file segments (they have no `file_ref`), so the base64 stays in the message's `raw_content` in MaiBot's database until the chat history is cleared. Voice keeps only a hash and a placeholder there.
- Reactions, edits, deletions, locations, contacts, polls and anything else are dropped with `drop reason=unsupported type=<WhatsApp message type>`. MaiBot has no inbound path for them.
- Received broadcast-list messages (`<digits>@broadcast`; `status@broadcast` and its `status_<n>` variants are status) are private messages from `key.participant`: keyed by the sender's canonical ID like a DM, gated by `WA_PRIVATE_CHATS`, and with the LID and phone number pair learned from `participant` and `remoteJidAlt` (Baileys fills `participantAlt` only in groups). WhatsApp shows them in the sender's one-to-one chat, so the reply goes to the jid the sender wrote from, and nobody else on the list sees it. They get no read receipt, because Baileys would address it to the list. A `fromMe` broadcast (the owner's own list), or one whose sender or alt id is the bot, has no single peer, so it is dropped as `own-broadcast`. Status (`status`), channels (`channel`) and Note to Self (`note-to-self`) stay dropped. Since Baileys 7.0.2, contacts' status updates (`<status>` stanzas) arrive as `messages.upsert` from `status@broadcast`, so each one now logs `drop reason=status`.

## Outbound images, stickers and documents

- Outbound `image` and `emoji` segments must use strict base64 encoding of at most 8 MiB with valid magic bytes. A MaiBot frame can be up to 16 MiB (`MAX_MEDIA_FRAME_BYTES`, which is also the MaiBot client's `maxPayload`).
- A standalone WebP `emoji` is sent as a WhatsApp sticker. Other formats, and media with a caption or mentions, are sent as images. A GIF is converted with sharp to a PNG of its first frame (at most 4096 x 4096 input pixels and 8 MiB output), because WhatsApp clients do not show GIF images.
- A `file` segment becomes a WhatsApp document (`sendMessage` with `document`, `mimetype`, `fileName`). `deploy/maibot_patches.py` makes MaiBot send each file as `{file_ref, name, size, mime_type, base64}`, with `base64` only for files up to 8 MiB. The adapter decodes the base64 strictly into one buffer, which must hold 1 byte to 8 MiB and match `size` when given. The name goes through the inbound file name cleaner (`file` when nothing is left), which also removes every Unicode format character and the line and paragraph separators, and a type that is not a plain MIME type becomes `application/octet-stream`. The reply text becomes the caption and mentions and quotes work as for images. A GIF sent as a file stays a document. A frame carries at most one image, emoji or file (`too-many-media`).
- MaiBot refuses a file over 8 MiB or an empty one before sending it (`deploy/maibot_patches.py`). The model sees the error, and the adapter never sees the file, so nothing is logged here.
- A file segment without bytes, over 8 MiB, or with bad bytes rejects the whole frame, logged as `reject` with `file-missing-data`, `file-too-large` or `file-invalid`. A file whose cleaned name ends, ignoring case and trailing dots and spaces, in an extension that runs, installs or shows active content (executables, installers and app packages, scripts, shortcuts, disk images, HTML and SVG, and similar; `BLOCKED_FILE_EXT` in `src/translate.ts`) is rejected with `file-blocked-type`. The MIME type is only checked for syntax, so the name is what the check relies on.
- The `sent` line shows `media=document`. The adapter's own routine log lines never hold file names or bytes. MaiBot's own log of the outgoing message can show the file name.

## Read receipts

When `WA_READ_RECEIPTS` is empty or `1`, the adapter marks forwarded messages as read (`sock.readMessages`, blue ticks). `receive()` collects the original keys of the messages that MaiBot's link accepted in one upsert, including `participant` in groups. After the batch, it sends one `readMessages` call per chat because Baileys stops at the first chat that fails. Dropped messages get no receipt. `receive()` checks the kill switch again before sending receipts. Receipts run in the background and never delay forwarding. A failure logs one `receipt-failed` line per outage with a redacted `reason`, the message `count`, and no IDs.

## Proxy

`WA_PROXY` sets an `http://` or `https://` proxy for WhatsApp traffic only. When `WA_PROXY` is unset or empty, the adapter uses `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`, or `all_proxy`, and uses `HTTP_PROXY` or `http_proxy` for plain HTTP. Hosts in `NO_PROXY` or `no_proxy` connect directly. `loadProxyConfig` (`src/config.ts`) rejects any other scheme, including SOCKS, and the error names only the invalid variable.

- Baileys receives `ProxyHttpsAgent` (`src/proxy.ts`) as `agent` for its WebSocket and as `fetchAgent` for Node HTTP uploads. The agent opens an HTTP CONNECT tunnel (over TLS for an `https://` proxy) and then opens TLS to WhatsApp.
- Bun's `fetch` ignores proxy agents. Baileys uses `fetch` for media downloads, history sync, and app-state patches, and on Bun it also uses `fetch` for uploads. Because of this, `useProxyForBunFetch` copies the proxy settings into `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY`, which Bun's `fetch` reads. It omits `NO_PROXY` entries that contain spaces or Classless Inter-Domain Routing (CIDR) ranges, because the adapter's own matching ignores them while Bun would honor them. It does not add loopback: a media URL from a message must not reach local services directly. On Node, which is used only for tests, `useProxyForBunFetch` changes nothing. Baileys' `fetch` requests would connect directly on Node, so `main` refuses a proxy on Node with exit code 78.
- `MaiClient` (`src/maibot.ts`) uses its own direct `http.Agent`, so the loopback link to MaiBot never uses a proxy.
- `redact()` masks proxy credentials and authorization headers in logs.
- `deploy/compose.yml` does not set `extra_hosts: host-gateway`, because the IPv6 entry added by Docker Desktop breaks host connections. On native Linux Docker Engine, `deploy/wa.sh` adds `deploy/compose.linux.yml`, which maps `host.docker.internal` to the host gateway for `maibot` and for image builds.
