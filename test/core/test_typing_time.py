"""deploy/maibot_patches.py, typing time: the simulated typing wait before a send is timed on the reply's own text,
not on its plain text, which also holds the full text of the quoted message."""

from types import SimpleNamespace

import pytest

from src.common.data_models.message_component_data_model import MessageSequence, ReplyComponent, TextComponent
from src.services import send_service


@pytest.mark.asyncio
async def test_a_quoted_one_character_reply_is_timed_on_its_own_text(monkeypatch: pytest.MonkeyPatch) -> None:
    quoted = "长" * 200
    timed: list[str] = []

    def fake_typing_time(input_string: str, **_: object) -> float:
        timed.append(input_string)
        return 0.0

    monkeypatch.setattr(send_service, "calculate_typing_time", fake_typing_time)
    message = SimpleNamespace(
        raw_message=MessageSequence([ReplyComponent("m1", target_message_content=quoted), TextComponent("鱼")]),
        processed_plain_text=f"{quoted} 鱼",  # what MaiBot builds: the quoted text, then the reply
        is_emoji=False,
        session_id="s",
    )
    await send_service._prepare_message_for_platform_io(  # pylint: disable=protected-access
        message,  # type: ignore[arg-type]
        typing=True,
        set_reply=False,
        reply_message_id=None,
    )
    assert timed == ["鱼"]
