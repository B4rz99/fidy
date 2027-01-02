#!/usr/bin/env bash
set -euo pipefail
bash tools/formal/write-scope.sh --node-only
root=$PWD
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
model=Synchronization
cp apps/server/src/recovery/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/canonical-admission/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/recurring/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/recurring-plans/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/budgets/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/subscription/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/transactions/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/connections/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/consent/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/erasure/formal/*.{tla,cfg} "$dir/"
cp apps/server/src/{quotas,ingestion}/formal/*.{tla,cfg} "$dir/"
if [[ -n ${TLC_JAR:-} ]]; then TLC_JAR=$(realpath "$TLC_JAR"); fi
cd "$dir"
cp Synchronization.tla original
check_model() {
  local expected=$1 pattern=$2 status=0
  shift 2
  "$@" "$model.tla" >result 2>&1 || status=$?
  if [[ $status != "$expected" ]] || ! grep -Eq "$pattern" result; then
    cat result >&2
    exit 1
  fi
  if [[ "$expected" == 0 ]]; then grep -E "$pattern" result | tail -1; else echo "Negative control passed: $pattern"; fi
}
verify() {
  check_model "$@" "$root/node_modules/.bin/tla" -coverage 1
  if [[ -n ${TLC_JAR:-} ]]; then check_model "$@" java -cp "$TLC_JAR" tlc2.TLC; fi
}
verify 0 '(^| )840 distinct states found, 0 states left on queue'
sed 's/IF Active .*now < expires/IF Active \/\\ owner # 0 \/\\ now < expires/' original > Synchronization.tla
verify 12 'Invariant Authority is violated'
sed 's/now >= 3)/now >= 3 \\\/ ~available)/' original > Synchronization.tla
verify 12 'Invariant Cancellation is violated'
sed 's/ \/\\ WF_vars(Invalidate)//' original > Synchronization.tla
verify 13 'Temporal propert.*violated'

model=Page
cp Page.tla original
verify 0 '(^| )96 distinct states found, 0 states left on queue'
sed 's/IF copies = 0 THEN copies + 1 ELSE copies/copies + 1/' original > Page.tla
verify 12 'Invariant Unique is violated'
sed "s/audits' = audits + 1/audits' = audits/" original > Page.tla
verify 12 'Invariant Atomic is violated'
sed 's/start = cursor/TRUE/' original > Page.tla
verify 12 'Invariant Authorized is violated'
sed 's/captured = grant/TRUE/' original > Page.tla
verify 12 'Invariant Authorized is violated'
sed 's/~erased/TRUE/' original > Page.tla
verify 12 'Invariant Authorized is violated'

model=Dispatch
cp Dispatch.tla original
verify 0 '(^| )60 distinct states found, 0 states left on queue'
sed 's/remote = 0 .*spent < 2/spent < 2/' original > Dispatch.tla
verify 12 'Invariant Budget is violated'
sed "s/turn' = 3 - turn/turn' = turn/" original > Dispatch.tla
verify 13 'Temporal propert.*violated'
sed 's/up \/\\ active = 0/active = 0/' original > Dispatch.tla
verify 12 'Invariant Admission is violated'
sed "s/spent' = spent + 1/spent' = IF turn \\\\in retry THEN spent ELSE spent + 1/" original > Dispatch.tla
verify 12 'Invariant Admission is violated'

model=Reconciliation
cp "$model.tla" original
verify 0 '(^| )20 distinct states found, 0 states left on queue'
sed 's/i <= 3/TRUE/' original > "$model.tla"
verify 12 'Invariant Ownership is violated'
sed '/\\A p .*links : p .*{i,j}/d' original > "$model.tla"
verify 12 'Invariant Exclusive is violated'
sed '/^  /s/i # j/TRUE/' original > "$model.tla"
verify 12 'Invariant Distinct is violated'

model=Correction
cp "$model.tla" original
verify 0 '(^| )9 distinct states found, 0 states left on queue'
sed 's/expected = current/TRUE/' original > "$model.tla"
verify 12 'Invariant Fresh is violated'
sed "s/history + 1/history/" original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed 's/a + 1/a + 2/;s/b + 1/b + 2/;s/history + 1/history + 2/' original > "$model.tla"
verify 12 'Invariant SingleStep is violated'

model=EffectiveTransaction
cp "$model.tla" original
verify 0 '(^| )162 distinct states found, 0 states left on queue'
sed "s/leaf' = Winner/leaf' = IF i = 1 THEN a ELSE b/" original > "$model.tla"
verify 12 'Invariant Independent is violated'
sed "s/leaf' = a$/leaf' = a + b/" original > "$model.tla"
verify 12 'Invariant Projection is violated'
sed 's/t = y THEN b/t < y THEN b/' original > "$model.tla"
verify 12 'Invariant Projection is violated'
sed 's/expected = addressed/expected = ra/' original > "$model.tla"
verify 12 'Invariant Addressed is violated'
sed "s/a = b .*linked' = TRUE/TRUE \\/\\\\ linked' = TRUE/;s/leaf' = a$/leaf' = Winner/" original > "$model.tla"
verify 12 'Invariant AtLink is violated'
sed '/revision ==/s/i = 1/id = 1/' original > "$model.tla"
verify 12 'Invariant Reads is violated'
sed '/amount ==/s/linked THEN leaf/linked THEN a/' original > "$model.tla"
verify 12 'Invariant Reads is violated'

model=Totals
cp "$model.tla" original
verify 0 '(^| )144 distinct states found, 0 states left on queue'
sed 's/time \\div 2 < 0/time < (-1)/' original > "$model.tla"
verify 12 'Invariant Rebuilt is violated'
sed "s/early - Prior(old,stamp)/early/" original > "$model.tla"
verify 12 'Invariant Additive is violated'

model=Capture
cp "$model.tla" original
verify 0 '(^| )102 distinct states found, 0 states left on queue'
sed '/LET valid/s/now </now <=/' original > "$model.tla"
verify 12 'Invariant Binding is violated'
sed '/replay ==/s/payload = receipt/TRUE/' original > "$model.tla"
verify 12 'Invariant Binding is violated'
sed '/replay ==/s/allowed/TRUE/' original > "$model.tla"
verify 12 'Invariant Binding is violated'
sed '/write ==/s/~valid/TRUE/' original > "$model.tla"
verify 12 'Invariant Binding is violated'
sed '/write ==/s/~fail/TRUE/' original > "$model.tla"
verify 12 'Invariant Binding is violated'
sed "s/sources + captured/sources/" original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed "s/charges + increment/charges + (IF replay THEN 1 ELSE increment)/" original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed "s/IF write .*replay THEN drop/IF write THEN drop/" original > "$model.tla"
verify 12 'Invariant Binding is violated'
sed 's/THEN payload ELSE receipt/THEN (IF payload = 1 THEN 2 ELSE IF payload = 2 THEN 1 ELSE 3) ELSE receipt/' original > "$model.tla"
verify 12 'Invariant BoundPayload is violated'
sed 's|IF write THEN now ELSE accepted|IF write \\/ replay THEN now ELSE accepted|' original > "$model.tla"
verify 12 'Invariant FixedExpiry is violated'

model=Provenance
cp "$model.tla" original
verify 0 '(^| )168 distinct states found, 0 states left on queue'
sed "/^Capture(i)/,/^Address/s/evidence' = .*/evidence' = evidence/" original > "$model.tla"
verify 12 'Invariant Attested is violated'
sed "/^Address/,/^Pair/s/UNCHANGED <<records,evidence,/evidence' = {} \\/\\\\ UNCHANGED <<records,/" original > "$model.tla"
verify 12 'Invariant Attested is violated'
sed "/^Pair/,/^Issue/s/UNCHANGED <<records,evidence,/evidence' = {} \\/\\\\ UNCHANGED <<records,/" original > "$model.tla"
verify 12 'Invariant Attested is violated'
sed 's/Owner(i) = u/TRUE/' original > "$model.tla"
verify 12 'Invariant Isolation is violated'
sed "/records' = IF phase/s/THEN records .*{3}/THEN {}/" original > "$model.tla"
verify 12 'Invariant Isolation is violated'
sed 's|LET apply == phase = 0|LET apply == phase # 1|' original > "$model.tla"
verify 12 'Invariant Erased is violated'
sed 's/LET apply == phase = 0/LET apply == phase < 2/' original > "$model.tla"
verify 12 'Invariant Fenced is violated'

