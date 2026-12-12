#!/usr/bin/env bash
# Control script for the MaiBot + WhatsApp pilot. Usage: deploy/wa.sh <command> [args]. Run `deploy/wa.sh help`.
# Works in Git Bash on Windows and in bash on Linux. Needs docker with compose.
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1

MAIBOT_COMMIT=f24e0f976a035f1449aee5fb6f55aa8b9332bf3d
MAIBOT_IMAGE=maibot-core:f24e0f9
MAIBOT_REPO=https://github.com/Mai-with-u/MaiBot.git

die() { echo "error: $*" >&2; exit 1; }
say() { echo "== $*"; }

# Secrets file path comes from deploy/.env (git ignores it).
env_file() {
  [[ -f .env ]] || die "deploy/.env missing; run: deploy/wa.sh init"
  local f
  f=$(sed -n 's/^WA_ENV_FILE=//p' .env)
  [[ -f $f ]] || die "secrets file $f missing; run: deploy/wa.sh init"
  echo "$f"
}
load_env() { set -a; . "$(env_file)"; set +a; }
set_var() { # set_var NAME VALUE: replace or append a line in the secrets file
  local f; f=$(env_file)
  if grep -q "^$1=" "$f"; then sed -i "s#^$1=.*#$1=$2#" "$f"; else echo "$1=$2" >>"$f"; fi
}
# Use compose.linux.yml on native Linux Docker Engine, never on Docker Desktop.
use_linux_override() {
  local flag="${WA_LINUX_HOST_GATEWAY:-}"
  if [[ -z $flag && -f .env ]]; then
    flag=$(sed -n 's/^WA_LINUX_HOST_GATEWAY=//p' .env | tail -1 | tr -d '\r"'\'' ')
  fi
  if [[ $flag == 0 ]]; then return 1; fi
  local os=""
  if os=$(docker info --format '{{.OperatingSystem}}' 2>/dev/null); then
    if [[ $os == *"Docker Desktop"* ]]; then
      if [[ $flag == 1 ]]; then
        die "WA_LINUX_HOST_GATEWAY=1 is not allowed on Docker Desktop (breaks IPv4 host.docker.internal)"
      fi
      return 1
    fi
    if [[ $flag == 1 ]]; then return 0; fi
    [[ -n $os ]] && return 0
  fi
  if [[ $flag == 1 ]]; then
    die "WA_LINUX_HOST_GATEWAY=1 could not verify Docker daemon OS (is Docker running?)"
  fi
  return 1
}
compose() {
  local files=(-f compose.yml)
  if use_linux_override; then files+=(-f compose.linux.yml); fi
  # In plugin mode the bridge plugin in MaiBot checks the adapter's WA_BRIDGE_TOKEN, so compose passes it to MaiBot.
  # Legacy mode passes nothing. Quotes are stripped the way compose reads the adapter's env file.
  local token= f=
  if [[ -f .env ]]; then f=$(sed -n 's/^WA_ENV_FILE=//p' .env | tail -1 | tr -d '\r'); fi
  if [[ -n $f && -f $f && $(secret_of MAIBOT_URL "$f") == */wa-bridge ]]; then token=$(secret_of WA_BRIDGE_TOKEN "$f"); fi
  WA_BRIDGE_TOKEN=$token docker compose "${files[@]}" "$@"
}
secret_of() { sed -n "s/^$1=//p" "$2" | tail -1 | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"; }
# plugin when MAIBOT_URL points at the bridge plugin (docs/bridge-protocol.md), else legacy (maim websocket).
link_mode() { [[ $(secret_of MAIBOT_URL "$(env_file)") == */wa-bridge ]] && echo plugin || echo legacy; }
adapter_running() {
  local id
  id=$(compose ps -q --status running adapter) || die "could not check adapter status"
  [[ -n $id ]]
}
# The adapter's kill file, matching src/config.ts: WA_KILL_FILE, or KILL in the state directory.
# This reads from the running adapter's environment because the secrets file may have changed since startup.
kill_file() { compose exec -T adapter sh -c 'echo "${WA_KILL_FILE:-${WA_STATE_DIR:-/data/state}/KILL}"'; }
strip() { sed -u 's/\x1b\[[0-9;]*m//g'; }

cmd_init() {
  local f="$HOME/.maibot-wa/adapter.env"
  local existing=""
  if [[ -f .env ]]; then
    existing=$(sed -n 's/^WA_ENV_FILE=//p' .env | tail -1 | tr -d '\r')
  fi
  if [[ -n $existing ]]; then f="$existing"; fi
  if [[ ! -f $f ]]; then
    (
      umask 077
      mkdir -p "$(dirname "$f")"
      cat >"$f" <<EOF
# Secrets for the MaiBot WhatsApp pilot. Keep this file outside the repository.
# Run deploy/wa.sh restart after editing adapter settings. Only the first deploy/wa.sh configure reads LLM_* and BOT_*.
WA_BOT_JID=REPLACE_ME@s.whatsapp.net
WA_GROUPS=
MAIBOT_URL=ws://127.0.0.1:8001/maim/BOT_ID_PENDING/ws
MAIBOT_TOKEN=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
WA_LIVE_ACK=account-may-be-restricted
# Empty LLM_* and BOT_* values use the defaults in deploy/configure_maibot.py.
LLM_BASE_URL=
LLM_API_KEY=
LLM_MODEL=
LLM_REASONING_EFFORT=
BOT_NICKNAME=
BOT_MAX_CONTEXT=
BOT_CLEAR_USERS=
WA_PRIVATE_CHATS=
WA_READ_RECEIPTS=1
# Optional outbound proxy for WhatsApp only (http:// or https://).
WA_PROXY=
EOF
    )
  fi
  chmod 600 "$f"
  if [[ -z $existing ]]; then
    local p="$f"; command -v cygpath >/dev/null && p=$(cygpath -m "$f")
    echo "WA_ENV_FILE=$p" >>.env
  fi
  say "secrets file: $(env_file)"
}

cmd_build() {
  local services=("$@")
  [[ ${#services[@]} -gt 0 ]] || services=(maibot adapter)
  local build_args=()
  local v
  for v in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
    # Use ${!v:+x} so credentials never expand into shell traces and pass variable names only to Docker.
    if [[ -n ${!v:+x} ]]; then build_args+=(--build-arg "$v"); fi
  done
  local need_maibot=
  local s
  for s in "${services[@]}"; do
    if [[ $s == maibot ]]; then need_maibot=1; fi
  done
  if [[ -n $need_maibot ]] && ! docker image inspect "$MAIBOT_IMAGE" >/dev/null 2>&1; then
    say "building $MAIBOT_IMAGE from MaiBot $MAIBOT_COMMIT (about 10 minutes)"
    local tmp; tmp=$(mktemp -d)
    local ok=
    for _ in 1 2 3; do # GitHub clones sometimes drop mid-transfer
      rm -rf "$tmp/src"
      git clone -q --filter=blob:none "$MAIBOT_REPO" "$tmp/src" && ok=1 && break
    done
    [[ $ok ]] || die "could not clone $MAIBOT_REPO"
    local extra_build_args=(${build_args[@]+"${build_args[@]}"})
    # MaiBot's WebUI build stage defaults to Chinese npm mirrors; use the official registry instead.
    extra_build_args+=(--build-arg USE_OFFICIAL_NPM_REGISTRY=1)
    if use_linux_override; then extra_build_args+=(--add-host=host.docker.internal:host-gateway); fi
    # autocrlf off: CRLF in docker-entrypoint.sh breaks the container on Windows checkouts.
    git -C "$tmp/src" -c core.autocrlf=false archive --format=tar "$MAIBOT_COMMIT" | docker build -q ${extra_build_args[@]+"${extra_build_args[@]}"} -t "$MAIBOT_IMAGE" -
    rm -rf "$tmp"
  fi
  say "building images: ${services[*]}"
  compose build -q ${build_args[@]+"${build_args[@]}"} "${services[@]}"
}

cmd_configure() {
  load_env
  compose up -d maibot >/dev/null
  wait_maibot
  compose cp configure_maibot.py maibot:/tmp/configure_maibot.py >/dev/null 2>&1
  local p; for p in personality_*.toml; do compose cp "$p" "maibot:/tmp/$p" >/dev/null 2>&1; done
  local out id
  out=$(compose exec -T -e MAIBOT_TOKEN -e WA_BOT_JID -e LLM_BASE_URL -e LLM_API_KEY -e LLM_MODEL \
    -e LLM_REASONING_EFFORT -e BOT_NICKNAME -e BOT_MAX_CONTEXT -e BOT_CLEAR_USERS maibot /MaiMBot/.venv/bin/python /tmp/configure_maibot.py)
  id=${out#bot_id=}
  set_var MAIBOT_URL "ws://127.0.0.1:8001/maim/$id/ws"
  say "MaiBot configured (bot $id). Restarting MaiBot to apply."
  local t; t=$(now)
  local was_up=; adapter_running && was_up=1
  compose restart maibot >/dev/null
  wait_maibot "$t"
  cmd_apply
  # The adapter shares MaiBot's network, which a MaiBot restart replaces. Restart it too, or it cannot reconnect.
  if [[ -n $was_up ]]; then say "Restarting the adapter (it shares MaiBot's network)."; cmd_restart; fi
}

cmd_apply() { # MaiBot reloads changed config files itself, so no restart is needed
  compose cp apply_overrides.py maibot:/tmp/apply_overrides.py >/dev/null 2>&1 || die "MaiBot not running; run: deploy/wa.sh up"
  compose cp maibot_overrides.toml maibot:/tmp/maibot_overrides.toml >/dev/null 2>&1
  local out
  out=$(compose exec -T -e WA_PLUGIN_MODE="$(link_mode)" maibot /MaiMBot/.venv/bin/python /tmp/apply_overrides.py)
  [[ -z $out ]] || echo "$out"
  # Turning the bridge plugin on or off takes a MaiBot restart. The adapter shares MaiBot's network, so it restarts too.
  if [[ $out == *whatsapp_adapter* ]]; then
    say "bridge plugin switched; restarting MaiBot"
    local t; t=$(now)
    local was_up=; adapter_running && was_up=1
    compose restart maibot >/dev/null
    wait_maibot "$t"
    if [[ -n $was_up ]]; then cmd_restart; fi
  fi
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

wait_maibot() { # wait_maibot [since]: wait for the ready lines, optionally only lines after a timestamp
  local since=${1:+--since $1}
  for _ in $(seq 60); do
    # Avoid grep -q so Compose never hits SIGPIPE under pipefail on large logs.
    # HTTP serves the adapter. The plugin line comes after plugins wrote their config files and their watcher started.
    [[ $(compose logs $since maibot 2>&1 | grep -oE 'Bot HTTP 服务已在宿主通道上启动|个独立插件运行时' | sort -u | wc -l) == 2 ]] && return 0
    sleep 3
  done
  die "MaiBot did not become ready; run: deploy/wa.sh logs maibot"
}

wait_adapter() { # wait_adapter <since>
  # Live means WhatsApp is open and the link to MaiBot is up: maibot-open (legacy) or bridge-welcome (plugin).
  local link=maibot-open
  [[ $(link_mode) == plugin ]] && link=bridge-welcome
  for _ in $(seq 60); do
    local logs line
    logs=$(compose logs --since "$1" adapter 2>&1)
    line=$(grep -oE '"event":"(whatsapp-open|stopping|fatal|config-invalid|refused)".*' <<<"$logs" | tail -1 || true)
    if [[ $line == *whatsapp-open* ]]; then
      [[ $(grep -c "\"event\":\"$link\"" <<<"$logs") != 0 ]] && { say "adapter live: $line"; return 0; }
    elif [[ -n $line ]]; then
      die "adapter failed: $line"
    fi
    sleep 2
  done
  die "adapter did not connect; run: deploy/wa.sh logs adapter"
}

cmd_up() { # LIVE: starts messaging in the allowlisted groups
  load_env
  [[ $WA_GROUPS ]] || die "WA_GROUPS empty; run: deploy/wa.sh groups, then deploy/wa.sh add-group <id>"
  compose up -d maibot >/dev/null
  wait_maibot
  cmd_apply
  local t; t=$(now)
  compose up -d adapter >/dev/null
  wait_adapter "$t"
}

cmd_mode() { # LIVE: mode plugin|legacy switches how the adapter reaches MaiBot, then restarts both
  load_env
  local want=${1:-} old_url=$MAIBOT_URL
  [[ $want == plugin || $want == legacy ]] || die "usage: wa.sh mode plugin|legacy"
  # Running it again in the same mode redoes every step, so it also repairs a switch that failed halfway.
  if [[ $want == plugin ]]; then
    compose run --rm --no-deps -T --entrypoint test maibot -d /MaiMBot/src/plugins/built_in/whatsapp_adapter ||
      die "the MaiBot image has no bridge plugin; run: deploy/wa.sh build maibot"
    [[ -n ${WA_BRIDGE_TOKEN:-} ]] || set_var WA_BRIDGE_TOKEN "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
    [[ $old_url == */wa-bridge ]] || set_var MAIBOT_LEGACY_URL "$old_url"
    set_var MAIBOT_URL "ws://127.0.0.1:8095/wa-bridge"
  else
    local legacy=${MAIBOT_LEGACY_URL:-}
    [[ $old_url == */wa-bridge ]] || legacy=$old_url
    [[ -n $legacy ]] || die "MAIBOT_LEGACY_URL missing in the secrets file"
    set_var MAIBOT_URL "$legacy"
  fi
  # If a later step fails, put the old URL back, so the next up or restart uses the mode that worked.
  MODE_OLD_URL=$old_url # global: the trap runs after this function's locals are gone
  trap 'rc=$?; if [[ $rc != 0 ]]; then set_var MAIBOT_URL "$MODE_OLD_URL"; echo "error: mode switch failed; MAIBOT_URL restored, run: deploy/wa.sh up" >&2; fi' EXIT
  say "switching to $want mode"
  compose stop adapter >/dev/null # nothing in flight while the link changes; the adapter restarts once, at the end
  compose up -d maibot >/dev/null
  wait_maibot
  cmd_apply # enables or disables the bridge plugin, restarting MaiBot when that changes
  cmd_restart
  trap - EXIT
}

cmd_restart() {
  local t; t=$(now)
  compose up -d --force-recreate adapter >/dev/null
  wait_adapter "$t"
}

cmd_groups() { # LIVE: pairs on first use, then lists group ids. Pauses the adapter while it runs.
  local was=
  if adapter_running; then
    was=1
    compose stop adapter >/dev/null
  fi
  local rc=0
  compose run --rm -T adapter bun src/main.ts --list-groups 2> >(grep -v '"event":"baileys"' >&2) || rc=$?
  if [[ -n $was ]]; then cmd_restart; fi
  return "$rc"
}

cmd_add_group() { # LIVE: the bot starts reading and replying in this group
  [[ ${1:-} =~ ^[0-9-]+@g\.us$ ]] || die "usage: wa.sh add-group <digits>@g.us (ids from: wa.sh groups)"
  load_env
  [[ ${WA_GROUPS// /} == "*" ]] && { say "already allowed (WA_GROUPS=*)"; return; }
  [[ ,$WA_GROUPS, == *",$1,"* ]] && { say "already allowed"; return; }
  set_var WA_GROUPS "${WA_GROUPS:+$WA_GROUPS,}$1"
  say "WA_GROUPS updated"
  if adapter_running; then cmd_restart; fi
}

cmd_remove_group() {
  load_env
  [[ ${WA_GROUPS// /} == "*" ]] && die "WA_GROUPS=* allows all groups; switch to an explicit allowlist to exclude a group"
  local target=${1:?usage: wa.sh remove-group <id>}
  local g
  g=$(tr ',' '\n' <<<"$WA_GROUPS" | awk -v drop="$target" '$0 != "" && $0 != drop' | paste -sd, -)
  set_var WA_GROUPS "$g"
  say "WA_GROUPS=$g"
  if adapter_running; then
    if [[ -n $g ]]; then cmd_restart; else cmd_stop; fi
  fi
}

cmd_logs() { # logs [adapter|maibot] [-f] [N]
  local svc=${1:-adapter}; shift || true
  local follow= n=50
  for a in "$@"; do [[ $a == -f ]] && follow=-f || n=$a; done
  case $svc in
    adapter) compose logs --no-log-prefix --tail "$n" $follow adapter 2>&1 | grep --line-buffered -v '"event":"baileys","level":"warn"' ;;
    maibot) compose logs --no-log-prefix --tail "$n" $follow maibot 2>&1 | strip |
      grep --line-buffered -vE 'SyntaxWarning|re_(han|skip)|^\[MaiBot\] *$|[═─]{5}|临时登录密码|ticket=' ;;
    *) die "logs adapter|maibot [-f] [N]" ;;
  esac
}

cmd_errors() {
  say adapter
  compose logs --no-log-prefix --tail 2000 adapter 2>&1 | grep -E '"level":"error"|"event":"(error|fatal|stopping|send-uncertain|verify-failed|maibot-error|group-not-member|whatsapp-reconnect|whatsapp-restricted)"' | tail -20 || true
  say maibot
  compose logs --no-log-prefix --tail 2000 maibot 2>&1 | strip | grep -E 'Traceback|ERROR|错误|失败[^=]|超时|Exception' | tail -20 || true
}

cmd_status() {
  compose ps --format '{{.Service}}: {{.State}} ({{.Status}})'
  if adapter_running; then
    compose logs --no-log-prefix adapter 2>&1 | grep -oE '"event":"whatsapp-open".*' | tail -1 | sed 's/^/last open: /'
    compose exec -T adapter test -e "$(kill_file)" && echo "traffic: PAUSED (wa.sh resume)" || echo "traffic: flowing"
  fi
  load_env
  echo "link: $(link_mode)"
  echo "groups: ${WA_GROUPS:-none}"
  local llm=${LLM_BASE_URL:-http://host.docker.internal:8000/v1}
  compose exec -T maibot /MaiMBot/.venv/bin/python -c "import httpx,sys; httpx.get(sys.argv[1]+'/models',timeout=5).raise_for_status()" "$llm" >/dev/null 2>&1 &&
    echo "llm: up ($llm)" || echo "llm: DOWN ($llm)"
}

cmd_pause() { local f; f=$(kill_file); compose exec -T adapter touch "$f" && say "paused: no messages in or out"; }
cmd_resume() { local f; f=$(kill_file); compose exec -T adapter rm -f "$f" && say "resumed"; }
cmd_stop() { compose stop adapter >/dev/null && say "adapter stopped (MaiBot still running)"; }
cmd_down() { compose down && say "all stopped; volumes kept"; }
cmd_webui() {
  echo "url: http://127.0.0.1:18001"
  compose logs --no-log-prefix maibot 2>&1 | grep -o 'WebUI 临时登录密码：.*' | tail -1 | sed 's/WebUI 临时登录密码：/password: /'
}
cmd_unpair() { # deletes the WhatsApp session; the next `groups` asks for a new pairing code
  compose stop adapter >/dev/null
  docker volume rm maibot-wa_wa-auth >/dev/null && say "session deleted; also remove the device on the phone under Linked devices"
}

cmd_help() {
  cat <<'EOF'
deploy/wa.sh <command>      (LIVE = connects to the live WhatsApp account)

Setup, in order:
  init                      create secrets file (~/.maibot-wa/adapter.env) and deploy/.env
  build [maibot|adapter]    build MaiBot (pinned commit) and/or adapter images (forwards shell proxy env vars)
  configure                 first setup only: write LLM, nickname, token, bot number into MaiBot; fills MAIBOT_URL
  groups                    LIVE pair if needed (prints a code to enter on the phone), list group ids
  add-group <id>@g.us       LIVE allow a group (restarts the adapter if running)
  up                        LIVE start MaiBot and the adapter

Daily:
  status                    containers, groups, paused or not, LLM reachable or not
  logs [adapter|maibot] [-f] [N]   cleaned logs, default adapter, last 50 lines
  errors                    recent errors from both services
  pause | resume            stop or restart message flow without stopping the process
  restart                   LIVE restart the adapter (after editing the secrets file)
  mode plugin|legacy        LIVE reach MaiBot through the bridge plugin or the legacy maim websocket
  apply                     write deploy/maibot_overrides.toml into MaiBot's config (up does this too)
  remove-group <id>         stop serving a group
  stop | down               stop the adapter | stop everything (data kept)
  webui                     MaiBot WebUI address and latest temporary password
  unpair                    delete the WhatsApp session
EOF
}

c=${1:-help}; shift || true
fn="cmd_${c//-/_}"
declare -F "$fn" >/dev/null || { cmd_help; exit 2; }
"$fn" "$@"
