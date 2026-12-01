#!/usr/bin/env bash
# One benchmark run. Usage: bench/run.sh <label> <image> <cpuset> <command...>
#   bench/run.sh node maibot-wa-adapter:node 0-3 node bench/harness.ts
# Peers (always Node) start first; the adapter joins their network and PID namespaces, so the sampler can read
# /proc/<adapter pid>. Both containers run with --network none plus loopback, so nothing can reach WhatsApp.
# Results: bench/out/<label>.json (samples) and bench/out/<label>.log (adapter stderr).
# The adapter runs this checkout's src/ (mounted), not the copy baked into the image. BENCH_WA_PROXY sets WA_PROXY.
set -euo pipefail
label=$1 image=$2 cpuset=$3
shift 3
root=$(cd "$(dirname "$0")/.." && (pwd -W 2>/dev/null || pwd))
mkdir -p "$(dirname "$0")/out"
export MSYS_NO_PATHCONV=1
peers=bench-peers-$label adapter=bench-adapter-$label
docker rm -f "$peers" "$adapter" >/dev/null 2>&1 || true
docker run -d --name "$peers" --network none --user root --cpuset-cpus "${PEERS_CPUSET:-$cpuset}" \
  -v "$root/bench:/app/bench" -e LABEL="$label" -e OUT_DIR=/app/bench/out -e BENCH_SCALE="${BENCH_SCALE:-1}" \
  maibot-wa-adapter:node node bench/peers.ts >/dev/null
docker run -d --name "$adapter" --network "container:$peers" --pid "container:$peers" --cpuset-cpus "$cpuset" \
  -v "$root/bench:/app/bench:ro" -v "$root/src:/app/src:ro" \
  -e WA_BOT_JID=900@s.whatsapp.net -e WA_BOT_LID=999@lid \
  -e WA_GROUPS=120363000001@g.us,120363000002@g.us,120363000003@g.us \
  -e MAIBOT_URL="ws://127.0.0.1:18001/maim/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/ws" -e MAIBOT_TOKEN=bench-token-not-secret \
  -e WA_LIVE_ACK=account-may-be-restricted ${BENCH_WA_PROXY:+-e WA_PROXY="$BENCH_WA_PROXY"} \
  "$image" "$@" >/dev/null
docker wait "$peers" >/dev/null
code=$(docker wait "$adapter")
docker logs "$adapter" > "$(dirname "$0")/out/$label.log" 2>&1
docker logs "$peers" > "$(dirname "$0")/out/$label.peers.log" 2>&1
echo "$label adapter-exit=$code"
docker rm -f "$peers" "$adapter" >/dev/null
