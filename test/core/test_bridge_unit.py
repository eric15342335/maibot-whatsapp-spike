"""The bridge plugin's websocket server and file fetch with a fake MaiBot host and short send timings.

These cover what the real-runtime tests (test_bridge_plugin.py) cannot reach quickly: the no-result timeout, the
"no adapter" failure, write errors, readiness retries, and the file fetch limits.
"""

import asyncio
import base64
import hashlib
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import pytest
import pytest_asyncio
from aiohttp import web
from wa_plugin import BOT, GROUP, TOKEN, FakeAdapter, free_port, gateway_outbound, key, legacy_inbound, wait_for

from whatsapp_adapter import readiness
from whatsapp_adapter.bridge import MAX_SEND_BYTES, Bridge
from whatsapp_adapter.fetch import MAX_FILE_BYTES, fetch_file
from whatsapp_adapter.mapper import Json, Refusal
from whatsapp_adapter.plugin import bridge_port

TEXT = [{"type": "text", "data": "hi"}]
PDF = b"%PDF-1.7 bridge"
OTHER_BOT = "901@s.whatsapp.net"


def route(name: str) -> str:
    """A transfer route as MaiBot builds it; the token starts with `name` so the fake server can pick a reply."""
    return f"/api/files/bots/{'0' * 32}/transfers/{name}-{'A' * 16}"


class FakeHost:
    def __init__(self) -> None:
        self.states: list[tuple[bool, str]] = []
        self.routed: list[tuple[Json, str]] = []
        self.accept = True
        self.error: Exception | None = None
        self.ready_failures = 0  # the next N update_state(ready=True) calls raise
        self.ready_gate: asyncio.Event | None = None  # update_state(ready=True) waits for this

    async def update_state(self, ready: bool, account: str) -> bool:
        if ready and self.ready_gate is not None:
            await self.ready_gate.wait()
        if ready and self.ready_failures:
            self.ready_failures -= 1
            raise ConnectionError("host busy")
        self.states.append((ready, account))
        return True

    async def route_message(self, message: Json, key_: str) -> bool:
        if self.error is not None:
            raise self.error
        self.routed.append((message, key_))
        return self.accept

    def changed(self) -> None:
        pass


class RpcError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Files:
    """A loopback stand-in for MaiBot's file transfer endpoint. Records the Host header and path of every request."""

    def __init__(self) -> None:
        self.port = free_port()
        self.requests: list[tuple[str, str]] = []
        self.runner: web.AppRunner | None = None

    async def start(self) -> None:
        app = web.Application()
        app.router.add_get("/{tail:.*}", self.serve)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", self.port).start()

    async def serve(self, request: web.Request) -> web.StreamResponse:
        self.requests.append((request.host, request.path))
        name = request.path.rsplit("/", 1)[-1].split("-")[0]
        etag = f'"{hashlib.sha256(PDF).hexdigest()}"'
        if name == "redirect":
            raise web.HTTPFound(route("ok"))
        if name == "missing":
            raise web.HTTPNotFound()
        if name == "big":
            return web.Response(body=b"x" * (MAX_FILE_BYTES + 1))
        if name == "corrupt":
            return web.Response(body=PDF[:-1] + b"?", headers={"ETag": etag})
        return web.Response(body=PDF, headers={"ETag": etag} if name == "ok" else {})


Setup = tuple[Bridge, FakeHost, FakeAdapter]


@pytest_asyncio.fixture
async def files() -> AsyncIterator[Files]:
    server = Files()
    await server.start()
    yield server
    assert server.runner is not None
    await server.runner.cleanup()


@pytest_asyncio.fixture
async def setup(files: Files) -> AsyncIterator[Setup]:
    host = FakeHost()
    port = free_port()
    bridge = Bridge(host, logging.getLogger("test-bridge"), "inst-1", send_window_s=0.3, result_grace_s=0.2)
    assert await bridge.start(port, files.port, TOKEN)
    adapter = FakeAdapter(f"ws://127.0.0.1:{port}/wa-bridge")
    yield bridge, host, adapter
    await adapter.close()
    await bridge.stop()


