"""Local patches to the pinned MaiBot source. Usage: python maibot_patches.py <MaiBot root>.

Each patch replaces exact blocks. If a block is missing (MaiBot changed) or partially applied, the script fails
instead of guessing. Every patch is checked in memory before any file is written, so a failure leaves the tree as it
was. Running it twice on a fully patched tree is safe and idempotent.

Patch 1, reply fallback and takeover guard:
- The planner model sometimes calls `reply` with a msg_id that is not in its context (made-up aliases such as
  `m4jqqga`, `待定` or `last`). MaiBot then fails the call with "未找到要回复的目标消息" and the reply is lost or
  delayed. With this patch the reply goes to the newest user message in the chat instead. In a private chat that is
  always the right message. In a group it may quote the wrong one, so in a group the fallback reply goes out without a
  quote (the text is still sent). Focus mode keeps the original failure, and notifications are never targets. An empty
  msg_id and an id of internal context keep upstream's reply without a target (patch 7 guards the empty one).
- Tracks a per-session `_manual_self_seq` counter across the full planner turn (`reasoning_engine.py`) and reply send
  loop (`reply.py`). If the account owner manually sends a message from the bot's WhatsApp account at any point between
  turn start and final segment send, the turn stops and stale replies abort before sending.

Patch 2, manual self-message ingestion (`bot.py`, `heartflow_message_processor.py`, `runtime.py`, `reasoning_engine.py`):
- Messages explicitly marked `wa_manual_self` on platform `whatsapp` from the routed bot account are routed to the real
  group or private peer session (using `additional_config.platform_io_target_user_id` for private chats), stored in the
  database, and appended to Maisaka's live history as `guided_reply` without scheduling a bot reply turn.
- Any pending `wait` tool call is cleanly resolved before appending history, pending user messages in `message_cache`
  move into history chronologically before the manual message, Focus-mode pending entries/waits for that chat are
  cleared, and in-flight planner requests are interrupted. The group scheduler's silence check is cancelled, a silence
  wake it already accepted is dropped, and the answered batch counts as handled, so no turn starts for it.
- The Focus-mode parts are best effort under f24, where Focus entries carry `session_ids`; Focus mode is off in this
  deployment.
- Patch 2 does not resolve MaiBot identity aliases for the private peer; no aliases are configured in this deployment.

Patch 3 was removed: upstream 9f2e10926 covers it. MaiBot now allows plain HTTP image embeddings to loopback, private
and link-local addresses, which includes the embedding server on the Docker host at `172.17.0.1`.

Patch 4, typing time (`send_service.py`): MaiBot waits as if typing before each send, timed on the message's plain text,
which includes the full text of a quoted message. A one-character reply to a long message waited many seconds. The wait
now uses only the reply's own text.

Patch 5, reply sanitizer (`reply.py`): The replyer model sometimes leaks junk into its reply: reasoning that ends in
`</think>`, tool-call text such as `<tool_call>reply>{...}`, an echo of its own prompt (`当前想法：`, `只输出回复内容`),
or placeholders such as `[图片]` and `[表情包: ...]` that stand for media it cannot send. Before the empty-reply check:
- The reply keeps only the text after the last reasoning end tag. A reply that opens `<think>` or `<thinking>` and
  never closes it is all reasoning.
- It is cut at a tool call (a tool-call JSON object at the very start is skipped instead).
- It is cut at a prompt echo: `当前想法：` or `Current thought:` only where a line starts, `只输出回复内容` and
  `你正在和人类聊天` anywhere, each from the start of its line. `我写下当前想法：…` stays.
- It loses MaiBot's own placeholders and nothing else: a bracket (`[]` or `【】`) whose content is exactly a known word
  (`图片`, `表情包`, `语音消息`, `回复消息`, `转发消息`, `引用消息` and the like), or starts with a media word, optional
  digits and a colon, comma or space (`[图片3: …]`, `[表情包: …]`, `[语音: …]`), or starts with `回复了` (quotes, with
  one level of brackets inside). A file line `[文件] name，大小: …` goes to the end of its line. `[图片设置]`, `[笑]`,
  `[A]` and kaomoji stay. Whitespace changes only where something was removed, so code indentation survives.
Every scan moves forward only, so malformed text costs linear time. A reply that is all junk becomes empty and fails
with the reason `回复内容清理后为空`, which the planner sees.

Patch 6, stored text without the quote (`send_service.py`): A reply that quotes a message was stored with the quoted
text (or `[回复消息]`) in front of the bot's own words, so the bot's history and logs showed text it never said. The
stored plain text of an outbound message now leaves the quote out. The quote itself is still sent.

Patch 7, reply anchoring (`reply.py`, inside patch 1's blocks so the script stays idempotent): The planner often calls
`reply` with an empty msg_id. Since upstream 5ae38c000 that sends a reply without a target and without a quote, which
MaiBot's duplicate check cannot see, so the bot could answer the same message twice. The anchor is the newest user
message or the newest internal task with an id (a plugin proactive task, a subagent result), whichever is newer. It
counts as answered when a newer bot reply quotes it or quotes nothing (a reply without a quote, a private reply, a
manual message from the account owner). A newer reply that quotes another message does not count. An empty msg_id is
refused while the anchor is answered; otherwise it keeps upstream's reply without a target. The anchor's own id is
refused too when only unquoted replies answer it, because upstream's duplicate reminder looks for a quote. The refusal
says the newest message is answered and the bot should not reply until a new message arrives, so it does not invite a
retry with an id. Patch 1's fallback uses the same rule: it replies only
to an unanswered newest user message, and fails when the anchor is answered or is an internal task. The reply tool
spec stays upstream's, which documents an empty msg_id as a message to the chat. The fallback warning names the
message it chose by its stanza id only, because the full message key holds phone numbers.

Patch 8, outbound file bytes (`uni_message_sender.py`, `files/service.py`): MaiBot sends a file as a `file_ref` with
its name, size and type, which the adapter cannot fetch, so the adapter dropped the frame while MaiBot reported it
sent. For a WhatsApp message only, the legacy send path now reads the file's bytes from the file store (which checks
the chat binding, ready state, size and sha256) and adds them as `base64` to the outgoing frame only. The database
keeps only the `file_ref`. For a WhatsApp chat, `files_send` refuses an empty file or a file over 8 MiB with an error
the model sees. A WhatsApp send whose frame holds more than one file (checked before any bytes are read), or whose
file is empty, over the limit or unreadable, raises, so the driver marks it failed instead of sent. The API Server
fallback never carries file bytes: a WhatsApp frame with a file fails there. Other platforms behave as upstream.

Patch 9, interrupted WhatsApp sends (`platform_io/drivers/plugin_driver.py`): When the WhatsApp bridge plugin stops or
reloads while a gateway call is running, the runner answers `E_SHUTTING_DOWN` with "调用已取消" (see
`_managed_plugin_request` in `plugin_runtime/runner/runner_main.py`), which reaches the driver as a raised RPC error.
The reply may already be with WhatsApp, so for platform `whatsapp` the driver now records it as sent, with `uncertain`
and `wa_interrupted` in the receipt metadata, instead of failed. Otherwise the planner could send the same reply
again. A call refused before it ran ("正在停止，拒绝新调用") and every other platform stay failed.

Patch 10, unique outbound message ids (`services/send_service.py`): MaiBot named an outbound message
`send_api_<epoch ms>`, so two replies built in the same millisecond for different chats got the same id, and the
outbound tracker refused the second one while the first was still in flight. The id now ends in 8 random hex
characters. Nothing in MaiBot parses these ids, and the adapter's id check allows the suffix.
"""

