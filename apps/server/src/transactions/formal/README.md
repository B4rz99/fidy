# Transactions verification

Run `bun run formal:check` from the repository root. The default checker is
`tla-ts`. Set `TLC_JAR` to a local TLC jar to run both checkers on the same
specifications and negative controls. The runner mutates temporary copies.
A negative control must fail the named invariant.

See [ADR 0072](../../../../../docs/adr/0072-transaction-field-authority.md)
for Reconciliation, Correction and Effective Transaction.

## Totals

Model one User, Currency, direction and Category at a time. Two retained
contributions can be absent or have one or two minor units. A replacement
can change both amount and occurrence time. The two adjacent periods each
contain two ticks, covering times −2, −1, 0 and 1. Every transition must
preserve their combined amount and match a fresh calculation of the earlier
period. Those two properties also determine the later total. Storing zero
denotes absence. A Transaction itself must be positive.

For a width W in milliseconds and integer bucket k the interval is
`[k × W, (k + 1) × W)`. SQLite integer division rounds toward zero. For
negative times with a nonzero remainder, subtract one from the quotient.
Removing a maximum must search the same interval used at insertion.

`scripts/check-projections.ts` loads the generated SQLite tables and triggers.
It compares incremental updates and a fresh rebuild after each operation
against a BigInt calculation in ten-thousandths of a currency unit. It also
runs the signed bucket migration against the original triggers. The fixture
isolates the projection tables and omits foreign keys to other owners.
The server adapter tests cover actual stores and compare the totals endpoint
with its fallback over effective facts. The model does not cover scheduling
or interruption of store repairs.

## Capture

`Capture.tla` models one User store and one retry key. Two valid payloads
and one admitted refusal can arrive in any order. Each request runs as a
single atomic transition. A failed commit leaves the prior receipt intact.
A committed request can lose its response. An authorized exact replay must
recover the result without another charge. Access can change between calls.

A receipt lives for two model ticks. The API test uses the actual 24-hour
contract and checks one millisecond before expiry and the expiry instant.
Expiry permits a new capture even when the payload is identical. An admitted
refusal consumes quota and produces a receipt without recording a movement.
A key conflict cannot replace the result while the receipt is live.

The model assumes serialization. The Miniflare tests in
`user-store.adapter.test.ts` race requests, inject SQLite failures and check
the retained effects of PAT captures. They do not establish crash recovery
for every storage engine or cover every ingestion channel.

## Provenance, ownership and Erasure

`Provenance.tla` covers TX-41 through TX-45. Records 1 and 2 belong to the
first User and record 3 belongs to the second. A tuple stands for the original
SourceAttestation of a record. Capturing either directly or through delayed
work adds the record and its evidence together. Addressing a record requires
current authority and the correct owner. Pairing changes visibility while
retaining both originals. A Correction is represented by membership in the
corrected set.

The first User moves from active to fenced, locally purged and finally
externally confirmed. A delayed result can arrive at any stage. Its pending
flag represents a message in transit, not an unsettled original upload.
The model checks that a purged record cannot return and that the other
User survives. It assumes one evidence item per record and excludes lawful
retention expiry, backup recovery and new registrations.

The Transactions adapters compare complete stored evidence across edits,
links and unlinks. The PAT test uses the same key for two Users and retries
after local purge. The custody test resubmits a previously successful browser
capture after Complete and again after store eviction and release. The
external processor confirmations in that test use fixture evidence.

## Independent checks and bounds

Capture keeps the first payload and acceptance tick independently of the
stored receipt. Replaying cannot move expiry. Correction checks the delta
of each revision independently of the history count. Reconciliation checks
that every stored pair contains two distinct members. EffectiveTransaction
checks equal amounts on admission only. After a Correction the amounts may
diverge. Reading either ID must return the shared amount and visible ID
with the addressed revision. Unlink restores both individual reads. This
model fixes member 1 as visible and member 2 as the larger ID.

Provenance treats Reply as a delayed Synchronization response. It cannot
add a movement after the Erasure fence, including before local purge.
Other work such as settling an existing upload is outside this action.

### Authority

For one arbitrary field, enumerate both visible IDs, every subset of
fallback candidates and all three relative creation orders. Fallback
membership represents statement evidence for financial fields and an
explicit user decision for descriptive fields. Compare the incremental
choice with a rank computed from all candidates after each edit, including
ties and edits to other fields. Two nondecreasing correction timestamps
are available. A selected member can supply a null value. The model only
checks the member ID. SQLite tests check values, eligibility and the
mapping of the six fields to their respective rules.

