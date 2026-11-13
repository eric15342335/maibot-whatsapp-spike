"""Point a fresh MaiBot install at the local LLM and the WhatsApp adapter. Run inside the maibot container.

Reads MAIBOT_TOKEN and, if set, WA_BOT_JID from the environment so they never appear on a command line.
"""

import os
from pathlib import Path

import tomlkit

ROOT = Path("/MaiMBot")
MODEL = "deepseek-local"
TASKS = {"replyer": 600.0, "planner": 600.0, "utils": 300.0}


def edit(path: Path, change) -> None:
    doc = tomlkit.parse(path.read_text(encoding="utf-8"))
    change(doc)
    path.write_text(tomlkit.dumps(doc), encoding="utf-8")


def catalog(doc) -> None:
    provider = tomlkit.table()
    provider.update(
        {"name": "LocalVLLM", "base_url": "http://host.docker.internal:8000/v1", "api_key": "x",
         "auth_type": "bearer", "max_retry": 2, "timeout": 600, "retry_interval": 5}
    )
    model = tomlkit.table()
    model.update(
        {"model_type": "llm", "model_identifier": "deepseek-v4-flash-0731-w8a8", "name": MODEL,
         "api_provider": "LocalVLLM", "price_in": 0.0, "price_out": 0.0, "price_periods": [],
         "send_temperature": True, "visual": False,
         "extra_params": {"chat_template_kwargs": {"reasoning_effort": "max"}}}
    )
    providers = tomlkit.aot()
    providers.append(provider)
    models = tomlkit.aot()
    models.append(model)
    doc["api_providers"] = providers
    doc["models"] = models


def tasks(doc) -> None:
    for name, timeout in TASKS.items():
        doc["model_task_config"][name]["model_list"] = [MODEL]
        doc["model_task_config"][name]["hard_timeout"] = timeout


def bot(doc) -> None:
    doc["bot"]["nickname"] = "大肥鱼"
    jid = os.environ.get("WA_BOT_JID", "")
    if jid and not jid.startswith("REPLACE_ME"):
        doc["bot"]["platforms"] = [f"whatsapp:{jid}"]
    doc["maim_message"]["enabled"] = True
    doc["maim_message"]["auth_token"] = [os.environ["MAIBOT_TOKEN"]]
    doc["telemetry"]["enable"] = False


(bot_dir,) = (ROOT / "bots").iterdir()
edit(ROOT / "host" / "model_catalog.toml", catalog)
edit(bot_dir / "config" / "model_config.toml", tasks)
edit(bot_dir / "config" / "bot_config.toml", bot)
print(f"configured bot {bot_dir.name}")