model=Authority
cp "$model.tla" original
verify 0 '(^| )216 distinct states found, 0 states left on queue'
sed 's/created >= 1/created > 1/' original > "$model.tla"
verify 12 'Invariant Highest is violated'
sed 's/t > y/t >= y/' original > "$model.tla"
verify 12 'Invariant Highest is violated'
sed "s/selected' = selected/selected' = i/" original > "$model.tla"
verify 12 'Invariant Highest is violated'

model=WriteRace
cp "$model.tla" original
verify 0 '(^| )51 distinct states found, 0 states left on queue'
sed '/publish ==/s/primary = {}/TRUE/' original > "$model.tla"
verify 12 'Invariant SingleWinner is violated'
sed "/effects' =/s/delta/{i}/" original > "$model.tla"
verify 12 'Invariant AllOrNothing is violated'
sed '/^Writes ==/,/^Init ==/s/,"history"//' original > "$model.tla"
verify 12 'Invariant AllOrNothing is violated'
sed '/response ==/s/THEN stored/THEN {i}/' original > "$model.tla"
verify 12 'Invariant Replay is violated'
sed '/response ==/s/THEN stored/THEN delta/' original > "$model.tla"
verify 12 'Invariant Replay is violated'

model=Rebuild
cp "$model.tla" original
verify 0 '(^| )160 distinct states found, 0 states left on queue'
sed 's/ELSE "dirty"/ELSE phase/' original > "$model.tla"
verify 12 'Invariant Current is violated'
sed '/^Read ==/s/ELSE Source/ELSE leaf/' original > "$model.tla"
verify 12 'Invariant Read is violated'
sed "s/winner' = 2/winner' = 1/" original > "$model.tla"
verify 12 'Invariant Current is violated'

