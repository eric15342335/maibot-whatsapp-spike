"""Deploy proxy and Linux host-gateway wiring tests (offline, no real Docker or WhatsApp)."""

import os
import re
import shutil
import stat
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy"
COMPOSE = DEPLOY / "compose.yml"
COMPOSE_LINUX = DEPLOY / "compose.linux.yml"
WA_SH = DEPLOY / "wa.sh"


@dataclass(frozen=True)
class WaRunOpts:  # pylint: disable=too-many-instance-attributes  # one field per fake behaviour
    docker_os: str = "Debian GNU/Linux 13 (trixie)"
    extra_env: dict[str, str] | None = None
    dot_env: bytes | None = None
    image_exists: bool = True
    container_env: str = ""
    first_adapter_logs: str | None = None  # printed by the first `logs adapter` call instead of a healthy start
    apply_out: str = ""  # what apply_overrides prints
    apply_rc: int = 0
    plugin_in_image: bool = True


def _write_exec(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8", newline="\n")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _run_wa(
    tmp_path: Path,
    args: list[str],
    opts: WaRunOpts | None = None,
) -> tuple[subprocess.CompletedProcess[str], list[str], Path]:
    """Run an isolated copy of deploy/wa.sh with fake docker and git binaries (never reads repo deploy/.env)."""
    cfg = opts or WaRunOpts()
    work_deploy = tmp_path / "deploy"
    work_deploy.mkdir(exist_ok=True)
    for name in ("wa.sh", "compose.yml", "compose.linux.yml"):
        shutil.copy2(DEPLOY / name, work_deploy / name)
    if cfg.dot_env is not None:
        (work_deploy / ".env").write_bytes(cfg.dot_env)

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    log_file = tmp_path / "docker.log"
    log_file.write_text("", encoding="utf-8")
    if cfg.first_adapter_logs is not None:
        (tmp_path / "first-logs").write_text(cfg.first_adapter_logs, encoding="utf-8")

    inspect_rc = 0 if cfg.image_exists else 1
    _write_exec(
        bin_dir / "docker",
        f"""#!/usr/bin/env bash
printf '%s\\n' "$*" >> {str(log_file)!r}
if [[ "$1" == "info" ]]; then
  echo {cfg.docker_os!r}
  exit 0
fi
if [[ "$1" == "image" && "$2" == "inspect" ]]; then
  exit {inspect_rc}
fi
printf '%s\\n' "${{WA_BRIDGE_TOKEN:-}}" > {str(tmp_path / "bridge-token")!r}
if [[ "$*" == *" logs "*" adapter"* && -f {str(tmp_path / "first-logs")!r} ]]; then
  cat {str(tmp_path / "first-logs")!r}
  rm -f {str(tmp_path / "first-logs")!r}
  exit 0
fi
if [[ "$*" == *" run --rm --no-deps -T --entrypoint test maibot "* ]]; then
  exit {0 if cfg.plugin_in_image else 1}
fi
if [[ "$*" == *" exec -T -e WA_PLUGIN_MODE="* ]]; then
  printf '%s' {cfg.apply_out!r}
  exit {cfg.apply_rc}
fi
if [[ "$*" == *" logs "* ]]; then
  printf '%s\\n' 'Bot HTTP 服务已在宿主通道上启动' '个独立插件运行时'
  printf '%s\\n' '{{"event":"maibot-open"}}' '{{"event":"bridge-welcome"}}' '{{"event":"whatsapp-open"}}'
  exit 0
fi
if [[ "$*" == *" exec -T adapter sh -c "* ]]; then
  env -i PATH="$PATH" {cfg.container_env} sh -c "${{@: -1}}"
  exit 0
fi
exit 0
""",
    )
    _write_exec(
        bin_dir / "git",
        """#!/usr/bin/env bash
if [[ "$1" == "clone" ]]; then
  mkdir -p "${@: -1}"
  exit 0
fi
exit 0
""",
    )

    env = {
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "HOME": str(tmp_path / "home"),
    }
    if cfg.extra_env:
        env.update(cfg.extra_env)
    proc = subprocess.run(
        ["bash", str(work_deploy / "wa.sh"), *args],
        cwd=str(tmp_path),
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    calls = [line for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    return proc, calls, work_deploy


def test_compose_yml_keeps_docker_desktop_free_of_host_gateway() -> None:
    text = COMPOSE.read_text(encoding="utf-8")
    assert "extra_hosts" not in text
    assert "host-gateway" not in text


def test_compose_linux_override_maps_host_gateway_safely() -> None:
    assert COMPOSE_LINUX.is_file(), "deploy/compose.linux.yml must exist"
    text = COMPOSE_LINUX.read_text(encoding="utf-8")
    section = text.split("\nservices:\n", 1)[1] if "\nservices:\n" in text else text.split("services:\n", 1)[1]
    parts = re.split(r"^ {2}(\w+):\n", section, flags=re.MULTILINE)
    blocks = dict(zip(parts[1::2], parts[2::2], strict=True))
    assert sorted(blocks) == ["adapter", "maibot"]
    build_host_re = re.compile(
        r'^ {4}build:\n {6}extra_hosts:\n {8}- "host\.docker\.internal:host-gateway"$',
        re.M,
    )
    assert build_host_re.search(blocks["maibot"])
    assert build_host_re.search(blocks["adapter"])
    assert re.search(r'^ {4}extra_hosts:\n {6}- "host\.docker\.internal:host-gateway"$', blocks["maibot"], re.M)
    # Adapter uses network_mode: service:maibot, so runtime extra_hosts is invalid on adapter.
    assert not re.search(r"^ {4}extra_hosts:", blocks["adapter"], re.M)


def test_wa_sh_syntax_is_valid() -> None:
    proc = subprocess.run(["bash", "-n", str(WA_SH)], text=True, capture_output=True, check=False)
    assert proc.returncode == 0, proc.stderr


@pytest.mark.parametrize(
    ("docker_os", "extra_env", "dot_env", "want_linux"),
    [
        ("Docker Desktop", None, None, False),
        ("Debian GNU/Linux 13 (trixie)", None, None, True),
        ("Debian GNU/Linux 13 (trixie)", {"WA_LINUX_HOST_GATEWAY": "0"}, None, False),
        ("Debian GNU/Linux 13 (trixie)", None, b'WA_LINUX_HOST_GATEWAY="0"\r\n', False),
        ("Debian GNU/Linux 13 (trixie)", {"WA_LINUX_HOST_GATEWAY": "1"}, None, True),
    ],
)
def test_wa_sh_selects_linux_override_only_on_native_linux(
    tmp_path: Path,
    docker_os: str,
    extra_env: dict[str, str] | None,
    dot_env: bytes | None,
    want_linux: bool,
) -> None:
    proc, calls, _ = _run_wa(
        tmp_path,
        ["stop"],
        WaRunOpts(docker_os=docker_os, extra_env=extra_env, dot_env=dot_env),
    )
    assert proc.returncode == 0, proc.stderr
    compose_calls = [c for c in calls if c.startswith("compose ")]
    assert compose_calls
    if want_linux:
        assert all("-f compose.yml -f compose.linux.yml" in c for c in compose_calls)
    else:
        assert all("compose.linux.yml" not in c for c in compose_calls)


def test_wa_sh_refuses_linux_override_forced_on_docker_desktop(tmp_path: Path) -> None:
    proc, calls, _ = _run_wa(
        tmp_path,
        ["stop"],
        WaRunOpts(docker_os="Docker Desktop", extra_env={"WA_LINUX_HOST_GATEWAY": "1"}),
    )
    assert proc.returncode != 0
    assert "Docker Desktop" in proc.stderr
    assert not any(c.startswith("compose ") for c in calls)


def test_wa_sh_build_forwards_proxy_arg_names_without_credential_values(tmp_path: Path) -> None:
    proxy_url = "http://proxyuser:demo-cred@host.docker.internal:12345"
    proc, calls, _ = _run_wa(
        tmp_path,
        ["build", "maibot", "adapter"],
        WaRunOpts(
            image_exists=False,
            extra_env={
                "HTTPS_PROXY": proxy_url,
                "HTTP_PROXY": proxy_url,
                "NO_PROXY": "localhost,127.0.0.1",
            },
        ),
    )
    assert proc.returncode == 0, proc.stderr
    raw_builds = [c for c in calls if c.startswith("build ")]
    compose_builds = [c for c in calls if c.startswith("compose ") and " build " in c]
    assert len(raw_builds) == 1
    assert len(compose_builds) == 1
    assert "--add-host=host.docker.internal:host-gateway" in raw_builds[0]
    assert "--build-arg USE_OFFICIAL_NPM_REGISTRY=1" in raw_builds[0]
    assert "USE_OFFICIAL_NPM_REGISTRY" not in compose_builds[0]
    for cmd in (raw_builds[0], compose_builds[0]):
        assert "--build-arg HTTPS_PROXY" in cmd
        assert "--build-arg HTTP_PROXY" in cmd
        assert "--build-arg NO_PROXY" in cmd
        assert "proxyuser" not in cmd
        assert "demo-cred" not in cmd
    assert "demo-cred" not in proc.stdout
    assert "demo-cred" not in proc.stderr


def test_wa_sh_init_handles_existing_dotenv_and_remove_group_handles_last_group(tmp_path: Path) -> None:
    proc, _, work_deploy = _run_wa(
        tmp_path,
        ["init"],
        WaRunOpts(dot_env=b"WA_LINUX_HOST_GATEWAY=0\n"),
    )
    assert proc.returncode == 0, proc.stderr
    dot_text = (work_deploy / ".env").read_text(encoding="utf-8")
    assert "WA_LINUX_HOST_GATEWAY=0" in dot_text
    assert "WA_ENV_FILE=" in dot_text
    env_path = Path(dot_text.split("WA_ENV_FILE=", 1)[1].splitlines()[0])
    assert env_path.is_file()
    assert stat.S_IMODE(env_path.stat().st_mode) == 0o600

    # Removing the sole group in WA_GROUPS must succeed under set -euo pipefail.
    env_text = env_path.read_text(encoding="utf-8").replace("WA_GROUPS=", "WA_GROUPS=120363000001@g.us")
    env_path.write_text(env_text, encoding="utf-8")
    rm_proc, _, _ = _run_wa(
        tmp_path,
        ["remove-group", "120363000001@g.us"],
        WaRunOpts(dot_env=dot_text.encode("utf-8")),
    )
    assert rm_proc.returncode == 0, rm_proc.stderr
    assert "WA_GROUPS=\n" in env_path.read_text(encoding="utf-8")


def test_wa_sh_pause_and_resume_use_the_kill_file_the_adapter_reads(tmp_path: Path) -> None:
    secrets = tmp_path / "adapter.env"
    dot_env = f"WA_LINUX_HOST_GATEWAY=0\nWA_ENV_FILE={secrets}\n".encode()
    # The secrets file was edited after the adapter started, so only the adapter's own environment is current.
    secrets.write_text("WA_KILL_FILE=/data/state/EDITED\n", encoding="utf-8")
    for container_env, path in (
        ("WA_KILL_FILE=/data/state/STOP", "/data/state/STOP"),
        ("WA_STATE_DIR=/srv/state", "/srv/state/KILL"),
        ("", "/data/state/KILL"),
    ):
        for command, action in (("pause", "touch"), ("resume", "rm -f")):
            proc, calls, _ = _run_wa(tmp_path, [command], WaRunOpts(dot_env=dot_env, container_env=container_env))
            assert proc.returncode == 0, proc.stderr
            assert any(call.endswith(f"exec -T adapter {action} {path}") for call in calls), calls


def test_docs_and_templates_use_lf_and_no_em_dashes() -> None:
    checked = [
        ROOT / ".env.example",
        ROOT / "README.md",
        ROOT / "docs" / "notes.md",
        DEPLOY / "README.md",
        DEPLOY / "AGENTS.md",
        DEPLOY / "compose.yml",
        COMPOSE_LINUX,
        WA_SH,
    ]
    for path in checked:
        raw = path.read_bytes()
        assert b"\r\n" not in raw, f"{path} has CRLF line endings"
        text = raw.decode("utf-8")
        assert "\u2014" not in text, f"{path} contains an em dash"
    assert "WA_PROXY=" in (ROOT / ".env.example").read_text(encoding="utf-8")
    assert "WA_PROXY=" in WA_SH.read_text(encoding="utf-8")


LEGACY = "ws://127.0.0.1:8001/maim/0123456789abcdef0123456789abcdef/ws"
BRIDGE = "ws://127.0.0.1:8095/wa-bridge"


def _mode_setup(tmp_path: Path, url: str = LEGACY) -> tuple[Path, bytes]:
    secrets = tmp_path / "adapter.env"
    secrets.write_text(
        f"WA_GROUPS=120363000001@g.us\nMAIBOT_URL={url}\nMAIBOT_TOKEN=legacy-tok-123\n", encoding="utf-8"
    )
    return secrets, f"WA_LINUX_HOST_GATEWAY=0\nWA_ENV_FILE={secrets}\n".encode()


def _secret(secrets: Path, key: str) -> str:
    return next(
        line.split("=", 1)[1] for line in secrets.read_text(encoding="utf-8").splitlines() if line.startswith(key)
    )


def test_wa_sh_mode_switches_the_link_and_keeps_the_legacy_url(tmp_path: Path) -> None:
    """mode plugin points the adapter at the bridge plugin with its own token; mode legacy goes back."""
    secrets, dot_env = _mode_setup(tmp_path)

    proc, calls, _ = _run_wa(tmp_path, ["mode", "plugin"], WaRunOpts(dot_env=dot_env))
    assert proc.returncode == 0, proc.stderr
    assert _secret(secrets, "MAIBOT_URL=") == BRIDGE
    assert _secret(secrets, "MAIBOT_LEGACY_URL=") == LEGACY
    token = _secret(secrets, "WA_BRIDGE_TOKEN=")
    assert len(token) == 48, "a new bridge token, separate from the legacy MAIBOT_TOKEN"
    assert any("-e WA_PLUGIN_MODE=plugin maibot" in call for call in calls), calls
    assert calls.index(next(c for c in calls if c.endswith("stop adapter"))) < calls.index(
        next(c for c in calls if c.endswith("up -d maibot"))
    ), "the adapter stops before the link changes"
    assert sum(c.endswith("up -d --force-recreate adapter") for c in calls) == 1, calls
    assert (tmp_path / "bridge-token").read_text(encoding="utf-8") == token + "\n", "MaiBot gets the bridge token"
    assert token not in proc.stdout + proc.stderr

    # Same mode again redoes the work (a repair), and keeps the token and the saved legacy URL.
    proc, calls, _ = _run_wa(tmp_path, ["mode", "plugin"], WaRunOpts(dot_env=dot_env))
    assert proc.returncode == 0, proc.stderr
    assert any("-e WA_PLUGIN_MODE=plugin maibot" in call for call in calls), calls
    assert _secret(secrets, "WA_BRIDGE_TOKEN=") == token
    assert _secret(secrets, "MAIBOT_LEGACY_URL=") == LEGACY

    proc, calls, _ = _run_wa(tmp_path, ["mode", "legacy"], WaRunOpts(dot_env=dot_env))
    assert proc.returncode == 0, proc.stderr
    assert _secret(secrets, "MAIBOT_URL=") == LEGACY
    assert any("-e WA_PLUGIN_MODE=legacy maibot" in call for call in calls), calls
    assert (tmp_path / "bridge-token").read_text(encoding="utf-8") == "\n", "legacy mode passes no bridge token"


def test_wa_sh_mode_plugin_refuses_an_image_without_the_plugin(tmp_path: Path) -> None:
    secrets, dot_env = _mode_setup(tmp_path)
    proc, calls, _ = _run_wa(tmp_path, ["mode", "plugin"], WaRunOpts(dot_env=dot_env, plugin_in_image=False))
    assert proc.returncode != 0
    assert "build maibot" in proc.stderr
    assert _secret(secrets, "MAIBOT_URL=") == LEGACY
    assert not any(c.endswith("stop adapter") for c in calls), "nothing stopped before the preflight passed"


def test_wa_sh_mode_restores_the_url_when_a_step_fails(tmp_path: Path) -> None:
    secrets, dot_env = _mode_setup(tmp_path)
    proc, _, _ = _run_wa(tmp_path, ["mode", "plugin"], WaRunOpts(dot_env=dot_env, apply_rc=1))
    assert proc.returncode != 0
    assert "MAIBOT_URL restored" in proc.stderr
    assert _secret(secrets, "MAIBOT_URL=") == LEGACY


def test_wa_sh_mode_restarts_maibot_and_the_adapter_once_when_the_plugin_toggles(tmp_path: Path) -> None:
    _, dot_env = _mode_setup(tmp_path)
    out = "changed config/builtin_plugins/whatsapp_adapter/config.toml.plugin.enabled: False -> True\n"
    proc, calls, _ = _run_wa(tmp_path, ["mode", "plugin"], WaRunOpts(dot_env=dot_env, apply_out=out))
    assert proc.returncode == 0, proc.stderr
    assert sum(c.endswith("restart maibot") for c in calls) == 1, calls
    assert sum(c.endswith("up -d --force-recreate adapter") for c in calls) == 1, calls


def test_wa_sh_restart_waits_for_the_link_when_whatsapp_opens_first(tmp_path: Path) -> None:
    """whatsapp-open before the link to MaiBot is a normal start: keep waiting, never fail on it."""
    _, dot_env = _mode_setup(tmp_path, BRIDGE)
    # maibot-open alone is not enough in plugin mode: only bridge-welcome means the plugin answered.
    first = '{"event":"maibot-open"}\n{"event":"whatsapp-open"}\n'
    proc, _, _ = _run_wa(tmp_path, ["restart"], WaRunOpts(dot_env=dot_env, first_adapter_logs=first))
    assert proc.returncode == 0, proc.stderr
    assert "adapter live" in proc.stdout
