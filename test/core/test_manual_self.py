"""Core gate tests for deploy/maibot_patches.py Patch 2: manual self-messages from the bot's WhatsApp account.

Verifies against MaiBot's real (patched) ChatBot.receive_message, HeartFCMessageReceiver.process_message,
MaisakaHeartFlowChatting.record_manual_self_message, MaisakaHeartFlowChatting.append_sent_message_to_chat_history,
reply._execute_reply, and patch idempotency.
"""

import asyncio
import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import MethodType, SimpleNamespace
from typing import Any

import pytest
from maim_message import MessageBase

from src.chat.heart_flow import heartflow_message_processor
from src.chat.message_receive import bot as bot_module
from src.chat.message_receive.message import SessionMessage
from src.common.data_models.message_component_data_model import MessageSequence, TextComponent
from src.common.data_models.reply_generation_data_models import ReplyGenerationResult
from src.common.utils.utils_message import MessageUtils
from src.common.utils.utils_session import SessionUtils
from src.config.config import global_config
from src.maisaka.builtin_tool import reply
from src.maisaka.builtin_tool.context import PostProcessedReplyMessage
from src.maisaka.context.messages import SessionBackedMessage
from src.maisaka.quote import ReplyQuoteCounter
from src.maisaka.runtime import MaisakaHeartFlowChatting, PlannerInterruptController
from src.maisaka.scenes.group.scheduling import GroupTurnScheduler
from src.platform_io.route_key_factory import RouteKeyFactory
from src.services import send_service

BOT = "900@s.whatsapp.net"
HUMAN_LID = "321@lid"
A = "120363000001@g.us"
ROOT = Path(__file__).resolve().parents[2]
MANUAL_SELF_METHOD = "record_manual_self_message"


def manual_frames() -> list[dict[str, Any]]:
    """Real manual fromMe group and DM frames produced by the Node adapter."""
    cmd = ["node", "--import", "./test/guard.ts", "test/core/bridge.ts"]
    payload = json.dumps({"op": "manual_self"}) + "\n"
    proc = subprocess.run(cmd, cwd=ROOT, input=payload, capture_output=True, text=True, encoding="utf-8", check=True)
    result: list[dict[str, Any]] = json.loads(proc.stdout.splitlines()[0])["frames"]
    return result


def to_session(frame: dict[str, Any]) -> SessionMessage:
    base = MessageBase.from_dict(frame)
    route = RouteKeyFactory.from_message_dict({**frame, "platform": base.message_info.platform})
    msg: SessionMessage = SessionMessage.from_maim_message(base, route_key=route)
    return msg


def _make_user_msg(grp_frame: dict[str, Any], mid: str, text: str) -> SessionMessage:
    frame = {
        **grp_frame,
        "message_info": {
            **grp_frame["message_info"],
            "message_id": mid,
            "user_info": {"platform": "whatsapp", "user_id": "111@s.whatsapp.net", "user_nickname": "阿岚"},
            "additional_config": {"platform_io_account_id": BOT},
        },
        "message_segment": {"type": "seglist", "data": [{"type": "text", "data": text}]},
    }
    msg = to_session(frame)
    msg.session_id = "s-grp"
    msg.processed_plain_text = text
    return msg


