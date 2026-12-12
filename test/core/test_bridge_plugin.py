"""The WhatsApp bridge plugin inside MaiBot's real plugin runtime: host supervisor, runner subprocess, platform IO,
send_service and the file transfer route. Only the adapter is faked (a websocket client), and outbound frames are
checked against the real Node adapter's parseOutbound through test/core/bridge.ts.

The plugin is copied into MaiBot as a builtin with an enabled config for this module only.
"""

import asyncio
import base64
import re
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import pytest_asyncio
import uvicorn
from fastapi import FastAPI
from maim_message import MessageBase
from sqlalchemy import create_engine
from sqlmodel import SQLModel
from wa_plugin import (
    BOT,
    GROUP,
    HUMAN,
    PLUGIN_ID,
    TOKEN,
    FakeAdapter,
    NodeAdapter,
    free_port,
    install_plugin,
    key,
    legacy_inbound,
    uninstall_plugin,
    wait_for,
)

from src.chat.message_receive.bot import chat_bot
from src.chat.message_receive.chat_manager import chat_manager
from src.chat.message_receive.message import SessionMessage
from src.common import runtime_context as rc
from src.common.data_models.message_component_data_model import AtComponent, MessageSequence, TextComponent
from src.common.utils.utils_session import SessionUtils
from src.config.config import global_config
from src.files import http as files_http
from src.files import provider as files_provider
from src.files import service as files_service
from src.files.config import FilesConfig
from src.files.store import FileStore
from src.platform_io import get_platform_io_manager
from src.platform_io.route_key_factory import RouteKeyFactory
from src.platform_io.types import RouteKey
from src.plugin_runtime.integration import get_plugin_runtime_manager
from src.services import send_service

pytestmark = pytest.mark.asyncio(loop_scope="module")
Json = dict[str, Any]
GROUP_SID = "wa-group-sid"
DM_SID = "wa-dm-sid"
PDF = b"%PDF-1.7 bridge test"


@dataclass
class Runtime:
    manager: Any
    url: str
    files_port: int
    inbound: list[SessionMessage] = field(default_factory=list)
    sent: list[SessionMessage] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    transfer_hosts: list[str] = field(default_factory=list)


