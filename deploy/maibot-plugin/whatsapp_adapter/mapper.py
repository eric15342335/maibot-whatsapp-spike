"""Pure conversions between the adapter's legacy frames and MaiBot's gateway message dicts.

The contract is docs/bridge-protocol.md, sections "Inbound dict built by the plugin", "Outbound frame built by the
plugin" and "Mapping send_result to the gateway result". Nothing here does I/O.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

PLATFORM = "whatsapp"
Json = dict[str, Any]

# Refusals that legacy mode counted as sent. The planner must not retry them.
POLICY_REASONS = frozenset(
    {"human-takeover", "kill-switch", "account-restricted", "rate-cap", "queue-full", "duplicate", "stale", "custom"}
)
_MEDIA = ("image", "emoji", "voice")
_FILE_KEYS = ("name", "size", "mime_type", "base64")
_OUTBOUND_MEDIA = ("image", "emoji", "file")  # parseOutbound allows one of these per message
# MaiBot's file transfer route (src/files/service.py transfer_url). A reverse-proxy prefix in front of it is dropped.
_TRANSFER_ROUTE = re.compile(r"/api/files/bots/[0-9a-f]{32}/transfers/[A-Za-z0-9_-]{16,128}$")


def uncertain() -> Json:
    """The result for a send that may have gone out: MaiBot counts it as sent, so the planner does not retry."""
    return {"success": True, "metadata": {"uncertain": True}}


class MapError(ValueError):
    """The adapter sent a frame this mapper cannot read."""


class Refusal(Exception):
    """A reply the plugin refuses before writing it. `reason` becomes the gateway error `wa:<reason>`."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _segments(frame: Json) -> list[Any]:
    seg = frame.get("message_segment")
    if not isinstance(seg, dict):
        raise MapError("message_segment")
    segs = seg.get("data") if seg.get("type") == "seglist" else [seg]
    if not isinstance(segs, list):
        raise MapError("message_segment")
    return segs


def _inbound_segment(seg: Any) -> Any:
    if not isinstance(seg, dict):
        return seg
    kind, data = seg.get("type"), seg.get("data")
    if kind in _MEDIA:
        return {"type": kind, "data": "", "binary_data_base64": data}
    if kind == "at":
        data = {"target_user_id": data}
    elif kind == "reply":
        data = {"target_message_id": data}
    elif kind == "file" and isinstance(data, dict):
        data = {k: data[k] for k in _FILE_KEYS if data.get(k) is not None}
    elif kind != "text":
        return dict(seg)
    return {"type": kind, "data": data}


def inbound_to_gateway(frame: Any, account: str) -> Json:
    """Turn one legacy inbound frame (inboundFrame in src/translate.ts) into a gateway message dict."""
    if not isinstance(frame, dict):
        raise MapError("frame")
    info = frame.get("message_info")
    if not isinstance(info, dict):
        raise MapError("message_info")
    message_id, sent_at, user = info.get("message_id"), info.get("time"), info.get("user_info")
    if not isinstance(message_id, str) or not message_id:
        raise MapError("message_id")
    if isinstance(sent_at, bool) or not isinstance(sent_at, int | float):
        raise MapError("time")
    if not isinstance(user, dict):
        raise MapError("user_info")
    group = info.get("group_info")
    additional = info.get("additional_config")
    return {
        "message_id": message_id,
        "timestamp": str(sent_at),
        "platform": PLATFORM,
        "account_id": account,
        "scope": None,
        "message_info": {
            "user_info": {k: user.get(k) for k in ("user_id", "user_nickname", "user_cardname")},
            "group_info": {k: group.get(k) for k in ("group_id", "group_name")} if isinstance(group, dict) else None,
            "additional_config": dict(additional) if isinstance(additional, dict) else {},
        },
        "raw_message": [_inbound_segment(s) for s in _segments(frame)],
    }


@dataclass
class FileFetch:
    """A file segment whose bytes the plugin must fetch before the frame goes out. `target` is filled in place."""

    target: Json
    route: str  # the canonical transfer route, fetched from 127.0.0.1:<maibot_port>
    size: Any