### WriteRace

Two contenders can stage against the same key, revision or shared member.
For TX-08, both non-aborted exact captures must return the first committed
identity, regardless of completion order. Only one publishes. For TX-10,
TX-28 and TX-46 the model checks the owner of each required effect,
including receipt, source, quota and audit for capture, history and revision
for correction, pair for linking and a ready projection in all three cases.
Abort leaves none of that attempt's modeled effects. The model checks
success identities and assumes an atomic publication boundary. It excludes
response bodies, refusal audits, batches and failures inside SQLite.

### Rebuild

For TX-32, TX-33 and TX-52, model one bucket and two members with amounts
of one or two units. Edits have a strict order. Link, unlink or edit during
a rebuild makes the snapshot dirty. Only an uninterrupted snapshot can
become ready. Reads use source facts throughout repair. A restart can
replace a dirty snapshot. This checks safety, excluding eventual completion,
chunk scheduling, other dimensions and physical storage failures.

The SQLite harness in scripts/check-transactions.ts checks a linked pair
against the six-field oracle at every generated prefix. After migration it
simulates the ready refresh, rolls back a deletion with a savepoint and
compares the restored leaf before reapplying the refresh. This exercises
the real source view with fixture SQL for the refresh. The adapter tests
exercise the production transaction boundary.

### Pair

TX-16 compares amount, currency and direction independently against a fixed
first member. TX-19 checks both retained identities, fact tuples and evidence
associations across link and unlink. Evidence is represented by one source
tag per member. EffectiveTransaction separately allows edits after linking.

### Disclosure

TX-12 and TX-44 use two Users sharing a local record ID and retry key. An
operation begins with authority and any subset of credential validity,
required scope, processing consent and active store can change before the
store decision. A denied operation cannot return a record or change the
revision set. Individual reads, retries, lists and edits check the owner.
The model abstracts authentication and checks the decision instant. It
does not cover network delivery, every channel, metadata or timing leaks.

### Groups

TX-26 and TX-48 combine two checks. Authority ranks both candidates for
one field, including ties. Groups exercises all six selections together
for strictly ordered edits. The visible member is the default and the other
member can supply statement evidence or any subset of explicit descriptive
decisions. Every edit must leave all five other selections unchanged.
The SQLite property varies those inputs and includes foreign evidence and
corrections with colliding IDs. The model checks source identity. Concrete
field values, null handling and paired columns remain SQL test concerns.

### Rollback

For TX-10, TX-28 and TX-46, model a capture and a two-member correction
batch as finite sequences of changes relative to a committed baseline.
Each prefix can fail, including the last write before commit. Readers
cannot observe staged changes. Failure discards them and publication must
include the entire independently specified effect set. The sequences are
representative orders. The model assumes a single storage transaction and
excludes external delivery, process recovery and admitted refusals.

The SQLite batch fixture in scripts/check-transactions.ts injects aborts
at the second member update, its history insertion and both sides of a leaf
replacement. It explicitly rolls back and compares the original records,
revisions, history, projection state, leaf and effective source. It exercises
SQLite with fixture statements. Store adapters cover the application wrapper.

### Presentation

TX-30, TX-32 and TX-33 check six binary field groups on one effective row.
A correction toggles one value. Rebuilding copies financial groups first,
then descriptive groups. This split exposes a partially populated row to
the checker. Any intervening edit requires a restart. Ready leaves must
match source facts and detail, history and search must agree throughout.
Filtered compares the inclusion of a single candidate under positive and
negative field predicates on the session and credential paths. Adapters
compare web and PAT list/search responses on a corrected linked pair
and OAuth MCP structured content with the session response. The model
excludes client formatting, full query syntax and actual repair chunking. Rebuild and Totals cover aggregation.

### Calendar

TX-40 checks every whole hour from one hour before opening to one hour
after closing for February in Bogota (2000, 2023, 2024 and 2100), March
and November 2024 in New York and October 2023 in Asuncion. The last case
starts at 01:00 because local midnight did not exist. Each endpoint must
be resolved from its own calendar date. Gregorian leap rules and opening and closing
offsets yield half-open intervals checked against independent UTC hours.
The kernel tests check the same boundaries through resolveDashboardPeriod.
Offsets are inputs. The model does not derive IANA transitions or cover
all zones, skipped dates or sub-hour offsets.

