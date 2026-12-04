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