model=Pair
cp "$model.tla" original
verify 0 '(^| )9 distinct states found, 0 states left on queue'
for guard in 'amount = 1' 'currency = "USD"' 'direction = "out"'; do
  sed "/~linked/s/$guard/TRUE/" original > "$model.tla"
  verify 12 'Invariant Eligible is violated'
done
sed "s/rows' = rows/rows' = {<<1,First>>}/" original > "$model.tla"
verify 12 'Invariant Preserved is violated'
sed "s/sources' = sources/sources' = {<<1,\"manual\">>,<<2,\"statement\">>}/" original > "$model.tla"
verify 12 'Invariant Preserved is violated'

model=Disclosure
cp "$model.tla" original
verify 0 '(^| )192 distinct states found, 0 states left on queue'
for grant in valid scope consent active; do
  sed "/^Allowed/s/\"$grant\" .in grants/TRUE/" original > "$model.tla"
  verify 12 'Invariant AuthorizedNow is violated'
done
sed '/permitted ==/s/owner = pending/TRUE/' original > "$model.tla"
verify 12 'Invariant Isolated is violated'
sed '/listed ==/s/r\[1\] = pending/TRUE/' original > "$model.tla"
verify 12 'Invariant Isolated is violated'
sed "/revised' =/s/revised .* changed/IF changed = {} THEN revised ELSE Users/" original > "$model.tla"
verify 12 'Invariant Isolated is violated'

model=Groups
cp "$model.tla" original
verify 0 '(^| )64 distinct states found, 0 states left on queue'
sed '/IF f/s/"direction"/"notes"/' original > "$model.tla"
verify 12 'Invariant IndependentFields is violated'
sed "/second' =/s/{f}/{f,\"money\"}/" original > "$model.tla"
verify 12 'Invariant IndependentFields is violated'

model=Rollback
cp "$model.tla" original
verify 0 '(^| )44 distinct states found, 0 states left on queue'
sed "s/durable' = durable/durable' = staged'/" original > "$model.tla"
verify 12 'Invariant Invisible is violated'
for operation in capture batch; do
  sed "/^Fail ==/,/^Publish ==/s/durable' = {}/durable' = IF operation = \"$operation\" THEN staged ELSE {}/" original > "$model.tla"
  verify 12 'Invariant Restored is violated'
done
sed '/^Batch ==/s/,"history2"//' original > "$model.tla"
verify 12 'Invariant Complete is violated'
sed '/^Capture ==/s/,"receipt"//' original > "$model.tla"
verify 12 'Invariant Complete is violated'

model=Presentation
cp "$model.tla" original
verify 0 '(^| )640 distinct states found, 0 states left on queue'
sed '/ELSE IF f/s/f .*leaf THEN/TRUE THEN/' original > "$model.tla"
verify 12 'Invariant Fresh is violated'
sed '/^Finish ==/,/^Next ==/s/phase = "copying"/phase # "ready"/' original > "$model.tla"
verify 12 'Invariant Fresh is violated'
sed '/leaf.*Details/s/Details/Financial/' original > "$model.tla"
verify 12 'Invariant Fresh is violated'
for channel in Detail History Search; do
  sed "/^$channel ==/s/IF .*/leaf/" original > "$model.tla"
  verify 12 'Invariant Consistent is violated'
done

sed '/credential ==/s/Match(Search/Match(leaf/' original > "$model.tla"
verify 12 'Invariant Filtered is violated'

