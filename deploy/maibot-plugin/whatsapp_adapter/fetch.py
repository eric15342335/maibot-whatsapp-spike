"""Download an outbound file from MaiBot's local HTTP service (docs/bridge-protocol.md, "File fetch").

The caller passes only MaiBot's canonical transfer route (mapper.transfer_route). The origin is pinned to 127.0.0.1
and the configured port, so a URL built from MaiBot's advertised base URL cannot send the request anywhere else.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any

import aiohttp

from .mapper import Refusal

MAX_FILE_BYTES = 8 * 1024 * 1024
FETCH_TIMEOUT_S = 30.0
# MaiBot's transfer endpoint sends the stored SHA-256 as a quoted hex ETag (src/files/http.py download_transfer).
_SHA256_ETAG = re.compile(r'(?:W/)?"([0-9a-f]{64})"')


def _declared_size(size: Any) -> int | None:
    if size is None or size == "":
        return None
    if isinstance(size, str) and size.isascii() and size.isdigit() and len(size) <= 16:
        return int(size)
    if isinstance(size, int) and not isinstance(size, bool) and size >= 0:
        return size
    raise Refusal("file-invalid")


async def fetch_file(
    route: str, size: Any, *, port: int, limit: int = MAX_FILE_BYTES, timeout_s: float = FETCH_TIMEOUT_S
) -> bytes:
    """Fetch at most `limit` bytes with no proxy and no redirects. The body must match the declared size and the
    SHA-256 in the ETag when there is one."""
    expected = _declared_size(size)
    if expected is not None and expected > limit:
        raise Refusal("file-too-large")
    body = bytearray()
    try:
        async with (
            aiohttp.ClientSession(trust_env=False, timeout=aiohttp.ClientTimeout(total=timeout_s)) as session,
            session.get(f"http://127.0.0.1:{port}{route}", allow_redirects=False) as resp,
        ):
            if resp.status != 200:
                raise Refusal("file-fetch")
            etag = _SHA256_ETAG.fullmatch(resp.headers.get("ETag", ""))
            async for chunk in resp.content.iter_chunked(64 * 1024):
                body += chunk
                if len(body) > limit:
                    raise Refusal("file-too-large")
    except (aiohttp.ClientError, TimeoutError) as exc:
        raise Refusal("file-fetch") from exc
    if expected is not None and len(body) != expected:
        raise Refusal("file-invalid")
    if etag is not None and hashlib.sha256(body).hexdigest() != etag.group(1):
        raise Refusal("file-invalid")
    return bytes(body)