### Pagination

TX-34 checks a fixed selection throughout one traversal. Enumerate every
subset of four rows, including ties on both timestamps, with page sizes
one and two. Compare each accumulated prefix to a separately specified
descending order. The terminal page must exhaust the selection exactly.
A continuation carries occurrence time, creation time, ID and the User’s
fact revision. The store checks the revision in the transaction that reads
the page. A mismatch removes the position and returns the first page with
`restarted: true`. Consumers replace their accumulated rows even when the
new page is empty. The requested filters and limit still apply. This is
a live traversal, with no promise of a frozen snapshot.

CursorRestart checks two rows, one row per page and up to two intervening
changes. An edit can move either row across the cursor or preserve order.
Every accepted prefix belongs to one revision and the final sequence must
match the current ordering. The model assumes every relevant write advances
the revision. It excludes changing filters and eventual completion under
continuous writes.

### CorrectionLog

TX-22 and TX-27 cover two consecutive corrections with a required field
and an optional notes decision. The optional value can be omitted,
cleared, changed or explicitly repeated. Compare retained evidence with
the sequence of requests, including the identity and the previous after
image. An explicitly repeated value still carries a decision. The model
tracks the optional value and field set. The adapter compares complete
before and after records and checks the real store clock at millisecond
boundaries. Groups separately checks independence across all six groups.

### Generated totals

Alongside incremental traces, scripts/check-projections.ts inserts the
same facts in a generated permutation and compares triggered aggregates
with an independent BigInt fold. For each occupied day, currency and
direction it sums the category buckets and compares the result with the
filtered source rows. The permutation applies to retained facts, since
reordering edits or deletes can legitimately change the final state.

### Patch

TX-27 checks all 63 nonempty field masks, each combination of two values
for the supplied groups and two complementary initial rows. The declared
fields must equal the request even when an assignment repeats a value.
CorrectionLog separately checks consecutive edits and clears. The native
adapter submits all 63 masks and compares stored field names and adjacent
after and before images.

### Delivery

TX-46 distinguishes a failed store transaction from a lost response and
an admitted refusal. A failure publishes nothing. A retained refusal
records quota, audit and receipt without financial facts. Losing a reply
after commit permits a retry with the same live key and no second charge.
The adapter injects a receipt failure during an admitted refusal. This
model covers store publication and response loss, excluding expiry,
external processor delivery and distributed atomic commit.

The linked budget adapter scenario in `../../budgets/budgets.adapter.test.ts` exercises TX-32, TX-33 and TX-52 against a UserStore. The fixture starts a partial refresh of the real leaf table. An owner correction invalidates that snapshot and moves the effective outflow to another month and currency. Reads while dirty and after full rematerialization must match fresh sums from the effective source. The fixture controls publication and the restart of the refresh. There is no automatic repair scheduler in this test. The integer amounts and Bogotá months bound the independent sums.

## Financial views across recovery

ViewRecovery composes publication and retained replay for FIN-05 and FIN-08–10. One already linked outflow moves from one March COP unit to two February USD units. The two counters are independent. A partial build stages March first. Correction invalidates that build. Only a fresh build can publish February alongside the corrected March value. Budget and totals read current facts during recovery. Dashboard returns unavailable (9, outside the amount domain). Session 1 represents a restart while dirty and session 2 a retry with the original retained receipt. The witness reaches complete publication and replay after interruption. The controls duplicate a capture, publish an invalidated snapshot or expose an incomplete dashboard.

The model assumes serialized owner commands, a retained authorized receipt and a single correction. It abstracts effective selection, category and calendar decisions. Rebuild and the existing Transactions models cover selection separately. No scheduler progress or atomicity across separate HTTP reads is assumed.

The seeded histories in `../../dashboard/stored-view.adapter.test.ts` exercise FIN-01–10 against one owner and a foreign control. Expected minor units follow from the original commands and expected multiplicity, independently of the effective SQL view. A statement attestation is seeded on the second capture. The fixture controls staging and publication. It does not run the import pipeline. The adapter checks the two sides of Bogotá midnight, separate inflows and outflows, category eligibility, link, correction, restart, retained retry, unlink and deletion. Each comparison holds the business revision fixed. Occurrence allocation has a separate contract in `../../recurring-plans/workspace.test.ts`.
