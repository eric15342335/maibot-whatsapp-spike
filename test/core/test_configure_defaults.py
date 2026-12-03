"""deploy/configure_maibot.py: the model catalog's reasoning effort, the reply splitter and the typo plugin."""

from pathlib import Path
from typing import Any

import pytest
import tomlkit

from src.common.paths import builtin_plugin_root, get_instance_root, resolve_plugin_config_path

SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "configure_maibot.py"


def script() -> dict[str, Any]:
    """The real script's definitions. The script edits files at import time, so only its definitions are loaded."""
    source = SCRIPT.read_text(encoding="utf-8").split("(bot_dir,) =")[0]
    scope: dict[str, Any] = {"__name__": "configure_maibot", "__file__": str(SCRIPT)}
    exec(compile(source, str(SCRIPT), "exec"), scope)  # noqa: S102  # pylint: disable=exec-used
    return scope


def build_catalog() -> dict[str, Any]:
    doc = tomlkit.document()
    script()["catalog"](doc)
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


DEFAULT_BOT = """
[bot]
[chat.reply_style]
[maim_message]
[telemetry]
[plugin]
[personality]
profiles = []

[response_splitter]
enable_overflow_return_all = false
max_sentence_num = 8
"""
LIVE_TYPO = """
[plugin]
enabled = true

[typo]
mode = "rule"
"""


def test_overlong_replies_go_out_whole(monkeypatch: pytest.MonkeyPatch) -> None:
    """MaiBot's default replaces a reply that splits into too many pieces with canned filler such as "()"."""
    monkeypatch.setenv("MAIBOT_TOKEN", "t")
    doc = tomlkit.parse(DEFAULT_BOT)
    script()["bot"](doc)
    assert doc.unwrap()["response_splitter"] == {"enable_overflow_return_all": True, "max_sentence_num": 8}


def test_typo_plugin_is_turned_off() -> None:
    doc = tomlkit.parse(LIVE_TYPO)
    script()["typo_off"](doc)
    assert doc.unwrap() == {"plugin": {"enabled": False}, "typo": {"mode": "rule"}}, "other settings are kept"


def test_typo_config_path_is_the_one_maibot_reads() -> None:
    want = resolve_plugin_config_path(builtin_plugin_root() / "chinese_typo")
    assert want == (get_instance_root() / script()["TYPO"]).resolve()
