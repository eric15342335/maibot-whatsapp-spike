"""deploy/maibot_patches.py, reply fallback: a reply whose msg_id is not in the planner history goes to the newest
user message instead of failing with 未找到要回复的目标消息. Runs MaiBot's real (patched) reply tool code.
In a group the fallback reply is sent without a quote, because the newest message may be from someone else.
An empty msg_id keeps upstream's reply without a target, unless the bot already answered the newest message."""

import asyncio
import copy
import json
import subprocess
from datetime import datetime
from pathlib import Path
from types import MethodType, SimpleNamespace
from typing import Any

import pytest
from maim_message import MessageBase

from src.chat.message_receive.message import SessionMessage
from src.common.data_models.message_component_data_model import MessageSequence, ReplyComponent, TextComponent
from src.common.data_models.reply_generation_data_models import ReplyGenerationResult
from src.maisaka.builtin_tool import reply
from src.maisaka.builtin_tool.context import PostProcessedReplyMessage
from src.maisaka.context.messages import InternalContextMessage, SessionBackedMessage
from src.maisaka.runtime import MaisakaHeartFlowChatting
from src.platform_io.route_key_factory import RouteKeyFactory
from src.services import send_service

ROOT = Path(__file__).resolve().parents[2]
ANSWERED = "最新的消息已经回复过了。在出现新消息之前，不要再回复。"  # noqa: RUF001


class Reached(Exception):
    """Raised where the reply tool starts its extensions, after target lookup. Carries the id it would reply to."""

    def __init__(self, reply_message_id: str) -> None:
        super().__init__(reply_message_id)
        self.reply_message_id = reply_message_id


def inbound_messages() -> list[SessionMessage]:
    """Two real inbound frames from the adapter, turned into SessionMessages the way MaiBot does."""
    out = subprocess.run(
        ["node", "--import", "./test/guard.ts", "test/core/bridge.ts"],
        cwd=ROOT,
        input=json.dumps({"op": "inbound"}) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    ).stdout
    messages = []
    for frame in json.loads(out.splitlines()[0])["frames"]:
        base = MessageBase.from_dict(frame)
        route = RouteKeyFactory.from_message_dict({**frame, "platform": base.message_info.platform})
        messages.append(SessionMessage.from_maim_message(base, route_key=route))
    return messages


def backed(message: SessionMessage, source_kind: str = "user") -> SessionBackedMessage:
    return SessionBackedMessage.from_session_message(
        message, raw_message=message.raw_message, visible_text="x", source_kind=source_kind
    )


def bot_reply(template: SessionMessage, quoting: str = "") -> SessionBackedMessage:
    """A bot reply in the history, quoting the message with this id, or with no quote when `quoting` is empty."""
    message = copy.deepcopy(template)
    message.message_id = f"{template.message_id}-bot"
    components: list[Any] = [ReplyComponent(quoting)] if quoting else []
    message.raw_message = MessageSequence([*components, TextComponent("好")])
    return backed(message, source_kind="guided_reply")


def internal_task(task_id: str = "subagent_result:t1") -> InternalContextMessage:
    """An internal task in the history, such as a finished subagent or a plugin proactive task."""
    return InternalContextMessage(
        raw_message=MessageSequence([TextComponent("任务结束")]),
        visible_text="任务结束",
        timestamp=datetime.now(),
        message_id=task_id,
        source_kind="subagent_result",
    )


class FakeRuntime:
    """Only what the reply tool touches before it starts reply extensions."""

    log_prefix = "[test]"
    session_id = "s1"

    def __init__(self, history: list[Any], focus: bool = False, group: bool = True) -> None:
        self.chat_stream = SimpleNamespace(platform="whatsapp", is_group_session=group, group_id="g", user_id="u")
        self._chat_history = history
        self._focus_group = object() if focus else None
        self.find_source_message_by_id = MethodType(MaisakaHeartFlowChatting.find_source_message_by_id, self)


