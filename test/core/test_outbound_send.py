"""deploy/maibot_patches.py, outbound sends through MaiBot's real send_service, Platform IO broker and legacy driver.

Patch 6: the stored plain text of a quoted reply is only the bot's own text. Patch 8: a stored file goes out to WhatsApp
with its bytes on the wire, and an empty file, a file over the WhatsApp limit, or a frame with two files is refused.
Other platforms and the API Server fallback get no bytes. Only the chat lookup, hooks, database write, the
maim_message socket and the API Server are faked.
"""

import base64
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from maim_message import BaseMessageInfo, MessageBase, Seg
from sqlalchemy import create_engine
from sqlmodel import SQLModel

import src.chat.message_receive.uni_message_sender as sender
from src.chat.message_receive.chat_manager import chat_manager
from src.chat.message_receive.message import SessionMessage
from src.common.data_models.message_component_data_model import FileComponent
from src.config.config import global_config
from src.core.tooling import ToolExecutionContext, ToolInvocation
from src.files import provider as files_provider
from src.files import service as files_service
from src.files.config import FilesConfig
from src.files.store import FileStore
from src.platform_io.manager import PlatformIOManager
from src.platform_io.types import RouteKey
from src.services import send_service

BOT = "900@s.whatsapp.net"
HUMAN = "111@s.whatsapp.net"
GROUP = "120363000001@g.us"
SID = "wa-outbound-test"
Json = dict[str, Any]


class ApiServer:
    """The API Server fallback: what reached it."""

    def __init__(self) -> None:
        self.sent: list[Any] = []

    def is_running(self) -> bool:
        return True

    async def send_message(self, api_message: Any) -> dict[str, bool]:
        self.sent.append(api_message)
        return {"conn": True}


class Outbound:
    """What reached the maim_message socket and what MaiBot stored after a successful send."""

    def __init__(self, files: files_service.FileService) -> None:
        self.files = files
        self.wire: list[Json] = []
        self.stored: list[SessionMessage] = []
        self.legacy_ok = True
        self.extra_server = ApiServer()
        self.platform_map: dict[str, str] = {}

    async def send_message(self, message_base: MessageBase) -> bool:
        self.wire.append(message_base.to_dict())
        return self.legacy_ok


@asynccontextmanager
async def outbound(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, platform: str = "whatsapp"
) -> AsyncIterator[Outbound]:
    monkeypatch.setattr(global_config.bot, "platforms", [f"{platform}:{BOT}"])
    engine = create_engine(f"sqlite:///{tmp_path / 'files.db'}")
    SQLModel.metadata.create_all(engine)  # every table MaiBot has imported, the file store tables among them
    store = FileStore(tmp_path / "files", engine, FilesConfig())
    files = files_service.FileService(store, enabled_provider=lambda: True)
    out = Outbound(files)
    stream = SimpleNamespace(
        platform=platform,
        account_id=BOT,
        scope=None,
        group_id=GROUP,
        group_name="测试群A",
        is_group_session=True,
        user_id="",
        context=None,
        session_id=SID,
    )

    async def no_hook(_name: str, message: SessionMessage, **kwargs: Any) -> tuple[Any, SessionMessage]:
        return SimpleNamespace(aborted=False, kwargs=kwargs), message

    async def store_sent(message: SessionMessage) -> None:
        out.stored.append(message)

    async def nothing(*_: Any, **__: Any) -> None:
        return None

    manager = PlatformIOManager()
    monkeypatch.setattr(chat_manager, "get_session_by_session_id", {SID: stream}.get)
    monkeypatch.setattr(send_service, "_invoke_send_hook", no_hook)
    monkeypatch.setattr(send_service, "_store_sent_message", store_sent)
    monkeypatch.setattr(send_service, "_notify_memory_automation_on_message_sent", nothing)
    monkeypatch.setattr(send_service, "_sync_sent_message_to_maisaka_history", lambda *_, **__: None)
    monkeypatch.setattr(send_service, "get_platform_io_manager", lambda: manager)
    monkeypatch.setattr(sender, "get_global_api", lambda: out)
    monkeypatch.setattr(files_service, "get_file_service", lambda: files)
    monkeypatch.setattr(files_provider, "get_file_service", lambda: files)
    try:
        yield out
    finally:
        await manager.stop()


