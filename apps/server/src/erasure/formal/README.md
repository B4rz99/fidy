# Erasure verification

Run `bun run formal:check`. Set `TLC_JAR` to a local tla2tools.jar to run
the same models and controls with TLC as well as tla-ts.

## Lifecycle

Erasure.tla models a single request, one other user and a pending upload.
Phase 0 is live. Phases 1–3 represent draining, sealed purge and external
cleanup. Phases 4–7 represent completion, identity release, retirement and
marker expiry. The case count and authority are trace history. Lost
acknowledgements can leave an already empty store in phase 2. A repeated
purge can then confirm the same deletion. Stuttering represents retries
without durable progress. No time bound on settlement is assumed.

| ID       | Check                    | Implementation boundary                                                                                                                    |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ER-01–02 | Bound                    | Native admission exercises actual proof freshness, subject and receipt replay.                                                             |
| ER-03    | Fenced                   | One representative upload. Native admission tests exercise other owners.                                                                   |
| ER-04    | Sealed                   | Drain requires settlement and all five custody rows. Native purge and no-charge sealing exercise ambiguous writes and failed registration. |
| ER-05–06 | Isolated, LostAckWitness | The model abstracts all private data as one bit. Native purge checks file prefixes, anonymous samples and phase retries.                   |
| ER-13    | Phase order              | Completion precedes release by construction. Native custody exercises lost release and retirement acknowledgements.                        |
| ER-14    | Protected, ExpiryWitness | The model counts three distinct owner acknowledgements by assumption. Native custody checks the protection deadline and expired receipt.   |

## External evidence

Custody.tla starts at external cleanup. One ordinary provider stands for
each non-platform custodian. The platform has its own recovery deadline.
The two models are checked separately. Completing external cleanup in the
lifecycle assumes the custody preconditions have been met.

| ID       | Check              | Implementation boundary                                                                                                                                                               |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ER-07–08 | Atomic             | A foreign event or partial write must not become current. Native custody tests also check evidence IDs, original recording time and retry after a skipped status or scheduling write. |
| ER-09–10 | Closed, Applicable | Acceptance and unresolved cases stay pending. Observed use disallows a claim of non-applicability.                                                                                    |
| ER-11    | Window             | Elapsed time is relative to the last cleanup. Adapter checks one millisecond before and exactly at the boundary.                                                                      |
| ER-12    | Closed, Witness    | Actual settlement joins all five current evidence rows. A reachable successful closure rules out a permanently blocked model.                                                         |

The models check safety and specific reachable examples. They do not
establish physical deletion by a third party or eventual progress while
an upload remains ambiguous.

ER-15 is outside the current recovery contract. ADR 0041 and the scope
decision in #2203 exclude live data restoration, including historical
imports. A future restore design must reapply erasure before serving
restored data. Code rollback and retention deadlines do not prove that.

## ER-16 and ER-17 · RefundDrain

One sandbox refund or card void races erasure. Submit represents the durable
claim authorizing a POST. The fence excludes unclaimed work from scheduling
and claiming without rewriting its status. A claimed pending correction
keeps its reservation and blocks sealing. During Draining an exact late
response can settle it once. Only a claimed card void permits further
read-only lookups. Two model lookups represent the runtime budget of eight.
The witness reaches sealing after a lookup during drain. The model abstracts
provider matching into tokens. Property and adapter tests exercise the
concrete terms, owner, attempt and concurrent delivery.

This is a safety guarantee. An unknown Refund V2 outcome without an
independently verified lookup (ADR 0034, #2311), or exhausted void lookups,
can block deletion indefinitely. No timeout implies settlement or authorizes
a second POST.

## ER-18 and ER-19 · ErasureHandoff

One published sample may be safe to retain or require removal. Inspection
advances only after a required removal is durably scheduled. Purge waits
for removal. A three-entry Resend page models gaps before the largest key.
Every work ID and request timestamp must be present under the same reference
before commit. An incomplete page rolls back so a retry sees no partial
cursor. The model abstracts rollback as stuttering and assumes successful
object deletion removes the object. It does not verify R2 or Resend.

The formal check script weakens guards in temporary copies and requires
the corresponding violations. Separate witness checks establish that
the desired completion paths are reachable.

## ER-20 through ER-23

RetentionFence checks one upload and a replayable work item. The pending bit
represents any unconfirmed writer for that key. Finish requires a reply or an
observed exact writer nonce. Disposal includes confirmed object removal.
The adapters check both original buckets, including an absent object while
a create is still in flight. A permanently ambiguous writer can block disposal.

Offer is the durable authorization to enqueue. Transport can deliver later.
Consume represents a separately authorized effect. Phase 0 is live, 1 is
draining, 2 is sealed and 3 represents a retired owner. Reusing a contact
does not reuse that owner ID. The witness leaves stale work queued after
retirement. Statement and reminder tests cover producer checks. The model
does not explore each worker or prove transport cancellation.

ER-23 shares the Capacity model in the quotas slice. Directory tests replay
commands in each pool. The media purge test suppresses a release write and
requires the local obligation to survive until a confirmed retry.

## ER-16 and ER-17 · VoidRecovery

VoidRecovery starts after a submission claim. It samples seven and eight
automatic checks, two manual request IDs and a live or draining owner.
Only an authorized, durably recorded request for a pending card void at
eight checks may read after cooldown. Tick abstracts the minute. Reads
can overlap and replies can arrive out of order. No action submits money.
An inexact reply or failed write cannot release the erasure fence.
The witness reaches sealing after two manual reads. Controls remove each
guard in temporary copies. The adapter tests cover the real counter,
request replay, owner checks, POST count and SQLite settlement triggers.
The model proves bounded safety. It cannot guarantee provider evidence
or that an operator requests another lookup.