def stop_at_extensions(*_: Any, reply_message_id: str, **__: Any) -> None:
    raise Reached(reply_message_id)


@pytest.fixture(autouse=True)
def no_extensions(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(reply, "get_reply_extensions", lambda _context: {})
    monkeypatch.setattr(reply, "ReplyExtensionExecution", stop_at_extensions)


def unused(_: dict[str, Any]) -> Any:
    raise AssertionError("attachments are not resolved before target lookup")


async def run(runtime: FakeRuntime, msg_id: str) -> Any:
    ctx: Any = SimpleNamespace(
        runtime=runtime, build_failure_result=lambda tool, msg: SimpleNamespace(success=False, error=msg)
    )
    args = {"msg_id": msg_id, "chat_anlyze": "test"}
    return await reply._execute_reply(  # pylint: disable=protected-access
        ctx, args, call_id="c1", bot_user_id="900@s.whatsapp.net", start_attachment_resolution=unused
    )


async def target_of(runtime: FakeRuntime, msg_id: str) -> str:
    """The id the reply goes to; an empty string is upstream's reply without a target."""
    with pytest.raises(Reached) as reached:
        await run(runtime, msg_id)
    return reached.value.reply_message_id


@pytest.mark.asyncio
async def test_a_known_msg_id_is_used_as_given() -> None:
    first, second, *_ = inbound_messages()
    assert await target_of(FakeRuntime([backed(first), backed(second)]), first.message_id) == first.message_id


@pytest.mark.asyncio
@pytest.mark.parametrize("msg_id", ["m4jqqga", "待定", "last"])
async def test_unknown_msg_id_replies_to_the_newest_user_message(msg_id: str) -> None:
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(first, source_kind="guided_reply"), backed(second)]
    assert await target_of(FakeRuntime(history), msg_id) == second.message_id


@pytest.mark.asyncio
async def test_an_empty_msg_id_before_any_bot_answer_is_a_reply_without_a_target() -> None:
    """Upstream 5ae38c000: an empty msg_id speaks to the chat. The patch keeps that while nothing answers the newest
    user message, and does not turn it into a fallback reply to that message."""
    first, second, *_ = inbound_messages()
    history = [backed(first), bot_reply(first, quoting=first.message_id), backed(second)]
    assert await target_of(FakeRuntime(history), "") == ""
    assert await target_of(FakeRuntime([]), "") == ""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("msg_id", "error"),
    [("m4jqqga", "未找到要回复的目标消息，msg_id=m4jqqga"), ("", ANSWERED)],  # noqa: RUF001
)
async def test_no_fallback_once_the_bot_spoke_after_the_newest_user_message(msg_id: str, error: str) -> None:
    """The newest user message may already be answered, so the model must pick a msg_id itself or stay silent."""
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), backed(first, source_kind="guided_reply")]
    assert (await run(FakeRuntime(history), msg_id)).error == error


@pytest.mark.asyncio
async def test_a_bot_reply_quoting_an_older_message_does_not_block_the_fallback() -> None:
    """A speaks, B speaks, the bot answers A with a quote: B is still unanswered, so an unknown msg_id falls back to B
    and an empty one still speaks to the chat. Once the bot replies without a quote after B, that reply may be the
    answer to B, so there is no fallback and an empty msg_id is refused."""
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), bot_reply(first, quoting=first.message_id)]
    assert await target_of(FakeRuntime(history), "m4jqqga") == second.message_id
    assert await target_of(FakeRuntime(history), "") == ""
    history.append(bot_reply(first))
    assert (await run(FakeRuntime(history), "m4jqqga")).error.startswith("未找到要回复的目标消息")
    assert (await run(FakeRuntime(history), "")).error == ANSWERED


@pytest.mark.asyncio
async def test_a_bot_reply_quoting_the_newest_user_message_blocks_the_fallback() -> None:
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), bot_reply(first, quoting=second.message_id)]
    assert (await run(FakeRuntime(history), "m4jqqga")).error.startswith("未找到要回复的目标消息")
    assert (await run(FakeRuntime(history), "")).error == ANSWERED