@pytest.mark.asyncio
async def test_manual_self_dm_routes_to_peer_session_without_clobbering_peer_identity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(global_config.bot, "platforms", [f"whatsapp:{BOT}"])
    _, dm_frame = manual_frames()
    msg = to_session(dm_frame)

    created_sessions: list[tuple[str, str, str | None]] = []
    registered_in_chat_manager: list[str] = []
    forwarded_to_receiver: list[SessionMessage] = []

    async def fake_get_or_create(
        platform: str,
        user_id: str,
        group_id: str | None = None,
        **_kwargs: Any,
    ) -> SimpleNamespace:
        created_sessions.append((platform, user_id, group_id))
        return SimpleNamespace(session_id="ok")

    async def fake_process(message: SessionMessage) -> None:
        forwarded_to_receiver.append(message)

    monkeypatch.setattr("src.chat.message_receive.bot.chat_manager.get_or_create_session", fake_get_or_create)
    monkeypatch.setattr(
        "src.chat.message_receive.bot.chat_manager.register_message",
        lambda m: registered_in_chat_manager.append(m.message_id),
    )

    chat_bot = bot_module.ChatBot()

    async def noop_hook(_name: str, message: SessionMessage) -> tuple[SimpleNamespace, SessionMessage]:
        return SimpleNamespace(aborted=False), message

    async def noop_notice(_message: SessionMessage) -> bool:
        return False

    monkeypatch.setattr(chat_bot, "_invoke_message_hook", noop_hook)
    monkeypatch.setattr(chat_bot, "handle_notice_message", noop_notice)
    monkeypatch.setattr(chat_bot.heartflow_message_receiver, "process_message", fake_process)

    await chat_bot.receive_message(msg)

    expected_sid = SessionUtils.calculate_session_id("whatsapp", user_id=HUMAN_LID, group_id=None, account_id=BOT)
    assert msg.session_id == expected_sid
    assert created_sessions == [("whatsapp", HUMAN_LID, None)]
    assert not registered_in_chat_manager, "must not overwrite peer DM nickname via chat_manager.register_message"
    assert len(forwarded_to_receiver) == 1

    # A self-to-self DM (missing platform_io_target_user_id) is dropped cleanly.
    self_dm = to_session(dm_frame)
    self_dm.message_info.additional_config.pop("platform_io_target_user_id", None)
    await chat_bot.receive_message(self_dm)
    assert len(forwarded_to_receiver) == 1

    # Unmarked message without wa_manual_self does not take the manual self shortcut.
    unmarked = to_session(dm_frame)
    unmarked.message_info.additional_config.pop("wa_manual_self", None)
    await chat_bot.receive_message(unmarked)
    assert registered_in_chat_manager == [unmarked.message_id]


@pytest.mark.asyncio
async def test_heartflow_receiver_records_manual_self_without_triggering_register_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(global_config.bot, "platforms", [f"whatsapp:{BOT}"])
    grp_frame, _ = manual_frames()
    msg = to_session(grp_frame)
    msg.session_id = SessionUtils.calculate_session_id("whatsapp", user_id=BOT, group_id=A, account_id=BOT)
    msg.processed_plain_text = "我亲自回复群里"

    stored: list[tuple[str, str, str]] = []
    recorded_manual: list[str] = []
    registered_user: list[str] = []

    async def fake_store(m: SessionMessage) -> None:
        stored.append((m.session_id, m.message_info.user_info.user_id, m.message_id))

    class FakeChat:
        chat_stream = SimpleNamespace(is_group_session=True)

        async def record_manual_self_message(self, m: SessionMessage) -> None:
            recorded_manual.append(m.message_id)

        async def register_message(self, m: SessionMessage) -> None:
            registered_user.append(m.message_id)

    async def fake_get_chat(_sid: str) -> FakeChat:
        return FakeChat()

    monkeypatch.setattr(MessageUtils, "store_message_to_db_async", fake_store)
    monkeypatch.setattr(
        "src.chat.heart_flow.heartflow_message_processor.heartflow_manager.get_or_create_heartflow_chat", fake_get_chat
    )
    monkeypatch.setattr(
        "src.chat.heart_flow.heartflow_message_processor.chat_manager.get_session_name", lambda _sid: "测试群A"
    )

    receiver: Any = heartflow_message_processor.HeartFCMessageReceiver()  # type: ignore[no-untyped-call]
    await receiver.process_message(msg)

    assert stored == [(msg.session_id, BOT, msg.message_id)]
    assert recorded_manual == [msg.message_id]
    assert not registered_user, "manual self message must never schedule a bot reply turn"