# ruff: noqa: E501, RUF001, RUF002  The blocks below match MaiBot's own lines and Chinese punctuation exactly.
import sys
from pathlib import Path

MARKER = "WA adapter patch: reply fallback"
SELF_MARKER = "WA adapter patch: manual self message"

REPLY = "src/maisaka/builtin_tool/reply.py"
BOT = "src/chat/message_receive/bot.py"
PROCESSOR = "src/chat/heart_flow/heartflow_message_processor.py"
RUNTIME = "src/maisaka/runtime.py"
ENGINE = "src/maisaka/reasoning_engine.py"
SEND = "src/services/send_service.py"
TYPING_MARKER = "WA adapter patch: typing time from own text"
SANITIZE_MARKER = "WA adapter patch: reply sanitizer"
OWN_TEXT_MARKER = "WA adapter patch: stored text without the quote"
SENDER = "src/chat/message_receive/uni_message_sender.py"
FILES = "src/files/service.py"
FILE_BYTES_MARKER = "WA adapter patch: outbound file bytes"
DRIVER = "src/platform_io/drivers/plugin_driver.py"
INTERRUPTED_MARKER = "WA adapter patch: interrupted WhatsApp send"
SEND_ID_MARKER = "WA adapter patch: unique outbound message id"

SANITIZE_IMPORT_OLD = """import json
import traceback
"""
SANITIZE_IMPORT_NEW = """import json
import re
import traceback
"""

SANITIZE_ANCHOR = "def _normalize_reply_arguments(raw_arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:\n"