async def ready_bridge(setup: Setup) -> None:
    bridge, _, adapter = setup
    await adapter.connect()
    await wait_for(lambda: bridge.ready)


# ----- connection and readiness -----


@pytest.mark.parametrize(
    ("value", "port"),
    [(None, 8095), ("", 8095), ("9001", 9001), (" 9001 ", 9001), ("0", None), ("70000", None), ("x1", None)],
)
def test_listen_port_comes_from_the_environment(monkeypatch: pytest.MonkeyPatch, value: str | None, port: int) -> None:
    if value is None:
        monkeypatch.delenv("WA_BRIDGE_PORT", raising=False)
    else:
        monkeypatch.setenv("WA_BRIDGE_PORT", value)
    assert bridge_port() == port


@pytest.mark.asyncio
async def test_missing_token_does_not_listen() -> None:
    bridge = Bridge(FakeHost(), logging.getLogger("test-bridge"), "inst-1")
    assert not await bridge.start(free_port(), 8001, "")
    assert not bridge.listening
    assert "WA_BRIDGE_TOKEN" in bridge.last_error


@pytest.mark.asyncio
@pytest.mark.parametrize("token", ["wrong", "", "Bearer wrong"])
async def test_wrong_token_closes_1008(setup: Setup, token: str) -> None:
    bridge, host, adapter = setup
    await adapter.open(token=token)
    assert await adapter.wait_closed() == 1008
    assert host.states == []
    assert "wrong token" in bridge.last_error
    assert TOKEN not in bridge.last_error


@pytest.mark.asyncio
async def test_bearer_prefix_is_accepted(setup: Setup) -> None:
    _, _, adapter = setup
    await adapter.open(token="Bearer " + TOKEN)
    await adapter.send({"op": "hello", "v": 1, "account": BOT, "whatsapp": "open", "verified": True})
    assert (await adapter.expect("welcome"))["instance"] == "inst-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("hello", [{"v": 2, "account": BOT}, {"v": True, "account": BOT}, {"v": 1, "account": ""}])
async def test_bad_hello_closes_1008(setup: Setup, hello: Json) -> None:
    _, host, adapter = setup
    await adapter.open()
    await adapter.send({"op": "hello", "whatsapp": "open", "verified": True, **hello})
    assert await adapter.wait_closed() == 1008
    assert host.states == []


@pytest.mark.asyncio
async def test_readiness_follows_whatsapp_not_verified(setup: Setup) -> None:
    bridge, host, adapter = setup
    welcome = await adapter.connect(whatsapp="connecting", verified=False)
    assert welcome == {"op": "welcome", "v": 1, "instance": "inst-1"}
    await asyncio.sleep(0.05)
    assert not bridge.ready
    assert host.states == []
    await adapter.send({"op": "state", "whatsapp": "open", "verified": False})
    await wait_for(lambda: bridge.ready)
    assert host.states[-1] == (True, BOT), "ready does not wait for verified"
    await adapter.send({"op": "state", "whatsapp": "closed", "verified": False})
    await wait_for(lambda: not bridge.ready)
    assert host.states[-1] == (False, BOT)


@pytest.mark.asyncio
async def test_failed_update_state_is_retried_with_backoff(setup: Setup, monkeypatch: pytest.MonkeyPatch) -> None:
    bridge, host, adapter = setup
    monkeypatch.setattr(readiness, "RETRY_FIRST_S", 0.05)
    host.ready_failures = 2
    started = time.monotonic()
    await adapter.connect()
    await wait_for(lambda: bridge.ready)
    assert time.monotonic() - started >= 0.15, "two retries: 0.05 s, then 0.1 s"
    assert host.states[-1] == (True, BOT)
    assert (await adapter.inbound(legacy_inbound(key(GROUP, BOT, "retry"), TEXT)))["result"] == "accepted"


@pytest.mark.asyncio
async def test_disconnect_during_update_state_leaves_no_route(setup: Setup) -> None:
    bridge, host, adapter = setup
    host.ready_gate = asyncio.Event()
    await adapter.connect()
    await asyncio.sleep(0.05)
    assert adapter.ws is not None
    await adapter.ws.close()
    await wait_for(lambda: bridge.connection is None)
    host.ready_gate.set()  # the host registers the route only now, after the socket is gone
    await wait_for(lambda: host.states[-1:] == [(False, BOT)] and (True, BOT) in host.states)
    assert not bridge.ready


