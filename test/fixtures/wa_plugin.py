"""Shared pieces for the WhatsApp bridge plugin tests (test/core/test_bridge_*.py).

- Frame builders in the shapes the Bun adapter and MaiBot produce.
- FakeAdapter: a websocket client that plays the Bun adapter on the bridge protocol (docs/bridge-protocol.md).
- NodeAdapter: the real Node adapter behind test/core/bridge.ts, for real legacy frames and parseOutbound.
- install_plugin: copies deploy/maibot-plugin/whatsapp_adapter into MaiBot as a builtin plugin, with its config.
"""

from __future__ import annotations

import asyncio
import json
import secrets
import shutil
import socket
import time
from collections.abc import Callable
from pathlib import Path
from subprocess import PIPE, Popen
from typing import Any

import aiohttp

Json = dict[str, Any]

BOT = "900@s.whatsapp.net"
HUMAN = "111@s.whatsapp.net"
GROUP = "120363000001@g.us"
BROADCAST = "1700000000@broadcast"
TOKEN = "test-bridge-token"  # noqa: S105  a test value
PLUGIN_ID = "local.whatsapp-adapter"
ROOT = Path(__file__).resolve().parents[2]
PLUGIN_SRC = ROOT / "deploy" / "maibot-plugin" / "whatsapp_adapter"
MAIBOT = Path("/opt/MaiBot")
PLUGIN_DIR = MAIBOT / "src" / "plugins" / "built_in" / "whatsapp_adapter"
PLUGIN_CONFIG = MAIBOT / "config" / "builtin_plugins" / "whatsapp_adapter" / "config.toml"
NODE_BRIDGE = ["node", "--import", "./test/guard.ts", "test/core/bridge.ts"]


# ----- frames -----


def key(chat: str, sender: str, suffix: str) -> str:
    """A WhatsApp message key as the adapter writes it."""
    return f"wa1|{BOT}|{chat}|{sender}|{suffix}"


def legacy_inbound(
    message_id: str, segments: list[Json], *, group: str | None = GROUP, sender: str = HUMAN, **additional: Any
) -> Json:
    """The frame inboundFrame() in src/translate.ts builds. `additional` adds keys such as wa_manual_self."""
    info: Json = {
        "platform": "whatsapp",
        "message_id": message_id,
        "time": int(time.time()),
        "user_info": {"platform": "whatsapp", "user_id": sender, "user_nickname": "阿岚", "user_cardname": None},
        "additional_config": {"platform_io_account_id": BOT, **additional},
    }
    if group:
        info["group_info"] = {"platform": "whatsapp", "group_id": group, "group_name": "测试群A"}
    return {
        "account_id": BOT,
        "message_info": info,
        "message_segment": {"type": "seglist", "data": segments},
        "raw_message": None,
    }


def gateway_outbound(raw: list[Json], *, group: str | None = GROUP, dm: str | None = None, **extra: Any) -> Json:
    """A gateway message dict as MaiBot's plugin driver passes it to the gateway method."""
    additional: Json = {"platform_io_target_group_id": group} if group else {"platform_io_target_user_id": dm}
    return {
        "message_id": "send_api_1797023013151",
        "timestamp": "1797023013.151516",
        "platform": "whatsapp",
        "account_id": BOT,
        "scope": None,
        "message_info": {
            "user_info": {"user_id": BOT, "user_nickname": "麦麦", "user_cardname": None},
            "group_info": {"group_id": group, "group_name": "测试群A"} if group else None,
            "additional_config": additional,
        },
        "raw_message": raw,
        **extra,
    }


# ----- the fake Bun adapter -----


def sent_ok(frame: Json) -> Json | None:
    """A sent result whose stanza is derived from the send's correlation id (`<message id>#<8 hex>`)."""
    return {"result": "sent", "stanza": "3EB0" + frame["id"].rsplit("#", 1)[1].upper()}