SANITIZE_HELPER = r'''_WA_REASONING_END = re.compile(r"</(?:think|thinking|analysis)>", re.IGNORECASE)
_WA_TOOL_CALL_OPEN = re.compile(r"<tool_call>", re.IGNORECASE)
_WA_TOOL_CALL_CLOSE = re.compile(r"</tool_call>", re.IGNORECASE)
_WA_SPACE = re.compile(r"\s*")
_WA_TOOL_NAME = re.compile(r"[\w-]*>?")
_WA_LINE_ECHO = re.compile(r"^[^\S\n]*(?:当前想法：|Current thought:)", re.MULTILINE)
_WA_PROMPT_ECHO = ("只输出回复内容", "你正在和人类聊天")
_WA_PLACEHOLDER_EXACT = (
    "图片|圖片|图|圖|表情|表情包|语音|語音|语音消息|文件|回复消息|回覆消息|转发消息|轉發消息|空消息|非标准消息|自定义消息"
    "|引用消息|图片内容不可用"
)
_WA_PLACEHOLDER_HEAD = r"(?:图片|圖片|表情包|表情|语音消息|语音|語音|文件|引用消息)\d*(?:[：:，,]|[^\S\n])|回复了|回覆了"
_WA_PLACEHOLDER = re.compile(
    rf"\[(?:(?:{_WA_PLACEHOLDER_EXACT})\]|(?:{_WA_PLACEHOLDER_HEAD})(?:[^\[\]\n]|\[[^\[\]\n]*\])*\])"
    rf"|【(?:(?:{_WA_PLACEHOLDER_EXACT})】|(?:{_WA_PLACEHOLDER_HEAD})[^【】\n]*】)"
)
_WA_FILE_SIZE = re.compile(r"[，,][^\S\n]*大小[:：]")
_WA_FILLER = " \t\r\n\"'“”‘’「」『』：:，,。.!！?？~～…-—()（）"


def _wa_remove_spans(text: str, spans: list[tuple[int, int]]) -> str:
    """Remove sorted, non-overlapping spans. Only the whitespace around a removed span changes: the text on both sides
    is joined by as many newlines as the widest whitespace run there held (keeping the next line's indentation), else
    by one space if there was any whitespace, else by nothing."""

    pieces, position = [], 0
    for start, end in spans:
        pieces.append(text[position:start])
        position = end
    pieces.append(text[position:])
    out: list[str] = []
    gap: list[str] = []
    for index, piece in enumerate(pieces):
        head = piece.lstrip() if index else piece
        if index:
            gap.append(piece[: len(piece) - len(head)])
        body = head if index == len(pieces) - 1 else head.rstrip()
        if body:
            newlines = max((run.count("\n") for run in gap), default=0)
            if out and newlines:
                indent = gap[-1][gap[-1].rfind("\n") + 1 :] if "\n" in gap[-1] else ""
                out.append("\n" * newlines + indent)
            elif out and any(gap):
                out.append(" ")
            out.append(body)
            gap = []
        if index < len(pieces) - 1:
            gap.append(head[len(body) :])
    return "".join(out)


def _wa_sanitize_reply(text: str) -> str:
    """WA adapter patch: reply sanitizer. Remove model junk that must never reach the chat.

    Keeps only the text after the last reasoning end tag (text that opens reasoning and never closes it is all
    reasoning), cuts tool-call text (a tool-call JSON object at the very start is skipped and the text after it kept),
    cuts an echo of the prompt, and removes MaiBot's placeholders for media, files and quotes. Every scan moves forward
    only, so malformed text costs linear time. An all-junk reply becomes empty, which the caller treats as a failure.
    """

    ends = list(_WA_REASONING_END.finditer(text))
    if ends:
        text = text[ends[-1].end() :]
    if text.lstrip()[:10].lower().startswith(("<think>", "<thinking>")):
        return ""
    blocks: list[tuple[int, int]] = []
    closes = [close.span() for close in _WA_TOOL_CALL_CLOSE.finditer(text)]
    next_close = 0
    for opening in _WA_TOOL_CALL_OPEN.finditer(text):
        if blocks and opening.start() < blocks[-1][1]:
            continue
        while next_close < len(closes) and closes[next_close][0] < opening.end():
            next_close += 1
        if next_close == len(closes):
            break
        blocks.append((opening.start(), closes[next_close][1]))
    text = _wa_remove_spans(text, blocks)
    while (opening := _WA_TOOL_CALL_OPEN.search(text)) is not None:
        head, rest = text[: opening.start()], text[opening.end() :]
        lead = _WA_SPACE.match(rest, _WA_TOOL_NAME.match(rest, _WA_SPACE.match(rest).end()).end()).end()
        if head.strip() or not rest.startswith("{", lead):
            text = head
            break
        try:
            _call, end = json.JSONDecoder().raw_decode(rest, lead)
        except ValueError:
            text = head
            break
        text = rest[end:]
    echo = [position for marker in _WA_PROMPT_ECHO if (position := text.find(marker)) >= 0]
    echo = [text.rfind("\n", 0, position) + 1 for position in echo]
    if (line_echo := _WA_LINE_ECHO.search(text)) is not None:
        echo.append(line_echo.start())
    if echo:
        text = text[: min(echo)]
        if not text.strip(_WA_FILLER):
            return ""
    files: list[tuple[int, int]] = []
    line_start = 0
    for line in text.split("\n"):
        start = line.find("[文件]")
        if start >= 0 and (size := _WA_FILE_SIZE.search(line, start)) is not None:
            files.append((line_start + line.rfind("[文件]", start, size.start()), line_start + len(line)))
        line_start += len(line) + 1
    text = _wa_remove_spans(text, files)
    text = _wa_remove_spans(text, [placeholder.span() for placeholder in _WA_PLACEHOLDER.finditer(text)])
    return text.strip()


'''

SANITIZE_CALL_OLD = """    reply_text = reply_result.completion.response_text.strip() if success else ""
"""
SANITIZE_CALL_NEW = f"""    reply_text = reply_result.completion.response_text.strip() if success else ""
    if reply_text and not (reply_text := _wa_sanitize_reply(reply_text)):  # {SANITIZE_MARKER}
        reply_result.error_message = "回复内容清理后为空：只有推理、工具调用、提示词回显或媒体占位符"
"""

