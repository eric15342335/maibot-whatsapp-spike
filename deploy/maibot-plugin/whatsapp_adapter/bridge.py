"""Loopback websocket server that the Bun adapter connects to. The contract is docs/bridge-protocol.md.

The bridge knows nothing about the plugin SDK. It talks to MaiBot through the small `Host` interface, so tests can
run it with a fake host. Logs never contain message text, phone numbers, JIDs, message keys or the token.
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import secrets
import time
from collections.abc import Coroutine
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any, Protocol

from aiohttp import WSCloseCode, WSMsgType, web

from .fetch import fetch_file
from .mapper import Json, MapError, Refusal, build_outbound, gateway_result, inbound_to_gateway
from .readiness import Readiness

PATH = "/wa-bridge"
PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 24 * 1024 * 1024  # inbound frames; a 16 MiB voice note is about 21.3 MiB as base64
MAX_SEND_BYTES = 15 * 1024 * 1024  # outbound send frames stay under the adapter's 16 MiB limit
SEND_WINDOW_S = 120.0  # the adapter refuses a send whose deadline has passed
RESULT_GRACE_S = 40.0  # covers the adapter's Baileys send timeout (20 s by default) plus margin
WHATSAPP_STATES = frozenset({"open", "connecting", "closed"})
SERVICE_RESTART = 1012  # WSCloseCode.SERVICE_RESTART: the adapter reconnects


class Host(Protocol):
    """What the bridge needs from MaiBot."""

    async def update_state(self, ready: bool, account: str) -> bool: ...

    async def route_message(self, message: Json, key: str) -> bool: ...

    def changed(self) -> None:
        """Bridge status changed: refresh the WebUI badge and widgets."""


@dataclass(eq=False)
class Connection:
    ws: web.WebSocketResponse
    hello: bool = False  # set once welcome has been written
    account: str = ""
    whatsapp: str = "closed"
    verified: bool = False
    worker: asyncio.Task[None] | None = field(default=None, repr=False)


def failure(reason: str) -> Json:
    return {"success": False, "error": "wa:" + reason}


def _parse(data: str) -> Json | None:
    try:
        frame = json.loads(data)
    except ValueError:
        return None
    return frame if isinstance(frame, dict) and isinstance(frame.get("op"), str) else None


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _encode(frame: Json) -> tuple[str, int]:
    text = json.dumps(frame, ensure_ascii=False)
    return text, len(text.encode("utf-8"))


class Bridge:  # pylint: disable=too-many-instance-attributes  # connection, sends and status in one place
    def __init__(
        self,
        host: Host,
        logger: logging.Logger,
        instance: str,
        *,
        send_window_s: float = SEND_WINDOW_S,
        result_grace_s: float = RESULT_GRACE_S,
    ) -> None:
        self.host = host
        self.log = logger
        self.instance = instance
        self.send_window_s = send_window_s
        self.result_grace_s = result_grace_s
        self.maibot_port = 8001
        self.account = ""
        self.qr: str | None = None
        self.qr_at = 0.0  # when the pairing frame with this QR arrived
        self.code: str | None = None
        self.last_error = ""
        self._token = b""
        self._session: str | None = None
        self._runner: web.AppRunner | None = None
        self._current: Connection | None = None
        self._pending: dict[str, asyncio.Future[Json]] = {}
        self._tasks: set[asyncio.Task[Any]] = set()
        self.readiness = Readiness(host, logger, self._wanted, self._note_error)

    # ----- status -----

    @property
    def listening(self) -> bool:
        return self._runner is not None

    @property
    def connection(self) -> Connection | None:
        """The current adapter connection once its hello has been answered with welcome."""
        conn = self._current
        return conn if conn is not None and conn.hello else None

    @property
    def ready(self) -> bool:
        return self.readiness.ready

    def _wanted(self) -> tuple[bool, str]:
        """Ready means: authenticated, hello answered, and WhatsApp open. It does not wait for `verified`."""
        conn = self.connection
        if conn is None:
            return False, self.account
        return self.listening and conn.whatsapp == "open", conn.account

    def _note_error(self, message: str) -> None:
        self.last_error = message

    # ----- lifecycle -----

    async def start(self, port: int, maibot_port: int, token: str) -> bool:
        """Listen on 127.0.0.1:<port>. Without a token the bridge stays down and says why in last_error."""
        self.maibot_port = maibot_port
        if not token:
            self.last_error = "WA_BRIDGE_TOKEN is not set, so the bridge is not listening"
            self.log.error("WA_BRIDGE_TOKEN is not set; the WhatsApp bridge is not listening")
            self.host.changed()
            return False
        self._token = token.encode()
        app = web.Application()
        app.router.add_get(PATH, self._handle)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=5.0)
        await runner.setup()
        try:
            await web.TCPSite(runner, "127.0.0.1", port).start()
        except OSError as exc:
            await runner.cleanup()
            self.last_error = f"Cannot listen on 127.0.0.1:{port}: {exc.strerror or exc}"
            self.log.error("cannot listen on 127.0.0.1:%s: %s", port, exc.strerror or exc)
            self.host.changed()
            return False
        self._runner = runner
        self.last_error = ""
        self.log.info("WhatsApp bridge listening on 127.0.0.1:%s%s", port, PATH)
        self.host.changed()
        return True

    async def stop(self) -> None:
        """Close the adapter connection with 1012 and declare the gateway not ready."""
        runner, self._runner = self._runner, None
        conn, self._current = self._current, None
        self.qr = self.code = None
        if conn is not None:
            self._retire(conn)
            await self._close(conn, SERVICE_RESTART, "plugin unload")
        await self.readiness.close()
        if runner is not None:
            await runner.cleanup()
        self.host.changed()

    # ----- connection -----

    def _token_ok(self, header: str | None) -> bool:
        given = (header or "").removeprefix("Bearer ").encode()
        return bool(given) and hmac.compare_digest(given, self._token)

    async def _handle(self, request: web.Request) -> web.StreamResponse:
        ws = web.WebSocketResponse(max_msg_size=MAX_FRAME_BYTES, heartbeat=30.0)
        await ws.prepare(request)
        if not self._token_ok(request.headers.get("Authorization")):
            self.last_error = "Refused an adapter connection with a wrong token"
            self.log.warning("refused an adapter connection with a wrong token")
            await ws.close(code=WSCloseCode.POLICY_VIOLATION, message=b"unauthorized")
            self.host.changed()
            return ws
        conn = Connection(ws)
        queue: asyncio.Queue[Json] = asyncio.Queue()
        conn.worker = asyncio.create_task(self._work(conn, queue))
        old, self._current = self._current, conn
        if old is not None:
            self.log.info("a new adapter connection replaced the old one")
            self._retire(old)
            self._spawn(self._close(old, SERVICE_RESTART, "replaced"))
        else:
            self.log.info("adapter connected")
        self.readiness.changed()
        try:
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT or self._current is not conn:
                    continue  # frames still buffered from a replaced connection are dropped
                frame = _parse(msg.data)
                if frame is None:
                    self.log.warning("ignored a frame that is not a JSON object with an op")
                elif frame["op"] == "send_result":
                    await self._on_send_result(conn, frame)  # at once, so a slow inbound never delays a send
                else:
                    queue.put_nowait(frame)
        finally:
            self._retire(conn)
            if self._current is conn:  # the close of a connection that was already replaced is ignored
                self._current = None
                self.qr = self.code = None
                self.log.info("adapter disconnected (close code %s)", ws.close_code)
                self.readiness.changed()
        return ws

    def _retire(self, conn: Connection) -> None:
        if conn.worker is not None:
            conn.worker.cancel()

    async def _close(self, conn: Connection, code: int, reason: str) -> None:
        with suppress(Exception):
            await conn.ws.close(code=code, message=reason.encode())

    def _spawn(self, coro: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _send(self, conn: Connection, frame: Json) -> bool:
        if conn.ws.closed:
            return False
        try:
            await conn.ws.send_str(json.dumps(frame, ensure_ascii=False))
        except (ConnectionError, RuntimeError):
            return False
        return True

    async def _work(self, conn: Connection, queue: asyncio.Queue[Json]) -> None:
        """Handle frames in arrival order, so a hello is always declared before the inbound that follows it."""
        while True:
            frame = await queue.get()
            if self._current is not conn:
                return
            try:
                await self._dispatch(conn, frame)
            except Exception as exc:  # pylint: disable=broad-exception-caught  # one bad frame must not stop the socket
                self.log.error("failed to handle a %s frame: %s", frame["op"][:32], type(exc).__name__)

    async def _dispatch(self, conn: Connection, frame: Json) -> None:
        op = frame["op"]
        if op == "hello":
            await self._hello(conn, frame)
        elif not conn.hello:
            self.log.warning("ignored a %s frame that arrived before hello", op[:32])
            if op == "inbound" and isinstance(frame.get("id"), str):
                reply = {"op": "inbound_result", "id": frame["id"], "result": "refused", "reason": "no-hello"}
                await self._send(conn, reply)
        elif op == "state":
            self._set_whatsapp(conn, frame)
            self.readiness.changed()
            await self.readiness.settle()
        elif op == "pairing":
            self._set_pairing(frame)
        elif op == "inbound":
            await self._inbound(conn, frame)
        else:
            self.log.info("ignored unknown op %s", op[:32])

    async def _hello(self, conn: Connection, frame: Json) -> None:
        if conn.hello:
            self.log.warning("ignored a second hello on the same connection")
            return
        version, account, session = frame.get("v"), frame.get("account"), frame.get("session")
        if isinstance(version, bool) or version != PROTOCOL_VERSION:
            self.last_error = "The adapter speaks an unsupported bridge protocol version"
            self.log.error("closing the adapter connection: unsupported protocol version")
            await self._close(conn, WSCloseCode.POLICY_VIOLATION, "unsupported version")
            return
        if not isinstance(account, str) or not 0 < len(account) <= 256:
            self.last_error = "The adapter sent a hello without an account"
            await self._close(conn, WSCloseCode.POLICY_VIOLATION, "bad hello")
            return
        if isinstance(session, str) and session:
            if self._session is not None and session != self._session:
                self._settle_pending("the adapter restarted")
            self._session = session
        conn.account = self.account = account
        self._set_whatsapp(conn, frame)
        # The adapter ignores a send that arrives before welcome, so the connection counts only once welcome is out.
        if not await self._send(conn, {"op": "welcome", "v": PROTOCOL_VERSION, "instance": self.instance}):
            return
        conn.hello = True
        self.log.info("adapter hello: whatsapp=%s verified=%s", conn.whatsapp, conn.verified)
        self.readiness.changed()
        await self.readiness.settle()

    def _set_whatsapp(self, conn: Connection, frame: Json) -> None:
        state = frame.get("whatsapp")
        if state in WHATSAPP_STATES:
            conn.whatsapp = state
        if isinstance(frame.get("verified"), bool):
            conn.verified = frame["verified"]
        if conn.whatsapp == "open":
            self.qr = self.code = None

    def _set_pairing(self, frame: Json) -> None:
        qr, code = frame.get("qr"), frame.get("code")
        qr = qr if isinstance(qr, str) and 0 < len(qr) <= 4096 else None
        if qr is not None and qr != self.qr:
            self.qr_at = time.time()
        self.qr = qr
        self.code = code if isinstance(code, str) and 0 < len(code) <= 64 else None
        self.host.changed()

    # ----- inbound -----

    async def _inbound(self, conn: Connection, frame: Json) -> None:
        key = frame.get("id")
        if not isinstance(key, str) or not key:
            self.log.warning("ignored an inbound frame without an id")
            return
        result, reason = await self._route(conn, key, frame.get("frame"))
        reply: Json = {"op": "inbound_result", "id": key, "result": result}
        if reason:
            reply["reason"] = reason
        await self._send(conn, reply)

    async def _route(self, conn: Connection, key: str, legacy: Any) -> tuple[str, str]:
        if not self.ready:
            return "refused", "not-ready"
        try:
            message = inbound_to_gateway(legacy, conn.account)
        except MapError as exc:
            self.log.warning("refused an inbound frame with a bad %s", exc)
            return "refused", "bad-frame"
        if message["message_id"] != key:
            self.log.warning("refused an inbound frame whose id differs from its message id")
            return "refused", "bad-frame"
        try:
            accepted = await self.host.route_message(message, key)
        except Exception as exc:  # pylint: disable=broad-exception-caught  # mapped to a result for the adapter
            if not self.ready or getattr(exc, "code", None) == "E_METHOD_NOT_ALLOWED":
                return "refused", "not-ready"
            self.log.warning("route_message failed: %s", type(exc).__name__)
            return "unknown", "error"
        return ("accepted", "") if accepted else ("refused", "maibot-refused")

    # ----- sends -----

    async def _on_send_result(self, conn: Connection, frame: Json) -> None:
        cid = frame.get("id")
        if not conn.hello or not isinstance(cid, str):
            self.log.warning("ignored a send_result before welcome or without an id")
            return
        await self._send(conn, {"op": "result_ack", "id": cid})  # every result, so the adapter can drop it
        future = self._pending.get(cid)
        if future is None or future.done():
            self.log.info("acknowledged a send_result for a send that is no longer waiting")
            return
        future.set_result(frame)

    def _settle_pending(self, why: str) -> None:
        waiting = [f for f in self._pending.values() if not f.done()]
        for future in waiting:
            future.set_result({"result": "unknown", "reason": "adapter-restart"})
        if waiting:
            self.log.warning("%s; %d pending sends counted as sent", why, len(waiting))

    async def send(self, message: Json, route: Json | None) -> Json:
        """One MaiBot reply: map it, fetch its file, hand it to the adapter and wait for the outcome."""
        if self.connection is None:
            return failure("bridge-down")
        mid = message.get("message_id")
        if not isinstance(mid, str) or not mid:
            return failure("message-id")
        cid = f"{mid}#{secrets.token_hex(4)}"  # one id per attempt, so an old result never settles a new send
        deadline = time.time() + self.send_window_s
        try:
            text = await self._send_frame(cid, message, route or {}, deadline)
        except Refusal as exc:
            self.log.warning("send %s: refused before writing (%s)", cid, exc.reason)
            return failure(exc.reason)
        future: asyncio.Future[Json] = asyncio.get_running_loop().create_future()
        self._pending[cid] = future
        try:
            conn = self.connection
            if conn is None or conn.ws.closed:
                return failure("bridge-down")  # nothing was written
            try:
                await conn.ws.send_str(text)
            except (ConnectionError, RuntimeError):
                # The frame may have reached the adapter; it replays the result after reconnecting.
                self.log.warning("send %s: the write failed after it started; waiting for the result", cid)
            return self._outcome(cid, await self._wait(cid, future, deadline))
        except asyncio.CancelledError:
            current = self._current
            if current is not None:
                await self._send(current, {"op": "cancel", "id": cid})
            raise
        finally:
            if self._pending.get(cid) is future:
                del self._pending[cid]

    async def _send_frame(self, cid: str, message: Json, route: Json, deadline: float) -> str:
        """The send frame as JSON text, with file bytes fetched from MaiBot. Large base64 work runs in a thread."""
        account = route.get("account_id") or message.get("account_id") or self.account
        draft = build_outbound(message, str(account))
        for item in draft.files:
            data = await fetch_file(item.route, item.size, port=self.maibot_port)
            item.target["base64"] = await asyncio.to_thread(_b64, data)
        frame = {"op": "send", "id": cid, "deadline": int(deadline * 1000), "frame": draft.frame}
        text, size = await asyncio.to_thread(_encode, frame)
        if size > MAX_SEND_BYTES:
            raise Refusal("frame-too-large")
        return text

    async def _wait(self, cid: str, future: asyncio.Future[Json], deadline: float) -> Json:
        try:
            return await asyncio.wait_for(future, max(0.0, deadline + self.result_grace_s - time.time()))
        except TimeoutError:
            self.log.warning("send %s: no send_result in time", cid)
            return {"result": "unknown"}

    def _outcome(self, cid: str, result: Json) -> Json:
        outcome = gateway_result(result)
        meta = outcome.get("metadata", {})
        if not outcome["success"]:
            self.log.warning("send %s: failed (%s)", cid, outcome["error"])
        elif meta.get("uncertain"):
            self.log.warning("send %s: outcome unknown; counted as sent", cid)
        elif "wa_refused" in meta:
            self.log.info("send %s: refused by policy (%s); counted as sent", cid, meta["wa_refused"])
        return outcome