model=Calendar
cp "$model.tla" original
verify 0 '(^| )4964 distinct states found, 0 states left on queue'
sed '/^End ==/s/Closing/Opening/' original > "$model.tla"
verify 12 'Invariant Boundaries is violated'
sed '/^Leap ==/s/(Year .*/TRUE/' original > "$model.tla"
verify 12 'Invariant Boundaries is violated'
sed '/^Inside ==/s/instant < End/instant <= End/' original > "$model.tla"
verify 12 'Invariant Boundaries is violated'
sed '/^Adjacent ==/s/instant >= End/instant > End/' original > "$model.tla"
verify 12 'Invariant Adjacent is violated'

sed '/^End ==/s/24 - Closing/24 + Gap - Closing/' original > "$model.tla"
verify 12 'Invariant Boundaries is violated'

model=Pagination
cp "$model.tla" original
verify 0 '(^| )86 distinct states found, 0 states left on queue'
sed 's/a\[3\] < b\[3\]/a[3] > b[3]/' original > "$model.tla"
verify 12 'Invariant Ordered is violated'
sed "/done' =/s/(rest .*/TRUE/" original > "$model.tla"
verify 12 'Invariant Complete is violated'
sed "/cursor' =/s/= last/= first/" original > "$model.tla"
verify 12 'Invariant Ordered is violated'

model=CorrectionLog
cp "$model.tla" original
verify 0 '(^| )43 distinct states found, 0 states left on queue'
sed "s/identity' = identity/identity' = 2/" original > "$model.tla"
verify 12 'Invariant Identity is violated'
sed 's/entry == <<facts/entry == <<updated/' original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed 's/fields == IF explicit/fields == IF updated # facts/' original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed 's/updated == IF explicit/updated == IF (IF value = 0 THEN FALSE ELSE explicit)/' original > "$model.tla"
verify 12 'Invariant Evidence is violated'

model=CursorRestart
cp "$model.tla" original
verify 0 '(^| )38 distinct states found, 0 states left on queue'
sed 's/reset == token # revision/reset == token = 0/' original > "$model.tla"
verify 12 'Invariant Coherent is violated'
sed 's/prior == IF reset THEN <<>> ELSE seen/prior == seen/' original > "$model.tla"
verify 12 'Invariant Coherent is violated'

model=Patch
cp "$model.tla" original
verify 0 '(^| )1456 distinct states found, 0 states left on queue'
sed '/^  /s/recorded = supplied/recorded = values/' original > "$model.tla"
verify 12 'Invariant Exact is violated'
sed '/after = (before/s/supplied/Fields/' original > "$model.tla"
verify 12 'Invariant Exact is violated'

model=Delivery
cp "$model.tla" original
verify 0 '(^| )10 distinct states found, 0 states left on queue'
sed 's/refusal THEN Common ELSE/refusal THEN Success ELSE/' original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed "/^Retry ==/,/^Next ==/s/charges' = charges/charges' = charges + 1/" original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed "/^Prepare ==/,/^Finish(/s/UNCHANGED <<refusal,effects,charges,delivered>>/delivered' = TRUE \\/\\\\ UNCHANGED <<refusal,effects,charges>>/" original > "$model.tla"
verify 12 'Invariant SafeResponse is violated'

model=Consent
cp "$model.tla" original
verify 0 '(^| )345 distinct states found, 0 states left on queue'
sed '/^Admit ==/,/^Next ==/s@ active$@ (active \\/ ~granted)@' original > "$model.tla"
verify 12 'Invariant Admission is violated'
for condition in otherUser expired staleProof wrongDocument auditFailure; do
  sed "s/condition # \"$condition\"/TRUE/" original > "$model.tla"
  verify 12 'Invariant Evidence is violated'
done
sed 's/ELSE active .*ref = Revision/ELSE active/' original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed '/THEN ~active/s/ref = Revision/TRUE/' original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed "s/audits' = Append(audits,kind)/audits' = audits/" original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed '/^Admit ==/,/^Next ==/s/ active$/ TRUE/' original > "$model.tla"
verify 12 'Invariant Admission is violated'
sed "s/active' = renewal/active' = active/" original > "$model.tla"
verify 12 'Invariant Effective is violated'

model=ConsentWork
cp "$model.tla" original
verify 0 '(^| )510 distinct states found, 0 states left on queue'
sed 's/phase # 1/TRUE/' original > "$model.tla"
verify 12 'Invariant NoNewWork is violated'
sed '/^Admit(source)/,/^Cancel ==/s/fence = 3/TRUE/' original > "$model.tla"
verify 12 'Invariant NoNewWork is violated'
sed 's/renewedAt <= 1/TRUE/' original > "$model.tla"
verify 12 'Invariant NoBackfill is violated'
sed 's/token = "exact"/TRUE/' original > "$model.tla"
verify 12 'Invariant Exact is violated'
sed '/^Finish(token)/,/^Next ==/s/now < 3/now <= 3/' original > "$model.tla"
verify 12 'Invariant Terminal is violated'
sed '/^Finish(token)/,/^Next ==/s/job = "queued"/job # "absent"/' original > "$model.tla"
verify 12 'Invariant Terminal is violated'
sed '/^Decision ==/,/^Erase ==/s/fence = 3/TRUE/' original > "$model.tla"
verify 12 'Invariant Frozen is violated'
sed 's/result\[3\] = 1 => origin\[2\] = 0/result[3] # 1/' original > "$model.tla"
verify 12 'Invariant Exact is violated'

