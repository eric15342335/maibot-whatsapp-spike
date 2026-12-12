"""MaiBot adapter plugin for WhatsApp. The Bun adapter (its own container) connects to it over a loopback websocket.

The wire contract is docs/bridge-protocol.md. This module holds the SDK side: config, the message gateway, the
WebUI status badge and widgets. The websocket server is in bridge.py, the frame mappers in mapper.py.
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import secrets
import time
from contextlib import suppress
from typing import Any, ClassVar, Literal

import qrcode
from maibot_sdk import ConfigWidget, ConfigWidgetState, Field, MaiBotPlugin, MessageGateway, PluginConfigBase
from qrcode.image.pil import PilImage

from .bridge import Bridge, failure
from .mapper import PLATFORM, Json

GATEWAY = "whatsapp_gateway"
TOKEN_ENV = "WA_BRIDGE_TOKEN"  # noqa: S105  the name of the variable, not a secret
PORT_ENV = "WA_BRIDGE_PORT"  # not a WebUI field, so it cannot drift away from the adapter's MAIBOT_URL
DEFAULT_PORT = 8095
BADGE_ID = "whatsapp"
BADGE_TTL_S = 6 * 3600.0  # every push carries a new expiry, so the host sees a change and the WebUI refetches
BADGE_REFRESH_S = 3600.0
QR_TTL_S = 60.0


class PluginSection(PluginConfigBase):
    __ui_label__: ClassVar[str] = "Plugin"
    __ui_order__: ClassVar[int] = 0

    enabled: bool = Field(default=False, description="Enable the WhatsApp bridge")
    config_version: str = Field(default="1.0.0", description="Config version")


class BridgeSection(PluginConfigBase):
    __ui_label__: ClassVar[str] = "Bridge"
    __ui_order__: ClassVar[int] = 1

    maibot_port: int = Field(
        default=8001, ge=1, le=65535, description="Local MaiBot HTTP port that outbound files are downloaded from"
    )


class Settings(PluginConfigBase):
    plugin: PluginSection = Field(default_factory=PluginSection)
    bridge: BridgeSection = Field(default_factory=BridgeSection)


def bridge_port() -> int | None:
    """The listen port from WA_BRIDGE_PORT (default 8095), or None when the value is not a port number."""
    raw = os.environ.get(PORT_ENV, "").strip() or str(DEFAULT_PORT)
    port = int(raw) if raw.isascii() and raw.isdigit() and len(raw) <= 5 else 0
    return port if 0 < port <= 65535 else None


def render_qr(text: str) -> str:
    out = io.BytesIO()
    qrcode.make(text, image_factory=PilImage, border=2).save(out)
    return "data:image/png;base64," + base64.b64encode(out.getvalue()).decode("ascii")


class WhatsAppAdapterPlugin(MaiBotPlugin):
    config_model: ClassVar[type[PluginConfigBase] | None] = Settings
    config_widgets: ClassVar[list[ConfigWidget]] = [
        ConfigWidget(id="status", kind="status", label="WhatsApp"),
        ConfigWidget(id="pairing", kind="qrcode", label="Link a device"),
    ]

    def __init__(self) -> None:
        super().__init__()
        self.instance = secrets.token_hex(8)  # new on every load, so the adapter can tell a reload from a reconnect
        self._bridge: Bridge | None = None
        self._badge_task: asyncio.Task[None] | None = None
        self._changed = asyncio.Event()
        self._lifecycle = asyncio.Lock()
        self._qr: tuple[str, str] | None = None  # (qr text, rendered image)

    @property
    def config(self) -> Settings:
        settings = super().config
        if not isinstance(settings, Settings):
            raise TypeError("WhatsApp adapter config has the wrong type")
        return settings

    # ----- lifecycle -----

    async def on_load(self) -> None:
        self._bridge = Bridge(self, self.ctx.logger, self.instance)
        # runtime.set_status_badges fails until the host marks the plugin loaded, so it runs in a task.
        self._badge_task = asyncio.create_task(self._badge_loop(), name="whatsapp-badge")
        if self.config.plugin.enabled:
            await self._start(self._bridge)

    async def on_unload(self) -> None:
        async with self._lifecycle:
            if self._bridge is not None:
                await self._bridge.stop()
        task, self._badge_task = self._badge_task, None
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def on_config_update(self, scope: str, config_data: dict[str, Any], version: str) -> None:
        del version
        if scope != "self":
            return
        async with self._lifecycle:
            was_enabled = self.config.plugin.enabled
            self.set_plugin_config(config_data)
            bridge = self._bridge
            if bridge is None:
                return
            bridge.maibot_port = self.config.bridge.maibot_port
            if was_enabled != self.config.plugin.enabled:
                await bridge.stop()
                if self.config.plugin.enabled:
                    await self._start(bridge)
        self._changed.set()

    async def _start(self, bridge: Bridge) -> None:
        port = bridge_port()
        if port is None:
            bridge.last_error = f"{PORT_ENV} is not a port number, so the bridge is not listening"
            self.ctx.logger.error("%s is not a port number; the WhatsApp bridge is not listening", PORT_ENV)
            self._changed.set()
            return
        await bridge.start(port, self.config.bridge.maibot_port, os.environ.get(TOKEN_ENV, ""))

    # ----- what the bridge needs from MaiBot (bridge.Host) -----

    async def update_state(self, ready: bool, account: str) -> bool:
        return await self.ctx.gateway.update_state(
            GATEWAY, ready=ready, platform=PLATFORM, account_id=account, scope="", metadata={"protocol": "wa-bridge"}
        )

    async def route_message(self, message: Json, key: str) -> bool:
        return await self.ctx.gateway.route_message(GATEWAY, message, external_message_id=key, dedupe_key=key)

    def changed(self) -> None:
        self._changed.set()

    # ----- outbound -----

    @MessageGateway(
        name=GATEWAY,
        route_type="duplex",
        platform=PLATFORM,
        protocol="wa-bridge",
        description="WhatsApp through the Bun adapter",
        timeout_ms=180000,
    )
    async def send_to_whatsapp(
        self, message: Json, route: Json | None = None, metadata: Json | None = None, **kwargs: Any
    ) -> Json:
        del metadata, kwargs
        if self._bridge is None:
            return failure("bridge-down")
        return await self._bridge.send(message, route)

    # ----- WebUI -----

    def _badge_label(self) -> str | None:
        bridge = self._bridge
        if bridge is None or not self.config.plugin.enabled:
            return None
        if bridge.ready:
            return "WhatsApp connected"
        if bridge.connection is None:
            return "WhatsApp adapter offline"
        return "WhatsApp pairing" if bridge.qr or bridge.code else "WhatsApp down"

    async def _badge_loop(self) -> None:
        delay = 0.1
        while True:
            self._changed.clear()
            label = self._badge_label()
            badges = [{"id": BADGE_ID, "label": label, "expires_at": time.time() + BADGE_TTL_S}] if label else []
            try:
                await self.ctx.call_capability("runtime.set_status_badges", badges=badges)
            except Exception:  # pylint: disable=broad-exception-caught  # refused until the plugin counts as loaded
                await asyncio.sleep(delay)
                delay = min(delay * 2, 5.0)
                continue
            delay = 0.1
            with suppress(TimeoutError):
                await asyncio.wait_for(self._changed.wait(), BADGE_REFRESH_S)

    def _qr_image(self, qr: str) -> str:
        if self._qr is None or self._qr[0] != qr:
            self._qr = (qr, render_qr(qr))
        return self._qr[1]

    def _status(self) -> ConfigWidgetState:
        bridge = self._bridge
        if bridge is None or not self.config.plugin.enabled:
            return ConfigWidgetState(text="The bridge is off. Turn on plugin.enabled to start it.")
        conn = bridge.connection
        tone: Literal["success", "warning", "error"]
        if not bridge.listening:
            state, tone = "not listening", "error"
        elif conn is None:
            state, tone = f"waiting for the adapter on 127.0.0.1:{bridge_port()}", "warning"
        else:
            state, tone = ("ready", "success") if bridge.ready else ("adapter connected, gateway not ready", "warning")
        lines = [
            f"Bridge: {state}",
            f"Account: {bridge.account or 'unknown'}",
            f"WhatsApp: {conn.whatsapp if conn else 'unknown'}",
            f"Verified: {('yes' if conn.verified else 'no') if conn else 'unknown'}",
        ]
        if bridge.code:
            lines.append(f"Pairing code: {bridge.code}")
        lines.append(f"Last error: {bridge.last_error or 'none'}")
        return ConfigWidgetState(text="\n".join(lines), tone=tone)

    async def get_config_widget_state(self) -> dict[str, ConfigWidgetState]:
        bridge = self._bridge
        qr = bridge.qr if bridge is not None and self.config.plugin.enabled else None
        pairing = ConfigWidgetState(visible=False)
        if qr is not None and bridge is not None:
            image = self._qr_image(qr)
            text = "In WhatsApp, open Linked devices, tap Link a device and scan this code."
            if bridge.code:
                text += f" To link with a phone number instead, enter the code {bridge.code}."
            # The QR's lifetime counts from when its pairing frame arrived, not from when the panel first shows it.
            pairing = ConfigWidgetState(text=text, image=image, expires_at=bridge.qr_at + QR_TTL_S)
        return {"status": self._status(), "pairing": pairing}


def create_plugin() -> WhatsAppAdapterPlugin:
    return WhatsAppAdapterPlugin()
