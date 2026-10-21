#!/usr/bin/env bash
set -uo pipefail

loop_seconds=${LOOP_SECONDS:-19800}
tick_seconds=${TICK_SECONDS:-300}
end=$((SECONDS + loop_seconds))
ok=0
failed=0

while :; do
  if node_modules/.bin/tsx src/index.ts; then
    ok=$((ok + 1))
  else
    failed=$((failed + 1))
  fi
  if (( SECONDS + tick_seconds >= end )); then
    break
  fi
  sleep "$tick_seconds"
done

echo "{\"event\":\"loop_done\",\"ok\":$ok,\"failed\":$failed}"
(( ok > 0 ))
