# Claude Opus 5.5 — MaiBot WhatsApp adapter implementation

Use this as the task prompt in Claude Code. Extract the accompanying `maibot-whatsapp-spike.zip` first and open that directory as the workspace. Select Opus 5.5 with medium effort initially; use higher effort only if a specific unresolved design problem warrants it. If using the API, use the current official Opus 5.5 model ID and adaptive thinking. Do not request hidden reasoning.

---

<task>
Implement a minimal, maintainable standalone WhatsApp group adapter for MaiBot. Start from the supplied working offline spike, verify the current contracts in the pinned upstream source, then complete the production adapter and automated tests. Work in the repository; deliver working files, not a proposal alone. Do not run any real WhatsApp session or contact any external recipient. All verification in this task is offline/mock-only except retrieving public dependencies and upstream source.
</task>

<context>
The operator has a local DeepSeek-V4-Flash-0731 inference server (63 tokens/s, aggregate 1.6M context) and a secondary personal +852 WhatsApp account. They want MaiBot to behave as an autonomous 大肥鱼 group participant: observe ordinary group conversation, decide when to speak, preserve conversational identity, and occasionally reply without being addressed. MaiBot owns the planner, memory, persona, and model invocation. The adapter only translates transport and enforces boundaries. No model changes or extra inference service are required.

The supplied files are an experimental implementation, not production code. `bridge.mjs` contains the translation core. `server.py` is a disposable test fixture, not a deployable service. `test.mjs` exercises the actual authenticated MaiBot host gateway, actual Unix-socket worker proxy, actual maim-message server, real Baileys protobuf objects, and a fake WhatsApp socket and deterministic fake brain. `findings.md`, `README.md`, lockfiles, and captured logs record the experiment.
</context>

<verified_baseline>
- MaiBot source commit `03347c9b8f6fa2208e763da3cd4713db22af87bf`, version 1.4.3 in pyproject.toml. Do not substitute a release tag for the tested commit without re-running tests.
- Baileys source inspected at `81345beb67ca3fb0eb79a2c20cd4ac24da517929`; installed npm package is `baileys@7.0.0-rc14` (not the older scoped package). `ws@8.18.3`; Node 22.19.0; Python 3.12; `maim-message==0.6.8`.
- Clean `npm ci --ignore-scripts --no-audit --no-fund` passed. One Node integration test with many assertions passed. Both upstream `pytests/host/test_maim_gateway.py` tests passed. The full MaiBot ChatBot/planner pipeline was not executed. The real account and real DeepSeek endpoint were not used.
- Current route: `ws://127.0.0.1:8001/maim/<32-hex-bot-id>/ws` (port configurable). Raw `authorization` token and `platform: whatsapp` headers. No Bearer prefix. Old `:8000/ws` examples are not valid for this architecture. Confirm actual configured host port and bot ID; never hardcode them in the runner.
- Inbound frames use top-level `account_id`; `message_info.additional_config.platform_io_account_id` is included for legacy compatibility. `message_info.platform`, `message_id`, `time` (Unix seconds), `group_info` and `user_info` are required for this use. Use string IDs and names. `message_segment` is `seglist` containing `text`, `at`, and `reply` segments. See tested fixture for precise schema.
- `message_id_echo` is a custom packet: `{"is_custom_message":true,"message_type_name":"message_id_echo","content":{"type":"echo","echo":"<MaiBot message ID>","actual_id":"<actual platform message ID>"}}`. Echo only confirmed sends. Match inbound quote IDs and echoed IDs using the same namespace.
- MaiBot's legacy outbound routing is registered from configured `bot.platforms`. Set `bot.platforms = ["whatsapp:<canonical bot JID>"]` (example in README uses a synthetic ID); confirm actual self identity and outbound routing in core integration. Outbound legacy frames may omit top-level account ID. Reject explicitly conflicting account IDs. Group destinations are `message_info.group_info.group_id`; reject an inconsistent receiver destination.
- `participantAlt` and `remoteJidAlt` are Baileys runtime fields, not protobuf fields. Fixtures must reattach them after `proto.WebMessageInfo.fromObject`. `jidNormalizedUser` normalizes but does not resolve PN/LID equivalence. Do not infer equivalence from digits or display names.
</verified_baseline>

