"""deploy/apply_overrides.py and deploy/maibot_overrides.toml: the MaiBot settings the repo owns."""

import importlib.util
import tomllib
from pathlib import Path
from typing import Any

import pytest
import tomlkit

from src.common.paths import builtin_plugin_root, get_instance_root, resolve_plugin_config_path
from src.config.config import CONFIG_VERSION, Config, generate_new_config_file, load_config_from_file
from src.plugins.built_in.chinese_typo.settings import ChineseTypoPluginConfig

DEPLOY = Path(__file__).resolve().parents[2] / "deploy"
_spec = importlib.util.spec_from_file_location("apply_overrides", DEPLOY / "apply_overrides.py")
assert _spec is not None
assert _spec.loader is not None
_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_module)
apply = _module.apply

OVERRIDES: dict[str, Any] = tomllib.loads((DEPLOY / "maibot_overrides.toml").read_text(encoding="utf-8"))
BOT = "config/bot_config.toml"
TYPO = "config/builtin_plugins/chinese_typo/config.toml"


@pytest.fixture(name="bot_dir")
def fixture_bot_dir(tmp_path: Path) -> Path:
    """A bot folder holding MaiBot's default bot config and the typo plugin's default config."""
    (tmp_path / BOT).parent.mkdir(parents=True)
    generate_new_config_file(Config, tmp_path / BOT, CONFIG_VERSION)
    (tmp_path / TYPO).parent.mkdir(parents=True)
    (tmp_path / TYPO).write_text(tomlkit.dumps(ChineseTypoPluginConfig().model_dump()), encoding="utf-8")
    return tmp_path


def files(bot_dir: Path) -> list[tuple[bytes, int]]:
    return [((bot_dir / rel).read_bytes(), (bot_dir / rel).stat().st_mtime_ns) for rel in (BOT, TYPO)]


def test_overrides_reach_maibot(bot_dir: Path) -> None:
    """Every owned key exists in the pinned MaiBot's default configs, and MaiBot reads the new values back."""
    assert apply(bot_dir, OVERRIDES)
    config, _ = load_config_from_file(Config, bot_dir / BOT, CONFIG_VERSION)
    assert config.response_splitter.mode == "llm"
    assert config.response_splitter.max_split_num == 2
    assert config.response_splitter.enable_overflow_return_all
    assert not config.telemetry.enable
    typo = tomllib.loads((bot_dir / TYPO).read_text(encoding="utf-8"))
    assert typo == {**ChineseTypoPluginConfig().model_dump(), "plugin": {"enabled": False, "config_version": "1.0.0"}}
    assert not ChineseTypoPluginConfig.model_validate(typo).plugin.enabled


def test_second_run_writes_nothing(bot_dir: Path) -> None:
    apply(bot_dir, OVERRIDES)
    before = files(bot_dir)
    assert not apply(bot_dir, OVERRIDES)
    assert files(bot_dir) == before


def test_unknown_key_stops_before_any_write(bot_dir: Path) -> None:
    before = files(bot_dir)
    with pytest.raises(SystemExit, match=r"plugin\.renamed"):
        apply(bot_dir, {BOT: {"response_splitter": {"max_split_num": 2}}, TYPO: {"plugin": {"renamed": True}}})
    assert files(bot_dir) == before, "the valid change to the first file was not written either"


def test_missing_file_stops_before_any_write(bot_dir: Path) -> None:
    before = files(bot_dir)
    with pytest.raises(SystemExit, match=r"other\.toml is missing"):
        apply(bot_dir, {BOT: {"response_splitter": {"max_split_num": 2}}, "other.toml": {"s": {"k": 1}}})
    assert files(bot_dir) == before


def test_only_owned_values_change(tmp_path: Path) -> None:
    (tmp_path / "a.toml").write_text('# note\n[s]\nmode = "rule"  # why\nn = 1\nb = 1\n', encoding="utf-8")
    changes = apply(tmp_path, {"a.toml": {"s": {"mode": "llm", "n": 1, "b": True}}})
    assert changes == ["a.toml.s.mode: 'rule' -> 'llm'", "a.toml.s.b: 1 -> True"], "1 == True, but the type differs"
    want = '# note\n[s]\nmode = "llm"  # why\nn = 1\nb = true\n'
    assert (tmp_path / "a.toml").read_text(encoding="utf-8") == want


def test_typo_config_path_is_the_one_maibot_reads() -> None:
    want = resolve_plugin_config_path(builtin_plugin_root() / "chinese_typo")
    assert want == (get_instance_root() / TYPO).resolve()
    assert TYPO in OVERRIDES


WA = _module.PLUGIN_CONFIG
with_link_mode = _module.with_link_mode


def test_link_mode_turns_the_bridge_plugin_on_and_off(tmp_path: Path) -> None:
    """wa.sh passes the link mode; plugin mode enables the bridge plugin and legacy mode disables it again."""
    (tmp_path / WA).parent.mkdir(parents=True)
    (tmp_path / WA).write_text('[plugin]\nenabled = false\nconfig_version = "0.1.0"\n', encoding="utf-8")
    assert apply(tmp_path, with_link_mode(tmp_path, {}, "plugin")) == [f"{WA}.plugin.enabled: False -> True"]
    assert apply(tmp_path, with_link_mode(tmp_path, {}, "plugin")) == []
    assert apply(tmp_path, with_link_mode(tmp_path, {}, "legacy")) == [f"{WA}.plugin.enabled: True -> False"]
    assert tomllib.loads((tmp_path / WA).read_text(encoding="utf-8"))["plugin"]["config_version"] == "0.1.0"


def test_link_mode_without_the_plugin_config(tmp_path: Path) -> None:
    """Legacy mode leaves a missing plugin config alone; plugin mode stops, since MaiBot never loaded the plugin."""
    assert not with_link_mode(tmp_path, {}, "legacy")
    assert not with_link_mode(tmp_path, {}, None)
    with pytest.raises(SystemExit, match=r"whatsapp_adapter/config\.toml is missing"):
        apply(tmp_path, with_link_mode(tmp_path, {}, "plugin"))
    assert not (tmp_path / WA).exists()


def test_bridge_plugin_config_path_is_the_one_maibot_reads() -> None:
    assert (
        resolve_plugin_config_path(builtin_plugin_root() / "whatsapp_adapter") == (get_instance_root() / WA).resolve()
    )