OWN_TEXT_OLD = """        if isinstance(component, ReplyComponent):
            processed_parts.append(component.target_message_content or "[回复消息]")
            continue
"""
OWN_TEXT_NEW = f"""        if isinstance(component, ReplyComponent):
            continue  # {OWN_TEXT_MARKER}: the quoted message is not part of what the bot said.
"""

FILES_LIMIT_ANCHOR = "class FileService:\n"
FILES_LIMIT = f"""# {FILE_BYTES_MARKER}: the adapter sends one file per message with its bytes inline, up to this size.
WA_MAX_SEND_BYTES = 8 * 1024 * 1024
WA_FILE_TOO_LARGE = "文件超过 8 MiB，WhatsApp 无法发送 (the file is over 8 MiB, WhatsApp cannot send it)"
WA_FILE_EMPTY = "文件为空（0 字节），WhatsApp 无法发送 (the file is empty, WhatsApp cannot send it)"
WA_ONE_FILE = "WhatsApp 一条消息只能发送一个文件 (WhatsApp sends one file per message)"


"""

FILES_SEND_OLD = """        asset = await self.ensure(file_ref, session_id, admin=admin)
        if admin:
"""
FILES_SEND_NEW = f"""        asset = await self.ensure(file_ref, session_id, admin=admin)
        if self.require_session(session_id).platform == "whatsapp":  # {FILE_BYTES_MARKER}
            if asset.size == 0:
                raise ValueError(WA_FILE_EMPTY)
            if asset.size > WA_MAX_SEND_BYTES:
                raise ValueError(WA_FILE_TOO_LARGE)
        if admin:
"""

SENDER_ANCHOR = "async def _send_message(message: SessionMessage, show_log: bool = True) -> bool:\n"
SENDER_HELPER = f'''def _wa_file_segments(segment: Any) -> list[Any]:
    """{FILE_BYTES_MARKER}. Every file segment of a frame, nested seglists included."""
    found, pending = [], [segment]
    while pending:
        segment = pending.pop()
        if segment.type == "seglist" and isinstance(segment.data, list):
            pending.extend(segment.data)
        elif segment.type == "file":
            found.append(segment)
    return found


async def _wa_attach_file_bytes(message_base: Any, message: SessionMessage) -> None:
    """{FILE_BYTES_MARKER}. Put a stored file's bytes into an outgoing WhatsApp frame only.

    The adapter cannot fetch a file_ref, so a frame without the bytes is rejected while MaiBot reports it sent. The
    message in the database keeps only the file_ref. Other platforms are left as they were. A frame with more than one
    file (the adapter sends one per message) raises before any bytes are read. An empty file, a file over the limit,
    or bytes that fail the store's checks (chat binding, ready state, size and sha256) raise too, so the driver marks
    the send failed.
    """
    if message.platform != "whatsapp":
        return
    import base64

    from src.files.service import WA_FILE_EMPTY, WA_FILE_TOO_LARGE, WA_MAX_SEND_BYTES, WA_ONE_FILE, disk_call, get_file_service

    files = _wa_file_segments(message_base.message_segment)
    if len(files) > 1:
        raise ValueError(WA_ONE_FILE)
    for segment in files:
        if isinstance(segment.data, dict) and segment.data.get("file_ref"):
            store = get_file_service().store
            asset = await disk_call(store.get, segment.data["file_ref"], message.session_id)
            if asset.size == 0:
                raise ValueError(WA_FILE_EMPTY)
            if asset.size > WA_MAX_SEND_BYTES:
                raise ValueError(WA_FILE_TOO_LARGE)
            data = await disk_call(store.read_bytes, segment.data["file_ref"], message.session_id)
            segment.data["base64"] = base64.b64encode(data).decode("ascii")


'''

SENDER_LEGACY_OLD = """            message_base = await message.to_maim_message()
            send_result = await get_global_api().send_message(message_base)
"""
SENDER_LEGACY_NEW = f"""            message_base = await message.to_maim_message()
            await _wa_attach_file_bytes(message_base, message)  # {FILE_BYTES_MARKER}
            send_result = await get_global_api().send_message(message_base)
"""

SENDER_FALLBACK_OLD = """                message_base = await message.to_maim_message()

                api_message = MessageConverter.to_api_send(
"""
SENDER_FALLBACK_NEW = f"""                message_base = await message.to_maim_message()
                if platform == "whatsapp" and _wa_file_segments(message_base.message_segment):  # {FILE_BYTES_MARKER}
                    raise ValueError("WhatsApp 文件只经旧链发送，不走 API Server 回退 (WhatsApp files never use the fallback)")

                api_message = MessageConverter.to_api_send(
"""

TYPING_OLD = """        typing_time = calculate_typing_time(
            input_string=message.processed_plain_text or "",
"""
TYPING_NEW = f"""        typed_text = "".join(c.text for c in components if isinstance(c, TextComponent)).strip()  # {TYPING_MARKER}
        typing_time = calculate_typing_time(
            input_string=typed_text or message.processed_plain_text or "",
"""

REPLY_START_OLD = """    invocation_arguments = deepcopy(arguments)
"""

REPLY_START_NEW = f"""    _wa_engine = getattr(tool_ctx.runtime, "_reasoning_engine", None)  # {SELF_MARKER}
    manual_self_seq_before = getattr(_wa_engine, "_turn_manual_self_seq", getattr(tool_ctx.runtime, "_manual_self_seq", 0))
    invocation_arguments = deepcopy(arguments)
"""

