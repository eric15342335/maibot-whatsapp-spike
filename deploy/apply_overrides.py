"""Write deploy/maibot_overrides.toml into MaiBot's live config. Runs inside the maibot container (wa.sh apply).

Only listed keys change, and a file is written only when a value differs, so running it again changes nothing.
A listed key missing from the live file stops the run before anything is written: MaiBot renamed or removed it.
"""

import os
import sys
import tomllib
from pathlib import Path
from typing import Any

import tomlkit

OVERRIDES = Path(__file__).with_name("maibot_overrides.toml")
PLUGIN_CONFIG = "config/builtin_plugins/whatsapp_adapter/config.toml"


def with_link_mode(bot_dir: Path, overrides: dict[str, Any], mode: str | None) -> dict[str, Any]:
    """Turn the WhatsApp bridge plugin on in plugin mode and off in legacy mode (WA_PLUGIN_MODE from wa.sh).

    In legacy mode a missing plugin config is fine: the image may predate the plugin.
    """
    if mode == "plugin" or (mode == "legacy" and (bot_dir / PLUGIN_CONFIG).exists()):
        return {**overrides, PLUGIN_CONFIG: {"plugin": {"enabled": mode == "plugin"}}}
    return overrides


def merge(table: Any, values: dict[str, Any], where: str, changes: list[str]) -> None:
    for key, value in values.items():
        if key not in table:
            sys.exit(f"error: {where}.{key} is not in the live config")
        if isinstance(value, dict):
            merge(table[key], value, f"{where}.{key}", changes)
            continue
        old = table[key].unwrap() if hasattr(table[key], "unwrap") else table[key]
        if type(old) is not type(value) or old != value:  # type check: True == 1 in Python
            table[key] = value
            changes.append(f"{where}.{key}: {old!r} -> {value!r}")


def apply(bot_dir: Path, overrides: dict[str, Any]) -> list[str]:
    edited = []
    for rel, values in overrides.items():
        path = bot_dir / rel
        if not path.exists():
            sys.exit(f"error: {rel} is missing")
        doc = tomlkit.parse(path.read_text(encoding="utf-8"))
        changes: list[str] = []
        merge(doc, values, rel, changes)
        if changes:
            edited.append((path, doc, changes))
    for path, doc, _ in edited:  # write only after every file checked out
        path.write_text(tomlkit.dumps(doc), encoding="utf-8")
    return [change for *_, changes in edited for change in changes]


if __name__ == "__main__":
    (bot_dir,) = (Path("/MaiMBot") / "bots").iterdir()
    wanted = with_link_mode(
        bot_dir, tomllib.loads(OVERRIDES.read_text(encoding="utf-8")), os.environ.get("WA_PLUGIN_MODE")
    )
    for line in apply(bot_dir, wanted):
        print(f"changed {line}")
