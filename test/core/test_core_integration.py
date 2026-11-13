"""Core integration gate: pinned MaiBot code paths with the real adapter. Only transports are faked.

Inbound: adapter frames -> actual MessageBase -> RouteKeyFactory -> SessionMessage.
Outbound: actual PlatformIOManager legacy routing from configured bot.platforms -> LegacyPlatformDriver ->
send_prepared_message_to_platform -> fake maim_message transport -> adapter -> fake WhatsApp socket.
"""

import json
import subprocess
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from maim_message import MessageBase

import src.chat.message_receive.uni_message_sender as sender
from src.chat.message_receive.message import SessionMessage
from src.chat.utils import utils as chat_utils
from src.common.data_models.message_component_data_model import AtComponent, ReplyComponent, TextComponent
from src.config.config import global_config
from src.platform_io.manager import PlatformIOManager
from src.platform_io.route_key_factory import RouteKeyFactory
from src.platform_io.types import DeliveryStatus, RouteKey

BOT = "900@s.whatsapp.net"
HUMAN = "111@s.whatsapp.net"
A = "120363000001@g.us"
B = "120363000002@g.us"
C = "120363000003@g.us"
REPLY_TEXT = "鲸鱼收到！"  # noqa: RUF001  Chinese punctuation on purpose
ROOT = Path(__file__).resolve().parents[2]
Json = dict[str, Any]


class AdapterBridge:
    """Runs test/core/bridge.ts: the real Node adapter behind a line-based JSON pipe."""

    def __init__(self) -> None:
        # Closed in close(); the fixture owns its lifetime.
        self.p = subprocess.Popen(  # pylint: disable=consider-using-with
            ["node", "--import", "./test/guard.ts", "test/core/bridge.ts"],
            cwd=ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )

    def call(self, **req: Any) -> Json:
        assert self.p.stdin is not None
        assert self.p.stdout is not None
        self.p.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
        self.p.stdin.flush()
        result: Json = json.loads(self.p.stdout.readline())
        return result

    def close(self) -> None:
        assert self.p.stdin is not None
        self.p.stdin.close()
        self.p.wait(timeout=10)


class FakeTransport:
    """Stands in for the maim_message socket write and records what MaiBot sent."""

    def __init__(self) -> None:
        self.captured: list[Json] = []

    async def send_message(self, message_base: MessageBase) -> bool:
        self.captured.append(message_base.to_dict())
        return True


@pytest.fixture
def bridge() -> Iterator[AdapterBridge]:
    b = AdapterBridge()
    yield b
    b.close()


@pytest.fixture
def configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(global_config.bot, "platforms", [f"whatsapp:{BOT}"])


def to_session(frame: Json) -> tuple[SessionMessage, RouteKey]:
    base = MessageBase.from_dict(frame)
    route = RouteKeyFactory.from_message_dict({**frame, "platform": base.message_info.platform})
    return SessionMessage.from_maim_message(base, route_key=route), route


def assert_tampered_copies_rejected(bridge: AdapterBridge, captured: Json) -> None:
    """The same MaiBot-built frame, tampered: another account, another receiver group, an unlisted group."""
    info = captured["message_info"]
    tampered: list[Json] = [
        {**captured, "account_id": "901@s.whatsapp.net", "message_info": {**info, "message_id": "t1"}},
        {**captured, "message_info": {**info, "message_id": "t2", "receiver_info": {"group_info": {"group_id": B}}}},
        {**captured, "message_info": {**info, "message_id": "t3", "group_info": {**info["group_info"], "group_id": C}}},
    ]
    for frame in tampered:
        assert bridge.call(op="deliver", frame=frame)["sends"] == [], frame["message_info"]["message_id"]


@pytest.mark.usefixtures("configured")
def test_inbound_frames_become_session_messages(bridge: AdapterBridge, monkeypatch: pytest.MonkeyPatch) -> None:
    warnings: list[str] = []
    monkeypatch.setattr("src.platform_io.route_key_factory.logger.warning", warnings.append)
    frames = bridge.call(op="inbound")["frames"]
    assert len(frames) == 3
    (msg, route), (cmd, _), (quoted, _) = (to_session(f) for f in frames)
    assert route == RouteKey("whatsapp", BOT)
    assert not warnings, "top-level account_id is used, so no legacy routing warning"
    assert (msg.platform, msg.account_id, msg.message_id) == ("whatsapp", BOT, frames[0]["message_info"]["message_id"])
    group_info = msg.message_info.group_info
    assert group_info is not None
    assert group_info.group_id == A
    assert msg.message_info.user_info.user_id == HUMAN
    assert [type(c) for c in msg.raw_message.components] == [TextComponent]

    reply, at, text = cmd.raw_message.components
    assert isinstance(reply, ReplyComponent)
    assert reply.target_message_id == frames[0]["message_info"]["message_id"]
    assert isinstance(at, AtComponent)
    assert at.target_user_id == BOT == cmd.account_id, "a mention of the bot equals the bot's own identity"
    assert isinstance(text, TextComponent)
    assert text.text == "@999 你好"
    assert cmd.message_info.user_info.user_id == HUMAN, "LID sender resolved through verified participantAlt"
    (qtext,) = quoted.raw_message.components
    assert isinstance(qtext, TextComponent)
    assert qtext.text == "[回复了一条作者未核验的消息: 旧话] 回应", "an unknown quote keeps its text as plain text"


