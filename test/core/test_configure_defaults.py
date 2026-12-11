"""deploy/configure_maibot.py: the model catalog's reasoning effort."""

import importlib.util
from pathlib import Path
from typing import Any

import pytest
import tomlkit

_spec = importlib.util.spec_from_file_location(
    "configure_maibot", Path(__file__).resolve().parents[2] / "deploy" / "configure_maibot.py"
)
assert _spec is not None
assert _spec.loader is not None
_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_module)


def build_catalog() -> dict[str, Any]:
    doc = tomlkit.document()
    _module.catalog(doc)
    return doc.unwrap()


def test_reasoning_effort_defaults_to_low(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_REASONING_EFFORT", raising=False)
    model = build_catalog()["models"][0]
    assert model["extra_params"] == {"chat_template_kwargs": {"reasoning_effort": "low"}}


def test_reasoning_effort_env_overrides_and_none_drops(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_REASONING_EFFORT", "high")
    assert build_catalog()["models"][0]["extra_params"]["chat_template_kwargs"]["reasoning_effort"] == "high"
    monkeypatch.setenv("LLM_REASONING_EFFORT", "none")
    assert "extra_params" not in build_catalog()["models"][0]


def test_configure_strips_the_content_line_from_both_chat_prompts(monkeypatch: pytest.MonkeyPatch) -> None:
    """MaiBot names the keys group_chat_prompt and private_chat_prompts (plural); both lose the dropped line."""
    monkeypatch.setenv("MAIBOT_TOKEN", "t")
    monkeypatch.delenv("WA_BOT_JID", raising=False)
    monkeypatch.delenv("BOT_CLEAR_USERS", raising=False)
    doc = tomlkit.parse(
        "[bot]\nnickname = 'x'\n[chat]\nmax_context_size = 1\n[chat.reply_style]\n"
        f"group_chat_prompt = 'a{_module.DROP_LINE}b'\nprivate_chat_prompts = 'c{_module.DROP_LINE}d'\n"
        "[maim_message]\n[plugin]\n[personality]\nprofiles = []\n"
    )
    _module.bot(doc)
    style = doc.unwrap()["chat"]["reply_style"]
    assert style == {"group_chat_prompt": "ab", "private_chat_prompts": "cd"}