@pytest.mark.asyncio
async def test_state_and_pairing_before_welcome_are_accepted(setup: Setup) -> None:
    bridge, _, adapter = setup
    await adapter.open()
    frames: list[Json] = [
        {"op": "hello", "v": 1, "account": BOT, "whatsapp": "connecting", "verified": False},
        {"op": "pairing", "qr": "2@abc,def", "code": "ABCD-EFGH"},
        {"op": "state", "whatsapp": "connecting", "verified": False},
        {"op": "bogus"},
    ]
    before = time.time()
    for frame in frames:
        await adapter.send(frame)
    await adapter.expect("welcome")
    await wait_for(lambda: bridge.qr == "2@abc,def" and bridge.code == "ABCD-EFGH")
    assert before <= bridge.qr_at <= time.time(), "the QR's age counts from its pairing frame"
    await adapter.send({"op": "state", "whatsapp": "open", "verified": True})
    await wait_for(lambda: bridge.ready)
    assert bridge.qr is None, "pairing data is cleared once WhatsApp opens"


@pytest.mark.asyncio
async def test_disconnect_clears_readiness_and_pairing(setup: Setup) -> None:
    bridge, host, adapter = setup
    await ready_bridge(setup)
    await adapter.send({"op": "pairing", "qr": "2@x", "code": None})
    await wait_for(lambda: bridge.qr == "2@x")
    assert adapter.ws is not None
    await adapter.ws.close()
    await wait_for(lambda: not bridge.ready)
    assert bridge.qr is None
    assert bridge.connection is None
    await wait_for(lambda: host.states[-1] == (False, BOT))


@pytest.mark.asyncio
async def test_new_connection_replaces_old_and_drops_its_frames(setup: Setup) -> None:
    bridge, host, first = setup
    await ready_bridge(setup)
    first.answer = lambda _frame: None
    pending = asyncio.create_task(send(bridge, mid="send_api_old"))
    sent = await first.expect("send")
    close = bridge._close  # pylint: disable=protected-access

    async def slow_close(conn: Any, code: int, reason: str) -> None:
        await asyncio.sleep(0.3)  # keep the replaced socket open a little, as a slow peer would
        await close(conn, code, reason)

    bridge._close = slow_close  # type: ignore[method-assign]  # pylint: disable=protected-access
    second = FakeAdapter(first.url, session=first.session)
    try:
        await second.connect(account=OTHER_BOT)
        # The old socket is still open: anything it says now is dropped, results included (no result_ack).
        await first.send({"op": "pairing", "qr": "2@stale", "code": None})
        await first.send({"op": "send_result", "id": sent["id"], "result": "refused", "reason": "group"})
        await first.send({"op": "inbound", "id": "stale", "frame": legacy_inbound("stale", TEXT)})
        assert await first.wait_closed() == 1012
        await wait_for(lambda: bridge.ready)
        await asyncio.sleep(0.1)
        assert bridge.ready
        assert bridge.qr is None
        assert not pending.done(), "the old socket's result was dropped; the adapter replays it on the new one"
        assert not [f for f in first.frames if f["op"] in ("result_ack", "inbound_result")]
        assert host.states[-3:] == [(True, BOT), (False, BOT), (True, OTHER_BOT)], "not ready until the new hello"
        frame = legacy_inbound(key(GROUP, BOT, "after"), TEXT)
        assert (await second.inbound(frame))["result"] == "accepted"
        assert host.routed[-1][0]["account_id"] == OTHER_BOT, "inbound uses its own connection's account"
        await second.send({"op": "send_result", "id": sent["id"], "result": "sent", "stanza": "3EB0REPLAY"})
        assert await pending == {"success": True, "metadata": {"wa_stanza": "3EB0REPLAY"}}
    finally:
        await second.close()


@pytest.mark.asyncio
async def test_stop_closes_1012_and_declares_not_ready(setup: Setup) -> None:
    bridge, host, adapter = setup
    await ready_bridge(setup)
    await bridge.stop()
    assert await adapter.wait_closed() == 1012
    assert host.states[-1] == (False, BOT)
    assert not bridge.listening