model=Signup
cp "$model.tla" original
verify 0 '(^| )74 distinct states found, 0 states left on queue'
sed 's/input = "exact"/TRUE/' original > "$model.tla"
verify 12 'Invariant Authorized is violated'
sed '/^Accept(input)/,/^Decline ==/s/now < 2/now <= 2/' original > "$model.tla"
verify 12 'Invariant Authorized is violated'
sed '/^Decline ==/,/^Replace(sent)/s/Open/TRUE/' original > "$model.tla"
verify 12 'Invariant Exclusive is violated'
sed 's/sent >= 2/TRUE/' original > "$model.tla"
verify 12 'Invariant Fresh is violated'
sed '/^Publish ==/,/^Next ==/s/users = 0 .*current/users = 0/' original > "$model.tla"
verify 12 'Invariant Valid is violated'
sed '/^Publish ==/,/^Next ==/s/users = 0/TRUE/' original > "$model.tla"
verify 12 'Invariant Atomic is violated'

model=SignupRefusal
cp "$model.tla" original
verify 0 '(^| )5 distinct states found, 0 states left on queue'
sed "s/receipt' = 0/receipt' = 1/" original > "$model.tla"
verify 12 'Invariant NoReceipt is violated'
sed "s/delivery' = 0/delivery' = 1/" original > "$model.tla"
verify 12 'Invariant Clean is violated'
sed 's/reply = delivery/reply <= delivery/' original > "$model.tla"
verify 12 'Invariant NoReuse is violated'
sed "s/grant' = offer/grant' = 0/" original > "$model.tla"
verify 12 'Invariant Authorized is violated'
cp original "$model.tla"
echo 'INVARIANT RestartWitness' >> "$model.cfg"
verify 12 'Invariant RestartWitness is violated'

model=Custody
cp "$model.tla" original
verify 0 '(^| )39 distinct states found, 0 states left on queue'
sed 's/~complete .*target = "exact"/~complete/' original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed "s/evidence' = IF success/evidence' = IF TRUE/" original > "$model.tla"
verify 12 'Invariant Atomic is violated'
sed 's/status # "unused"/TRUE/' original > "$model.tla"
verify 12 'Invariant Applicable is violated'
sed '/^VerifyPlatform ==/,/^Finish ==/s/elapsed .*platform = "pending"/platform = "pending"/' original > "$model.tla"
verify 12 'Invariant Window is violated'
sed '/^Finish ==/,/^Next ==/s/{"verified","unused"}/{"verified","unused","accepted"}/' original > "$model.tla"
verify 12 'Invariant Closed is violated'
sed '/^Finish ==/,/^Next ==/s/platform = "verified"/TRUE/' original > "$model.tla"
verify 12 'Invariant Closed is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=Erasure
cp "$model.tla" original
verify 0 '(^| )34 distinct states found, 0 states left on queue'
sed 's/proof .*in {"fresh","lapsed"}$/TRUE/' original > "$model.tla"
verify 12 'Invariant Bound is violated'
sed '/^Request(proof)/,/^Upload ==/s/phase = 0/phase <= 1/' original > "$model.tla"
verify 12 'Invariant Bound is violated'
sed '/^Upload ==/,/^Drain ==/s/phase = 0/phase <= 1/' original > "$model.tla"
verify 12 'Invariant Fenced is violated'
sed '/^Seal(n)/,/^Purge(target,ack)/s/~pending/TRUE/' original > "$model.tla"
verify 12 'Invariant Sealed is violated'
sed 's/n = 5/TRUE/' original > "$model.tla"
verify 12 'Invariant Sealed is violated'
sed 's/target = "subject"/TRUE/' original > "$model.tla"
verify 12 'Invariant Isolated is violated'
sed '/^Expire ==/,/^Forget ==/s/horizon .*expired </expired </' original > "$model.tla"
verify 12 'Invariant Protected is violated'
sed '/^Forget ==/,/^Next ==/s/expired = 3/TRUE/' original > "$model.tla"
verify 12 'Invariant Protected is violated'
cp original "$model.tla"
cp "$model.cfg" original.cfg
for witness in LostAckWitness ExpiryWitness; do
  cp original.cfg "$model.cfg"
  echo "INVARIANT $witness" >> "$model.cfg"
  verify 12 "Invariant $witness is violated"
