#!/usr/bin/env bash
# End-to-end smoke test against a running service (sandbox mode):
# seed -> register push -> run push -> diff -> client edit -> plan -> revert -> audit.
# Usage: BASE=http://localhost:3000 scripts/smoke.sh
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
j() { curl -sf -H "content-type: application/json" "$@"; }
field() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=($1)(JSON.parse(s));console.log(v)})"; }
wait_for() { for _ in $(seq 1 240); do out=$(curl -sf "$1"); echo "$out" | grep -q "$2" && { echo "$out"; return 0; }; sleep 0.5; done; echo "timeout waiting for $1" >&2; return 1; }

for _ in $(seq 1 60); do curl -sf "$BASE/readyz" >/dev/null && break; sleep 1; done
LOCS=$(j -X POST "$BASE/v1/sandbox/seed" -d '{"locations":20}' | field 'x=>JSON.stringify(x.locations)')
PUSH=$(j -X POST "$BASE/v1/pushes" -H "idempotency-key: smoke-$RANDOM" -d "{\"snapshotId\":\"snap_v2\",\"locationIds\":$LOCS}" | field 'x=>x.id')
wait_for "$BASE/v1/pushes/$PUSH" '"status":"ready_to_push"' >/dev/null
j -X POST "$BASE/v1/sandbox/pushes/$PUSH/run" >/dev/null
wait_for "$BASE/v1/pushes/$PUSH" '"status":"captured"' >/dev/null
curl -sf "$BASE/v1/pushes/$PUSH/diff?locationId=loc_001" | field 'x=>"diff loc_001: "+x.locations[0].changes.map(c=>c.change+" "+c.name).join(", ")'
j -X POST "$BASE/v1/sandbox/locations/loc_002/drift" >/dev/null
PLAN=$(j -X POST "$BASE/v1/pushes/$PUSH/reverts" -d '{"dryRun":true}' | field 'x=>x.id')
wait_for "$BASE/v1/reverts/$PLAN" '"status":"completed"' | field 'x=>"plan: "+JSON.stringify(x.steps)'
REV=$(j -X POST "$BASE/v1/pushes/$PUSH/reverts" -d '{}' | field 'x=>x.id')
wait_for "$BASE/v1/reverts/$REV" '"status":"\(completed\|needs_attention\)"' | field 'x=>"revert: "+x.status+" "+JSON.stringify(x.steps)'
curl -sf "$BASE/v1/reverts/$REV/steps?locationId=loc_002" | field 'x=>"loc_002: "+x.items.filter(s=>s.action==="conflict").map(s=>s.name+" ("+s.detail+")").join("; ")'
curl -sf "$BASE/v1/pushes/$PUSH/audit" | field 'x=>[...new Set(x.items.map(i=>i.action))].join(" > ")'
curl -sf "$BASE/metrics" | grep -E '^revert_steps_total' | head -8
echo "smoke OK"