# ----- inbound -----


@pytest.mark.asyncio
async def test_inbound_results(setup: Setup) -> None:
    bridge, host, adapter = setup
    await adapter.open()
    early = legacy_inbound(key(GROUP, BOT, "early"), TEXT)
    await adapter.send({"op": "inbound", "id": "early", "frame": early})
    assert await adapter.expect("inbound_result") == {
        "op": "inbound_result",
        "id": "early",
        "result": "refused",
        "reason": "no-hello",
    }
    await adapter.send({"op": "hello", "v": 1, "account": BOT, "whatsapp": "connecting", "verified": True})
    await adapter.expect("welcome")
    closed = await adapter.inbound(legacy_inbound(key(GROUP, BOT, "c"), TEXT))
    assert (closed["result"], closed["reason"]) == ("refused", "not-ready")
    await adapter.send({"op": "state", "whatsapp": "open", "verified": True})
    await wait_for(lambda: bridge.ready)

    ok = legacy_inbound(key(GROUP, BOT, "ok"), TEXT)
    ok_id = ok["message_info"]["message_id"]
    assert await adapter.inbound(ok) == {"op": "inbound_result", "id": ok_id, "result": "accepted"}
    assert host.routed[-1][1] == ok_id, "external id and dedupe key are the message key"
    assert host.routed[-1][0]["account_id"] == BOT

    host.accept = False
    assert (await adapter.inbound(legacy_inbound(key(GROUP, BOT, "dup"), TEXT)))["reason"] == "maibot-refused"
    host.error = RpcError("E_METHOD_NOT_ALLOWED")
    assert (await adapter.inbound(legacy_inbound(key(GROUP, BOT, "nr"), TEXT)))["result"] == "refused"
    host.error = RpcError("E_TIMEOUT")
    assert (await adapter.inbound(legacy_inbound(key(GROUP, BOT, "to"), TEXT)))["result"] == "unknown"
    host.error = None
    await adapter.send({"op": "inbound", "id": "bad", "frame": {"message_info": None}})
    bad = await adapter.expect("inbound_result")
    assert (bad["result"], bad["reason"]) == ("refused", "bad-frame")


@pytest.mark.asyncio
async def test_inbound_id_must_match_the_frame(setup: Setup) -> None:
    _, host, adapter = setup
    await ready_bridge(setup)
    frame = legacy_inbound(key(GROUP, BOT, "inner"), TEXT)
    await adapter.send({"op": "inbound", "id": key(GROUP, BOT, "outer"), "frame": frame})
    result = await adapter.expect("inbound_result")
    assert (result["id"], result["result"], result["reason"]) == (key(GROUP, BOT, "outer"), "refused", "bad-frame")
    assert host.routed == []


# ----- sends -----


async def send(bridge: Bridge, raw: list[Json] | None = None, mid: str = "send_api_1") -> Json:
    message = gateway_outbound(raw or TEXT)
    message["message_id"] = mid
    message["timestamp"] = str(time.time())
    return await bridge.send(message, {"platform": "whatsapp", "account_id": BOT, "scope": None})


@pytest.mark.asyncio
async def test_no_adapter_fails_at_once(setup: Setup) -> None:
    bridge, _, _ = setup
    started = time.monotonic()
    assert await send(bridge) == {"success": False, "error": "wa:bridge-down"}
    assert time.monotonic() - started < 0.1


@pytest.mark.asyncio
async def test_send_frame_correlation_id_and_result_ack(setup: Setup) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    before = time.time()
    result = await send(bridge, mid="send_api_42")
    frame = await adapter.expect("send")
    mid, attempt = frame["id"].split("#")
    assert (mid, len(attempt), int(attempt, 16) >= 0) == ("send_api_42", 8, True)
    assert frame["frame"]["message_info"]["message_id"] == "send_api_42"
    assert result == {"success": True, "metadata": {"wa_stanza": "3EB0" + attempt.upper()}}
    assert await adapter.expect("result_ack") == {"op": "result_ack", "id": frame["id"]}
    assert before + 0.299 <= frame["deadline"] / 1000 <= time.time() + 0.3
    assert frame["frame"]["message_info"]["group_info"] == {"group_id": GROUP}
    await send(bridge, mid="send_api_42")
    assert (await adapter.expect("send"))["id"] != frame["id"], "every attempt has its own id"


