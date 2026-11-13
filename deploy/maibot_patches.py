"""Local patches to the pinned MaiBot source. Usage: python maibot_patches.py <MaiBot root>.

Each patch replaces one exact block. If the block is missing (MaiBot changed), the script fails instead of guessing.
Running it twice is safe: an already patched file is left alone.

Patch 1, reply fallback: the planner model sometimes calls `reply` with a msg_id that is not in its context
(made-up aliases such as `m4jqqga`, or `待定`, `last`, or nothing). MaiBot then fails the call with
"未找到要回复的目标消息" and the reply is lost or delayed. With this patch the reply goes to the newest user
message in the chat instead. In a private chat that is always the right message. In a group it may quote the wrong
one, so in a group the fallback reply goes out without a quote (the text is still sent). Focus mode keeps the
original failure, and notifications are never targets.
"""

# ruff: noqa: RUF001  The blocks below match MaiBot's own Chinese punctuation exactly.
import sys
from pathlib import Path

MARKER = "WA adapter patch: reply fallback"
REPLY = "src/maisaka/builtin_tool/reply.py"

LOOKUP_OLD = """    if not target_message_id:
        return tool_ctx.build_failure_result(
            "reply",
            "reply 工具需要提供有效的 `msg_id` 参数。",
        )

    if target_message is None:
        target_message = tool_ctx.runtime.find_source_message_by_id(target_message_id)
    elif target_message.message_id != target_message_id:
        raise ValueError("回复快照的消息 ID 与回复参数不一致")
    if target_message is None:
        return tool_ctx.build_failure_result(
            "reply",
            f"未找到要回复的目标消息，msg_id={to_display_message_id(target_message_id)}",
        )
"""

LOOKUP_NEW = f"""    fallback_without_quote = False  # {MARKER}
    if target_message is None:
        target_message = _resolve_reply_target(tool_ctx.runtime, target_message_id)  # {MARKER}
        if target_message is not None and target_message.message_id != target_message_id:
            logger.warning(
                f"{{tool_ctx.runtime.log_prefix}} reply 的 msg_id 不在上下文中，改为回复最新的用户消息: "
                f"msg_id={{to_display_message_id(target_message_id)!r}}"
            )
            target_message_id = target_message.message_id
            invocation_arguments["msg_id"] = target_message_id
            fallback_without_quote = bool(tool_ctx.runtime.chat_stream.is_group_session)
    elif target_message.message_id != target_message_id:
        raise ValueError("回复快照的消息 ID 与回复参数不一致")
    if target_message is None:
        if not target_message_id:
            return tool_ctx.build_failure_result(
                "reply",
                "reply 工具需要提供有效的 `msg_id` 参数。",
            )
        return tool_ctx.build_failure_result(
            "reply",
            f"未找到要回复的目标消息，msg_id={{to_display_message_id(target_message_id)}}",
        )
"""

QUOTE_OLD = """    set_quote, quote_probability = await _resolve_reply_quote(tool_ctx, first_text, target_message, bot_user_id)
"""

QUOTE_NEW = """    if fallback_without_quote:
        set_quote, quote_probability = False, 0.0
    else:
        set_quote, quote_probability = await _resolve_reply_quote(tool_ctx, first_text, target_message, bot_user_id)
"""

HELPER_ANCHOR = "async def handle_tool(\n"

HELPER = f'''def _resolve_reply_target(runtime: Any, target_message_id: str) -> Optional[SessionMessage]:
    """{MARKER}. The message with this id, else the newest user message in the chat, else None.

    No fallback in Focus mode: there one planner sees several chats, and an id from another chat must not turn into
    a reply in this one. Notifications are skipped, as the planner itself skips them as reply targets.
    """

    if target_message_id:
        found = runtime.find_source_message_by_id(target_message_id)
        if found is not None:
            return found
    if getattr(runtime, "_focus_group", None) is not None:
        return None
    for history_message in reversed(runtime._chat_history):
        if (
            isinstance(history_message, SessionBackedMessage)
            and history_message.source_kind == "user"
            and history_message.message_id
            and not history_message.original_message.is_notify
        ):
            return history_message.original_message
    return None


'''


def patch(root: Path) -> None:
    path = root / REPLY
    text = path.read_text(encoding="utf-8")
    if MARKER in text:
        print(f"{REPLY}: already patched")
        return
    for block, name in ((LOOKUP_OLD, "lookup"), (QUOTE_OLD, "quote"), (HELPER_ANCHOR, "handle_tool")):
        if text.count(block) != 1:
            sys.exit(f"{REPLY}: expected the {name} block exactly once; MaiBot changed, update this patch")
    text = text.replace(LOOKUP_OLD, LOOKUP_NEW).replace(QUOTE_OLD, QUOTE_NEW)
    text = text.replace(HELPER_ANCHOR, HELPER + HELPER_ANCHOR)
    path.write_text(text, encoding="utf-8", newline="\n")
    print(f"{REPLY}: patched")


if __name__ == "__main__":
    patch(Path(sys.argv[1]))
