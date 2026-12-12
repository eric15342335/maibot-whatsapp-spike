"""Unit tests for the bridge plugin's frame mappers (deploy/maibot-plugin/whatsapp_adapter/mapper.py).

The contract is docs/bridge-protocol.md: "Inbound dict built by the plugin", "Outbound frame built by the plugin" and
"Mapping send_result to the gateway result".
"""

from typing import Any

import pytest
from wa_plugin import BOT, BROADCAST, GROUP, HUMAN, gateway_outbound, key, legacy_inbound

from whatsapp_adapter.mapper import (
    POLICY_REASONS,
    MapError,
    Refusal,
    build_outbound,
    gateway_result,
    inbound_to_gateway,
    transfer_route,
)

Json = dict[str, Any]
LID = "321@lid"
PNG_B64 = "iVBORw0KGgo="


def info(message: Json) -> Json:
    result: Json = message["message_info"]
    return result


# ----- inbound -----


def test_group_message_top_level_and_info() -> None:
    mid = key(GROUP, HUMAN, "g1")
    frame = legacy_inbound(mid, [{"type": "text", "data": "你好"}])
    frame["message_info"]["time"] = 1797023013
    out = inbound_to_gateway(frame, BOT)
    assert {k: out[k] for k in ("message_id", "timestamp", "platform", "account_id", "scope")} == {
        "message_id": mid,
        "timestamp": "1797023013",
        "platform": "whatsapp",
        "account_id": BOT,
        "scope": None,
    }
    assert info(out) == {
        "user_info": {"user_id": HUMAN, "user_nickname": "阿岚", "user_cardname": None},
        "group_info": {"group_id": GROUP, "group_name": "测试群A"},
        "additional_config": {"platform_io_account_id": BOT},
    }
    assert out["raw_message"] == [{"type": "text", "data": "你好"}]


def test_dm_has_no_group() -> None:
    out = inbound_to_gateway(legacy_inbound(key(HUMAN, HUMAN, "d1"), [{"type": "text", "data": "hi"}], group=None), BOT)
    assert info(out)["group_info"] is None
    assert info(out)["user_info"]["user_id"] == HUMAN


def test_broadcast_list_message_is_a_dm_from_its_sender() -> None:
    frame = legacy_inbound(key(BROADCAST, HUMAN, "b1"), [{"type": "text", "data": "群发"}], group=None)
    out = inbound_to_gateway(frame, BOT)
    assert out["message_id"] == key(BROADCAST, HUMAN, "b1")
    assert info(out)["group_info"] is None
    assert info(out)["user_info"]["user_id"] == HUMAN


def test_manual_self_group_keeps_the_flag() -> None:
    frame = legacy_inbound(key(GROUP, BOT, "ms"), [{"type": "text", "data": "x"}], sender=BOT, wa_manual_self=True)
    out = inbound_to_gateway(frame, BOT)
    assert info(out)["user_info"]["user_id"] == BOT
    assert info(out)["additional_config"] == {"platform_io_account_id": BOT, "wa_manual_self": True}


def test_manual_self_dm_keeps_the_peer() -> None:
    segs = [{"type": "text", "data": "x"}]
    frame = legacy_inbound(
        key(LID, BOT, "ms-dm"), segs, group=None, sender=BOT, wa_manual_self=True, platform_io_target_user_id=LID
    )
    out = inbound_to_gateway(frame, BOT)
    assert info(out)["additional_config"] == {
        "platform_io_account_id": BOT,
        "wa_manual_self": True,
        "platform_io_target_user_id": LID,
    }


def test_reply_and_at_segments() -> None:
    target = key(GROUP, HUMAN, "amb")
    segs = [{"type": "reply", "data": target}, {"type": "at", "data": BOT}, {"type": "text", "data": "你好"}]
    out = inbound_to_gateway(legacy_inbound(key(GROUP, HUMAN, "cmd"), segs), BOT)
    assert out["raw_message"] == [
        {"type": "reply", "data": {"target_message_id": target}},
        {"type": "at", "data": {"target_user_id": BOT}},
        {"type": "text", "data": "你好"},
    ]


def test_reply_without_native_quote_stays_text() -> None:
    text = "[回复了一条作者未核验的消息: 旧话] 回应"
    out = inbound_to_gateway(legacy_inbound(key(GROUP, HUMAN, "uq"), [{"type": "text", "data": text}]), BOT)
    assert out["raw_message"] == [{"type": "text", "data": text}]


@pytest.mark.parametrize("kind", ["image", "emoji", "voice"])
def test_media_bytes_go_to_binary_data_base64(kind: str) -> None:
    out = inbound_to_gateway(legacy_inbound(key(GROUP, HUMAN, kind), [{"type": kind, "data": PNG_B64}]), BOT)
    assert out["raw_message"] == [{"type": kind, "data": "", "binary_data_base64": PNG_B64}]