LOOKUP_OLD = """    if target_message is not None:
        if target_message.message_id != target_message_id:
            raise ValueError("回复快照的消息 ID 与回复参数不一致")
    elif target_message_id:
        target_message = tool_ctx.runtime.find_source_message_by_id(target_message_id)
        if target_message is None:
            # 内部上下文可作为发言缘由，但不是可引用的真实聊天消息。
            if any(
                isinstance(message, InternalContextMessage) and message.message_id == target_message_id
                for message in tool_ctx.runtime._chat_history
            ):
                target_message_id = ""
            else:
                return tool_ctx.build_failure_result(
                    "reply",
                    f"未找到要回复的目标消息，msg_id={to_display_message_id(target_message_id)}",
                )
    invocation_arguments["msg_id"] = target_message_id
"""

LOOKUP_NEW = f"""    fallback_without_quote = False  # {MARKER}
    if target_message is not None:
        if target_message.message_id != target_message_id:
            raise ValueError("回复快照的消息 ID 与回复参数不一致")
    elif _wa_already_answered(tool_ctx.runtime, target_message_id):  # {MARKER}
        return tool_ctx.build_failure_result("reply", "最新的消息已经回复过了。在出现新消息之前，不要再回复。")
    elif target_message_id:
        target_message = tool_ctx.runtime.find_source_message_by_id(target_message_id)
        if target_message is None:
            # 内部上下文可作为发言缘由，但不是可引用的真实聊天消息。
            if any(
                isinstance(message, InternalContextMessage) and message.message_id == target_message_id
                for message in tool_ctx.runtime._chat_history
            ):
                target_message_id = ""
            elif (target_message := _resolve_reply_target(tool_ctx.runtime)) is not None:  # {MARKER}
                logger.warning(
                    f"{{tool_ctx.runtime.log_prefix}} reply 的 msg_id 不在上下文中，改为回复最新的用户消息: "
                    f"msg_id={{to_display_message_id(target_message_id)!r}} target={{target_message.message_id.rsplit('|', 1)[-1]}}"
                )
                target_message_id = target_message.message_id
                fallback_without_quote = bool(tool_ctx.runtime.chat_stream.is_group_session)
            else:
                return tool_ctx.build_failure_result(
                    "reply",
                    f"未找到要回复的目标消息，msg_id={{to_display_message_id(target_message_id)}}",
                )
    invocation_arguments["msg_id"] = target_message_id
"""

QUOTE_OLD = """    set_quote, quote_probability = await _resolve_reply_quote(tool_ctx, first_text, target_message, bot_user_id)
"""

QUOTE_NEW = """    if fallback_without_quote:
        set_quote, quote_probability = False, 0.0
    else:
        set_quote, quote_probability = await _resolve_reply_quote(tool_ctx, first_text, target_message, bot_user_id)
"""

REPLY_SEND_LOOP_OLD = """            for index, reply_item in enumerate(reply_items):
                reply_sequence = reply_item.sequence
"""

REPLY_SEND_LOOP_NEW = f"""            for index, reply_item in enumerate(reply_items):
                if getattr(tool_ctx.runtime, "_manual_self_seq", 0) != manual_self_seq_before:  # {SELF_MARKER}
                    logger.info(f"{{tool_ctx.runtime.log_prefix}} 检测到账号持有人已手动发送消息，取消本次过时回复")
                    return tool_ctx.build_failure_result(
                        "reply",
                        "检测到账号持有人已手动回复，已取消本次过时回复。",
                        metadata=reply_metadata,
                    )
                reply_sequence = reply_item.sequence
"""

HELPER_ANCHOR = "async def handle_tool(\n"

HELPER = f'''def _wa_reply_anchor(runtime: Any) -> tuple[Optional[LLMContextMessage], bool, bool]:
    """{MARKER}. The newest message the bot may answer, whether it is answered, and whether a reply quotes it.

    The anchor is the newest user message or the newest internal task with an id (a plugin proactive task, a subagent
    result), whichever is newer. Notifications are skipped, as the planner itself skips them as reply targets. A bot
    reply newer than the anchor answers it when it quotes the anchor or quotes nothing (a reply without a target, a
    private reply, a manual message from the account owner). A newer reply that quotes another message does not count.
    """

    newer_quotes: list[list[str]] = []
    for history_message in reversed(runtime._chat_history):
        if isinstance(history_message, SessionBackedMessage) and history_message.source_kind == "guided_reply":
            newer_quotes.append(extract_quote_ids_from_message_sequence(history_message.raw_message))
            continue
        if (
            isinstance(history_message, SessionBackedMessage)
            and history_message.source_kind == "user"
            and history_message.message_id
            and not history_message.original_message.is_notify
        ) or (type(history_message) is InternalContextMessage and history_message.message_id):
            quoted = any(history_message.message_id in quotes for quotes in newer_quotes)
            return history_message, quoted or any(not quotes for quotes in newer_quotes), quoted
    return None, False, False


def _wa_already_answered(runtime: Any, target_message_id: str) -> bool:
    """{MARKER}. Whether a reply with this msg_id would answer the anchor again.

    An empty msg_id is refused once the anchor is answered. So is the anchor's own id when only unquoted replies
    answer it, because upstream's duplicate reminder looks for a quote and would miss them. A reply that quotes the
    anchor keeps upstream's path, which reminds the replyer of what it already said.
    """

    anchor, answered, quoted = _wa_reply_anchor(runtime)
    if not target_message_id:
        return answered
    return anchor is not None and anchor.message_id == target_message_id and answered and not quoted


def _resolve_reply_target(runtime: Any) -> Optional[SessionMessage]:
    """{MARKER}. For an unknown msg_id: the newest user message while it is unanswered.

    No fallback in Focus mode: there one planner sees several chats, and an id from another chat must not turn into
    a reply in this one. No fallback either when the anchor is already answered or is an internal task, so the model
    gets the original failure and picks a msg_id itself.
    """

    if getattr(runtime, "_focus_group", None) is not None:
        return None
    anchor, answered, _quoted = _wa_reply_anchor(runtime)
    if isinstance(anchor, SessionBackedMessage) and not answered:
        return anchor.original_message
    return None


'''

