"""Point MaiBot at the LLM and the WhatsApp adapter. Runs inside the maibot container (wa.sh configure).

All values come from the environment, so secrets never appear on a command line. Safe to run again.
Required: MAIBOT_TOKEN. Optional: WA_BOT_JID, LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, LLM_REASONING_EFFORT, BOT_NICKNAME.
"""

import os
from pathlib import Path

import tomlkit

ROOT = Path("/MaiMBot")
MODEL = "local-llm"
TASKS = {"replyer": 600.0, "planner": 600.0, "utils": 300.0}  # task name: hard timeout in seconds


def env(name: str, default: str) -> str:
    return os.environ.get(name) or default


def edit(path: Path, change) -> None:
    doc = tomlkit.parse(path.read_text(encoding="utf-8"))
    change(doc)
    path.write_text(tomlkit.dumps(doc), encoding="utf-8")


def catalog(doc) -> None:
    provider = tomlkit.table()
    provider.update(
        {
            "name": "LocalLLM",
            "base_url": env("LLM_BASE_URL", "http://host.docker.internal:8000/v1"),
            "api_key": env("LLM_API_KEY", "x"),
            "auth_type": "bearer",
            "max_retry": 2,
            "timeout": 600,
            "retry_interval": 5,
        }
    )
    model = tomlkit.table()
    model.update(
        {
            "model_type": "llm",
            "model_identifier": env("LLM_MODEL", "deepseek-v4-flash-0731-w8a8"),
            "name": MODEL,
            "api_provider": "LocalLLM",
            "price_in": 0.0,
            "price_out": 0.0,
            "price_periods": [],
            "send_temperature": True,
            "visual": False,
        }
    )
    effort = env("LLM_REASONING_EFFORT", "max")
    if effort != "none":
        model["extra_params"] = {"chat_template_kwargs": {"reasoning_effort": effort}}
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
    doc["bot"]["nickname"] = env("BOT_NICKNAME", "大肥鱼")
    jid = os.environ.get("WA_BOT_JID", "")
    if jid.endswith("@s.whatsapp.net") and jid[0].isdigit():
        doc["bot"]["platforms"] = [f"whatsapp:{jid}"]
    doc["maim_message"]["enabled"] = True
    doc["maim_message"]["auth_token"] = [os.environ["MAIBOT_TOKEN"]]
    doc["telemetry"]["enable"] = False


(bot_dir,) = (ROOT / "bots").iterdir()
edit(ROOT / "host" / "model_catalog.toml", catalog)
edit(bot_dir / "config" / "model_config.toml", tasks)
edit(bot_dir / "config" / "bot_config.toml", bot)
print(f"bot_id={bot_dir.name}")
