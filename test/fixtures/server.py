"""Test-only fixture: actual MaiBot host gateway + IPC + maim_message server, deterministic fake brain.

Do not deploy it. It binds to loopback and calls no model or WhatsApp service.
"""

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any, cast

import netguard  # noqa: F401  # pylint: disable=unused-import  # loopback-only sockets for this process
import uvicorn
from fastapi import FastAPI
from maim_message import MessageBase, MessageServer

from src.common.ipc import IpcHTTPServer, allocate_endpoint, release_endpoint
from src.host.maim import register_maim_gateway

BOT_ID = "a" * 32
TOKEN = "test-token"  # noqa: S105  synthetic fixture token
REPLY_TEXT = "鲸鱼收到！"  # noqa: RUF001  Chinese punctuation on purpose

app = FastAPI()
worker = FastAPI()
server = MessageServer(app=worker, path="/_maim/ws", enable_token=True)
endpoint = allocate_endpoint("whatsapp-spike")
received: list[dict[str, Any]] = []
echoes: list[dict[str, Any]] = []


def proxy_endpoint(bot_id: str) -> Any:
    if bot_id != BOT_ID:
        raise RuntimeError("unknown bot")
    return endpoint


# The gateway only calls proxy_endpoint(), so a stand-in object is enough here.
register_maim_gateway(app, cast(Any, SimpleNamespace(proxy_endpoint=proxy_endpoint)))
server.add_valid_token(TOKEN)


async def receive(raw: dict[str, Any]) -> None:
    msg = MessageBase.from_dict(raw)
    info = msg.message_info
    assert info.platform == "whatsapp"
    assert isinstance(info.group_info.group_id, str)
    assert isinstance(info.user_info.user_id, str)
    assert isinstance(info.user_info.user_nickname, str)
    assert isinstance(info.group_info.group_name, str)
    assert isinstance(info.time, (int, float)), "inbound frames carry a timestamp"
    assert info.time > 0
    received.append(raw)
    # The fake brain answers one fixture command and stays quiet otherwise.
    if not any(s.type == "text" and s.data == "测试回复" for s in msg.message_segment.data):
        return
    out = {
        "message_info": {
            "platform": "whatsapp",
            "message_id": "mai-1",
            "time": info.time,
            "group_info": {"platform": "whatsapp", "group_id": info.group_info.group_id, "group_name": "测试群"},
            "user_info": {"platform": "whatsapp", "user_id": "900@s.whatsapp.net", "user_nickname": "小鲸"},
            "additional_config": {"platform_io_account_id": raw["account_id"]},
        },
        "message_segment": {
            "type": "seglist",
            "data": [
                {"type": "reply", "data": info.message_id},
                {"type": "at", "data": info.user_info.user_id},
                {"type": "text", "data": REPLY_TEXT},
            ],
        },
    }
    assert await server.send_message(MessageBase.from_dict(out))


async def echo(raw: dict[str, Any]) -> None:
    echoes.append(raw["content"])


server.register_message_handler(receive)
server.register_custom_message_handler("message_id_echo", echo)


@app.post("/send")
async def push(raw: dict[str, Any]) -> dict[str, bool]:
    return {"sent": bool(await server.send_message(MessageBase.from_dict(raw)))}


@app.get("/observed")
async def observed() -> dict[str, list[dict[str, Any]]]:
    return {"received": received, "echoes": echoes}


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    await server.run()
    ipc = IpcHTTPServer(uvicorn.Config(worker, log_config=None, lifespan="off"), endpoint)
    task = asyncio.create_task(ipc.serve())
    try:
        async with asyncio.timeout(5):
            while not ipc.started:
                if task.done():
                    await task
                await asyncio.sleep(0.01)
        yield
    finally:
        await server.stop()
        ipc.should_exit = True
        await task
        release_endpoint(endpoint)


app.router.lifespan_context = lifespan

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("TEST_PORT", "18765")), log_level="warning")