@pytest.mark.asyncio
async def test_an_empty_msg_id_is_refused_in_focus_mode_too_once_answered() -> None:
    """The guard only refuses, so it is safe in Focus mode, where the fallback itself stays off."""
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), bot_reply(first)]
    assert (await run(FakeRuntime(history, focus=True), "")).error == ANSWERED
    assert await target_of(FakeRuntime([backed(first)], focus=True), "") == ""


@pytest.mark.asyncio
async def test_a_newer_internal_task_lets_an_empty_msg_id_speak_but_stops_the_fallback() -> None:
    """The bot answered the newest user message, then a subagent finished: an empty msg_id may report the result.
    An unknown msg_id does not fall back to the older user message. Once the bot spoke after the task, the task is
    answered too."""
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), bot_reply(first), internal_task()]
    assert await target_of(FakeRuntime(history), "") == ""
    assert (await run(FakeRuntime(history), "m4jqqga")).error.startswith("未找到要回复的目标消息")
    history.append(bot_reply(first))
    assert (await run(FakeRuntime(history), "")).error == ANSWERED


@pytest.mark.asyncio
async def test_an_internal_task_id_is_a_reply_without_a_target_until_answered() -> None:
    """Upstream turns an id of internal context into a reply without a target. Once the bot spoke after the task, the
    same id is refused like an empty one, so the result is not announced twice."""
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), bot_reply(first, quoting=second.message_id), internal_task()]
    assert await target_of(FakeRuntime(history), "subagent_result:t1") == ""
    history.append(bot_reply(first))
    assert (await run(FakeRuntime(history), "subagent_result:t1")).error == ANSWERED


@pytest.mark.asyncio
async def test_the_id_of_a_message_answered_without_a_quote_is_refused() -> None:
    """Retrying with the id of the newest message after an unquoted answer would send a duplicate that upstream's
    duplicate reminder cannot see. A message answered with a quote keeps upstream's path, which reminds the replyer."""
    first, second, *_ = inbound_messages()
    unquoted = [backed(first), backed(second), bot_reply(first)]
    assert (await run(FakeRuntime(unquoted), second.message_id)).error == ANSWERED
    assert await target_of(FakeRuntime(unquoted), first.message_id) == first.message_id
    quoted = [backed(first), backed(second), bot_reply(first, quoting=second.message_id)]
    assert await target_of(FakeRuntime(quoted), second.message_id) == second.message_id


def test_the_refusal_does_not_invite_a_retry_with_a_msg_id() -> None:
    assert "msg_id" not in ANSWERED
    assert "新消息" in ANSWERED


@pytest.mark.asyncio
async def test_notifications_are_never_the_fallback_target() -> None:
    first, second, *_ = inbound_messages()
    second.is_notify = True
    assert await target_of(FakeRuntime([backed(first), backed(second)]), "m4jqqga") == first.message_id


@pytest.mark.asyncio
async def test_original_errors_when_there_is_nothing_to_fall_back_to() -> None:
    first = inbound_messages()[0]
    assert (await run(FakeRuntime([]), "m4jqqga")).error == "未找到要回复的目标消息，msg_id=m4jqqga"  # noqa: RUF001
    bot_only = FakeRuntime([backed(first, source_kind="guided_reply")])
    assert (await run(bot_only, "m4jqqga")).error.startswith("未找到要回复的目标消息")
    # Focus mode: an id from another chat must not become a reply here.
    focus = FakeRuntime([backed(first)], focus=True)
    assert (await run(focus, "m4jqqga")).error.startswith("未找到要回复的目标消息")


class Sent:
    """What the send path received."""

    def __init__(self) -> None:
        self.set_reply: list[bool] = []
        self.reply_message_id: list[str] = []
        self.quote_decisions = 0
        self.texts: list[str] = []
        self.outcome: Any = None


