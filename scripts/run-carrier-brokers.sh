#!/bin/bash
set -euo pipefail
root=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cd "$root/bin"
pids=()
# shellcheck disable=SC2317  # Invoked by the EXIT trap.
cleanup() {
  if ((${#pids[@]})); then kill "${pids[@]}" 2>/dev/null || true; fi
  wait || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT
./nats-server -c "$root/nats.conf" & pids+=("$!")
wconf=(--listen-address=127.0.0.1 --rest-address=127.0.0.1 --rest=true --rest-admin=true --relay=true --discv5-discovery=false --rln-relay=false --nat=none --cluster-id=29117 --shard=0)
./waku "${wconf[@]}" --tcp-port=17661 --rest-port=17651 & pids+=("$!")
for _ in {1..70}; do
    if peer=$(curl -fsS --max-time 1 http://127.0.0.1:17651/debug/v1/info 2>/dev/null | jq -er '.listenAddresses[0]' 2>/dev/null); then break; fi
    sleep .15
done
test -n "$peer"
./waku "${wconf[@]}" --tcp-port=17667 --rest-port=17657 --entry-node="$peer" & pids+=("$!")
./zenohd --listen tcp/127.0.0.1:17663 --rest-http-port 127.0.0.1:17653 --no-multicast-scouting --adminspace-permissions none & pids+=("$!")
./zenohd --listen tcp/127.0.0.1:17668 --connect tcp/127.0.0.1:17663 --rest-http-port 127.0.0.1:17658 --no-multicast-scouting --adminspace-permissions none & pids+=("$!")
./node "$root/app/scripts/tty-managed-gateways.mjs" "$root/gateways.json" & pids+=("$!")
wait -n "${pids[@]}"
exit 1