@pytest.mark.asyncio
async def test_no_result_counts_as_sent_after_deadline_and_grace(setup: Setup) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    adapter.answer = lambda _frame: None
    started = time.monotonic()
    assert await send(bridge) == {"success": True, "metadata": {"uncertain": True}}
    assert 0.45 <= time.monotonic() - started < 1.5


@pytest.mark.asyncio
async def test_repeated_and_unknown_results_are_acknowledged_and_ignored(setup: Setup) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    adapter.answer = lambda _frame: None
    task = asyncio.create_task(send(bridge, mid="send_api_7"))
    cid = (await adapter.expect("send"))["id"]
    await adapter.send({"op": "send_result", "id": "send_api_other#00000000", "result": "refused", "reason": "group"})
    await adapter.send({"op": "send_result", "id": cid, "result": "sent", "stanza": "3EB0FIRST"})
    await adapter.send({"op": "send_result", "id": cid, "result": "refused", "reason": "error"})
    assert await task == {"success": True, "metadata": {"wa_stanza": "3EB0FIRST"}}
    acks = [(await adapter.expect("result_ack"))["id"] for _ in range(3)]
    assert acks == ["send_api_other#00000000", cid, cid]


@pytest.mark.asyncio
async def test_result_arrives_on_a_reconnect_of_the_same_adapter(setup: Setup) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    adapter.answer = lambda _frame: None
    task = asyncio.create_task(send(bridge, mid="send_api_8"))
    cid = (await adapter.expect("send"))["id"]
    second = FakeAdapter(adapter.url, session=adapter.session)
    try:
        await second.connect()
        await asyncio.sleep(0.05)
        assert not task.done(), "same session: the send stays pending"
        await second.send({"op": "send_result", "id": cid, "result": "refused", "reason": "whatsapp-down"})
        assert await task == {"success": False, "error": "wa:whatsapp-down"}
    finally:
        await second.close()


@pytest.mark.asyncio
async def test_a_new_adapter_session_settles_pending_sends_as_unknown(setup: Setup) -> None:
    bridge, _, adapter = setup
    bridge.result_grace_s = 30.0
    await ready_bridge(setup)
    adapter.answer = lambda _frame: None
    task = asyncio.create_task(send(bridge, mid="send_api_10"))
    await adapter.expect("send")
    restarted = FakeAdapter(adapter.url)  # a new process: new session
    try:
        started = time.monotonic()
        await restarted.connect()
        assert await task == {"success": True, "metadata": {"uncertain": True}}
        assert time.monotonic() - started < 1
    finally:
        await restarted.close()


@pytest.mark.asyncio
async def test_cancel_is_sent_and_cancellation_propagates(setup: Setup) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    adapter.answer = lambda _frame: None
    task = asyncio.create_task(send(bridge, mid="send_api_9"))
    cid = (await adapter.expect("send"))["id"]
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert await adapter.expect("cancel") == {"op": "cancel", "id": cid}


def patch_send_frames(
    bridge: Bridge, replace: Callable[[Callable[[str], Awaitable[None]], str], Awaitable[None]]
) -> None:
    """Route the bridge's next writes of `send` frames through `replace(original, text)`."""
    conn = bridge.connection
    assert conn is not None
    original = conn.ws.send_str

    async def send_str(text: str, *args: Any, **kwargs: Any) -> None:
        if text.startswith('{"op": "send"'):
            await replace(original, text)
        else:
            await original(text, *args, **kwargs)

    conn.ws.send_str = send_str  # type: ignore[method-assign,assignment]


@pytest.mark.asyncio
async def test_a_write_error_after_the_write_started_keeps_waiting(setup: Setup) -> None:
    bridge, _, _ = setup
    await ready_bridge(setup)

    async def write_then_fail(original: Callable[[str], Awaitable[None]], text: str) -> None:
        await original(text)
        raise ConnectionResetError("Cannot write to closing transport")

    patch_send_frames(bridge, write_then_fail)
    result = await send(bridge, mid="send_api_11")
    assert result["success"] is True
    assert result["metadata"]["wa_stanza"].startswith("3EB0"), "the result the adapter sent still counts"


