#!/usr/bin/env bash
# Control script for the MaiBot + WhatsApp pilot. Usage: deploy/wa.sh <command> [args]. Run `deploy/wa.sh help`.
# Works in Git Bash on Windows and in bash on Linux. Needs docker with compose.
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1

MAIBOT_COMMIT=03347c9b8f6fa2208e763da3cd4713db22af87bf
MAIBOT_IMAGE=maibot-core:03347c9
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
adapter_running() { [[ -n $(docker compose ps -q --status running adapter 2>/dev/null) ]]; }
strip() { sed -u 's/\x1b\[[0-9;]*m//g'; }

cmd_init() {
  local f="$HOME/.maibot-wa/adapter.env"
  if [[ ! -f .env ]]; then
    mkdir -p "$(dirname "$f")"
    [[ -f $f ]] || cat >"$f" <<EOF
# Secrets for the MaiBot WhatsApp pilot. Keep outside the repo. Edit, then run: deploy/wa.sh configure
WA_BOT_JID=REPLACE_ME@s.whatsapp.net
WA_GROUPS=
MAIBOT_URL=ws://127.0.0.1:8001/maim/BOT_ID_PENDING/ws
MAIBOT_TOKEN=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
WA_LIVE_ACK=account-may-be-restricted
LLM_BASE_URL=http://host.docker.internal:8000/v1
LLM_API_KEY=x
LLM_MODEL=deepseek-v4-flash-0731-w8a8
LLM_REASONING_EFFORT=low
BOT_NICKNAME=大肥鱼
BOT_MAX_CONTEXT=200
BOT_CLEAR_USERS=
WA_PRIVATE_CHATS=1
WA_READ_RECEIPTS=1
EOF
    chmod 600 "$f"
    local p="$f"; command -v cygpath >/dev/null && p=$(cygpath -m "$f")
    echo "WA_ENV_FILE=$p" >.env
  fi
  say "secrets file: $(env_file)"
}

cmd_build() {
  if ! docker image inspect "$MAIBOT_IMAGE" >/dev/null 2>&1; then
    say "building $MAIBOT_IMAGE from MaiBot $MAIBOT_COMMIT (about 10 minutes)"
    local tmp; tmp=$(mktemp -d)
    local ok=
    for _ in 1 2 3; do # GitHub clones sometimes drop mid-transfer
      rm -rf "$tmp/src"
      git clone -q --filter=blob:none "$MAIBOT_REPO" "$tmp/src" && ok=1 && break
    done
    [[ $ok ]] || die "could not clone $MAIBOT_REPO"
    # autocrlf off: CRLF in docker-entrypoint.sh breaks the container on Windows checkouts.
    git -C "$tmp/src" -c core.autocrlf=false archive --format=tar "$MAIBOT_COMMIT" | docker build -q -t "$MAIBOT_IMAGE" -
    rm -rf "$tmp"
  fi
  say "building patched MaiBot and adapter images"
  docker compose build -q maibot adapter
}

cmd_configure() {
  load_env
  docker compose up -d maibot >/dev/null
  wait_maibot
  docker compose cp configure_maibot.py maibot:/tmp/configure_maibot.py >/dev/null 2>&1
  local p; for p in personality_*.toml; do docker compose cp "$p" "maibot:/tmp/$p" >/dev/null 2>&1; done
  local out id
  out=$(docker compose exec -T -e MAIBOT_TOKEN -e WA_BOT_JID -e LLM_BASE_URL -e LLM_API_KEY -e LLM_MODEL \
    -e LLM_REASONING_EFFORT -e BOT_NICKNAME -e BOT_MAX_CONTEXT -e BOT_CLEAR_USERS maibot /MaiMBot/.venv/bin/python /tmp/configure_maibot.py)
  id=${out#bot_id=}
  set_var MAIBOT_URL "ws://127.0.0.1:8001/maim/$id/ws"
  say "MaiBot configured (bot $id). Restarting MaiBot to apply."
  local t; t=$(now)
  local was_up=; adapter_running && was_up=1
  docker compose restart maibot >/dev/null
  wait_maibot "$t"
  # The adapter shares MaiBot's network, which a MaiBot restart replaces. Restart it too, or it cannot reconnect.
  if [[ -n $was_up ]]; then say "Restarting the adapter (it shares MaiBot's network)."; cmd_restart; fi
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

wait_maibot() { # wait_maibot [since]: wait for the ready line, optionally only lines after a timestamp
  local since=${1:+--since $1}
  for _ in $(seq 60); do
    docker compose logs $since maibot 2>&1 | grep -q 'Bot HTTP 服务已在宿主通道上启动' && return 0
    sleep 3
  done
  die "MaiBot did not become ready; run: deploy/wa.sh logs maibot"
}

wait_adapter() { # wait_adapter <since>
  for _ in $(seq 60); do
    local line
    line=$(docker compose logs --since "$1" adapter 2>&1 | grep -oE '"event":"(whatsapp-open|stopping|fatal|config-invalid|refused)".*' | tail -1 || true)
    [[ $line == *whatsapp-open* ]] && { say "adapter live: $line"; return 0; }
    [[ -n $line ]] && die "adapter failed: $line"
    sleep 2
  done
  die "adapter did not connect; run: deploy/wa.sh logs adapter"
}

cmd_up() { # LIVE: starts messaging in the allowlisted groups
  load_env
  [[ $WA_GROUPS ]] || die "WA_GROUPS empty; run: deploy/wa.sh groups, then deploy/wa.sh add-group <id>"
  docker compose up -d maibot >/dev/null
  wait_maibot
  local t; t=$(now)
  docker compose up -d adapter >/dev/null
  wait_adapter "$t"
}

cmd_restart() {
  local t; t=$(now)
  docker compose up -d --force-recreate adapter >/dev/null
  wait_adapter "$t"
}

cmd_groups() { # pairs on first use, then lists group ids. Pauses the adapter while it runs.
  local was=; adapter_running && was=1 && docker compose stop adapter >/dev/null
  docker compose run --rm -T adapter node src/main.ts --list-groups 2> >(grep -v '"event":"baileys"' >&2) || true
  [[ $was ]] && cmd_restart
  return 0
}

cmd_add_group() { # LIVE: the bot starts reading and replying in this group
  [[ ${1:-} =~ ^[0-9-]+@g\.us$ ]] || die "usage: wa.sh add-group <digits>@g.us (ids from: wa.sh groups)"
  load_env
  [[ ,$WA_GROUPS, == *",$1,"* ]] && { say "already allowed"; return; }
  set_var WA_GROUPS "${WA_GROUPS:+$WA_GROUPS,}$1"
  say "WA_GROUPS updated"
  adapter_running && cmd_restart || true
}

cmd_remove_group() {
  load_env
  local g; g=$(tr ',' '\n' <<<"$WA_GROUPS" | grep -vxF "${1:?usage: wa.sh remove-group <id>}" | paste -sd, -)
  set_var WA_GROUPS "$g"
  say "WA_GROUPS=$g"
  adapter_running && cmd_restart || true
}

cmd_logs() { # logs [adapter|maibot] [-f] [N]
  local svc=${1:-adapter}; shift || true
  local follow= n=50
  for a in "$@"; do [[ $a == -f ]] && follow=-f || n=$a; done
  case $svc in
    adapter) docker compose logs --no-log-prefix --tail "$n" $follow adapter 2>&1 | grep --line-buffered -v '"event":"baileys","level":"warn"' ;;
    maibot) docker compose logs --no-log-prefix --tail "$n" $follow maibot 2>&1 | strip |
      grep --line-buffered -vE 'SyntaxWarning|re_(han|skip)|^\[MaiBot\] *$|[═─]{5}|临时登录密码|ticket=' ;;
    *) die "logs adapter|maibot [-f] [N]" ;;
  esac
}

