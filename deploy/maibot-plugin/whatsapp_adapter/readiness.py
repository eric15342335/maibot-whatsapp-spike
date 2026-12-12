"""Keeps MaiBot's gateway state in line with the adapter connection (docs/bridge-protocol.md, "Readiness").

Every update_state call runs in one task that lives as long as the bridge, so a socket that closes in the middle of
an update cannot leave a route registered behind it. After each call the task compares the host state with what the
current connection wants and calls again if they differ. A failed call is retried with backoff (1 s doubling to
30 s) for as long as the wanted state still differs.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from contextlib import suppress
from typing import Protocol

RETRY_FIRST_S = 1.0
RETRY_MAX_S = 30.0


class StateHost(Protocol):
    async def update_state(self, ready: bool, account: str) -> bool: ...

    def changed(self) -> None: ...


class Readiness:  # pylint: disable=too-many-instance-attributes  # host state, wake-ups and the task
    def __init__(
        self,
        host: StateHost,
        logger: logging.Logger,
        wanted: Callable[[], tuple[bool, str]],
        on_error: Callable[[str], None],
    ) -> None:
        self._host = host
        self._log = logger
        self._wanted = wanted
        self._on_error = on_error
        self._host_ready: bool | None = False  # a fresh load has no route; None: unknown, so the next pass calls
        self._host_account = ""
        self._dirty = asyncio.Event()
        self._settled = asyncio.Event()
        self._settled.set()
        self._generation = 0
        self._task: asyncio.Task[None] | None = None

    @property
    def ready(self) -> bool:
        """True when MaiBot has accepted the route that the current connection wants."""
        want, account = self._wanted()
        return want and self._host_ready is True and self._host_account == account

    def changed(self) -> None:
        """The connection changed. The task reconciles; settle() waits for that pass."""
        self._generation += 1
        self._settled.clear()
        self._dirty.set()
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run(), name="whatsapp-readiness")

    async def settle(self, within: float = 10.0) -> None:
        """Wait until the latest change has had one update_state attempt (not its retries)."""
        with suppress(TimeoutError):
            await asyncio.wait_for(self._settled.wait(), within)

    async def close(self) -> None:
        """Tell MaiBot the gateway is down (the caller has already dropped the connection), then stop the task."""
        self._host_ready = None
        self.changed()
        await self.settle(5.0)
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def _run(self) -> None:
        delay = RETRY_FIRST_S
        while True:
            await self._dirty.wait()
            self._dirty.clear()
            generation = self._generation
            ok = await self._reconcile()
            if self._generation == generation:
                self._settled.set()
            self._host.changed()
            if ok:
                delay = RETRY_FIRST_S
                continue
            with suppress(TimeoutError):
                await asyncio.wait_for(self._dirty.wait(), delay)
            delay = min(delay * 2, RETRY_MAX_S)
            self._dirty.set()

    async def _reconcile(self) -> bool:
        want, account = self._wanted()
        if self._host_ready is want and (not want or self._host_account == account):
            return True
        account = account if want else self._host_account or account
        try:
            accepted = await self._host.update_state(want, account)
        except Exception as exc:  # pylint: disable=broad-exception-caught  # host state unknown: retried
            self._host_ready = None
            self._log.warning("update_state(ready=%s) failed: %s; retrying", want, type(exc).__name__)
            return False
        if want and not accepted:
            self._host_ready = False
            self._on_error("MaiBot did not accept the WhatsApp gateway route")
            self._log.warning("MaiBot did not accept the WhatsApp gateway route; retrying")
            return False
        self._host_ready, self._host_account = want, account
        self._log.info("WhatsApp gateway %s", "ready" if want else "not ready")
        return True