def inbound(text: str) -> SessionMessage:
    """A group message from a person, as MaiBot holds it after processing."""
    frame: Json = {
        "message_info": {
            "platform": "whatsapp",
            "message_id": "in-1",
            "time": 1_700_000_000.0,
            "group_info": {"platform": "whatsapp", "group_id": GROUP, "group_name": "测试群A"},
            "user_info": {"platform": "whatsapp", "user_id": HUMAN, "user_nickname": "人"},
            "additional_config": {},
        },
        "message_segment": {"type": "seglist", "data": [{"type": "text", "data": text or "x"}]},
    }
    message: SessionMessage = SessionMessage.from_maim_message(
        MessageBase.from_dict(frame), route_key=RouteKey("whatsapp", BOT)
    )
    message.processed_plain_text = text
    return message


@pytest.mark.asyncio
@pytest.mark.parametrize("quoted", ["呜呜呜", ""])
async def test_a_quoted_reply_stores_only_the_bots_own_text(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, quoted: str
) -> None:
    async with outbound(monkeypatch, tmp_path) as out:
        sent = await send_service.text_to_stream_with_message(
            "叫妈也没用", SID, set_reply=True, reply_message=inbound(quoted)
        )
    assert sent is not None
    assert [m.processed_plain_text for m in out.stored] == ["叫妈也没用"]
    segments = out.wire[0]["message_segment"]["data"]
    assert [s["type"] for s in segments] == ["reply", "text"], "the quote itself still goes out"


async def stored_file(files: files_service.FileService, content: bytes) -> str:
    asset = await files.create(SID, "报告.pdf", content, "application/pdf")
    return asset.file_ref


def file_segments(frame: Json) -> list[Json]:
    segment = frame["message_segment"]
    return [s for s in segment["data"] if s["type"] == "file"] if segment["type"] == "seglist" else [segment]