done

model=RefundDrain
cp "$model.tla" original
verify 0 '(^| )30 distinct states found, 0 states left on queue'
sed '/^Seal ==/,/^Next ==/s/phase = "drain".*/phase = "drain"/' original > "$model.tla"
verify 12 'Invariant Recoverable is violated'
sed '/^Submit ==/,/^Fence ==/s/posts = 0/posts <= 1/' original > "$model.tla"
verify 12 'Invariant Exact is violated'
sed '/^Submit ==/,/^Fence ==/s/phase # "sealed"/phase = "live"/' original > "$model.tla"
verify 12 'Invariant Dispatch is violated'
sed 's/token = "exact"/TRUE/' original > "$model.tla"
verify 12 'Invariant Exact is violated'
sed '/^Reply(token)/,/^Seal ==/s/settled = 0/settled <= 1/' original > "$model.tla"
verify 12 'Invariant Exact is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=ErasureHandoff
cp "$model.tla" original
verify 0 '(^| )12 distinct states found, 0 states left on queue'
sed '/safe .*written$/d' original > "$model.tla"
verify 12 'Invariant Anonymous is violated'
sed '/rows = 1..3/d' original > "$model.tla"
verify 12 'Invariant Contiguous is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=RetentionFence
cp "$model.tla" original
verify 0 '(^| )72 distinct states found, 0 states left on queue'
sed '/^Dispose ==/,/^Advance ==/ { /~pending/d; }' original > "$model.tla"
verify 12 'Invariant Custody is violated'
sed '/^Offer ==/,/^Consume ==/ { /phase = 0/d; }' original > "$model.tla"
verify 12 'Invariant NoOffer is violated'
sed '/^Consume ==/,/^Next ==/ { /phase = 0/d; }' original > "$model.tla"
verify 12 'Invariant Authority is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=Capacity
cp "$model.tla" original
verify 0 '(^| )16 distinct states found, 0 states left on queue'
sed 's/holder = 0 .* generation = g$/generation = g/' original > "$model.tla"
verify 12 'Invariant Isolated is violated'
sed 's/Exact(g,r) == holder = r/Exact(g,r) == holder # 0/' original > "$model.tla"
verify 12 'Invariant Isolated is violated'
sed 's/Exact(g,r) == holder = r .*/Exact(g,r) == holder = r/' original > "$model.tla"
verify 12 'Invariant Isolated is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=Allowance
cp "$model.tla" original
verify 0 '(^| )52 distinct states found, 0 states left on queue'
sed '/id .*notin accepted/d' original > "$model.tla"
verify 12 'Invariant Once is violated'
sed 's/units < 2/units <= 2/' original > "$model.tla"
verify 12 'Invariant Limit is violated'
sed '/ saved$/d' original > "$model.tla"
verify 12 'Invariant Proof is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=SourceRecovery
cp "$model.tla" original
verify 0 '(^| )52 distinct states found, 0 states left on queue'
sed '/i \\notin saved/d' original > "$model.tla"
verify 12 'Invariant Once is violated'
sed "s/pending' = pending/pending' = FALSE/" original > "$model.tla"
verify 12 'Invariant Retained is violated'
sed '/^Release ==/,/^Next ==/s/ pending \/\\ acknowledged$/ pending/' original > "$model.tla"
verify 12 'Invariant Retained is violated'
sed 's/ \/\\ WF_vars(Release)//' original > "$model.tla"
verify 13 'Temporal propert.*violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=Ingestion
cp "$model.tla" original
verify 0 '(^| )26 distinct states found, 0 states left on queue'
for guard in '~canceled' 'owner = 1' 'offset = cursor'; do
  sed "/^Commit(/,/^Next ==/ { / $guard$/d; }" original > "$model.tla"
  verify 12 'Invariant Authorized is violated'
done
sed 's/attempts < 3/attempts <= 3/' original > "$model.tla"
verify 12 'Invariant Bounded is violated'
sed '/ written$/d' original > "$model.tla"
verify 12 'Invariant Complete is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=VoidRecovery
cp "$model.tla" original
verify 0 '(^| )78 distinct states found, 0 states left on queue'
for guard in 'authorized' 'kind = "void"' 'attempts = 8' 'ready' 'result = "pending"'; do
  sed "/^Claim(/,/^Reply(/ { / $guard$/d; }" original > "$model.tla"
  verify 12 'Invariant Authorized is violated'