def test_file_with_bytes_and_metadata_only() -> None:
    with_bytes = {"name": "报告.pdf", "size": "17", "mime_type": "application/pdf", "base64": "JVBERi0xLjcgZG9j"}
    too_big = {"name": "big.mp4", "size": "17825792", "mime_type": "video/mp4"}
    segs = [{"type": "file", "data": with_bytes}, {"type": "file", "data": too_big}]
    out = inbound_to_gateway(legacy_inbound(key(GROUP, HUMAN, "f"), segs), BOT)
    assert out["raw_message"] == [{"type": "file", "data": with_bytes}, {"type": "file", "data": too_big}]


def test_unknown_segment_passes_through() -> None:
    seg = {"type": "location", "data": {"lat": 1}}
    out = inbound_to_gateway(legacy_inbound(key(GROUP, HUMAN, "loc"), [seg]), BOT)
    assert out["raw_message"] == [seg]


@pytest.mark.parametrize(
    "broken",
    [
        None,
        {},
        {"message_info": {"message_id": "", "time": 1, "user_info": {}}},
        {"message_info": {"message_id": "x", "time": True, "user_info": {}}},
        {"message_info": {"message_id": "x", "time": 1, "user_info": "me"}},
        {"message_info": {"message_id": "x", "time": 1, "user_info": {}}, "message_segment": None},
    ],
)
def test_broken_frames_raise(broken: Any) -> None:
    with pytest.raises(MapError):
        inbound_to_gateway(broken, BOT)


# ----- outbound -----


def test_group_frame() -> None:
    draft = build_outbound(gateway_outbound([{"type": "text", "data": "hi"}]), BOT)
    assert not draft.files
    assert draft.frame == {
        "message_info": {
            "platform": "whatsapp",
            "message_id": "send_api_1797023013151",
            "time": 1797023013.151516,
            "additional_config": {"platform_io_account_id": BOT},
            "group_info": {"group_id": GROUP},
        },
        "message_segment": {"type": "seglist", "data": [{"type": "text", "data": "hi"}]},
    }


def test_group_id_falls_back_to_additional_config() -> None:
    message = gateway_outbound([{"type": "text", "data": "hi"}])
    info(message)["group_info"] = None
    assert build_outbound(message, BOT).frame["message_info"]["group_info"] == {"group_id": GROUP}


def test_dm_target_comes_from_additional_config_never_from_the_sender() -> None:
    message = gateway_outbound([{"type": "text", "data": "hi"}], group=None, dm=HUMAN)
    frame_info = build_outbound(message, BOT).frame["message_info"]
    assert frame_info["receiver_info"] == {"user_info": {"user_id": HUMAN}}
    assert "group_info" not in frame_info
    info(message)["additional_config"] = {}
    assert "receiver_info" not in build_outbound(message, BOT).frame["message_info"], "no target: adapter refuses"


def test_reply_segment_quotes_and_reply_to_is_ignored() -> None:
    target = key(GROUP, HUMAN, "amb")
    quoted = gateway_outbound(
        [
            {"type": "reply", "data": {"target_message_id": target, "target_message_content": "hello"}},
            {"type": "text", "data": "quoted"},
        ],
        reply_to=target,
    )
    assert build_outbound(quoted, BOT).frame["message_segment"]["data"] == [
        {"type": "reply", "data": target},
        {"type": "text", "data": "quoted"},
    ]
    anchored = gateway_outbound([{"type": "text", "data": "no quote"}], reply_to=target)
    assert build_outbound(anchored, BOT).frame["message_segment"]["data"] == [{"type": "text", "data": "no quote"}]


def test_at_and_unknown_segments() -> None:
    raw: list[Json] = [
        {"type": "at", "data": {"target_user_id": HUMAN, "target_user_nickname": None}},
        {"type": "voice", "data": "", "binary_data_base64": "T2dnUw=="},
    ]
    assert build_outbound(gateway_outbound(raw), BOT).frame["message_segment"]["data"] == [
        {"type": "at", "data": {"target_user_id": HUMAN}},
        raw[1],
    ]


@pytest.mark.parametrize("kind", ["image", "emoji"])
def test_image_and_emoji_bytes(kind: str) -> None:
    raw = [{"type": kind, "data": "表情", "binary_data_base64": PNG_B64}]
    assert build_outbound(gateway_outbound(raw), BOT).frame["message_segment"]["data"] == [
        {"type": kind, "data": PNG_B64}
    ]


ROUTE = "/api/files/bots/" + "0" * 32 + "/transfers/WMR8RXMjtixwS94wRuKKzaqN7oC2_giXs__4bZLWrYA"


def file_segment(**data: Any) -> Json:
    return {"type": "file", "data": {"name": "a.pdf", "size": "14", "mime_type": "application/pdf", **data}}