def run_to_send(
    monkeypatch: pytest.MonkeyPatch, runtime: FakeRuntime, msg_id: str, normal_quote: bool, generated: str = "ok"
) -> Sent:
    """Run the reply tool through to the send call. MaiBot's own quote decision is replaced by a fixed answer, so a
    test can tell the normal decision apart from the forced no-quote. `generated` is the replyer model's raw text."""
    sent = Sent()

    class Extensions:
        reply_id = "r1"
        extra_prompt = ""

        def __init__(self, **_: Any) -> None:
            self.targets: dict[str, Any] = {}
            self.parameters: dict[str, Any] = {}
            self.reply_message_id = ""

        async def prepare(self, _: Any) -> None:
            return None

    class Replyer:
        async def generate_reply_with_context(self, **_: Any) -> Any:
            result = ReplyGenerationResult()
            result.completion.response_text = generated
            return True, result

    async def post_process(text: str, **_: Any) -> list[PostProcessedReplyMessage]:
        return [PostProcessedReplyMessage(sequence=MessageSequence([TextComponent(text)]))]

    async def quote(_ctx: Any, _text: str, target: Any, _bot: str) -> tuple[bool, float]:
        if target is None:  # as upstream: a reply without a target never quotes
            return False, 0.0
        sent.quote_decisions += 1
        return normal_quote, 0.5

    async def send(**kwargs: Any) -> Any:
        sent.set_reply.append(kwargs["set_reply"])
        target = kwargs["reply_message"]
        sent.reply_message_id.append(target.message_id if target is not None else "")
        components = kwargs["message_sequence"].components
        sent.texts.append("".join(c.text for c in components if isinstance(c, TextComponent)))
        return SimpleNamespace(message_id="out1")

    runtime.record_planner_reply = lambda: None  # type: ignore[attr-defined]
    runtime._update_stage_status = lambda *_: None  # type: ignore[attr-defined]  # pylint: disable=protected-access
    runtime.build_reply_history = None  # type: ignore[attr-defined]
    monkeypatch.setattr(reply, "ReplyExtensionExecution", Extensions)
    monkeypatch.setattr(reply, "replyer_manager", SimpleNamespace(get_replyer=lambda **_: Replyer()))
    monkeypatch.setattr(reply, "_resolve_reply_quote", quote)
    monkeypatch.setattr(send_service, "_send_to_target_with_message", send)
    ctx: Any = SimpleNamespace(
        runtime=runtime,
        build_failure_result=lambda tool, msg, **_: SimpleNamespace(success=False, error=msg),
        build_success_result=lambda *_, **__: SimpleNamespace(success=True),
        post_process_reply_message_items_async=post_process,
    )
    args = {"msg_id": msg_id, "chat_anlyze": "test"}
    sent.outcome = asyncio.run(
        reply._execute_reply(  # pylint: disable=protected-access
            ctx, args, call_id="c1", bot_user_id="900@s.whatsapp.net", start_attachment_resolution=unused
        )
    )
    return sent


def test_group_fallback_sends_without_a_quote(monkeypatch: pytest.MonkeyPatch) -> None:
    first, second, *_ = inbound_messages()
    sent = run_to_send(monkeypatch, FakeRuntime([backed(first), backed(second)], group=True), "m4jqqga", True)
    assert sent.outcome.success, sent.outcome
    assert sent.set_reply == [False]
    assert sent.quote_decisions == 0
    assert sent.reply_message_id == [second.message_id]


@pytest.mark.parametrize("group", [True, False])
def test_an_unanswered_empty_msg_id_sends_without_a_target_or_quote(
    monkeypatch: pytest.MonkeyPatch, group: bool
) -> None:
    first, second, *_ = inbound_messages()
    sent = run_to_send(monkeypatch, FakeRuntime([backed(first), backed(second)], group=group), "", True)
    assert sent.outcome.success, sent.outcome
    assert sent.set_reply == [False]
    assert sent.quote_decisions == 0
    assert sent.reply_message_id == [""]
    assert sent.texts == ["ok"]