def transfer_app(hosts: list[str]) -> Any:
    """MaiBot's real file transfer route behind the host's per-bot path, as the host proxy serves it on 8001."""
    inner = FastAPI()
    inner.include_router(files_http.router)

    async def app(scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            hosts.extend(v.decode() for k, v in scope["headers"] if k == b"host")
            scope = {**scope, "path": re.sub(r"^/api/files/bots/[^/]+/", "/api/files/", scope["path"])}
        await inner(scope, receive, send)

    return app


def patch_maibot(mp: pytest.MonkeyPatch, rt: Runtime, files: files_service.FileService, tmp: Path) -> None:
    mp.setenv("WA_BRIDGE_TOKEN", TOKEN)
    mp.setattr(global_config.bot, "platforms", [f"whatsapp:{BOT}"])
    for module in (files_service, files_provider, files_http):
        mp.setattr(module, "get_file_service", lambda: files)
    chat = {"platform": "whatsapp", "account_id": BOT, "scope": None, "context": None}
    sessions = {
        GROUP_SID: SimpleNamespace(**chat, group_id=GROUP, group_name="测试群A", is_group_session=True, user_id=""),
        DM_SID: SimpleNamespace(**chat, group_id=None, group_name=None, is_group_session=False, user_id=HUMAN),
    }
    for sid, session in sessions.items():
        session.session_id = sid
    mp.setattr(chat_manager, "get_session_by_session_id", sessions.get)

    async def no_hook(_name: str, message: SessionMessage, **kwargs: Any) -> tuple[Any, SessionMessage]:
        return SimpleNamespace(aborted=False, kwargs=kwargs), message

    async def store_sent(message: SessionMessage) -> None:
        rt.sent.append(message)

    async def capture_inbound(message: SessionMessage) -> None:
        rt.inbound.append(message)

    async def nothing(*_: Any, **__: Any) -> None:
        return None

    mp.setattr(send_service, "_invoke_send_hook", no_hook)
    mp.setattr(send_service, "_store_sent_message", store_sent)
    mp.setattr(send_service, "_notify_memory_automation_on_message_sent", nothing)
    mp.setattr(send_service, "_sync_sent_message_to_maisaka_history", lambda *_, **__: None)
    mp.setattr(send_service.logger, "warning", lambda m, *_a, **_k: rt.warnings.append(str(m)))
    mp.setattr(chat_bot, "receive_message", capture_inbound)
    mp.setattr(
        rc,
        "_context",
        rc.RuntimeContext(
            bot_id="0" * 32,
            http_endpoint="http://maibot.invalid:8001",
            public_base_url="http://maibot.invalid:8001",
            status_path=tmp / "status.json",
        ),
    )


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def runtime(tmp_path_factory: pytest.TempPathFactory) -> AsyncIterator[Runtime]:
    tmp = tmp_path_factory.mktemp("bridge")
    listen_port, files_port = free_port(), free_port()
    engine = create_engine(f"sqlite:///{tmp / 'files.db'}")
    SQLModel.metadata.create_all(engine)
    # MaiBot builds file URLs from its advertised base URL; the plugin must ignore that origin.
    files = files_service.FileService(
        FileStore(tmp / "files", engine, FilesConfig()),
        enabled_provider=lambda: True,
        default_base_url="http://maibot.invalid:8001",
    )
    rt = Runtime(get_plugin_runtime_manager(), f"ws://127.0.0.1:{listen_port}/wa-bridge", files_port)
    install_plugin(files_port)
    server = uvicorn.Server(
        uvicorn.Config(
            transfer_app(rt.transfer_hosts), host="127.0.0.1", port=files_port, log_level="warning", lifespan="off"
        )
    )
    serving = asyncio.create_task(server.serve())
    try:
        with pytest.MonkeyPatch.context() as mp:
            patch_maibot(mp, rt, files, tmp)
            mp.setenv("WA_BRIDGE_PORT", str(listen_port))  # the runner inherits it; the port is not a WebUI field
            await wait_for(lambda: server.started)
            await rt.manager.start()
            try:
                status = rt.manager.get_plugin_load_statuses().get(PLUGIN_ID)
                assert status == "success", rt.manager.get_plugin_load_failure_reasons()
                yield rt
            finally:
                await rt.manager.stop()
    finally:
        server.should_exit = True
        await serving
        uninstall_plugin()


def plugin_routed() -> bool:
    drivers = get_platform_io_manager().resolve_drivers(RouteKey("whatsapp", BOT))
    return any(d.driver_id.startswith(f"gateway:{PLUGIN_ID}:") for d in drivers)


@pytest_asyncio.fixture(loop_scope="module")
async def adapter(runtime: Runtime) -> AsyncIterator[FakeAdapter]:
    fake = FakeAdapter(runtime.url)
    yield fake
    await fake.close()
    await wait_for(lambda: not plugin_routed())


def badge(rt: Runtime) -> str | None:
    for supervisor in rt.manager.supervisors:
        if badges := supervisor.runtime_status_badges.snapshot().get(PLUGIN_ID):
            label: str = badges[0]["label"]
            return label
    return None


async def widgets(rt: Runtime) -> dict[str, Json]:
    states: dict[str, Json] = (await rt.manager.config_widgets(PLUGIN_ID))["states"]
    return states


async def connect_when_listening(adapter: FakeAdapter) -> Json:
    """After a reload the new plugin instance may still be binding its port."""
    for _ in range(100):
        try:
            return await adapter.connect()
        except OSError:
            await asyncio.sleep(0.05)
    raise AssertionError("bridge never came back")


def to_legacy_session(frame: Json) -> SessionMessage:
    base = MessageBase.from_dict(frame)
    route = RouteKeyFactory.from_message_dict({**frame, "platform": base.message_info.platform})
    message: SessionMessage = SessionMessage.from_maim_message(base, route_key=route)
    return message


def session_id_of(message: SessionMessage) -> str:
    """The formula of bot.py _receive_message."""
    route = RouteKeyFactory.from_session_message(message)
    group = message.message_info.group_info
    return SessionUtils.calculate_session_id(
        message.platform,
        user_id=message.message_info.user_info.user_id,
        group_id=group.group_id if group else None,
        account_id=route.account_id,
        scope=route.scope,
    )


def summary(message: SessionMessage) -> Json:
    """What must match between the legacy path and the plugin path."""
    return {
        "id": message.message_id,
        "route": RouteKeyFactory.from_session_message(message),
        "session": session_id_of(message),
        "user": message.message_info.user_info.user_id,
        "additional": message.message_info.additional_config,
        "components": [
            (type(c).__name__, getattr(c, "binary_data", None), getattr(c, "text", None))
            for c in message.raw_message.components
        ],
    }


def text_of(frame: Json) -> str:
    return "".join(s["data"] for s in frame["frame"]["message_segment"]["data"] if s["type"] == "text")


# ----- connection, readiness and WebUI -----


async def test_wrong_token_closes_1008(runtime: Runtime, adapter: FakeAdapter) -> None:
    await adapter.open(token=TOKEN[::-1])
    assert await adapter.wait_closed() == 1008
    status = (await widgets(runtime))["status"]["text"]
    assert "wrong token" in status
    assert TOKEN not in status
    await wait_for(lambda: badge(runtime) == "WhatsApp adapter offline")


async def test_hello_readiness_badge_and_pairing(runtime: Runtime, adapter: FakeAdapter) -> None:
    welcome = await adapter.connect(whatsapp="connecting", verified=False)
    assert welcome["v"] == 1
    assert re.fullmatch(r"[0-9a-f]{16}", welcome["instance"])
    await wait_for(lambda: badge(runtime) == "WhatsApp down")
    assert not plugin_routed()

    paired_at = time.time()
    await adapter.send({"op": "pairing", "qr": "2@abc,def,ghi", "code": "ABCD-EFGH"})
    await wait_for(lambda: badge(runtime) == "WhatsApp pairing")
    await asyncio.sleep(1.0)  # the panel opens a while after the QR arrived
    states = await widgets(runtime)
    assert states["pairing"]["visible"] is True
    assert paired_at + 59 < states["pairing"]["expires_at"] < paired_at + 60.5, "60 s from the pairing frame"
    assert states["pairing"]["image"].startswith("data:image/png;base64,")
    assert "ABCD-EFGH" in states["pairing"]["text"]
    assert all(f"{k}:" in states["status"]["text"] for k in ("Account", "WhatsApp", "Verified", "Last error"))
    assert BOT in states["status"]["text"]
    assert "Verified: no" in states["status"]["text"]

    await adapter.send({"op": "state", "whatsapp": "open", "verified": False})
    await wait_for(plugin_routed)
    await wait_for(lambda: badge(runtime) == "WhatsApp connected")
    states = await widgets(runtime)
    assert states["pairing"]["visible"] is False
    assert states["status"]["tone"] == "success"

    await adapter.send({"op": "state", "whatsapp": "closed", "verified": True})
    await wait_for(lambda: not plugin_routed())
    await wait_for(lambda: badge(runtime) == "WhatsApp down")


async def test_new_connection_replaces_old_and_stale_close_is_ignored(runtime: Runtime, adapter: FakeAdapter) -> None:
    await adapter.connect()
    await wait_for(plugin_routed)
    second = FakeAdapter(runtime.url)
    try:
        await second.connect()
        assert await adapter.wait_closed() == 1012
        await wait_for(plugin_routed)
        await asyncio.sleep(0.3)
        assert plugin_routed(), "the replaced socket's close did not take the gateway down"
        result = await second.inbound(
            legacy_inbound(key(GROUP, HUMAN, "after-replace"), [{"type": "text", "data": "x"}])
        )
        assert result["result"] == "accepted"
    finally:
        await second.close()
        await wait_for(lambda: not plugin_routed())


# ----- inbound -----


async def test_inbound_parity_with_the_legacy_path(runtime: Runtime, adapter: FakeAdapter) -> None:
    node = NodeAdapter()
    try:
        frames = [
            f for op in ("inbound", "dm", "manual_self", "media", "attachments") for f in node.call(op=op)["frames"]
        ]
    finally:
        node.close()
    await adapter.connect()
    await wait_for(plugin_routed)
    runtime.inbound.clear()
    results = [await adapter.inbound(frame) for frame in frames]
    assert [r["result"] for r in results] == ["accepted"] * len(frames)
    await wait_for(lambda: len(runtime.inbound) == len(frames))
    by_id = {m.message_id: m for m in runtime.inbound}
    for frame in frames:
        legacy = summary(to_legacy_session(frame))
        assert summary(by_id[frame["message_info"]["message_id"]]) == legacy, frame["message_info"]["message_id"]
    kinds = {c[0] for m in runtime.inbound for c in summary(m)["components"]}
    assert {"ReplyComponent", "AtComponent", "ImageComponent", "VoiceComponent", "FileComponent"} <= kinds

    again = await adapter.inbound(frames[0])
    assert (again["result"], again["reason"]) == ("refused", "maibot-refused"), "the message key is the dedupe key"
    await adapter.send({"op": "state", "whatsapp": "connecting", "verified": True})
    await wait_for(lambda: not plugin_routed())
    late = await adapter.inbound(legacy_inbound(key(GROUP, HUMAN, "late"), [{"type": "text", "data": "x"}]))
    assert (late["result"], late["reason"]) == ("refused", "not-ready")


# ----- outbound -----


async def deliver(node: NodeAdapter, adapter: FakeAdapter) -> tuple[Json, Json]:
    """The next send frame from the plugin, and what the real adapter's parseOutbound made of it."""
    frame = await adapter.expect("send")
    (sent,) = node.call(op="deliver", frame=frame["frame"])["sends"]
    return frame["frame"], sent


async def test_outbound_dm_quote_and_mention_pass_the_real_adapter(runtime: Runtime, adapter: FakeAdapter) -> None:
    node = NodeAdapter()
    try:
        incoming = to_legacy_session(node.call(op="inbound")["frames"][0])
        incoming.processed_plain_text = "普通群消息"
        node.call(op="dm")
        await adapter.connect()
        await wait_for(plugin_routed)
        runtime.sent.clear()

        returned = [await send_service.text_to_stream_with_message("hi in DM", DM_SID)]
        frame, sent = await deliver(node, adapter)
        assert frame["message_info"]["receiver_info"] == {"user_info": {"user_id": HUMAN}}
        assert sent["content"] == {"text": "hi in DM"}

        returned.append(
            await send_service.text_to_stream_with_message(
                "quoted reply", GROUP_SID, set_reply=True, reply_message=incoming
            )
        )
        frame, sent = await deliver(node, adapter)
        assert frame["message_segment"]["data"][0] == {"type": "reply", "data": incoming.message_id}
        assert (sent["group"], sent["quoted"], sent["content"]) == (GROUP, "amb", {"text": "quoted reply"})

        returned.append(
            await send_service._send_to_target_with_message(  # pylint: disable=protected-access
                message_sequence=MessageSequence([AtComponent(target_user_id=HUMAN), TextComponent(" look")]),
                stream_id=GROUP_SID,
            )
        )
        _, sent = await deliver(node, adapter)
        assert sent["content"]["mentions"] == ["321@lid"], "the adapter mentions in the id form the group uses"
    finally:
        node.close()
    ids = [m.message_id if m is not None else None for m in returned]
    assert [m.message_id for m in runtime.sent] == ids
    assert all(i is not None and i.startswith("send_api_") for i in ids), "MaiBot keeps its internal ids"


async def test_outbound_file_is_fetched_from_the_pinned_origin(runtime: Runtime, adapter: FakeAdapter) -> None:
    files = files_service.get_file_service()
    node = NodeAdapter()
    try:
        await adapter.connect()
        await wait_for(plugin_routed)
        asset = await files.create(GROUP_SID, "报告.pdf", PDF, "application/pdf")
        result = await files.send(asset.file_ref, GROUP_SID)
        frame, sent = await deliver(node, adapter)
    finally:
        node.close()
    assert result["status"] == "sent"
    assert frame["message_segment"]["data"][0]["data"]["base64"] == base64.b64encode(PDF).decode()
    assert runtime.transfer_hosts == [f"127.0.0.1:{runtime.files_port}"], "MaiBot's advertised origin is ignored"
    assert sent["content"]["fileName"] == "报告.pdf"
    assert bytes(sent["content"]["document"]["data"]) == PDF


async def test_send_result_outcomes(runtime: Runtime, adapter: FakeAdapter) -> None:
    def answer(frame: Json) -> Json | None:
        text = text_of(frame)
        if text.startswith("UNKNOWN"):
            return {"result": "unknown", "reason": "timeout"}
        if text.startswith("TAKEOVER"):
            return {"result": "refused", "reason": "human-takeover"}
        if text.startswith("DOWN"):
            return {"result": "refused", "reason": "whatsapp-down"}
        return {"result": "sent", "stanza": "3EB0ABCDEF"}

    adapter.answer = answer
    await adapter.connect()
    await wait_for(plugin_routed)
    runtime.sent.clear()
    assert await send_service.text_to_stream_with_message("UNKNOWN outcome", GROUP_SID) is not None
    assert await send_service.text_to_stream_with_message("TAKEOVER", GROUP_SID) is not None
    assert len(runtime.sent) == 2, "unknown and policy refusals count as sent"
    assert await send_service.text_to_stream_with_message("DOWN", GROUP_SID) is None
    assert len(runtime.sent) == 2
    assert any("wa:whatsapp-down" in w for w in runtime.warnings)

    await adapter.close()
    await wait_for(lambda: not plugin_routed())
    started = time.monotonic()
    assert await send_service.text_to_stream_with_message("nobody there", GROUP_SID) is None
    assert time.monotonic() - started < 1, "no adapter: the send fails at once"


async def test_reload_counts_an_in_flight_send_as_sent_and_closes_1012(runtime: Runtime, adapter: FakeAdapter) -> None:
    first = await adapter.connect()
    await wait_for(plugin_routed)
    adapter.answer = lambda _frame: None
    pending = asyncio.create_task(send_service.text_to_stream_with_message("slow reply", GROUP_SID))
    send = await adapter.expect("send")
    assert await runtime.manager.reload_plugins_globally([PLUGIN_ID], reason="test")
    assert await adapter.expect("cancel") == {"op": "cancel", "id": send["id"]}
    assert await adapter.wait_closed() == 1012
    interrupted = await pending
    assert interrupted is not None, "patch 9: a send interrupted by the reload may be out, so it counts as sent"
    assert runtime.sent[-1].message_id == interrupted.message_id
    assert not any("E_SHUTTING_DOWN" in w for w in runtime.warnings)

    adapter.answer = lambda _frame: {"result": "sent", "stanza": "3EB0AFTER"}
    second = await connect_when_listening(adapter)
    assert second["instance"] != first["instance"], "a reload gets a new instance id"
    await wait_for(plugin_routed)
    assert await send_service.text_to_stream_with_message("after reload", GROUP_SID) is not None