@pytest.mark.asyncio
async def test_record_manual_self_resolves_wait_flushes_pending_and_uses_real_history_append() -> None:
    grp_frame, _ = manual_frames()
    manual_msg = to_session(grp_frame)
    manual_msg.session_id = "s-grp"
    manual_msg.processed_plain_text = "我亲自回复群里"
    pending_user = _make_user_msg(grp_frame, "u-pending", "有人在吗")

    interrupt_flag = asyncio.Event()
    controller = PlannerInterruptController()
    controller.bind(interrupt_flag)
    calls: list[str] = []

    async def build_user_history(m: SessionMessage) -> SessionBackedMessage:
        return SessionBackedMessage.from_session_message(
            m, raw_message=m.raw_message, visible_text=m.processed_plain_text or "", source_kind="user"
        )

    def build_wait_done(*, has_new_messages: bool) -> SimpleNamespace:
        calls.append(f"wait_done:{has_new_messages}")
        return SimpleNamespace(message_id="wait-done", source_kind="wait")

    def enter_stop() -> None:
        rt._agent_state = "stop"  # pylint: disable=protected-access
        calls.append("stop_wait")

    rt: Any = SimpleNamespace(
        session_id="s-grp",
        log_prefix="[test]",
        _STATE_WAIT="wait",
        _STATE_STOP="stop",
        _focus_group=None,
        _message_ingest_lock=asyncio.Lock(),
        _manual_self_seq=0,
        message_cache=[pending_user],
        _last_processed_index=0,
        _chat_history=[],
        _quote_counter=ReplyQuoteCounter("s-grp"),
        _agent_state="wait",
        _planner_interrupt=controller,
        _fixed_message_debouncer=SimpleNamespace(consume=lambda: calls.append("debouncer")),
        _reasoning_engine=SimpleNamespace(
            _build_history_message=build_user_history,
            _build_wait_completed_message=build_wait_done,
        ),
        _has_pending_wait_tool_call=lambda: True,
        _is_focus_mode_active_for_current_chat=lambda: False,
        _schedule_sent_image_recognition=lambda _m: None,
        _emit_monitor_message_sent=lambda **_kw: None,
        _clear_forced_turn_state=lambda: calls.append("clear_forced"),
        _cancel_deferred_message_turn_task=lambda: calls.append("cancel_deferred"),
        _mark_message_turn_unscheduled=lambda: calls.append("unschedule"),
        _enter_stop_state=enter_stop,
        _message_turn_scheduler=SimpleNamespace(close=lambda: None, consume_silence_trigger=lambda: False),
        _last_message_received_at=0.0,
    )
    rt.append_sent_message_to_chat_history = MethodType(
        MaisakaHeartFlowChatting.append_sent_message_to_chat_history, rt
    )
    method_name = "record_manual_self_message"
    record_fn = getattr(MaisakaHeartFlowChatting, method_name)
    await record_fn(rt, manual_msg)

    assert rt._manual_self_seq == 1  # pylint: disable=protected-access
    assert rt._last_processed_index == 1  # pylint: disable=protected-access
    history = rt._chat_history  # pylint: disable=protected-access
    assert [m.message_id for m in history] == ["wait-done", "u-pending", manual_msg.message_id]
    assert [m.source_kind for m in history] == ["wait", "user", "guided_reply"]
    assert interrupt_flag.is_set()
    assert rt._agent_state == "stop"  # pylint: disable=protected-access
    assert calls == ["wait_done:True", "debouncer", "clear_forced", "cancel_deferred", "unschedule", "stop_wait"]


@pytest.mark.asyncio
async def test_a_manual_message_cancels_a_pending_group_silence_wake() -> None:
    """f24's group scheduler can wake a planner turn when the chat goes quiet. After the owner answered, neither the
    armed silence check nor an already accepted silence wake may start a turn for that batch."""
    grp_frame, _ = manual_frames()
    manual_msg = to_session(grp_frame)
    manual_msg.session_id = "s-grp"
    manual_msg.processed_plain_text = "我亲自回复群里"
    rt: Any = SimpleNamespace(
        session_id="s-grp",
        log_prefix="[test]",
        _running=True,
        _STATE_WAIT="wait",
        _STATE_RUNNING="running",
        _focus_group=None,
        _message_ingest_lock=asyncio.Lock(),
        _manual_self_seq=0,
        message_cache=[],
        _last_processed_index=0,
        _chat_history=[],
        _quote_counter=ReplyQuoteCounter("s-grp"),
        _agent_state="stop",
        _message_turn_scheduled=False,
        _last_message_received_at=1_700_000_000.0,
        _planner_interrupt=PlannerInterruptController(),
        _fixed_message_debouncer=SimpleNamespace(consume=lambda: None),
        _has_pending_wait_tool_call=lambda: False,
        _is_focus_mode_active_for_current_chat=lambda: False,
        _is_reply_frequency_silent=lambda: False,
        _schedule_sent_image_recognition=lambda _m: None,
        _emit_monitor_message_sent=lambda **_kw: None,
        _clear_forced_turn_state=lambda: None,
        _cancel_deferred_message_turn_task=lambda: None,
        _mark_message_turn_unscheduled=lambda: None,
    )
    rt.append_sent_message_to_chat_history = MethodType(
        MaisakaHeartFlowChatting.append_sent_message_to_chat_history, rt
    )
    scheduler = GroupTurnScheduler(rt)
    rt._message_turn_scheduler = scheduler  # pylint: disable=protected-access
    silence = asyncio.create_task(asyncio.sleep(3600))
    scheduler._silence_task = silence  # pylint: disable=protected-access
    scheduler._silence_triggered = True  # pylint: disable=protected-access

    record_fn = getattr(MaisakaHeartFlowChatting, MANUAL_SELF_METHOD)  # added by the patch, unknown to mypy
    await record_fn(rt, manual_msg)
    await asyncio.sleep(0)

    assert silence.cancelled()
    assert not scheduler.consume_silence_trigger(), "the reasoning loop would start a turn for the answered batch"
    scheduler._arm_silence_check()  # pylint: disable=protected-access
    assert scheduler._silence_task is None, "the answered batch must not arm a new silence check"  # pylint: disable=protected-access