<scope>
One personal WhatsApp account, one explicitly configured group in deployment, one MaiBot instance, group text only. Support multiple allowlisted groups only insofar as needed to prove isolation in tests. Receive plain text and extended text, native mentions, and quote references. Send text, native mentions, quoted replies and unsolicited messages selected by MaiBot. Include an explicitly enabled live runner but never execute it during this task. Default execution must not open a WhatsApp session.

Out of scope: private chats, media, stickers, voice, edits, reactions, view-once and disappearing messages, bulk messaging, history backfill, automatic group joining, browser UI, custom agent/planner, persona engineering, embeddings, model benchmarks, distributed architecture, or a new MaiBot plugin/fork. Do not implement speculative features. Do not bypass WhatsApp protections or restrictions. A live pilot requires separate operator approval, informed group participation, and acknowledgement that unofficial automation may restrict the account.
</scope>

<implementation>
1. Inspect the supplied spike and reproduce its baseline. Clone the exact upstream commits in a disposable directory. Read the source files below before changing protocol code. If upstream changed, report the difference and use the pinned version for the first reproducible implementation. Maintain `task_plan.md` with a short checklist and `findings.md` for discoveries; update when a phase finishes.

2. Convert the translation core into a small typed Node.js/TypeScript project. Use existing Baileys and ws functionality rather than reimplementing either protocol. Keep transport injection so tests cannot open a real WhatsApp socket. Use a small runtime entry point, a translation/dispatch module, and only necessary state/config modules. Prefer Node's existing APIs. Pin dependencies with a lockfile. Do not modify MaiBot source unless an isolated test demonstrates a true upstream defect that cannot be configured around; report any such blocker first.

3. Implement fail-closed routing and message validation. Accept only `messages.upsert` type `notify`, allowlisted group JIDs, current text messages, and other users. Reject history/append, DMs, own messages, unsupported or malformed content, and cross-group references before forwarding. Do not require a mention: ordinary group messages feed MaiBot's planner. Apply the same group allowlist at delivery, validate account/platform and receiver consistency, enforce size limits, and reject unsupported mixed segments rather than partly posting. Use only verified group-member identities for native mentions. Preserve the original WhatsApp addressing mode when sending mentions. Unknown quote targets should degrade to ordinary text without leaking another group's content. No automatic group selection or address guessing.