BOT_SESSION_OLD = """            group_info = message.message_info.group_info
            user_info = message.message_info.user_info
            route_key = RouteKeyFactory.from_session_message(message)
            account_id, scope = route_key.account_id, route_key.scope

            session_id = SessionUtils.calculate_session_id(
                message.platform,
                user_id=message.message_info.user_info.user_id,
                group_id=group_info.group_id if group_info else None,
                account_id=account_id,
                scope=scope,
            )

            message.session_id = session_id  # 正确初始化session_id
"""

BOT_SESSION_NEW = f"""            from src.chat.utils.utils import is_bot_self as _wa_is_bot_self  # {SELF_MARKER}

            group_info = message.message_info.group_info
            user_info = message.message_info.user_info
            route_key = RouteKeyFactory.from_session_message(message)
            account_id, scope = route_key.account_id, route_key.scope

            add_cfg = message.message_info.additional_config or {{}}
            is_manual_self = (
                message.platform == "whatsapp"
                and bool(add_cfg.get("wa_manual_self"))
                and _wa_is_bot_self(message.platform, user_info.user_id)
                and (not account_id or user_info.user_id == account_id)
            )
            session_user_id = user_info.user_id
            if is_manual_self and group_info is None:
                target_user_id = str(add_cfg.get("platform_io_target_user_id") or "").strip()
                if not target_user_id or _wa_is_bot_self(message.platform, target_user_id):
                    return
                session_user_id = target_user_id

            session_id = SessionUtils.calculate_session_id(
                message.platform,
                user_id=session_user_id,
                group_id=group_info.group_id if group_info else None,
                account_id=account_id,
                scope=scope,
            )

            message.session_id = session_id  # 正确初始化session_id
"""

BOT_ROUTE_OLD = """            # 已注册命令优先进入命令链；普通消息仍需先通过聊天过滤。
            text = message.processed_plain_text or ""
"""

BOT_ROUTE_NEW = f"""            if is_manual_self:  # {SELF_MARKER}
                _ = await chat_manager.get_or_create_session(
                    message.platform,
                    session_user_id,
                    group_info.group_id if group_info else None,
                    account_id=account_id,
                    scope=scope,
                )
                await self.heartflow_message_receiver.process_message(message)
                return

            # 已注册命令优先进入命令链；普通消息仍需先通过聊天过滤。
            text = message.processed_plain_text or ""
"""

PROCESSOR_OLD = """            await MessageUtils.store_message_to_db_async(message)  # 存储消息到数据库
            if chat is not None and not chat_pause_state.is_paused(message.session_id, chat.chat_stream.is_group_session):
                await chat.register_message(message)
            from src.services.memory_flow_service import memory_automation_service

            await memory_automation_service.on_incoming_message(message)
"""

PROCESSOR_NEW = f"""            await MessageUtils.store_message_to_db_async(message)  # 存储消息到数据库
            from src.chat.utils.utils import is_bot_self as _wa_is_bot_self  # {SELF_MARKER}

            _wa_cfg = message.message_info.additional_config or {{}}
            if (
                message.platform == "whatsapp"
                and bool(_wa_cfg.get("wa_manual_self"))
                and _wa_is_bot_self(message.platform, user_id)
                and (not message.account_id or user_id == message.account_id)
            ):
                if chat is not None:
                    await chat.record_manual_self_message(message)
                mes_name = chat_manager.get_session_name(message.session_id) or ("群聊" if group_info else "私聊")
                message_text = message.processed_plain_text or ""
                preview = " ".join(message_text.split())
                if len(preview) > 200:
                    preview = f"{{preview[:200]}}…（共{{len(message_text)}}字，已截断）"
                logger.info(f"[{{mes_name}}] [手动自发]{{userinfo.user_nickname}}: {{preview}}")
                return
            if chat is not None and not chat_pause_state.is_paused(message.session_id, chat.chat_stream.is_group_session):
                await chat.register_message(message)
            from src.services.memory_flow_service import memory_automation_service

            await memory_automation_service.on_incoming_message(message)
"""

