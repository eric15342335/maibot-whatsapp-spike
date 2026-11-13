# Spike findings
- Real host route is `/maim/<32-hex-bot-id>/ws`; header `authorization` is the raw token and `platform` is `whatsapp`.
- Actual host forwards to worker via Unix socket. No separate legacy port required.
- Inbound group/user IDs and names must be strings. Include top-level `account_id`; legacy additional config also includes `platform_io_account_id`.
- `message_id_echo` custom frame maps MaiBot ID to actual sent message ID. Emit only after successful platform send.
- `participantAlt` is runtime metadata and is lost in protobuf conversion. Reattach in fixtures; use verified LID/PN pair mappings in production.
- Ordinary messages must reach MaiBot; do not gate on mentions. Planner owns participation.
- Group-only allowlist checked inbound and outbound; blocked groups, DMs, self events, history, unsupported media ignored. Model output cannot select an arbitrary destination.
- Upstream route registration depends on configured `bot.platforms`; outbound serialization can omit top-level account ID. Single-account bridge only.
- E2E passed after fresh npm ci. Two upstream gateway tests passed. Full ChatBot pipeline not run; an attempt to import configured account utility hit a missing optional dependency (rapidfuzz).
- Actual live WhatsApp, real local model, persistent state, reconnection and operational controls remain untested.

# Production pass (2026-11-13): pinned source reading
Upstream pins == upstream HEAD on 2026-11-13; no diff to report.
- `RouteKeyFactory.from_message_dict`: if top-level `account_id` key present → formal (must be str/None); else legacy fallback to `additional_config.platform_io_account_id` (logs warning). Adapter sends top-level `account_id`.
- `ChatBot.message_process`: str()s group_id/user_id, `MessageBase.from_dict` → `SessionMessage.from_maim_message(route_key=...)` → `receive_message` → session_id from platform/user/group/account/scope → Maisaka for both group & private. No mention gating in core.
- Echo: `echo_message_process` reads `content.echo` / `content.actual_id` → `MessageUtils.update_message_id_async(old, new)`. So echoed actual_id becomes the stored message_id; inbound quote `reply` data must use same namespace → adapter key format consistent both ways.
- Outbound: `PlatformIOManager._sync_legacy_send_drivers` builds `LegacyPlatformDriver` per platform from `get_configured_bot_accounts()` (= `bot.platforms` "platform:account"). `resolve_drivers` fallback requires route_key.account_id in (None, configured). → `bot.platforms=["whatsapp:<bot jid>"]` required.
- Legacy send: `send_prepared_message_to_platform` → `message.to_maim_message()` → `get_global_api().send_message(MessageBase)` (maim_message routes by `platform` header). True = written to socket only, not WA ack.
- Host gateway `/maim/{32hex}/{ws|api}` forwards only headers authorization/platform/x-apikey/x-platform/x-uuid over IPC Unix socket to `/_maim/ws`.

# Codex review triage (2026-11-13)
22 read-only reviews in logs/reviews/: 16 gpt-6-luna xhigh (one per file plus build), 5 gpt-6.1-sol medium (security, protocol, durability, tests, ops).

## Fixed
- getMessage keyed by stanza id only: a retry from another chat could get another group's sent body (security, protocol, tests all found it). Now keyed by chat and id; nothing returned while killed.
- secureDir chmodded every entry of a pre-existing dir (e.g. $HOME). Now refuses foreign entries and symlinks.
- Kill switch: re-checked after the outbound pacing wait and after the inbound group-name lookup.
- Outbound: `time` required and not in the future; receiver_info must name the same group; freshness re-checked after the wait.
- WhatsApp reachout time lock pauses sends.
- live: pairing code per socket; old socket never attached; transient metadata error restarts the socket instead of stopping; listeners attached before group checks; reconnect counter reset only after verify; members reset from fresh metadata; credential saves serialised and awaited on stop; shutdown bounded at 10 s.
- MaiBot client: write timeout and ping heartbeat.
- store: directory fsync after rename; learned LID/PN pairs saved at once.
- Logs: digit runs of 6+ masked in error text and Baileys messages.
- Live mode refused on Windows. Custom kill file name allowed inside the state dir.
- Tests: Node guard covers dns.resolve*/Resolver/promises, ESM named imports and UDP; Python netguard for the fixture and the core gate; bridge subprocess runs under the guard; e2e on a free port with a minimal env; core gate rejects tampered frames; many new boundary cases.
- Build: base images pinned by digest; Python moved to pyproject + uv.lock (hashes included).

## Rejected (with reason)
- maibot.ts 1008 only on post-accept close: maim_message accepts then closes 1008 and the gateway passes it on; e2e proves it.
- Pruned uncertain reservations allow a resend: MaiBot frame time is the message creation time, so a redelivery after 7 days is stale and rejected.
- Pairing code in stderr: the code links this adapter's session; a reader cannot use it to take the account.
- e2e uses an in-memory store / no fromMe echo / fixture bypasses core: covered by lifecycle, inbound and the core gate.
- ws 8.22.1 vs plan's 8.18.3: user asked for current deps. Stryker omits e2e: needs the Python fixture.
- Low value, skipped per user: heartbeat test, readline timeout in core bridge, waitFor timeout, apt package pins, LID-only identity lookup through Baileys' mapping store (documented limitation).
