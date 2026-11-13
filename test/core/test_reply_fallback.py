"""deploy/maibot_patches.py, reply fallback: a reply whose msg_id is not in the planner history goes to the newest
user message instead of failing with 未找到要回复的目标消息. Runs MaiBot's real (patched) reply tool code."""

import json
import subprocess
from pathlib import Path
from types import MethodType, SimpleNamespace
from typing import Any

import pytest
from maim_message import MessageBase

from src.chat.message_receive.message import SessionMessage
from src.maisaka.builtin_tool import reply
from src.maisaka.context.messages import SessionBackedMessage
from src.maisaka.runtime import MaisakaHeartFlowChatting
from src.platform_io.route_key_factory import RouteKeyFactory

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
    chat_stream = SimpleNamespace(platform="whatsapp", is_group_session=True, group_id="g", user_id="u")

    def __init__(self, history: list[Any], focus: bool = False) -> None:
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
