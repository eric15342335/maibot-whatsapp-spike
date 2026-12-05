"""Local patches to the pinned MaiBot source. Usage: python maibot_patches.py <MaiBot root>.

Each patch replaces exact blocks. If a block is missing (MaiBot changed) or partially applied, the script fails
instead of guessing. Running it twice on a fully patched tree is safe and idempotent.

Patch 1, reply fallback and takeover guard:
- The planner model sometimes calls `reply` with a msg_id that is not in its context (made-up aliases such as
  `m4jqqga`, or `待定`, `last`, or nothing). MaiBot then fails the call with "未找到要回复的目标消息" and the reply is
  lost or delayed. With this patch the reply goes to the newest user message in the chat instead. In a private chat
  that is always the right message. In a group it may quote the wrong one, so in a group the fallback reply goes out
  without a quote (the text is still sent). Focus mode keeps the original failure, and notifications are never targets.
- Tracks a per-session `_manual_self_seq` counter across the full planner turn (`reasoning_engine.py`) and reply send
  loop (`reply.py`). If the account owner manually sends a message from the bot's WhatsApp account at any point between
  turn start and final segment send, the turn stops and stale replies abort before sending.

Patch 2, manual self-message ingestion (`bot.py`, `heartflow_message_processor.py`, `runtime.py`, `reasoning_engine.py`):
- Messages explicitly marked `wa_manual_self` on platform `whatsapp` from the routed bot account are routed to the real
  group or private peer session (using `additional_config.platform_io_target_user_id` for private chats), stored in the
  database, and appended to Maisaka's live history as `guided_reply` without scheduling a bot reply turn.
- Any pending `wait` tool call is cleanly resolved before appending history, pending user messages in `message_cache`
  move into history chronologically before the manual message, Focus-mode pending entries/waits for that chat are
  cleared, and in-flight planner requests are interrupted.

Patch 3, private-network image embeddings (`openai_compat.py`): By default, MaiBot sends image bytes to an embedding
provider only over HTTPS, or over plain HTTP to `localhost` or a loopback IP address. In this deployment, the embedding
server runs on the Docker host at a private address (`172.17.0.1`), which the maibot container cannot reach over
loopback. This patch allows plain HTTP to any IP address that Python's `ipaddress` module treats as private: loopback,
the private IPv4 ranges (10.0.0.0/8, 172.16.0.0/12, and 192.168.0.0/16), link-local addresses, IPv6 unique local
addresses, and a few reserved ranges. Hostnames other than `localhost` and public IP addresses still require HTTPS.
As a result, a provider base URL set in the WebUI can send unencrypted images to any machine on the host's private
networks or Docker bridges, and anyone who can monitor those networks can read them.

Patch 4, typing time (`send_service.py`): MaiBot waits as if typing before each send, timed on the message's plain text,
which includes the full text of a quoted message. A one-character reply to a long message waited many seconds. The wait
now uses only the reply's own text.
"""

# ruff: noqa: E501, RUF001  The blocks below match MaiBot's own lines and Chinese punctuation exactly.
import sys
from pathlib import Path

MARKER = "WA adapter patch: reply fallback"
SELF_MARKER = "WA adapter patch: manual self message"

REPLY = "src/maisaka/builtin_tool/reply.py"
BOT = "src/chat/message_receive/bot.py"
PROCESSOR = "src/chat/heart_flow/heartflow_message_processor.py"
RUNTIME = "src/maisaka/runtime.py"
ENGINE = "src/maisaka/reasoning_engine.py"
COMPAT = "src/llm_models/openai_compat.py"
EMBED_MARKER = "WA adapter patch: private-network image embeddings"
SEND = "src/services/send_service.py"
TYPING_MARKER = "WA adapter patch: typing time from own text"

TYPING_OLD = """        typing_time = calculate_typing_time(
            input_string=message.processed_plain_text or "",
"""
TYPING_NEW = f"""        typed_text = "".join(c.text for c in components if isinstance(c, TextComponent)).strip()  # {TYPING_MARKER}
        typing_time = calculate_typing_time(
            input_string=typed_text or message.processed_plain_text or "",
"""

