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

export const decide = (pat: boolean, write: boolean) =>
  decideOperationAccess(
    userOwnedAgentScoped("write"),
    OperationAccessCaller[pat ? "PAT" : "OAuthAgent"]({ capabilities: [write ? "write" : "read"] })
  )._tag
ENTRY

bun build "$dir/decision.ts" --target=node --outfile "$dir/decision.mjs"
cd "$dir"
cat >scope.tla.ts <<'MODEL'
import { decide } from "./decision.mjs"

let pat = false
let write = false
let outcome = decide(pat, write)

export const switchCaller = () => {
  pat = !pat
  outcome = decide(pat, write)
}

export const switchScope = () => {
  write = !write
  outcome = decide(pat, write)
}

export const correctScope = () => outcome === (write ? "Allowed" : "Denied")
MODEL

time node --input-type=module <<'NODE'
import assert from "node:assert/strict"
import { decide } from "./decision.mjs"
import { correctScope, switchCaller, switchScope } from "./scope.tla.ts"

for (const [pat, write, expected] of [
  [false, false, "Denied"],
  [true, false, "Denied"],
  [true, true, "Allowed"],
  [false, true, "Allowed"],
]) {
  const label = (pat ? "PAT" : "OAuth") + " / " + (write ? "write" : "read")
  assert.equal(decide(pat, write), expected, label)
  assert.equal(correctScope(), true, label)
  console.log(label, expected)
  if (pat === write) switchCaller()
  else switchScope()
}
assert.equal(correctScope(), true)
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
grep -E '(^| )4 distinct states found, 0 states left on queue' result
cp scope.tla.ts witness.tla.ts
echo 'export const neverGranted = () => !(pat && write && outcome === "Allowed")' >> witness.tla.ts
check witness.tla.ts 12 'Invariant neverGranted is violated'
