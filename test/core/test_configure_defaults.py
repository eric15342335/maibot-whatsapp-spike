"""deploy/configure_maibot.py: the model catalog's reasoning effort."""

from pathlib import Path
from typing import Any

import pytest
import tomlkit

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