done
for guard in 'saved' 'in used'; do
  sed "/$guard$/d" original > "$model.tla"
  verify 12 'Invariant Audited is violated'
done
for guard in exact written; do
  sed "/result' = IF/s/ $guard/ TRUE/" original > "$model.tla"
  verify 12 'Invariant Exact is violated'
done
sed '/^Seal ==/,/^Next ==/ { / result = "verified"$/d; }' original > "$model.tla"
verify 12 'Invariant Exact is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=ObjectRecovery
cp "$model.tla" original
verify 0 '(^| )153 distinct states found, 0 states left on queue'
sed '/^Reserve(/,/^Bind(/ { / held = {}$/d; }' original > "$model.tla"
verify 12 'Invariant Authorized is violated'
sed '/^Bind(/,/^Complete(/ { / phase = "live"$/d; }' original > "$model.tla"
verify 12 'Invariant Authorized is violated'
sed '/^Bind(/,/^Complete(/ { / i .*in held$/d; }' original > "$model.tla"
verify 12 'Invariant Authorized is violated'
sed '/^Close ==/,/^Fence ==/ { / capable = {}$/d; }' original > "$model.tla"
verify 12 'Invariant Tracked is violated'
sed '/^Delete ==/,/^Next ==/ { / held = {}$/d; }' original > "$model.tla"
verify 12 'Invariant Erased is violated'
sed '/^Publish(/,/^Close ==/ { / marker = i$/d; }' original > "$model.tla"
verify 12 'Invariant Erased is violated'
sed 's/ \/\\ WF_vars(Abort)//' original > "$model.tla"
verify 13 'Temporal propert.*violated'
sed 's/ \/\\ WF_vars(Close)//' original > "$model.tla"
verify 13 'Temporal propert.*violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=DisposalQueue
cp "$model.tla" original
verify 0 '(^| )5 distinct states found, 0 states left on queue'
sed 's/(~failed .*)/TRUE/' original > "$model.tla"
verify 13 'Temporal propert.*violated'

model=StatementReview
cp "$model.tla" original
verify 0 '(^| )20 distinct states found, 0 states left on queue'
sed 's/THEN 0 ELSE 1/THEN 1 ELSE 1/' original > "$model.tla"
verify 12 'Invariant Reserved is violated'
sed "s/recorded' = {} THEN/TRUE THEN/" original > "$model.tla"
verify 12 'Invariant Reserved is violated'
sed 's/holder # 2/TRUE/' original > "$model.tla"
verify 12 'Invariant Exclusive is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=RefundBudget
cp "$model.tla" original
cp "$model.cfg" budget.cfg
verify 0 '(^| )94 distinct states found, 0 states left on queue'
sed 's/posts\[i\] = 0/posts[i] < 2/' original > "$model.tla"
verify 12 'Invariant Once is violated'
sed 's/i \\in approved /posts[i] > 0 /' original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed 's/i \\in declined/posts[i] > 0 \/\\ i \\notin approved/' original > "$model.tla"
verify 12 'Invariant Evidence is violated'
sed '/INVARIANT Evidence/d' budget.cfg > "$model.cfg"
verify 12 'Invariant WithinCharge is violated'
cp original "$model.tla"
cp budget.cfg "$model.cfg"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=Renewal
cp "$model.tla" original
verify 0 '(^| )144 distinct states found, 0 states left on queue'
sed 's|phase = "armed" /\\ day < 3|phase = "armed"|' original > "$model.tla"
verify 12 'Invariant Boundary is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=ViewRecovery
cp "$model.tla" original
verify 0 '(^| )11 distinct states found, 0 states left on queue'
sed "s/copies' = copies/copies' = copies + 1/" original > "$model.tla"
verify 12 'Invariant Once is violated'
sed 's/phase = "partial"/phase # "ready"/' original > "$model.tla"
verify 12 'Invariant Coherent is violated'
sed 's/THEN march ELSE 9/THEN march ELSE march/' original > "$model.tla"
verify 12 'Invariant Hidden is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=BudgetMonth
cp "$model.tla" original
verify 0 '(^| )27 distinct states found, 0 states left on queue'
sed 's|rank > latch|rank # latch|' original > "$model.tla"
verify 12 'Invariant Once is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=Occurrence
cp "$model.tla" original
verify 0 '(^| )66 distinct states found, 0 states left on queue'
sed 's|t \\in effective|TRUE|' original > "$model.tla"
verify 12 'Invariant Owner is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=SeriesConfirmation
cp "$model.tla" original
verify 0 '(^| )9 distinct states found, 0 states left on queue'
sed 's|fresh == snapshot = 0|fresh == TRUE|' original > "$model.tla"
verify 12 'Invariant Once is violated'
sed 's|IN /\\ owner = 1|IN /\\ TRUE|' original > "$model.tla"
verify 12 'Invariant Frozen is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=ChannelIsolation
cp "$model.tla" original
verify 0 '(^| )26 distinct states found, 0 states left on queue'
sed 's/IF Owner(p) = 1 THEN a ELSE b/a/' original > "$model.tla"
verify 12 'Invariant Scoped is violated'
sed 's/THEN ~rotated ELSE/THEN TRUE ELSE/' original > "$model.tla"
verify 12 'Invariant Fenced is violated'
sed 's/p = 1 .*confirmed = 0/Owner(p) = 1 \/\\ confirmed = 0/' original > "$model.tla"
verify 12 'Invariant Bound is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'