@pytest.mark.usefixtures("configured")
def test_bot_platforms_registers_identity_and_legacy_route() -> None:
    assert chat_utils.get_configured_bot_accounts() == {"whatsapp": BOT}


@pytest.mark.asyncio
@pytest.mark.usefixtures("configured")
async def test_outbound_via_actual_broker_and_legacy_driver(
    bridge: AdapterBridge, monkeypatch: pytest.MonkeyPatch
) -> None:
    inbound = bridge.call(op="inbound")["frames"]
    incoming, _ = to_session(inbound[1])

    # A reply shaped like MaiBot's own: bot is the sender, same group, reply + at + text.
    out: Json = {
        "message_info": {
            "platform": "whatsapp",
            "message_id": "mai-core-1",
            "time": inbound[1]["message_info"]["time"],
            "group_info": {"platform": "whatsapp", "group_id": A, "group_name": "测试群A"},
            "user_info": {"platform": "whatsapp", "user_id": BOT, "user_nickname": "小鲸"},
            "additional_config": {},
        },
        "message_segment": {
            "type": "seglist",
            "data": [
                {"type": "reply", "data": incoming.message_id},
                {"type": "at", "data": HUMAN},
                {"type": "text", "data": REPLY_TEXT},
            ],
        },
    }
    reply = SessionMessage.from_maim_message(MessageBase.from_dict(out), route_key=RouteKey("whatsapp", BOT))
    await reply.process()  # UniversalMessageSender runs this before the legacy driver
    route = RouteKeyFactory.from_session_message(reply)
    assert route == RouteKey("whatsapp", BOT)

    transport = FakeTransport()
    monkeypatch.setattr(sender, "get_global_api", lambda: transport)

    manager = PlatformIOManager()
    await manager.ensure_send_pipeline_ready()
    assert [d.driver_id for d in manager.resolve_drivers(route)] == ["legacy.send.whatsapp"]
    assert manager.resolve_drivers(RouteKey("whatsapp", "901@s.whatsapp.net")) == [], "other account not routed"

    batch = await manager.send_message(reply, route)
    assert [r.status for r in batch.receipts] == [DeliveryStatus.SENT], [r.error for r in batch.receipts]
    assert len(transport.captured) == 1
    result = bridge.call(op="deliver", frame=transport.captured[0])
    expected_text = "@321 " + REPLY_TEXT
    assert result["sends"] == [
        {"group": A, "content": {"text": expected_text, "mentions": ["321@lid"]}, "quoted": "cmd"},
    ]
    assert result["frames"] == [], "no message_id_echo: MaiBot renames only its database copy, not the planner history"

    assert_tampered_copies_rejected(bridge, transport.captured[0])
    await manager.stop()


@pytest.mark.asyncio
@pytest.mark.usefixtures("configured")
async def test_private_chat_round_trip(bridge: AdapterBridge, monkeypatch: pytest.MonkeyPatch) -> None:
    """A DM becomes a private SessionMessage, and MaiBot's private reply reaches the jid the person wrote from."""
    (frame,) = bridge.call(op="dm")["frames"]
    incoming, route = to_session(frame)
    assert route == RouteKey("whatsapp", BOT)
    assert incoming.message_info.group_info is None
    assert incoming.message_info.user_info.user_id == HUMAN, "LID chat resolved through remoteJidAlt"

    # Shaped like send_service output for a private stream: the bot is the sender, the person is the target.
    out: Json = {
        "message_info": {
            "platform": "whatsapp",
            "message_id": "mai-core-dm",
            "time": frame["message_info"]["time"],
            "user_info": {"platform": "whatsapp", "user_id": BOT, "user_nickname": "小鲸"},
            "additional_config": {"platform_io_target_user_id": HUMAN},
        },
        "message_segment": {
            "type": "seglist",
            "data": [{"type": "reply", "data": incoming.message_id}, {"type": "text", "data": REPLY_TEXT}],
        },
    }
    reply = SessionMessage.from_maim_message(MessageBase.from_dict(out), route_key=RouteKey("whatsapp", BOT))
    await reply.process()
    transport = FakeTransport()
    monkeypatch.setattr(sender, "get_global_api", lambda: transport)
    manager = PlatformIOManager()
    await manager.ensure_send_pipeline_ready()
    batch = await manager.send_message(reply, RouteKey("whatsapp", BOT))
    assert [r.status for r in batch.receipts] == [DeliveryStatus.SENT], [r.error for r in batch.receipts]
    assert len(transport.captured) == 1
    captured = transport.captured[0]
    assert captured["message_info"]["receiver_info"]["user_info"]["user_id"] == HUMAN
    result = bridge.call(op="deliver", frame=captured)
    assert result["sends"] == [{"group": "321@lid", "content": {"text": REPLY_TEXT}, "quoted": "dm1"}]

    # The same reply aimed at someone who never wrote to the bot is refused.
    info = captured["message_info"]
    stranger = {**info, "message_id": "t4", "receiver_info": {"user_info": {"user_id": "222@s.whatsapp.net"}}}
    assert bridge.call(op="deliver", frame={**captured, "message_info": stranger})["sends"] == []
    await manager.stop()


@pytest.mark.asyncio
async def test_without_bot_platforms_no_whatsapp_route(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(global_config.bot, "platforms", [])
    manager = PlatformIOManager()
    await manager.ensure_send_pipeline_ready()
    assert manager.resolve_drivers(RouteKey("whatsapp", BOT)) == []
    await manager.stop()
