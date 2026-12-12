"""deploy/maibot_patches.py patches 9 and 10, on MaiBot's real driver and send_service code.

Patch 9: a WhatsApp gateway call that was running when the plugin stopped counts as sent, uncertain. Patch 10: two
outbound messages built in the same millisecond get different ids.
"""

import re
from types import SimpleNamespace
from typing import Any

import pytest
from maim_message import MessageBase

from src.chat.message_receive.chat_manager import chat_manager
from src.chat.message_receive.message import SessionMessage
from src.common.data_models.message_component_data_model import MessageSequence, TextComponent
from src.config.config import global_config
from src.platform_io.drivers.plugin_driver import PluginPlatformDriver
from src.platform_io.types import DeliveryStatus, RouteKey
from src.plugin_runtime.protocol.errors import ErrorCode, RPCError
from src.services import send_service

BOT = "900@s.whatsapp.net"
GROUP = "120363000001@g.us"
INTERRUPTED = "插件 local.whatsapp-adapter 停止，调用已取消"  # noqa: RUF001  the runner's own text
REFUSED = "插件 local.whatsapp-adapter 正在停止，拒绝新调用"  # noqa: RUF001  the runner's own text
MAI_ID = re.compile(r"^[\w.:|@-]{1,256}$")  # the adapter's id check (src/translate.ts)


class StoppingSupervisor:
    """The host side of a gateway call that the runner answered with an error."""

    def __init__(self, error: RPCError) -> None:
        self.error = error

    async def invoke_message_gateway(
        self, plugin_id: str, component_name: str, args: dict[str, Any] | None = None, timeout_ms: int = 30000
    ) -> Any:
        del plugin_id, component_name, args, timeout_ms
        raise self.error


def reply() -> SessionMessage:
    frame = {
        "message_info": {
            "platform": "whatsapp",
            "message_id": "send_api_1",
            "time": 1_700_000_000.0,
            "group_info": {"platform": "whatsapp", "group_id": GROUP, "group_name": "测试群A"},
            "user_info": {"platform": "whatsapp", "user_id": BOT, "user_nickname": "麦麦"},
            "additional_config": {},
        },
        "message_segment": {"type": "seglist", "data": [{"type": "text", "data": "hi"}]},
    }
    message: SessionMessage = SessionMessage.from_maim_message(
        MessageBase.from_dict(frame), route_key=RouteKey("whatsapp", BOT)
    )
    message.session_id = "wa-group-sid"
    return message


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("platform", "code", "text", "sent"),
    [
        ("whatsapp", ErrorCode.E_SHUTTING_DOWN, INTERRUPTED, True),
        ("whatsapp", ErrorCode.E_SHUTTING_DOWN, REFUSED, False),
        ("whatsapp", ErrorCode.E_TIMEOUT, INTERRUPTED, False),
        ("telegram", ErrorCode.E_SHUTTING_DOWN, INTERRUPTED, False),
    ],
)
async def test_an_interrupted_whatsapp_send_counts_as_sent(
    platform: str, code: ErrorCode, text: str, sent: bool
) -> None:
    driver = PluginPlatformDriver(
        f"gateway:p:{platform}",
        platform,
        StoppingSupervisor(RPCError(code, text)),
        "gateway",
        supports_send=True,
        plugin_id="p",
    )
    receipt = await driver.send_message(reply(), RouteKey(platform, BOT))
    if sent:
        assert receipt.status == DeliveryStatus.SENT
        assert receipt.metadata == {"uncertain": True, "wa_interrupted": True}
        assert receipt.external_message_id is None, "MaiBot keeps its internal id"
    else:
        assert receipt.status == DeliveryStatus.FAILED
        assert text in str(receipt.error)


def test_two_messages_in_the_same_millisecond_get_different_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(global_config.bot, "platforms", [f"whatsapp:{BOT}"])
    chats = {
        sid: SimpleNamespace(
            platform="whatsapp", account_id=BOT, scope=None, group_id=group, group_name="群", is_group_session=True,
            user_id="", context=None, session_id=sid,
        )
        for sid, group in (("chat-a", GROUP), ("chat-b", "120363000002@g.us"))
    }  # fmt: skip
    monkeypatch.setattr(chat_manager, "get_session_by_session_id", chats.get)
    monkeypatch.setattr(send_service, "time", SimpleNamespace(time=lambda: 1797023013.151))
    ids = []
    for sid in chats:
        message = send_service._build_outbound_session_message(  # pylint: disable=protected-access
            MessageSequence([TextComponent("hi")]), sid
        )
        assert message is not None
        ids.append(message.message_id)
    assert ids[0] != ids[1]
    assert all(re.fullmatch(r"send_api_1797023013151_[0-9a-f]{8}", i) and MAI_ID.match(i) for i in ids)
