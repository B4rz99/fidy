# Processing Consent decisions

Run `bun run formal:check` from the root. Set `TLC_JAR` to a local tla2tools.jar
to compare tla-ts with TLC. Both engines check Consent.cfg and the same
deliberately broken copies in the temporary directory.

The initial state has no processing grant. Admission and decisions are blocked
until signup records the first grant at revision zero. The browser adapter
compares the same read before signup evidence, after a grant, during withdrawal
and after renewal. Consent status remains available throughout. The missing
grant control permits admission before signup and must violate Admission.
Up to five subsequent decisions use their append position as a unique receipt.
The server uses the stored grant or renewal ID for withdrawal and the latest
open withdrawal ID for renewal. Ordering uses SQLite insertion order, so equal
clock readings do not collapse separate decisions.

A step represents one serialized commit. Clients may present any earlier
reference, including after another client completes a withdrawal and renewal.
Rejected requests, exact replays and failed commits leave the modeled facts
unchanged. They may differ in HTTP response and admission accounting.

| Scope                      | Check                                                                                             | Boundary                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CN-01                      | Admission records only active revisions                                                           | Abstract new work after signup. Individual consumers and queued work require separate checks.                                                                           |
| CN-02, CN-04, CN-05        | Evidence excludes foreign users, expired sessions, stale renewal proof and mismatched disclosures | One invalid condition at a time. The adapter checks actual credentials and disclosure references.                                                                       |
| CN-03, CN-06, CN-07, CN-11 | Decisions alternate and reference the immediately preceding revision                              | Replaying a decision cannot append it twice. Receipt equality is tested in the adapter.                                                                                 |
| CN-08, CN-09, CN-10        | Append decision evidence and a matching audit together                                            | Atomic commit is assumed. Browser adapter tests exercise SQLite abort, ignore, update and delete paths. The model abstracts subject, timestamp and disclosure contents. |
| CN-12                      | Active status agrees with the decision count independently of the stored flag                     | Erasure, PAT evidence and category consent are outside this model.                                                                                                      |

## Queued work and scheduled occurrences

ConsentWork starts after signup. It covers one withdrawal and one renewal,
one job slot, a scheduled occurrence at tick 1 and an exclusive deadline at
tick 3. At each tick the store may receive a request, an alarm or a retry.
The model serializes commits in either order. A request that only passed
preflight has no slot. An exact retry can finish after withdrawal. Independent
recipient, category and credential checks are assumed to pass.

| Scope | Check                                                               | Native evidence                                                                  |
| ----- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| CN-13 | No new slot during withdrawal or erasure                            | Connection maintenance, incoming email and unadmitted statement material         |
| CN-14 | Finish requires an exact queued item and the original live deadline | Foreign owner, duplicate queue delivery and admitted page after withdrawal       |
| CN-15 | Skip a scheduled occurrence before a later renewal                  | Manual reminders, weekly summaries and daily recurring-series digests            |
| CN-16 | Cancellation is terminal and renewal cannot extend the deadline     | Replay after expired or cancelled connection page and subsequent renewal         |
| CN-17 | Freeze processing decisions when erasure begins                     | Withdrawal and renewal during Draining leave evidence and audit counts unchanged |

A renewal starts a new interval at its recorded millisecond. A schedule can
produce a new item at or after that instant, even if the alarm runs later.
An older occurrence that was never admitted is skipped. Already frozen
items retain their original restrictions. The last negative control forbids
all completions during withdrawal to check that a legitimate continuation
is actually reachable. Erasure models the admission fence only. It does not
model the subsequent purge or guarantee that an external provider finishes.

## Initial signup (Signup.tla)

The model follows one offer through reservation and publication. Time 2
is the exclusive deadline. Delivery occurs at time 0. The input class
“exact” abstracts the channel checks below. A document can become stale
between reservation and publication. A committed retry stutters. A new
exchange ends the trace for the old one.

| ID    | Invariant                                                                                            | Evidence                                                         |
| ----- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| CN-18 | An invitation alone grants nothing                                                                   | Atomic, WhatsApp adapter                                         |
| CN-19 | WhatsApp needs the button replying to the delivered invitation from the same endpoint after delivery | Authorized, caller decisions and signed adapter tests            |
| CN-20 | Acceptance precedes expiry and an older message cannot replace a retained expired offer              | Authorized, Fresh and caller boundary tests                      |
| CN-21 | The entire recorded disclosure must still match at first publication                                 | Valid and same-revision document substitution tests              |
| CN-22 | Web signup requires a verified identity and the matching private proof                               | Authorized abstracts proof validation, Directory bootstrap tests |
| CN-23 | Accept and decline cannot both win                                                                   | Exclusive and concurrent WhatsApp replies                        |
| CN-24 | Publication creates the user and processing grant together                                           | Atomic and bootstrap rollback tests                              |
| CN-25 | Replays cannot duplicate the user or grant                                                           | Atomic and concurrent taps                                       |

The 74 reachable states cover interleavings of these abstract actions.
Six negative controls weaken input validation, deadline, exclusion, message
freshness, document validation and replay protection. The model assumes
atomic publication. Adapter tests exercise the storage boundary. Neither
the model nor the server can attest to the pixels shown by a client.
The freshness check relies on an exchange still being present in Directory.

## Initial signup refusal (SignupRefusal.tla)

The model follows two distinct delivery IDs for one caller. The first
offer can be accepted or refused. After refusal a second offer can be
issued. The firstClosed flag is model history only. Duplicate refusals
without an offer and acknowledgement failures stutter.

| ID    | Invariant                                                        | Check                                                          |
| ----- | ---------------------------------------------------------------- | -------------------------------------------------------------- |
| CN-26 | Refusal creates no User                                          | NoUser                                                         |
| CN-27 | Refusal grants no processing authority                           | NoGrant                                                        |
| CN-28 | No durable refusal receipt                                       | NoReceipt and Directory send counts                            |
| CN-29 | Delete the offer and its delivery records even at the send limit | Clean and adapter tests                                        |
| CN-30 | The old button cannot accept a subsequent offer                  | NoReuse and signed replay                                      |
| CN-31 | A fresh signup can succeed                                       | RestartWitness deliberately fails on a completed second signup |
| CN-32 | Publication requires the matching acceptance                     | Authorized in both signup models and provider handoff tests    |

Five states cover this lifecycle. Four mutations exercise receipt retention,
incomplete cleanup, stale replies and missing grants. The fifth check is
the restart witness. The Effect property varies deadline, delivery and
document freshness. Model IDs represent matching delivery evidence.
The adapter verifies SQLite deletion and replay. It cannot attest to
provider retention or backups.

A refusal exits ingress before member processing or queue admission. The
acknowledgement bypasses the send ledger. General send limits still keep a
caller scope and expiry for up to a day without the message, outcome or
offer. Previously written acknowledgement rows expire under normal cleanup.
Without a refusal ledger a repeated unbound “no” arriving during a fresh
offer can decline that offer. It can never authorize it.

Refusing a WhatsApp connection follows the same cleanup and is checked by its adapter tests. An existing
User's «No acepto» is a withdrawal decision. Consent.tla covers its order. The adapter tests cover its
message evidence, replay, stale delivery and open questions. It has no audit row, so CN-08 to CN-10
apply only to browser decisions.