cmd_errors() {
  say adapter
  docker compose logs --no-log-prefix --tail 2000 adapter 2>&1 | grep -E '"level":"error"|"event":"(error|fatal|stopping|send-uncertain|verify-failed|maibot-error|group-not-member|whatsapp-reconnect|whatsapp-restricted)"' | tail -20 || true
  say maibot
  docker compose logs --no-log-prefix --tail 2000 maibot 2>&1 | strip | grep -E 'Traceback|ERROR|错误|失败[^=]|超时|Exception' | tail -20 || true
}

cmd_status() {
  docker compose ps --format '{{.Service}}: {{.State}} ({{.Status}})'
  if adapter_running; then
    docker compose logs --no-log-prefix adapter 2>&1 | grep -oE '"event":"whatsapp-open".*' | tail -1 | sed 's/^/last open: /'
    docker compose exec -T adapter test -e /data/state/KILL && echo "traffic: PAUSED (wa.sh resume)" || echo "traffic: flowing"
  fi
  load_env
  echo "groups: ${WA_GROUPS:-none}"
  local llm=${LLM_BASE_URL:-http://host.docker.internal:8000/v1}
  docker compose exec -T maibot /MaiMBot/.venv/bin/python -c "import httpx,sys; httpx.get(sys.argv[1]+'/models',timeout=5).raise_for_status()" "$llm" >/dev/null 2>&1 &&
    echo "llm: up ($llm)" || echo "llm: DOWN ($llm)"
}

cmd_pause() { docker compose exec -T adapter touch /data/state/KILL && say "paused: no messages in or out"; }
cmd_resume() { docker compose exec -T adapter rm -f /data/state/KILL && say "resumed"; }
cmd_stop() { docker compose stop adapter >/dev/null && say "adapter stopped (MaiBot still running)"; }
cmd_down() { docker compose down && say "all stopped; volumes kept"; }
cmd_webui() {
  echo "url: http://127.0.0.1:18001"
  docker compose logs --no-log-prefix maibot 2>&1 | grep -o 'WebUI 临时登录密码：.*' | tail -1 | sed 's/WebUI 临时登录密码：/password: /'
}
cmd_unpair() { # deletes the WhatsApp session; the next `groups` asks for a new pairing code
  docker compose stop adapter >/dev/null
  docker volume rm maibot-wa_wa-auth >/dev/null && say "session deleted; also remove the device on the phone under Linked devices"
}

cmd_help() {
  cat <<'EOF'
deploy/wa.sh <command>      (LIVE = sends to or reads from real WhatsApp groups; get the user's OK first)

Setup, in order:
  init                      create secrets file (~/.maibot-wa/adapter.env) and deploy/.env
  build                     build MaiBot (pinned commit) and adapter images
  configure                 write LLM, nickname, token, bot number into MaiBot; fills MAIBOT_URL
  groups                    pair if needed (prints a code to enter on the phone), list group ids
  add-group <id>@g.us       LIVE allow a group (restarts the adapter if running)
  up                        LIVE start MaiBot and the adapter

Daily:
  status                    containers, groups, paused or not, LLM reachable or not
  logs [adapter|maibot] [-f] [N]   cleaned logs, default adapter, last 50 lines
  errors                    recent errors from both services
  pause | resume            stop or restart message flow without stopping the process
  restart                   LIVE restart the adapter (after editing the secrets file)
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