def _reply_stub_setup(
    monkeypatch: pytest.MonkeyPatch,
    rt: Any,
    on_generate: Any,
    sent_counter: list[int],
) -> None:
    def make_ext(**_: Any) -> Any:
        async def prepare(_: Any) -> None:
            return None

        return SimpleNamespace(
            reply_id="r1", extra_prompt="", targets={}, parameters={}, reply_message_id="", prepare=prepare
        )

    async def generate(**_: Any) -> Any:
        on_generate()
        res = ReplyGenerationResult()
        res.completion.response_text = "stale bot reply"
        return True, res

    async def post_process(text: str, **_: Any) -> list[PostProcessedReplyMessage]:
        return [PostProcessedReplyMessage(sequence=MessageSequence([TextComponent(text)]))]

    async def quote(*_: Any) -> tuple[bool, float]:
        return False, 0.0

    async def fake_send(**_: Any) -> Any:
        sent_counter.append(1)
        return SimpleNamespace(message_id="out1")

    monkeypatch.setattr(reply, "get_reply_extensions", lambda _c: {})
    monkeypatch.setattr(reply, "ReplyExtensionExecution", make_ext)
    monkeypatch.setattr(
        reply,
        "replyer_manager",
        SimpleNamespace(get_replyer=lambda **_: SimpleNamespace(generate_reply_with_context=generate)),
    )
    monkeypatch.setattr(reply, "_resolve_reply_quote", quote)
    monkeypatch.setattr(send_service, "_send_to_target_with_message", fake_send)
    rt._post_process = post_process  # pylint: disable=protected-access


@pytest.mark.asyncio
async def test_reply_tool_aborts_on_takeover_before_entry_or_mid_generation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    grp_frame, _ = manual_frames()
    user_msg = _make_user_msg(grp_frame, "u1", "在吗")
    backed = SessionBackedMessage.from_session_message(
        user_msg, raw_message=user_msg.raw_message, visible_text="在吗", source_kind="user"
    )
    rt: Any = SimpleNamespace(
        log_prefix="[test]",
        session_id="s1",
        _focus_group=None,
        _manual_self_seq=0,
        _reasoning_engine=SimpleNamespace(_turn_manual_self_seq=0),
        chat_stream=SimpleNamespace(platform="whatsapp", is_group_session=True, group_id=A, user_id="u"),
        _chat_history=[backed],
        build_reply_history=None,
        find_source_message_by_id=lambda mid: user_msg if mid == user_msg.message_id else None,
        record_planner_reply=lambda: None,
        _update_stage_status=lambda *_: None,
    )
    sent: list[int] = []
    _reply_stub_setup(monkeypatch, rt, lambda: setattr(rt, "_manual_self_seq", rt._manual_self_seq + 1), sent)  # pylint: disable=protected-access

    def unused(_: dict[str, Any]) -> Any:
        raise AssertionError("attachments are not used")

    ctx: Any = SimpleNamespace(
        runtime=rt,
        build_failure_result=lambda _t, m, **_: SimpleNamespace(success=False, error=m),
        build_success_result=lambda *_, **__: SimpleNamespace(success=True),
        post_process_reply_message_items_async=rt._post_process,  # pylint: disable=protected-access
    )
    # Case 1: takeover happens while Replyer is generating.
    outcome: Any = await reply._execute_reply(  # pylint: disable=protected-access
        ctx,
        {"msg_id": user_msg.message_id, "chat_anlyze": "test"},
        call_id="c1",
        bot_user_id=BOT,
        start_attachment_resolution=unused,
    )
    assert not outcome.success
    assert "手动回复" in outcome.error
    assert not sent

    # Case 2: takeover happened after planner returned, before _execute_reply started.
    _reply_stub_setup(monkeypatch, rt, lambda: None, sent)
    ctx.post_process_reply_message_items_async = rt._post_process  # pylint: disable=protected-access
    outcome2: Any = await reply._execute_reply(  # pylint: disable=protected-access
        ctx,
        {"msg_id": user_msg.message_id, "chat_anlyze": "test"},
        call_id="c2",
        bot_user_id=BOT,
        start_attachment_resolution=unused,
    )
    assert not outcome2.success
    assert "手动回复" in outcome2.error
    assert not sent