@dataclass
class OutboundDraft:
    frame: Json
    files: list[FileFetch] = field(default_factory=list)


def _time(value: Any) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def transfer_route(url: Any) -> str:
    """The MaiBot transfer route at the end of the URL's path. Any other URL is refused."""
    match = _TRANSFER_ROUTE.search(urlsplit(url).path) if isinstance(url, str) else None
    if match is None:
        raise Refusal("file-invalid")
    return match.group(0)


def _outbound_file(data: Json, files: list[FileFetch]) -> Json:
    """Inline base64 goes as it is. Otherwise the bytes come from MaiBot's transfer route, which needs a file_ref."""
    out: Json = {"name": data.get("name"), "size": data.get("size"), "mime_type": data.get("mime_type")}
    inline = data.get("base64")
    if isinstance(inline, str) and inline:
        out["base64"] = inline
    elif isinstance(data.get("file_ref"), str) and data["file_ref"]:
        files.append(FileFetch(out, transfer_route(data.get("url")), data.get("size")))
    else:
        raise Refusal("file-invalid")
    return out


def _outbound_segment(seg: Any, files: list[FileFetch]) -> Any:
    if not isinstance(seg, dict):
        return seg
    kind, data = seg.get("type"), seg.get("data")
    if kind in ("image", "emoji"):
        return {"type": kind, "data": seg.get("binary_data_base64")}
    if kind == "at" and isinstance(data, dict):
        data = {"target_user_id": data.get("target_user_id")}
    elif kind == "reply" and isinstance(data, dict):
        data = data.get("target_message_id")
    elif kind == "file" and isinstance(data, dict):
        data = _outbound_file(data, files)
    elif kind not in ("text", "reply"):
        return seg
    return {"type": kind, "data": data}


def build_outbound(message: Json, account: str) -> OutboundDraft:
    """Turn a gateway message dict into the legacy outbound frame that parseOutbound validates.

    The DM target comes only from additional_config.platform_io_target_user_id, never from message_info.user_info,
    which is the bot itself. Only a reply segment becomes a quote; the top-level reply_to is ignored. More than one
    media segment is refused here, before any file is fetched.
    """
    raw = message.get("raw_message")
    raw = raw if isinstance(raw, list) else []
    if sum(1 for s in raw if isinstance(s, dict) and s.get("type") in _OUTBOUND_MEDIA) > 1:
        raise Refusal("too-many-media")
    mi = message.get("message_info")
    mi = mi if isinstance(mi, dict) else {}
    extra = mi.get("additional_config")
    extra = extra if isinstance(extra, dict) else {}
    group = mi.get("group_info")
    group_id = group.get("group_id") if isinstance(group, dict) else None
    group_id = group_id or extra.get("platform_io_target_group_id")
    info: Json = {
        "platform": PLATFORM,
        "message_id": message.get("message_id"),
        "time": _time(message.get("timestamp")),
        "additional_config": {"platform_io_account_id": account},
    }
    if group_id:
        info["group_info"] = {"group_id": group_id}
    elif isinstance(extra.get("platform_io_target_user_id"), str):
        info["receiver_info"] = {"user_info": {"user_id": extra["platform_io_target_user_id"]}}
    files: list[FileFetch] = []
    segs = [_outbound_segment(s, files) for s in raw]
    return OutboundDraft({"message_info": info, "message_segment": {"type": "seglist", "data": segs}}, files)


def gateway_result(frame: Json) -> Json:
    """Map one send_result frame to what the gateway method returns. Anything unreadable counts as uncertain."""
    result, reason = frame.get("result"), frame.get("reason")
    if result == "sent":
        stanza = frame.get("stanza")
        return {"success": True, "metadata": {"wa_stanza": stanza} if isinstance(stanza, str) else {}}
    if result == "refused":
        code = reason[:100] if isinstance(reason, str) and reason else "refused"
        if code in POLICY_REASONS:
            return {"success": True, "metadata": {"wa_refused": code}}
        return {"success": False, "error": "wa:" + code}
    return uncertain()