def test_an_answered_empty_msg_id_sends_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    first, second, *_ = inbound_messages()
    runtime = FakeRuntime([backed(first), backed(second), bot_reply(first, quoting=second.message_id)])
    sent = run_to_send(monkeypatch, runtime, "", True)
    assert not sent.outcome.success
    assert sent.outcome.error == ANSWERED
    assert not sent.texts


@pytest.mark.parametrize("normal_quote", [True, False])
def test_private_fallback_keeps_the_normal_quote_decision(monkeypatch: pytest.MonkeyPatch, normal_quote: bool) -> None:
    first, second, *_ = inbound_messages()
    runtime = FakeRuntime([backed(first), backed(second)], group=False)
    sent = run_to_send(monkeypatch, runtime, "m4jqqga", normal_quote)
    assert sent.outcome.success, sent.outcome
    assert sent.set_reply == [normal_quote]
    assert sent.quote_decisions == 1
    assert sent.reply_message_id == [second.message_id]


@pytest.mark.parametrize("normal_quote", [True, False])
def test_group_with_a_valid_msg_id_keeps_the_normal_quote_decision(
    monkeypatch: pytest.MonkeyPatch, normal_quote: bool
) -> None:
    first, second, *_ = inbound_messages()
    runtime = FakeRuntime([backed(first), backed(second)], group=True)
    sent = run_to_send(monkeypatch, runtime, first.message_id, normal_quote)
    assert sent.outcome.success, sent.outcome
    assert sent.set_reply == [normal_quote]
    assert sent.quote_decisions == 1
    assert sent.reply_message_id == [first.message_id]


def test_the_reply_sanitizer_runs_before_the_send(monkeypatch: pytest.MonkeyPatch) -> None:
    """Patch 5 is wired in: the replyer's raw text is cleaned before it is split and sent."""
    first, second, *_ = inbound_messages()
    runtime = FakeRuntime([backed(first), backed(second)], group=True)
    sent = run_to_send(monkeypatch, runtime, first.message_id, False, generated="草稿</think>[图片]真正的回复")
    assert sent.outcome.success, sent.outcome
    assert sent.texts == ["真正的回复"]


def test_an_all_junk_reply_is_a_reply_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    first, second, *_ = inbound_messages()
    runtime = FakeRuntime([backed(first), backed(second)], group=True)
    junk = "<tool_call>当前想法：只输出回复内容"  # noqa: RUF001
    sent = run_to_send(monkeypatch, runtime, first.message_id, False, generated=junk)
    assert not sent.outcome.success
    assert sent.outcome.error == "回复内容清理后为空：只有推理、工具调用、提示词回显或媒体占位符"  # noqa: RUF001
    assert not sent.texts


@pytest.mark.asyncio
async def test_the_fallback_warning_names_the_chosen_target_by_stanza_id_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """The full message key holds the chat and sender ids (phone numbers), so only its last part is logged."""
    first, second, *_ = inbound_messages()
    warnings: list[str] = []
    monkeypatch.setattr(reply.logger, "warning", warnings.append)
    assert await target_of(FakeRuntime([backed(first), backed(second)]), "m4jqqga") == second.message_id
    assert len(warnings) == 1
    assert "m4jqqga" in warnings[0]
    *chat_parts, stanza_id = second.message_id.split("|")
    assert chat_parts, "the message key has chat parts before the stanza id"
    assert f"target={stanza_id}" in warnings[0]
    assert all(part not in warnings[0] for part in chat_parts if part)


def test_the_reply_tool_spec_keeps_msg_id_optional() -> None:
    """An empty msg_id is meaningful upstream (a reply without a target), so the spec is left as upstream wrote it."""
    schema = reply.get_tool_spec().parameters_schema
    assert schema is not None
    assert "minLength" not in schema["properties"]["msg_id"]
    assert "msg_id" not in schema.get("required", [])