@pytest.mark.asyncio
async def test_a_stored_file_goes_out_with_its_bytes(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    content = b"%PDF-1.7 outbound document"
    async with outbound(monkeypatch, tmp_path) as out:
        file_ref = await stored_file(out.files, content)
        result = await out.files.send(file_ref, SID)
    assert result["status"] == "sent"
    (frame,) = out.wire
    (segment,) = file_segments(frame)
    assert segment["data"] == {
        "file_ref": file_ref,
        "name": "报告.pdf",
        "size": str(len(content)),
        "mime_type": "application/pdf",
        "base64": base64.b64encode(content).decode(),
    }
    (stored,) = out.stored
    (component,) = stored.raw_message.components
    assert isinstance(component, FileComponent)
    assert component.base64_data == "", "the bytes go on the wire only, not into the database"


@pytest.mark.asyncio
async def test_an_oversize_file_is_refused_with_an_error_the_model_sees(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    async with outbound(monkeypatch, tmp_path) as out:
        file_ref = await stored_file(out.files, b"x" * (8 * 1024 * 1024 + 1))
        result = await files_provider.FileToolProvider().invoke(
            ToolInvocation(tool_name="files_send", arguments={"file_ref": file_ref}),
            ToolExecutionContext(session_id=SID),
        )
    assert not result.success
    assert "8 MiB" in result.error_message
    assert out.wire == []


@pytest.mark.asyncio
async def test_an_empty_file_is_refused_with_an_error_the_model_sees(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    async with outbound(monkeypatch, tmp_path) as out:
        file_ref = await stored_file(out.files, b"")
        result = await files_provider.FileToolProvider().invoke(
            ToolInvocation(tool_name="files_send", arguments={"file_ref": file_ref}),
            ToolExecutionContext(session_id=SID),
        )
    assert not result.success
    assert "文件为空" in result.error_message
    assert out.wire == []


@pytest.mark.asyncio
@pytest.mark.parametrize("problem", ["oversize", "corrupted", "empty"])
async def test_a_file_send_fails_when_its_bytes_cannot_go_out(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, problem: str
) -> None:
    """A plugin send (not files_send) of a file over the limit, or whose bytes fail the store's sha256 check, is a
    failed send, not a sent one."""
    async with outbound(monkeypatch, tmp_path) as out:
        if problem == "oversize":
            file_ref = await stored_file(out.files, b"x" * (8 * 1024 * 1024 + 1))
        elif problem == "empty":
            file_ref = await stored_file(out.files, b"")
        else:
            file_ref = await stored_file(out.files, b"%PDF-1.7 original")
            out.files.store.path(file_ref).write_bytes(b"%PDF-1.7 tampered")
        sent = await send_service.custom_to_stream_with_message("file", {"file_ref": file_ref}, SID)
    assert sent is None
    assert out.wire == []
    assert out.stored == []


@pytest.mark.asyncio
async def test_other_platforms_send_files_as_upstream(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """No WhatsApp size limit and no bytes on the wire for another platform."""
    content = b"x" * (8 * 1024 * 1024 + 1)
    async with outbound(monkeypatch, tmp_path, platform="telegram") as out:
        file_ref = await stored_file(out.files, content)
        result = await out.files.send(file_ref, SID)
    assert result["status"] == "sent"
    (frame,) = out.wire
    (segment,) = file_segments(frame)
    assert "base64" not in segment["data"]
    assert segment["data"]["size"] == str(len(content))


@pytest.mark.asyncio
async def test_a_frame_with_two_files_is_refused_before_any_bytes_are_read(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The adapter sends one document per frame, so a second file fails the send before the store reads anything."""
    async with outbound(monkeypatch, tmp_path) as out:
        refs = [await stored_file(out.files, b"%PDF-1.7 one"), await stored_file(out.files, b"%PDF-1.7 two")]

        def no_reads(*_: Any) -> Any:
            raise AssertionError("no bytes are read for a frame the adapter would reject")

        monkeypatch.setattr(out.files.store, "get", no_reads)
        monkeypatch.setattr(out.files.store, "read_bytes", no_reads)
        segment = Seg("seglist", [Seg("file", {"file_ref": ref}) for ref in refs])
        base = MessageBase(BaseMessageInfo(platform="whatsapp", message_id="out-1"), segment)
        message = SimpleNamespace(platform="whatsapp", session_id=SID)
        with pytest.raises(ValueError, match="一个文件"):
            await sender._wa_attach_file_bytes(base, message)  # type: ignore[attr-defined,unused-ignore]  # pylint: disable=protected-access,no-member


@pytest.mark.asyncio
async def test_the_api_server_fallback_never_carries_a_whatsapp_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """When the legacy socket reports a failure, MaiBot may retry through the API Server. Text still goes that way, but
    a WhatsApp file fails instead, so its bytes never go to a client chosen by platform alone."""
    monkeypatch.setattr(global_config.maim_message, "enable_api_server", True)
    async with outbound(monkeypatch, tmp_path) as out:
        out.legacy_ok = False
        out.platform_map["whatsapp"] = "api-key"
        assert await send_service.text_to_stream_with_message("你好", SID) is not None
        assert len(out.extra_server.sent) == 1, "the fallback works for text"
        file_ref = await stored_file(out.files, b"%PDF-1.7 outbound document")
        sent = await send_service.custom_to_stream_with_message("file", {"file_ref": file_ref}, SID)
    assert sent is None
    assert len(out.extra_server.sent) == 1
