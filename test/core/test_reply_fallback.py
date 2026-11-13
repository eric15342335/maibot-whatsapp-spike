"""deploy/maibot_patches.py, reply fallback: a reply whose msg_id is not in the planner history goes to the newest
user message instead of failing with 未找到要回复的目标消息. Runs MaiBot's real (patched) reply tool code.
In a group the fallback reply is sent without a quote, because the newest message may be from someone else."""

import asyncio
import json
import subprocess
from pathlib import Path
from types import MethodType, SimpleNamespace
from typing import Any

import pytest
from maim_message import MessageBase

from src.chat.message_receive.message import SessionMessage
from src.common.data_models.message_component_data_model import MessageSequence, TextComponent
from src.common.data_models.reply_generation_data_models import ReplyGenerationResult
from src.maisaka.builtin_tool import reply
from src.maisaka.builtin_tool.context import PostProcessedReplyMessage
from src.maisaka.context.messages import SessionBackedMessage
from src.maisaka.runtime import MaisakaHeartFlowChatting
from src.platform_io.route_key_factory import RouteKeyFactory
from src.services import send_service

ROOT = Path(__file__).resolve().parents[2]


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
    args = {"msg_id": msg_id, "reply_reference": "test"}
    return await reply._execute_reply(  # pylint: disable=protected-access
        ctx, args, call_id="c1", bot_user_id="900@s.whatsapp.net", start_attachment_resolution=unused
    )


async def target_of(runtime: FakeRuntime, msg_id: str) -> str:
    with pytest.raises(Reached) as reached:
        await run(runtime, msg_id)
    return reached.value.reply_message_id


@pytest.mark.asyncio
async def test_a_known_msg_id_is_used_as_given() -> None:
    first, second, *_ = inbound_messages()
    assert await target_of(FakeRuntime([backed(first), backed(second)]), first.message_id) == first.message_id


@pytest.mark.asyncio
@pytest.mark.parametrize("msg_id", ["m4jqqga", "待定", "last", ""])
async def test_unknown_msg_id_replies_to_the_newest_user_message(msg_id: str) -> None:
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), backed(first, source_kind="guided_reply")]
    assert await target_of(FakeRuntime(history), msg_id) == second.message_id


@pytest.mark.asyncio
async def test_notifications_are_never_the_fallback_target() -> None:
    first, second, *_ = inbound_messages()
    second.is_notify = True
    assert await target_of(FakeRuntime([backed(first), backed(second)]), "m4jqqga") == first.message_id


@pytest.mark.asyncio
async def test_original_errors_when_there_is_nothing_to_fall_back_to() -> None:
    first = inbound_messages()[0]
    assert (await run(FakeRuntime([]), "m4jqqga")).error == "未找到要回复的目标消息，msg_id=m4jqqga"  # noqa: RUF001
    assert (await run(FakeRuntime([]), "")).error == "reply 工具需要提供有效的 `msg_id` 参数。"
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


def run_to_send(monkeypatch: pytest.MonkeyPatch, runtime: FakeRuntime, msg_id: str, normal_quote: bool) -> Sent:
    """Run the reply tool through to the send call. MaiBot's own quote decision is replaced by a fixed answer, so a
    test can tell the normal decision apart from the forced no-quote."""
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
            result.completion.response_text = "ok"
            return True, result

    async def post_process(text: str, **_: Any) -> list[PostProcessedReplyMessage]:
        return [PostProcessedReplyMessage(sequence=MessageSequence([TextComponent(text)]))]

    async def quote(*_: Any) -> tuple[bool, float]:
        sent.quote_decisions += 1
        return normal_quote, 0.5

    async def send(**kwargs: Any) -> Any:
        sent.set_reply.append(kwargs["set_reply"])
        sent.reply_message_id.append(kwargs["reply_message"].message_id)
        return SimpleNamespace(message_id="out1")

    runtime.record_planner_reply = lambda: None  # type: ignore[attr-defined]
    runtime._update_stage_status = lambda *_: None  # type: ignore[attr-defined]  # pylint: disable=protected-access
    runtime.build_retro_reply_history = None  # type: ignore[attr-defined]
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
    args = {"msg_id": msg_id, "reply_reference": "test"}
    outcome = asyncio.run(
        reply._execute_reply(  # pylint: disable=protected-access
            ctx, args, call_id="c1", bot_user_id="900@s.whatsapp.net", start_attachment_resolution=unused
        )
    )
    assert outcome.success, getattr(outcome, "error", "")
    return sent


def test_group_fallback_sends_without_a_quote(monkeypatch: pytest.MonkeyPatch) -> None:
    first, second, *_ = inbound_messages()
    sent = run_to_send(monkeypatch, FakeRuntime([backed(first), backed(second)], group=True), "m4jqqga", True)
    assert sent.set_reply == [False]
    assert sent.quote_decisions == 0
    assert sent.reply_message_id == [second.message_id]


@pytest.mark.parametrize("normal_quote", [True, False])
def test_private_fallback_keeps_the_normal_quote_decision(monkeypatch: pytest.MonkeyPatch, normal_quote: bool) -> None:
    first, second, *_ = inbound_messages()
    runtime = FakeRuntime([backed(first), backed(second)], group=False)
    sent = run_to_send(monkeypatch, runtime, "m4jqqga", normal_quote)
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
    assert sent.set_reply == [normal_quote]
    assert sent.quote_decisions == 1
    assert sent.reply_message_id == [first.message_id]