4. Make identity and message mapping robust. Resolve PN/LID via verified Baileys alternate IDs and official mapping facilities (`lid-mapping.update` and the pinned library's mapping repository where supported). Preserve suffixes, scope by account, handle conflicts conservatively, and persist mapping decisions across restarts. Use a consistent, collision-resistant account/group/participant/message key; make lookup and echo/quote translation agree, including quotes of bot messages. Do not assume a stanza ID is globally unique. Keep a bounded, expiring quote cache and minimal durable dedupe state. Use a simple atomic file store or SQLite only if needed; avoid new infrastructure. Never store or expose disappearing/view-once content. Document retention and deletion.

5. Add connection lifecycle and operational controls. Implement a single explicit `--live` entry point with configuration validation before any network connection. Without it, start only mocks or fail safely. Require an exact canonical bot identity, explicit group allowlist, MaiBot URL/token and secure local credential directory; check connected identity and group membership before enabling sends. Use Baileys' supported auth state and `getMessage` contracts; protect credentials (0700 directory, 0600 files) and exclude them from git/logs. Keep token in environment, not config committed to git. Manage socket open/close, bounded reconnect backoff, fatal logout handling, listener cleanup, timeouts, orderly shutdown and bounded queues. Add a conservative message-age limit, small configurable outbound pacing/cap, and a kill switch. Do not automatically replay stale events after reconnect. Reserve outgoing IDs durably before send; a timeout or ambiguous send must not generate a second WhatsApp post. Only echo a confirmed platform message ID. Legacy socket transmission is not an end-to-end acknowledgement; explain possible loss on disconnect rather than promise exactly-once delivery.
</implementation>

<acceptance>
Use deterministic fake IDs, fake sockets and synthetic Chinese/English messages. Bind test services only to loopback or Unix sockets. No real QR, auth material, contact, account, or real model request.

- Baseline: supplied offline round trip and both upstream gateway tests continue passing.
- Inbound: ambient message reaches planner boundary; plain/extended text; mentions of self and another member; participantAlt/PN/LID equivalence and conflicts; self echo, stale/history, DMs, disallowed groups, malformed frames, view-once and ephemeral payloads ignored; duplicate IDs across groups and senders remain isolated.
- Outbound: actual gateway pushes both reactive and proactive messages; preserve correct group, text, native mention addressing, same-group quote, bot quote and confirmed echo; invalid account/platform/group/receiver rejected; mixed unsupported segments rejected; unavailable quote falls back safely; no cross-group leak or arbitrary mention.
- Lifecycle: duplicate upserts, concurrent events, re-delivery, process restart, socket close, bounded reconnect, stale event drop, queue overflow, send failure and ambiguous timeout. Verify no duplicate WhatsApp send after uncertain result. Verify credentials/logs do not expose secrets or message bodies. Tests must fail if any path attempts actual WhatsApp connectivity.
- Core integration: run the pinned actual MaiBot core with a deterministic local fake OpenAI-compatible model if practical. At minimum exercise real `MessageBase` -> `RouteKeyFactory` -> `SessionMessage` -> actual configured outbound broker routing with fake transport; prove `bot.platforms` registration and own identity behavior. Stub only external model/WhatsApp and unavoidable heavyweight dependencies. Do not substitute another handwritten routing mock and label it core integration. If this gate is blocked by dependencies or upstream bugs, show the exact command and error, separate partial coverage, and mark the gate unpassed. Never claim live readiness without the gate.
- Run clean install, typecheck and automated tests. Preserve machine-readable exit codes and short logs. Add or update README with pinned versions, environment template, installation/configuration, offline tests, operator-only live pilot instructions, rollback/kill switch and limitations. Verify no upstream files, secrets or personal identifiers were committed.
</acceptance>

<source_map>
Inspect these pinned source locations, not just README examples:
- MaiBot `src/host/maim.py`, `src/common/ipc.py`, `src/common/message_server/api.py`, `src/chat/message_receive/bot.py`, `src/common/data_models/mai_message_data_model.py`, `src/common/utils/utils_message.py`, `src/platform_io/manager.py`, `src/platform_io/adapter_policy.py`, `src/services/bot_account_service.py`, `src/chat/utils/utils.py`, `pytests/host/test_maim_gateway.py`.
- Baileys `Example/example.ts`, `src/Types/Message.ts`, `src/Utils/decode-wa-message.ts`, `src/Socket/messages-recv.ts`, and relevant JID/LID/auth mapping modules.
- [MaiBot pinned source](https://github.com/Mai-with-u/MaiBot/tree/03347c9b8f6fa2208e763da3cd4713db22af87bf)
- [Baileys pinned source](https://github.com/WhiskeySockets/Baileys/tree/81345beb67ca3fb0eb79a2c20cd4ac24da517929)
- [MaiBot adapter protocol](https://docs.maibot.chat/en/develop/adapters/protocol)
- [Baileys documentation](https://baileys.wiki/)
</source_map>

<completion>
First state the short implementation plan and identify any material assumptions, then execute it. Continue through implementation and tests without stopping for routine confirmation. Do not broaden scope or do repeated redundant audits. Report blockers and choose the smallest compatible solution when possible. Stop before real account login or live messaging.

Final response: (1) files delivered, (2) actual commands and test results, (3) important decisions and unresolved risks, (4) exact next operator action. Distinguish verified results from assumptions. If any acceptance gate fails, say so. Do not call the adapter production-ready solely because mocked tests pass.
</completion>

---

## Prompting references

The task prompt uses explicit goals, boundaries, success criteria, source-grounded context, and a concrete completion contract. This follows Anthropic's official guidance; use adaptive thinking and medium effort as a starting point instead of requesting lengthy visible chain-of-thought or forcing maximal effort.

- [Prompting Claude Opus 5.5](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5)
- [Claude prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices)