def test_maibot_patches_script_is_idempotent_on_target_tree(tmp_path: Path) -> None:
    spec = importlib.util.spec_from_file_location("maibot_patches_check", ROOT / "deploy" / "maibot_patches.py")
    assert spec is not None
    assert spec.loader is not None
    mod: Any = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    src_root = Path(os.environ.get("MAIBOT_ROOT", "/opt/MaiBot"))
    targets = [mod.REPLY, mod.BOT, mod.PROCESSOR, mod.RUNTIME, mod.ENGINE, mod.SEND, mod.SENDER, mod.FILES, mod.DRIVER]
    for rel in targets:
        dst = tmp_path / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src_root / rel, dst)

    before = {rel: (tmp_path / rel).read_bytes() for rel in targets}
    mod.patch(tmp_path)
    after = {rel: (tmp_path / rel).read_bytes() for rel in targets}
    assert after == before, "running patch() on an already-patched tree must leave all files byte-identical"


def test_a_late_patch_mismatch_leaves_every_file_untouched(tmp_path: Path) -> None:
    """The last block of the last patch no longer matches: the script stops before it writes any file."""
    spec = importlib.util.spec_from_file_location("maibot_patches_late", ROOT / "deploy" / "maibot_patches.py")
    assert spec is not None
    assert spec.loader is not None
    mod: Any = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    src_root = Path(os.environ.get("MAIBOT_ROOT", "/opt/MaiBot"))
    targets = [mod.REPLY, mod.BOT, mod.PROCESSOR, mod.RUNTIME, mod.ENGINE, mod.SEND, mod.SENDER, mod.FILES, mod.DRIVER]
    for rel in targets:
        dst = tmp_path / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        pristine = subprocess.run(["git", "-C", str(src_root), "show", f"HEAD:{rel}"], capture_output=True, check=True)
        dst.write_bytes(pristine.stdout)
    sender_file = tmp_path / mod.SENDER
    sender_text = sender_file.read_text(encoding="utf-8")
    assert sender_text.count(mod.SENDER_FALLBACK_OLD) == 1
    sender_file.write_text(sender_text.replace(mod.SENDER_FALLBACK_OLD, "# MaiBot changed here\n"), encoding="utf-8")

    before = {rel: (tmp_path / rel).read_bytes() for rel in targets}
    with pytest.raises(SystemExit, match="sender_fallback"):
        mod.patch(tmp_path)
    after = {rel: (tmp_path / rel).read_bytes() for rel in targets}
    assert after == before, "no file may change when any block fails to match"


def test_a_duplicated_replacement_block_is_not_already_patched(tmp_path: Path) -> None:
    """A tree that holds a replacement block twice is not a clean patched tree: the script stops without writing."""
    spec = importlib.util.spec_from_file_location("maibot_patches_dup", ROOT / "deploy" / "maibot_patches.py")
    assert spec is not None
    assert spec.loader is not None
    mod: Any = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    src_root = Path(os.environ.get("MAIBOT_ROOT", "/opt/MaiBot"))
    targets = [mod.REPLY, mod.BOT, mod.PROCESSOR, mod.RUNTIME, mod.ENGINE, mod.SEND, mod.SENDER, mod.FILES, mod.DRIVER]
    for rel in targets:
        dst = tmp_path / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src_root / rel, dst)
    send_file = tmp_path / mod.SEND
    send_text = send_file.read_text(encoding="utf-8")
    assert send_text.count(mod.OWN_TEXT_NEW) == 1
    send_file.write_text(send_text.replace(mod.OWN_TEXT_NEW, mod.OWN_TEXT_NEW * 2), encoding="utf-8")

    before = {rel: (tmp_path / rel).read_bytes() for rel in targets}
    with pytest.raises(SystemExit, match="partially patched"):
        mod.patch(tmp_path)
    after = {rel: (tmp_path / rel).read_bytes() for rel in targets}
    assert after == before
