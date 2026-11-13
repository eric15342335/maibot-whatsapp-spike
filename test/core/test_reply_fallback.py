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
    """Raised when the reply tool gets past target lookup, so the test needs no replyer or LLM."""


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
    """Only what the reply tool touches before generation. session_id marks the point after target lookup."""

    log_prefix = "[test]"

    def __init__(self, history: list[Any]) -> None:
        self._chat_history = history
        self.find_source_message_by_id = MethodType(MaisakaHeartFlowChatting.find_source_message_by_id, self)

    @property
    def session_id(self) -> str:
        raise Reached


def tool_ctx(history: list[Any]) -> Any:
    return SimpleNamespace(
        runtime=FakeRuntime(history),
        build_failure_result=lambda tool, msg: SimpleNamespace(success=False, error=msg),
    )


def unused(_: dict[str, Any]) -> Any:
    raise AssertionError("attachments are not resolved before target lookup")


async def run(history: list[Any], msg_id: str) -> Any:
    args = {"msg_id": msg_id, "reply_reference": "test"}
    return await reply._execute_reply(  # pylint: disable=protected-access
        tool_ctx(history), args, call_id="c1", bot_user_id="900@s.whatsapp.net", start_attachment_resolution=unused
    )


def test_resolve_target_prefers_the_named_message_then_the_newest_user_message() -> None:
    first, second, *_ = inbound_messages()
    history = [backed(first), backed(second), backed(second, source_kind="guided_reply")]
    # Added by the patch. mypy reads the unpatched MaiBot, which lacks it.
    resolve = reply._resolve_reply_target  # type: ignore[attr-defined]  # pylint: disable=protected-access,no-member
    runtime = FakeRuntime(history)
    assert resolve(runtime, first.message_id) is first
    for bad in ("m4jqqga", "待定", "last", ""):
        assert resolve(runtime, bad) is second, bad
    assert resolve(FakeRuntime([backed(first, source_kind="guided_reply")]), "m4jqqga") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("msg_id", ["m4jqqga", "待定", "last", ""])
async def test_unknown_msg_id_reaches_generation_instead_of_failing(msg_id: str) -> None:
    first = inbound_messages()[0]
    with pytest.raises(Reached):
        await run([backed(first)], msg_id)


@pytest.mark.asyncio
async def test_no_user_message_still_fails_with_the_original_errors() -> None:
    assert (await run([], "m4jqqga")).error == "未找到要回复的目标消息，msg_id=m4jqqga"  # noqa: RUF001
    assert (await run([], "")).error == "reply 工具需要提供有效的 `msg_id` 参数。"