@pytest.mark.asyncio
async def test_cancel_during_the_write_sends_cancel(setup: Setup) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    writing = asyncio.Event()

    async def stuck(_original: Callable[[str], Awaitable[None]], _text: str) -> None:
        writing.set()
        await asyncio.Event().wait()

    patch_send_frames(bridge, stuck)
    task = asyncio.create_task(send(bridge, mid="send_api_12"))
    await writing.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    cancel = await adapter.expect("cancel")
    assert cancel["id"].startswith("send_api_12#")


@pytest.mark.asyncio
async def test_too_many_media_and_oversize_frames_are_refused_before_writing(setup: Setup, files: Files) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    image = {"type": "image", "binary_data_base64": "iVBORw0KGgo="}
    pdf = {"type": "file", "data": {"name": "a.pdf", "file_ref": "r", "url": "http://x" + route("ok")}}
    assert await send(bridge, [image, pdf]) == {"success": False, "error": "wa:too-many-media"}
    assert files.requests == [], "refused before any fetch"
    huge = {"type": "image", "binary_data_base64": "A" * (MAX_SEND_BYTES + 1)}
    assert await send(bridge, [huge]) == {"success": False, "error": "wa:frame-too-large"}
    await asyncio.sleep(0.05)
    assert not [f for f in adapter.frames if f["op"] == "send"]


@pytest.mark.asyncio
async def test_send_with_file_fetches_the_canonical_route(setup: Setup, files: Files) -> None:
    bridge, _, adapter = setup
    await ready_bridge(setup)
    file: Json = {
        "name": "a.pdf",
        "size": str(len(PDF)),
        "mime_type": "application/pdf",
        "file_ref": "r",
        "url": "http://maibot.invalid:8443/proxy" + route("ok"),
    }
    raw = [{"type": "file", "data": file}]
    assert (await send(bridge, raw))["success"] is True
    frame = await adapter.expect("send")
    assert frame["frame"]["message_segment"]["data"][0]["data"]["base64"] == base64.b64encode(PDF).decode()
    assert files.requests == [(f"127.0.0.1:{files.port}", route("ok"))], "pinned origin, proxy prefix dropped"
    file["size"] = "3"
    assert await send(bridge, raw) == {"success": False, "error": "wa:file-invalid"}
    file["url"] = "http://127.0.0.1:8001/api/webui/config"
    assert await send(bridge, raw) == {"success": False, "error": "wa:file-invalid"}
    assert len(files.requests) == 2, "a URL outside the transfer route is never fetched"


# ----- file fetch -----


async def fetch_reason(name: str, size: Any, port: int) -> str:
    with pytest.raises(Refusal) as err:
        await fetch_file(route(name), size, port=port)
    return err.value.reason


@pytest.mark.asyncio
async def test_fetch_limits(files: Files, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.invalid:3128")
    monkeypatch.setenv("NO_PROXY", "")
    assert await fetch_file(route("ok"), len(PDF), port=files.port) == PDF, "no proxy: the env proxy is ignored"
    assert await fetch_file(route("noetag"), None, port=files.port) == PDF
    assert await fetch_reason("corrupt", len(PDF), files.port) == "file-invalid", "SHA-256 differs from the ETag"
    assert await fetch_reason("big", None, files.port) == "file-too-large"
    assert await fetch_reason("ok", str(MAX_FILE_BYTES + 1), files.port) == "file-too-large"
    assert await fetch_reason("ok", "3", files.port) == "file-invalid"
    assert await fetch_reason("ok", "-3", files.port) == "file-invalid"
    assert await fetch_reason("redirect", None, files.port) == "file-fetch", "redirects are not followed"
    assert await fetch_reason("missing", None, files.port) == "file-fetch"
    assert await fetch_reason("ok", None, free_port()) == "file-fetch"
    assert {host for host, _ in files.requests} == {f"127.0.0.1:{files.port}"}
