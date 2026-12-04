"""Point MaiBot at the LLM and the WhatsApp adapter. Runs inside the maibot container (wa.sh configure).

All values come from the environment, so secrets never appear on a command line. For first setup only: running it again
replaces the model providers and task models, including ones set in the WebUI. Settings the repo owns after setup are
in deploy/maibot_overrides.toml (wa.sh apply).
Required: MAIBOT_TOKEN.
Optional: WA_BOT_JID, LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, LLM_REASONING_EFFORT, BOT_NICKNAME, BOT_MAX_CONTEXT,
BOT_CLEAR_USERS.
"""

import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

import tomlkit

ROOT = Path("/MaiMBot")
MODEL = "local-llm"
DROP_LINE = "请不要输出违法违规内容，不要输出色情，暴力，政治相关内容，如有敏感内容，请规避。"  # noqa: RUF001
# task name: (max output tokens, hard timeout in seconds). Reasoning counts toward max_tokens on vLLM.
# Measured 2026-11-13: utils hit 8192 on 19% of calls (person fact writeback); output runs about 57 tokens/s.
TASKS = {"replyer": (16384, 600.0), "planner": (32768, 900.0), "utils": (32768, 900.0), "learner": (16384, 600.0)}


def env(name: str, default: str) -> str:
    return os.environ.get(name) or default


def edit(path: Path, change: Callable[[Any], None]) -> None:
    doc = tomlkit.parse(path.read_text(encoding="utf-8"))
    change(doc)
    path.write_text(tomlkit.dumps(doc), encoding="utf-8")


def catalog(doc: Any) -> None:
    provider = tomlkit.table()
    provider.update(
        {
            "name": "LocalLLM",
            "base_url": env("LLM_BASE_URL", "http://host.docker.internal:8000/v1"),
            "api_key": env("LLM_API_KEY", "x"),
            "auth_type": "bearer",
            "max_retry": 2,
            "timeout": 900,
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
    effort = env("LLM_REASONING_EFFORT", "low")
    if effort != "none":
        model["extra_params"] = {"chat_template_kwargs": {"reasoning_effort": effort}}
    providers = tomlkit.aot()
    providers.append(provider)
    models = tomlkit.aot()
    models.append(model)
    doc["api_providers"] = providers
    doc["models"] = models


def tasks(doc: Any) -> None:
    for name, (max_tokens, timeout) in TASKS.items():
        task = doc["model_task_config"][name]
        if name != "learner":  # learner falls back to the utils models when its list is empty
            task["model_list"] = [MODEL]
        task["max_tokens"] = max_tokens
        task["hard_timeout"] = timeout


def bot(doc: Any) -> None:
    doc["bot"]["nickname"] = env("BOT_NICKNAME", "大肥鱼")
    # Group history the planner sees. Planner latency tracks output tokens, not prompt size (see deploy/AGENTS.md).
    doc["chat"]["max_context_size"] = int(env("BOT_MAX_CONTEXT", "200"))
    style = doc["chat"]["reply_style"]
    for key in ("group_chat_prompt", "private_chat_prompt"):
        if key in style:  # the operator asked for MaiBot's default content-avoidance line to be removed
            style[key] = str(style[key]).replace(DROP_LINE, "")
    jid = os.environ.get("WA_BOT_JID", "")
    if jid.endswith("@s.whatsapp.net") and jid[0].isdigit():
        doc["bot"]["platforms"] = [f"whatsapp:{jid}"]
    doc["maim_message"]["enabled"] = True
    doc["maim_message"]["auth_token"] = [os.environ["MAIBOT_TOKEN"]]
    # WhatsApp ids (comma-separated) allowed to send /clear, which resets the bot's short-term context in that chat.
    users = [f"whatsapp:{j.strip()}" for j in os.environ.get("BOT_CLEAR_USERS", "").split(",") if j.strip()]
    doc["plugin"]["command_permissions"] = {"core.clear": {"allow_users": users, "allow_chats": []}}
    # Extra personality profiles, saved to the library but not selected. The WebUI switches between them.
    personality = doc["personality"]
    profiles = {str(p["name"]): p.unwrap() if hasattr(p, "unwrap") else dict(p) for p in personality["profiles"]}
    for path in sorted(Path(__file__).parent.glob("personality_*.toml")):
        profile = tomlkit.parse(path.read_text(encoding="utf-8")).unwrap()
        profiles[profile["name"]] = profile
    library = tomlkit.aot()  # an array of tables: inline tables cannot hold the multi-line prompts
    for profile in profiles.values():
        table = tomlkit.table()
        table.update(profile)
        library.append(table)
    personality["profiles"] = library


if __name__ == "__main__":
    (bot_dir,) = (ROOT / "bots").iterdir()
    edit(ROOT / "host" / "model_catalog.toml", catalog)
    edit(bot_dir / "config" / "model_config.toml", tasks)
    edit(bot_dir / "config" / "bot_config.toml", bot)
    print(f"bot_id={bot_dir.name}")