RUNTIME_ANCHOR = "    async def register_message(self, message: SessionMessage) -> None:\n"

RUNTIME_METHOD = f'''    async def record_manual_self_message(self, message: SessionMessage) -> None:
        """{SELF_MARKER}: record a human message sent from the bot account and stop stale planning."""
        async with self._message_ingest_lock:
            self._manual_self_seq = getattr(self, "_manual_self_seq", 0) + 1
            if self._has_pending_wait_tool_call():
                wait_msg = self._reasoning_engine._build_wait_completed_message(has_new_messages=True)
                self._chat_history.append(wait_msg)
            pending = self.message_cache[self._last_processed_index :]
            if pending:
                self._last_processed_index = len(self.message_cache)
                for pending_message in pending:
                    history_message = await self._reasoning_engine._build_history_message(pending_message)
                    if history_message is not None:
                        self._chat_history.append(history_message)
                        if self._focus_group is not None:
                            await self._focus_group.register_message(self, pending_message, history_message)
            self._fixed_message_debouncer.consume()
            self._clear_forced_turn_state()
            self._cancel_deferred_message_turn_task()
            self._mark_message_turn_unscheduled()
            # The group scheduler's silence check, armed or already accepted, must not wake a turn for this batch.
            scheduler = self._message_turn_scheduler
            scheduler.close()
            scheduler.consume_silence_trigger()
            if hasattr(scheduler, "_silence_handled_at"):
                scheduler._silence_handled_at = max(scheduler._silence_handled_at, self._last_message_received_at)
            if self._agent_state == self._STATE_WAIT:
                self._enter_stop_state()
            if self._focus_group is not None:
                self._focus_group._pending = [
                    e for e in self._focus_group._pending if getattr(e, "session_id", None) != self.session_id
                ]
                if getattr(self._focus_group, "_wait_session_id", None) == self.session_id:
                    self._focus_group._wait_until = None
                    self._focus_group._wait_session_id = None
            self.append_sent_message_to_chat_history(message, source_kind="guided_reply")
            req = self._planner_interrupt.request()
            if req == "request":
                logger.info(
                    f"{{self.log_prefix}} 收到账号持有人手动消息，已打断当前规划器; 消息编号={{message.message_id}}"
                )

'''

ENGINE_TURN_START_OLD = """                    self._turn_has_visible_reply = False
                    while round_index < self._runtime._max_internal_rounds:
"""

ENGINE_TURN_START_NEW = f"""                    self._turn_has_visible_reply = False
                    self._turn_manual_self_seq = getattr(self._runtime, "_manual_self_seq", 0)  # {SELF_MARKER}
                    while round_index < self._runtime._max_internal_rounds:
"""

ENGINE_AFTER_PLANNER_OLD = """                            should_break_after_action = await self._handle_planner_response_actions(
                                response=planner_response,
                                cycle_detail=cycle_detail,
                                state=state,
                                planner_extra_lines=state.planner_extra_lines,
                            )
                            if should_break_after_action:
                                break
"""

ENGINE_AFTER_PLANNER_NEW = f"""                            if getattr(self._runtime, "_manual_self_seq", 0) != getattr(self, "_turn_manual_self_seq", 0):  # {SELF_MARKER}
                                state.cycle_end = CycleEnd("manual_self_takeover", "账号持有人已手动发送消息，取消本轮规划。")
                                break
                            should_break_after_action = await self._handle_planner_response_actions(
                                response=planner_response,
                                cycle_detail=cycle_detail,
                                state=state,
                                planner_extra_lines=state.planner_extra_lines,
                            )
                            if should_break_after_action or getattr(self._runtime, "_manual_self_seq", 0) != getattr(self, "_turn_manual_self_seq", 0):
                                break
"""


INTERRUPTED_OLD = """        except Exception as exc:
            return DeliveryReceipt(
                internal_message_id=message.message_id,
                route_key=route_key,
                status=DeliveryStatus.FAILED,
                driver_id=self.driver_id,
                driver_kind=self.descriptor.kind,
                error=str(exc),
            )
"""
INTERRUPTED_NEW = f"""        except Exception as exc:
            # {INTERRUPTED_MARKER}: the call was running when the plugin stopped, so it may have been sent.
            if (
                route_key.platform == "whatsapp"
                and getattr(exc, "code", None) == "E_SHUTTING_DOWN"
                and "调用已取消" in str(exc)
            ):
                return DeliveryReceipt(
                    internal_message_id=message.message_id,
                    route_key=route_key,
                    status=DeliveryStatus.SENT,
                    driver_id=self.driver_id,
                    driver_kind=self.descriptor.kind,
                    metadata={{"uncertain": True, "wa_interrupted": True}},
                )
            return DeliveryReceipt(
                internal_message_id=message.message_id,
                route_key=route_key,
                status=DeliveryStatus.FAILED,
                driver_id=self.driver_id,
                driver_kind=self.descriptor.kind,
                error=str(exc),
            )
"""

SEND_ID_IMPORT_OLD = """import hashlib
import time
"""
SEND_ID_IMPORT_NEW = """import hashlib
import secrets
import time
"""
SEND_ID_OLD = """    message_id = f"send_api_{int(current_time * 1000)}"
"""
SEND_ID_NEW = f"""    message_id = f"send_api_{{int(current_time * 1000)}}_{{secrets.token_hex(4)}}"  # {SEND_ID_MARKER}
"""