class FakeAdapter:
    """Plays the Bun adapter: connects, says hello, answers each send with `answer(frame)` (None: no answer)."""

    def __init__(self, url: str, session: str | None = None) -> None:
        self.url = url
        self.session = session or secrets.token_hex(8)  # one per adapter process; reuse it to play a reconnect
        self.http: aiohttp.ClientSession | None = None
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self.frames: list[Json] = []
        self.answer: Callable[[Json], Json | None] = sent_ok
        self._reader: asyncio.Task[None] | None = None

    async def open(self, token: str = TOKEN) -> None:
        if self.http is None:
            self.http = aiohttp.ClientSession()
        self.frames.clear()
        self.ws = await self.http.ws_connect(self.url, headers={"authorization": token}, max_msg_size=0)
        self._reader = asyncio.create_task(self._read(self.ws))

    async def connect(self, *, whatsapp: str = "open", verified: bool = True, account: str = BOT) -> Json:
        """Open, send hello, and return the welcome."""
        await self.open()
        hello = {"v": 1, "session": self.session, "account": account, "whatsapp": whatsapp, "verified": verified}
        await self.send({"op": "hello", **hello})
        return await self.expect("welcome")

    async def send(self, frame: Json) -> None:
        assert self.ws is not None
        await self.ws.send_json(frame)

    async def _read(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        async for msg in ws:
            if msg.type is not aiohttp.WSMsgType.TEXT:
                continue
            frame: Json = json.loads(msg.data)
            self.frames.append(frame)
            if frame.get("op") == "send" and (answer := self.answer(frame)) is not None:
                await ws.send_json({"op": "send_result", "id": frame["id"], **answer})

    async def expect(self, op: str, within: float = 5.0) -> Json:
        """Take the oldest unread frame with this op."""
        end = time.monotonic() + within
        while True:
            for i, frame in enumerate(self.frames):
                if frame.get("op") == op:
                    return self.frames.pop(i)
            if time.monotonic() > end:
                raise AssertionError(f"no {op} frame; unread: {[f.get('op') for f in self.frames]}")
            await asyncio.sleep(0.01)

    async def inbound(self, legacy: Json) -> Json:
        message_id = legacy["message_info"]["message_id"]
        await self.send({"op": "inbound", "id": message_id, "frame": legacy})
        result = await self.expect("inbound_result")
        assert result["id"] == message_id
        return result

    async def wait_closed(self) -> int | None:
        assert self.ws is not None
        assert self._reader is not None
        await asyncio.wait_for(asyncio.shield(self._reader), 10)
        return self.ws.close_code

    async def close(self) -> None:
        if self.ws is not None:
            await self.ws.close()
        if self._reader is not None:
            await asyncio.wait_for(self._reader, 5)
        if self.http is not None:
            await self.http.close()
            self.http = None


# ----- the real Node adapter -----


class NodeAdapter:
    """Runs test/core/bridge.ts: the real adapter with a fake WhatsApp socket, behind a line-based JSON pipe."""

    def __init__(self) -> None:
        # Closed in close(); the caller owns its lifetime.
        self.proc = Popen(  # pylint: disable=consider-using-with
            NODE_BRIDGE, cwd=ROOT, stdin=PIPE, stdout=PIPE, text=True, encoding="utf-8"
        )
        assert self.proc.stdin is not None
        assert self.proc.stdout is not None
        self.stdin, self.stdout = self.proc.stdin, self.proc.stdout

    def call(self, **req: Any) -> Json:
        self.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
        self.stdin.flush()
        reply: Json = json.loads(self.stdout.readline())
        return reply

    def close(self) -> None:
        self.proc.communicate(timeout=10)


# ----- install and wait -----


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port: int = s.getsockname()[1]
        return port


def install_plugin(maibot_port: int) -> None:
    """Install the plugin as a MaiBot builtin with an enabled config. The test container starts clean each run.
    The listen port comes from WA_BRIDGE_PORT, which the caller sets before MaiBot starts the runner."""
    shutil.copytree(PLUGIN_SRC, PLUGIN_DIR, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
    PLUGIN_CONFIG.parent.mkdir(parents=True, exist_ok=True)
    PLUGIN_CONFIG.write_text(
        f'[plugin]\nenabled = true\nconfig_version = "1.0.0"\n\n[bridge]\nmaibot_port = {maibot_port}\n',
        encoding="utf-8",
    )


def uninstall_plugin() -> None:
    shutil.rmtree(PLUGIN_DIR, ignore_errors=True)
    PLUGIN_CONFIG.unlink(missing_ok=True)


async def wait_for(pred: Callable[[], object], within: float = 5.0) -> None:
    end = time.monotonic() + within
    while not pred():
        if time.monotonic() > end:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.02)