def test_file_url_becomes_a_fetch_of_the_canonical_route() -> None:
    url = "https://maibot.example:8443/proxy/prefix" + ROUTE + "?x=1#f"
    draft = build_outbound(gateway_outbound([file_segment(file_ref="r", url=url)]), BOT)
    seg = draft.frame["message_segment"]["data"][0]
    assert seg == {"type": "file", "data": {"name": "a.pdf", "size": "14", "mime_type": "application/pdf"}}
    assert [(f.route, f.size) for f in draft.files] == [(ROUTE, "14")], "origin, prefix, query and fragment dropped"
    draft.files[0].target["base64"] = "QQ=="
    assert seg["data"]["base64"] == "QQ==", "the fetch fills the frame in place"


def test_inline_base64_is_sent_as_it_is() -> None:
    draft = build_outbound(gateway_outbound([file_segment(base64="QQ==", url="http://x/anything")]), BOT)
    assert not draft.files
    assert draft.frame["message_segment"]["data"][0]["data"]["base64"] == "QQ=="


@pytest.mark.parametrize(
    "data",
    [
        {"url": "http://127.0.0.1:8001" + ROUTE},  # no file_ref
        {"file_ref": "r"},  # no url
        {"file_ref": "r", "url": "http://127.0.0.1:8001/api/webui/config"},  # another local route
        {"file_ref": "r", "url": "http://127.0.0.1:8001" + ROUTE + "/../../webui"},
        {"file_ref": "r", "url": "http://127.0.0.1:8001/api/files/bots/xyz/transfers/WMR8RXMjtixwS94wRuKK"},
        {"file_ref": "r", "url": "http://127.0.0.1:8001/api/files/transfers/WMR8RXMjtixwS94wRuKK"},
        {"file_ref": "r", "url": 7},
    ],
)
def test_other_file_sources_are_refused(data: Json) -> None:
    with pytest.raises(Refusal) as err:
        build_outbound(gateway_outbound([file_segment(**data)]), BOT)
    assert err.value.reason == "file-invalid"


def test_transfer_route() -> None:
    assert transfer_route("http://h" + ROUTE) == ROUTE
    with pytest.raises(Refusal):
        transfer_route("http://h" + ROUTE + "/")


@pytest.mark.parametrize(
    "raw",
    [
        [{"type": "image", "binary_data_base64": PNG_B64}, {"type": "emoji", "binary_data_base64": PNG_B64}],
        [{"type": "image", "binary_data_base64": PNG_B64}, {"type": "file", "data": {"url": "http://x/y"}}],
        [{"type": "file", "data": {"file_ref": "a"}}, {"type": "file", "data": {"file_ref": "b"}}],
    ],
)
def test_more_than_one_media_segment_is_refused_before_any_fetch(raw: list[Json]) -> None:
    with pytest.raises(Refusal) as err:
        build_outbound(gateway_outbound([{"type": "text", "data": "hi"}, *raw]), BOT)
    assert err.value.reason == "too-many-media"


def test_one_media_segment_with_text_is_fine() -> None:
    raw = [{"type": "text", "data": "看图"}, {"type": "image", "binary_data_base64": PNG_B64}]
    assert len(build_outbound(gateway_outbound(raw), BOT).frame["message_segment"]["data"]) == 2


def test_bad_timestamp_is_left_for_the_adapter_to_refuse() -> None:
    message = gateway_outbound([{"type": "text", "data": "hi"}])
    message["timestamp"] = "soon"
    assert build_outbound(message, BOT).frame["message_info"]["time"] is None


# ----- send_result -----


def test_sent_keeps_the_stanza_in_metadata() -> None:
    assert gateway_result({"result": "sent", "stanza": "3EB0ABC"}) == {
        "success": True,
        "metadata": {"wa_stanza": "3EB0ABC"},
    }


@pytest.mark.parametrize("frame", [{"result": "unknown", "reason": "timeout"}, {"result": "what"}, {}])
def test_unknown_and_unreadable_count_as_uncertain(frame: Json) -> None:
    assert gateway_result(frame) == {"success": True, "metadata": {"uncertain": True}}


@pytest.mark.parametrize("reason", sorted(POLICY_REASONS))
def test_policy_refusals_count_as_sent(reason: str) -> None:
    assert gateway_result({"result": "refused", "reason": reason}) == {
        "success": True,
        "metadata": {"wa_refused": reason},
    }


@pytest.mark.parametrize(
    "reason", ["file-too-large", "whatsapp-down", "sends-disabled", "deadline", "bridge-down", "cancelled", "group"]
)
def test_other_refusals_fail(reason: str) -> None:
    assert gateway_result({"result": "refused", "reason": reason}) == {"success": False, "error": "wa:" + reason}


def test_refusal_without_reason_fails() -> None:
    assert gateway_result({"result": "refused"}) == {"success": False, "error": "wa:refused"}