def _apply_blocks(
    texts: dict[Path, str], path: Path, rel: str, marker: str, replacements: list[tuple[str, str, str]]
) -> None:
    text = texts[path] if path in texts else path.read_text(encoding="utf-8")
    all_applied = all(text.count(new) == 1 for _old, new, _name in replacements)
    if all_applied:
        print(f"{rel}: already patched ({marker})")
        return
    if marker in text:
        sys.exit(f"{rel}: partially patched for {marker}; expected clean or fully patched file")
    for old, _new, name in replacements:
        if text.count(old) != 1:
            sys.exit(f"{rel}: expected the {name} block exactly once; MaiBot changed, update this patch")
    for old, new, _name in replacements:
        text = text.replace(old, new)
    texts[path] = text
    print(f"{rel}: patched ({marker})")


def patch(root: Path) -> None:
    texts: dict[Path, str] = {}  # every patch is checked in memory first, so a late mismatch leaves no file changed
    _apply_blocks(
        texts,
        root / REPLY,
        REPLY,
        MARKER,
        [
            (LOOKUP_OLD, LOOKUP_NEW, "lookup"),
            (QUOTE_OLD, QUOTE_NEW, "quote"),
            (HELPER_ANCHOR, HELPER + HELPER_ANCHOR, "handle_tool"),
        ],
    )
    _apply_blocks(
        texts,
        root / REPLY,
        REPLY,
        SELF_MARKER,
        [
            (REPLY_START_OLD, REPLY_START_NEW, "reply_start"),
            (REPLY_SEND_LOOP_OLD, REPLY_SEND_LOOP_NEW, "reply_send_loop"),
        ],
    )
    _apply_blocks(
        texts,
        root / BOT,
        BOT,
        SELF_MARKER,
        [
            (BOT_SESSION_OLD, BOT_SESSION_NEW, "bot_session"),
            (BOT_ROUTE_OLD, BOT_ROUTE_NEW, "bot_route"),
        ],
    )
    _apply_blocks(
        texts,
        root / PROCESSOR,
        PROCESSOR,
        SELF_MARKER,
        [(PROCESSOR_OLD, PROCESSOR_NEW, "processor")],
    )
    _apply_blocks(
        texts,
        root / RUNTIME,
        RUNTIME,
        SELF_MARKER,
        [(RUNTIME_ANCHOR, RUNTIME_METHOD + RUNTIME_ANCHOR, "runtime_register")],
    )
    _apply_blocks(
        texts,
        root / ENGINE,
        ENGINE,
        SELF_MARKER,
        [
            (ENGINE_TURN_START_OLD, ENGINE_TURN_START_NEW, "engine_turn_start"),
            (ENGINE_AFTER_PLANNER_OLD, ENGINE_AFTER_PLANNER_NEW, "engine_after_planner"),
        ],
    )
    _apply_blocks(texts, root / SEND, SEND, TYPING_MARKER, [(TYPING_OLD, TYPING_NEW, "typing_time")])
    _apply_blocks(
        texts,
        root / REPLY,
        REPLY,
        SANITIZE_MARKER,
        [
            (SANITIZE_IMPORT_OLD, SANITIZE_IMPORT_NEW, "sanitize_import"),
            (SANITIZE_ANCHOR, SANITIZE_HELPER + SANITIZE_ANCHOR, "sanitize_helper"),
            (SANITIZE_CALL_OLD, SANITIZE_CALL_NEW, "sanitize_call"),
        ],
    )
    _apply_blocks(texts, root / SEND, SEND, OWN_TEXT_MARKER, [(OWN_TEXT_OLD, OWN_TEXT_NEW, "own_text")])
    _apply_blocks(
        texts,
        root / FILES,
        FILES,
        FILE_BYTES_MARKER,
        [
            (FILES_LIMIT_ANCHOR, FILES_LIMIT + FILES_LIMIT_ANCHOR, "files_limit"),
            (FILES_SEND_OLD, FILES_SEND_NEW, "files_send"),
        ],
    )
    _apply_blocks(
        texts,
        root / SENDER,
        SENDER,
        FILE_BYTES_MARKER,
        [
            (SENDER_ANCHOR, SENDER_HELPER + SENDER_ANCHOR, "sender_helper"),
            (SENDER_LEGACY_OLD, SENDER_LEGACY_NEW, "sender_legacy"),
            (SENDER_FALLBACK_OLD, SENDER_FALLBACK_NEW, "sender_fallback"),
        ],
    )
    _apply_blocks(
        texts, root / DRIVER, DRIVER, INTERRUPTED_MARKER, [(INTERRUPTED_OLD, INTERRUPTED_NEW, "gateway_error")]
    )
    _apply_blocks(
        texts,
        root / SEND,
        SEND,
        SEND_ID_MARKER,
        [(SEND_ID_IMPORT_OLD, SEND_ID_IMPORT_NEW, "send_id_import"), (SEND_ID_OLD, SEND_ID_NEW, "send_id")],
    )
    for path, text in texts.items():
        path.write_text(text, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    patch(Path(sys.argv[1]))
