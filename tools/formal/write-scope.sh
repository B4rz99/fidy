#!/usr/bin/env bash
set -euo pipefail
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --node-only ) ]]; then
  echo "Usage: bash tools/formal/write-scope.sh [--node-only]" >&2
  exit 2
fi
root=$(pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

cat >"$dir/decision.ts" <<ENTRY
import { decideOperationAccess } from "$root/apps/server/src/canonical-policy/operations.ts"
import { OperationAccessCaller, userOwnedAgentScoped } from "$root/apps/server/src/canonical-policy/declarations.ts"
import { CanonicalCapability } from "$root/apps/server/src/canonical-operations/model.pure.ts"

export const requirements = CanonicalCapability.literals
export const grants = [
  ["read"], ["write"], ["dashboard"],
  ["read", "write"], ["read", "dashboard"], ["write", "dashboard"],
  ["read", "write", "dashboard"],
] as const

export const decide = (pat: boolean, grant: number, requirement: number) =>
  decideOperationAccess(
    userOwnedAgentScoped(requirements[requirement]),
    OperationAccessCaller[pat ? "PAT" : "OAuthAgent"]({ capabilities: grants[grant] })
  )._tag
ENTRY

bun build "$dir/decision.ts" --target=node --outfile "$dir/decision.mjs"
cd "$dir"
cat >scope.tla.ts <<'MODEL'
import { decide } from "./decision.mjs"

let pat = false
let grant = 0
let requirement = 0
let outcome = decide(pat, grant, requirement)

export const switchCaller = () => {
  pat = !pat
  outcome = decide(pat, grant, requirement)
}

export const nextGrant = () => {
  grant = (grant + 1) % 7
  outcome = decide(pat, grant, requirement)
}

export const nextRequirement = () => {
  requirement = (requirement + 1) % 3
  outcome = decide(pat, grant, requirement)
}

export const correctScope = () => {
  const approved = requirement === grant || grant === 6 ||
    (grant === 3 && requirement !== 2) ||
    (grant === 4 && requirement !== 1) ||
    (grant === 5 && requirement !== 0)
  return outcome === (approved ? "Allowed" : "Denied")
}
MODEL

time node --input-type=module <<'NODE'
import assert from "node:assert/strict"
import { decide, grants, requirements } from "./decision.mjs"
import { correctScope, nextGrant, nextRequirement, switchCaller } from "./scope.tla.ts"

assert.deepEqual(requirements, ["read", "write", "dashboard"])
const normalized = grants.map(grant => requirements.filter(scope => grant.includes(scope)))
assert.deepEqual(grants, normalized)
assert.equal(new Set(grants.map(grant => grant.join(","))).size, 7)
for (const pat of [false, true]) {
  for (const [g, capabilities] of grants.entries()) {
    for (const [r, required] of requirements.entries()) {
      const label = [pat ? "PAT" : "OAuth", capabilities.join("+"), required].join(" / ")
      const expected = capabilities.includes(required) ? "Allowed" : "Denied"
      assert.equal(decide(pat, g, r), expected, label)
      assert.equal(correctScope(), true, label)
      nextRequirement()
    }
    nextGrant()
  }
  switchCaller()
}
console.log("42 grant decisions passed")
NODE

if [[ ${1:-} == --node-only ]]; then exit 0; fi

check() {
  local status=0
  time timeout 120 "$root/node_modules/.bin/tla" "$1" >result 2>&1 || status=$?
  if [[ $status == 124 ]]; then
    echo "$1 timed out after 120 seconds" >&2
    exit 124
  fi
  if [[ $status != "$2" ]] || ! grep -Fq "$3" result; then
    cat result >&2
    echo "Unexpected checker result for $1 (exit $status)" >&2
    exit 1
  fi
  grep -F "$3" result
}

check scope.tla.ts 0 'Model checking completed. No error has been found.'
grep -E '(^| )42 distinct states found, 0 states left on queue' result
cp scope.tla.ts witness.tla.ts
echo 'export const neverGranted = () => !(pat && grant === 1 && requirement === 1 && outcome === "Allowed")' >> witness.tla.ts
check witness.tla.ts 12 'Invariant neverGranted is violated'