model=HostedReplay
cp "$model.tla" original
verify 0 '(^| )64 distinct states found, 0 states left on queue'
for guard in live delivered '~expired' 'current = 1' explicit; do
  sed "/^Execute(/,/winner' = turn/{ /^Execute(/!s/$guard/TRUE/; }" original > "$model.tla"
  verify 12 'Invariant Permission is violated'
done
sed 's|lost /\\ live|lost /\\ TRUE|' original > "$model.tla"
verify 12 'Invariant Permission is violated'
sed 's/explicit \/\\ winner = 0/explicit \/\\ TRUE/' original > "$model.tla"
verify 12 'Invariant Once is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=HostedBatch
cp "$model.tla" original
verify 0 '(^| )7 distinct states found, 0 states left on queue'
sed 's|IF valid /\\ saved THEN|IF valid THEN|' original > "$model.tla"
verify 12 'Invariant Permission is violated'
sed 's|IF valid /\\ saved THEN|IF saved THEN|' original > "$model.tla"
verify 12 'Invariant Permission is violated'
sed "s/left' = 0/left' = 1/" original > "$model.tla"
verify 12 'Invariant Atomic is violated'
cp original "$model.tla"
cp "$model.cfg" hosted.cfg
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
cp hosted.cfg "$model.cfg"
echo 'INVARIANT RollbackWitness' >> "$model.cfg"
verify 12 'Invariant RollbackWitness is violated'
model=ConfirmedBatch
cp "$model.tla" original
verify 0 '(^| )12 distinct states found, 0 states left on queue'
sed 's|receipt = body|TRUE|' original > "$model.tla"
verify 12 'Invariant Authority is violated'
sed 's|Commit == /\\ token = "live"|Commit == /\\ TRUE|' original > "$model.tla"
verify 12 'Invariant Authority is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=RecoveryCode
cp "$model.tla" original
verify 0 '(^| )16 distinct states found, 0 states left on queue'
sed 's|reserved = revision /\\ valid|reserved = revision /\\ TRUE|' original > "$model.tla"
verify 12 'Invariant Authority is violated'
sed 's|~spent|TRUE|' original > "$model.tla"
verify 12 'Invariant Once is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=Settlement
cp "$model.tla" original
verify 0 '(^| )288 distinct states found, 0 states left on queue'
sed 's|terms\[1\]|price|' original > "$model.tla"
verify 12 'Invariant Snapshot is violated'
sed 's|IF approved .* THEN "paid"|IF approved THEN "paid"|' original > "$model.tla"
verify 12 'Invariant Standing is violated'
sed 's|~Paid|TRUE|' original > "$model.tla"
verify 12 'Invariant Fence is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=PaymentRace
cp "$model.tla" original
verify 0 '(^| )180 distinct states found, 0 states left on queue'
sed '/^Purge ==/s/{"none","verified"}/{"none","ready","verified"}/' original > "$model.tla"
verify 12 'Invariant Custody is violated'
sed '/^Accept ==/s/erase = "open"/erase # "gone"/' original > "$model.tla"
verify 12 'Invariant Custody is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=RevisionRace
cp "$model.tla" original
verify 0 '(^| )1112 distinct states found, 0 states left on queue'
sed 's|~dirty|TRUE|' original > "$model.tla"
verify 12 'Invariant Projection is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
model=ReplyRace
cp "$model.tla" original
verify 0 '(^| )15 distinct states found, 0 states left on queue'
sed 's|Commit == /\\ session|Commit == /\\ TRUE|' original > "$model.tla"
verify 12 'Invariant Once is violated'
sed "/^Recover ==/s/session' = FALSE/session' = session/" original > "$model.tla"
verify 12 'Invariant Once is violated'
cp original "$model.tla"
echo 'INVARIANT Witness' >> "$model.cfg"
verify 12 'Invariant Witness is violated'
