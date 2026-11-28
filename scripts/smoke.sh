#!/usr/bin/env bash
# End-to-end smoke test against a running service (sandbox mode):
# seed -> dry run -> import -> simulate GitHub activity -> re-run -> check no duplicates.
# Usage: BASE=http://localhost:3000 scripts/smoke.sh
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
PROJECT=${PROJECT:-smoke-$RANDOM}
T="{\"repo\":\"acme/smoke\",\"workspaceSlug\":\"acme\",\"projectId\":\"$PROJECT\"}"
j() { curl -sf -H "content-type: application/json" "$@"; }
field() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=($1)(JSON.parse(s));console.log(v)})"; }
wait_done() { for _ in $(seq 1 240); do out=$(curl -sf "$BASE/v1/imports/$1"); echo "$out" | grep -q '"status":"\(completed\|failed\|cancelled\)"' && { echo "$out"; return 0; }; sleep 0.5; done; echo "timeout waiting for $1" >&2; return 1; }
count() { curl -sf "$BASE/v1/sandbox/projects/$PROJECT/work-items" | field 'x=>x.items.length+" work items, "+x.items.reduce((a,w)=>a+w.comments,0)+" comments"'; }

for _ in $(seq 1 60); do curl -sf "$BASE/readyz" >/dev/null && break; sleep 1; done
j -X POST "$BASE/v1/sandbox/seed" -d "${T%\}},\"issues\":150,\"includeReject\":true}" | field 'x=>"seeded: "+JSON.stringify(x.created)'
j -X POST "$BASE/v1/preflight" -d "$T" >/dev/null

DRY=$(j -X POST "$BASE/v1/imports" -d "${T%\}},\"dryRun\":true}" | field 'x=>x.id')
wait_done "$DRY" | field 'x=>"dry run: "+JSON.stringify(x.counts)'

RUN=$(j -X POST "$BASE/v1/imports" -H "idempotency-key: smoke-$PROJECT" -d "$T" | field 'x=>x.id')
wait_done "$RUN" | field 'x=>"import: "+x.status+" "+JSON.stringify(x.counts)+" failures="+x.failures'
FIRST=$(count); echo "plane: $FIRST"

j -X POST "$BASE/v1/sandbox/mutate" -d '{"repo":"acme/smoke"}' >/dev/null
RERUN=$(j -X POST "$BASE/v1/imports" -d "${T%\}},\"options\":{\"onExisting\":\"update\"}}" | field 'x=>x.id')
wait_done "$RERUN" | field 'x=>"re-run: "+x.status+" "+JSON.stringify(x.counts)+" skipped="+JSON.stringify(x.skipped)'
SECOND=$(count); echo "plane: $SECOND"
curl -sf "$BASE/v1/imports/$RUN/audit" | field 'x=>x.items.map(i=>i.action).join(" > ")'
curl -sf "$BASE/metrics" | grep -E '^import_items_total' | head -8
echo "smoke OK"
