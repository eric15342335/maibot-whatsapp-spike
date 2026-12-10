"""Core integration gate: pinned MaiBot code paths with the real adapter. Only transports are faked.

Inbound: adapter frames -> actual MessageBase -> RouteKeyFactory -> SessionMessage.
Outbound: actual PlatformIOManager legacy routing from configured bot.platforms -> LegacyPlatformDriver ->
send_prepared_message_to_platform -> fake maim_message transport -> adapter -> fake WhatsApp socket.
"""

import base64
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
from src.common.data_models.message_component_data_model import (
    AtComponent,
    EmojiComponent,
    FileComponent,
    ImageComponent,
    ReplyComponent,
    TextComponent,
    VoiceComponent,
)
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
        assert self.p.stdout is not None
        try:
            self.p.stdin.close()
            rc = self.p.wait(timeout=10)
            assert rc == 0, f"bridge exited with status {rc}"
        except subprocess.TimeoutExpired:
            self.p.kill()
            self.p.wait(timeout=5)
            raise
        finally:
            self.p.stdout.close()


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
    assert text.text == "你好", "the at segment carries the mention, so the raw @<number> token is gone"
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


def _build_media_outbound(mid: str, now_t: float, seg: Json, label: str) -> SessionMessage:
    out: Json = {
        "message_info": {
            "platform": "whatsapp",
            "message_id": mid,
            "time": now_t,
            "group_info": {"platform": "whatsapp", "group_id": A, "group_name": "测试群A"},
            "user_info": {"platform": "whatsapp", "user_id": BOT, "user_nickname": "小鲸"},
            "additional_config": {},
        },
        "message_segment": {"type": "seglist", "data": [seg]},
    }
    reply_msg: SessionMessage = SessionMessage.from_maim_message(
        MessageBase.from_dict(out), route_key=RouteKey("whatsapp", BOT)
    )
    reply_msg.processed_plain_text = label
    return reply_msg


def _decode_inbound_media(frames: list[Json]) -> tuple[str, str]:
    assert len(frames) == 2
    (img_msg, _), (stk_msg, _) = (to_session(f) for f in frames)
    img_comp, cap_comp = img_msg.raw_message.components
    assert isinstance(img_comp, ImageComponent)
    assert img_comp.binary_data.startswith(b"\x89PNG\r\n\x1a\n")
    assert isinstance(cap_comp, TextComponent)
    assert cap_comp.text == "看图"
    (emoji_comp,) = stk_msg.raw_message.components
    assert isinstance(emoji_comp, EmojiComponent)
    assert emoji_comp.binary_data[:4] == b"RIFF"
    assert emoji_comp.binary_data[8:12] == b"WEBP"
    return (
        base64.b64encode(img_comp.binary_data).decode(),
        base64.b64encode(emoji_comp.binary_data).decode(),
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("configured")
async def test_disappearing_view_once_voice_video_and_document_parse_as_maibot_components(
    bridge: AdapterBridge,
) -> None:
    """Every attachment kind the adapter forwards is one MaiBot's own parser accepts, and processes to plain text."""
    frames = bridge.call(op="attachments")["frames"]
    assert len(frames) == 6
    msgs = [to_session(f)[0] for f in frames]
    comps = [m.raw_message.components for m in msgs]
    (text,), (image,), (voice,), (video, video_cap), (doc, doc_cap), (big, big_cap) = comps
    assert isinstance(text, TextComponent)
    assert text.text == "bot test"
    assert isinstance(image, ImageComponent)
    assert image.binary_data.startswith(b"\x89PNG")
    assert isinstance(voice, VoiceComponent)
    assert voice.binary_data == b"OggS voice-note"
    assert isinstance(video, FileComponent)
    assert isinstance(video_cap, TextComponent)
    assert (video.name, video.mime_type, video.size, video_cap.text) == ("video", "video/mp4", "14", "看片")
    assert base64.b64decode(video.base64_data) == b"ftypmp42 video"
    assert isinstance(doc, FileComponent)
    assert isinstance(doc_cap, TextComponent)
    assert (doc.name, doc.mime_type, doc_cap.text) == ("报告.pdf", "application/pdf", "请看")
    assert base64.b64decode(doc.base64_data) == b"%PDF-1.7 document"
    assert isinstance(big, FileComponent)
    assert isinstance(big_cap, TextComponent)
    assert (big.name, big.size, big.base64_data, big_cap.text) == ("video", str(17 * 1024 * 1024), "", "太大")
    for m in msgs:
        await m.process(enable_heavy_media_analysis=False, enable_voice_transcription=False)
    plain = [m.processed_plain_text or "" for m in msgs]
    assert plain[2] == "[语音消息]"
    assert plain[3].startswith("[文件] video")
    assert "报告.pdf" in plain[4]
    assert "请看" in plain[4]


@pytest.mark.asyncio
@pytest.mark.usefixtures("configured")
async def test_image_and_emoji_round_trip(bridge: AdapterBridge, monkeypatch: pytest.MonkeyPatch) -> None:
    """Inbound WhatsApp image and sticker become ImageComponent / EmojiComponent, and outbound ones deliver back."""
    frames = bridge.call(op="media")["frames"]
    img_b64, stk_b64 = _decode_inbound_media(frames)

    transport = FakeTransport()
    monkeypatch.setattr(sender, "get_global_api", lambda: transport)
    manager = PlatformIOManager()
    await manager.ensure_send_pipeline_ready()
    now_t = frames[0]["message_info"]["time"]
    for mid, label, seg in (
        ("mai-img-1", "[图片]", {"type": "image", "data": img_b64}),
        ("mai-stk-1", "[表情包]", {"type": "emoji", "data": stk_b64}),
    ):
        batch = await manager.send_message(_build_media_outbound(mid, now_t, seg, label), RouteKey("whatsapp", BOT))
        assert [r.status for r in batch.receipts] == [DeliveryStatus.SENT], [r.error for r in batch.receipts]

    assert bridge.call(op="deliver", frame=transport.captured[0])["sends"] == [
        {"group": A, "content": {"image_b64": img_b64, "mimetype": "image/png"}, "quoted": None}
    ]
    assert bridge.call(op="deliver", frame=transport.captured[1])["sends"] == [
        {"group": A, "content": {"sticker_b64": stk_b64}, "quoted": None}
    ]
    await manager.stop()
