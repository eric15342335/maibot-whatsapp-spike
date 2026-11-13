"""Offline guard for Python test processes: only loopback TCP and Unix sockets may connect.

Imported first by the gateway fixture and by test/core/conftest.py. A blocked attempt raises, so the run fails.
"""

import socket
from typing import Any

LOOPBACK = {"127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"}
blocked: list[str] = []

_connect = socket.socket.connect
_connect_ex = socket.socket.connect_ex
_getaddrinfo = socket.getaddrinfo


def _check(address: Any) -> None:
    if isinstance(address, (str, bytes)):
        return  # AF_UNIX path
    host = str(address[0]).strip("[]") if isinstance(address, tuple) and address else str(address)
    if host not in LOOPBACK:
        blocked.append(host)
        raise ConnectionRefusedError(f"offline test guard: blocked network connection to {host}")


def _guarded_connect(self: socket.socket, address: Any) -> None:
    _check(address)
    _connect(self, address)


def _guarded_connect_ex(self: socket.socket, address: Any) -> int:
    _check(address)
    return _connect_ex(self, address)


def _guarded_getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
    if host is not None:
        _check((host,))
    return _getaddrinfo(host, *args, **kwargs)


socket.socket.connect = _guarded_connect  # type: ignore[method-assign,assignment]
socket.socket.connect_ex = _guarded_connect_ex  # type: ignore[method-assign,assignment]
socket.getaddrinfo = _guarded_getaddrinfo