TRANSPORT_OLD = """        if address is not None and address.is_loopback:
            return
"""
TRANSPORT_NEW = """        # WA adapter patch: private-network image embeddings
        if address is not None and address.is_private:
            return
"""

REPLY_START_OLD = """    invocation_arguments = deepcopy(arguments)
"""

REPLY_START_NEW = f"""    _wa_engine = getattr(tool_ctx.runtime, "_reasoning_engine", None)  # {SELF_MARKER}
    manual_self_seq_before = getattr(_wa_engine, "_turn_manual_self_seq", getattr(tool_ctx.runtime, "_manual_self_seq", 0))
    invocation_arguments = deepcopy(arguments)
"""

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

ENGINE_TURN_START_OLD = """                    round_index = 0
                    while round_index < self._runtime._max_internal_rounds:
"""

ENGINE_TURN_START_NEW = f"""                    self._turn_manual_self_seq = getattr(self._runtime, "_manual_self_seq", 0)  # {SELF_MARKER}
                    round_index = 0
                    while round_index < self._runtime._max_internal_rounds:
"""

ENGINE_AFTER_PLANNER_OLD = """                            should_break_after_action = await self._handle_planner_response_actions(
                                response=state.response,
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
                                response=state.response,
                                cycle_detail=cycle_detail,
                                state=state,
                                planner_extra_lines=state.planner_extra_lines,
                            )
                            if should_break_after_action or getattr(self._runtime, "_manual_self_seq", 0) != getattr(self, "_turn_manual_self_seq", 0):
                                break
"""


def _apply_blocks(path: Path, rel: str, marker: str, replacements: list[tuple[str, str, str]]) -> None:
    text = path.read_text(encoding="utf-8")
    all_applied = all(new in text for _old, new, _name in replacements)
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
    path.write_text(text, encoding="utf-8", newline="\n")
    print(f"{rel}: patched ({marker})")


def patch(root: Path) -> None:
    _apply_blocks(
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
        root / REPLY,
        REPLY,
        SELF_MARKER,
        [
            (REPLY_START_OLD, REPLY_START_NEW, "reply_start"),
            (REPLY_SEND_LOOP_OLD, REPLY_SEND_LOOP_NEW, "reply_send_loop"),
        ],
    )
    _apply_blocks(
        root / BOT,
        BOT,
        SELF_MARKER,
        [
            (BOT_SESSION_OLD, BOT_SESSION_NEW, "bot_session"),
            (BOT_ROUTE_OLD, BOT_ROUTE_NEW, "bot_route"),
        ],
    )
    _apply_blocks(
        root / PROCESSOR,
        PROCESSOR,
        SELF_MARKER,
        [(PROCESSOR_OLD, PROCESSOR_NEW, "processor")],
    )
    _apply_blocks(
        root / RUNTIME,
        RUNTIME,
        SELF_MARKER,
        [(RUNTIME_ANCHOR, RUNTIME_METHOD + RUNTIME_ANCHOR, "runtime_register")],
    )
    _apply_blocks(
        root / ENGINE,
        ENGINE,
        SELF_MARKER,
        [
            (ENGINE_TURN_START_OLD, ENGINE_TURN_START_NEW, "engine_turn_start"),
            (ENGINE_AFTER_PLANNER_OLD, ENGINE_AFTER_PLANNER_NEW, "engine_after_planner"),
        ],
    )
    _apply_blocks(root / COMPAT, COMPAT, EMBED_MARKER, [(TRANSPORT_OLD, TRANSPORT_NEW, "image_transport")])
    _apply_blocks(root / SEND, SEND, TYPING_MARKER, [(TYPING_OLD, TYPING_NEW, "typing_time")])


if __name__ == "__main__":
    patch(Path(sys.argv[1]))
