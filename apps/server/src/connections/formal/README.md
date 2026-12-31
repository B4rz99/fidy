# Synchronization read authority

[ADR 0071](../../../../../docs/adr/0071-synchronization-read-authority.md) separates the lifetime
of a page job from the authority granted to each attempt.

Run `bun run formal:check` at the repository root with Node 24 and Bash. The static CI group runs
the same command. To compare the searches with Java TLC, set `TLC_JAR` to a local tla2tools.jar
(tested with TLC from TLA+ tools 1.7.4). The runner uses temporary copies for the negative controls.
It enables coverage because the default typed execution path in tla-ts 0.0.22 crashes on this model.

## What the checks establish

- The model explores one admitted job, two single-use claim tokens and four clock readings.
  A lease lasts one tick. The original deadline is tick three. A reply can arrive after takeover.
  Temporary unavailability can recover, while loss of domain validity is permanent for this job.
  The two reply outcomes represent success and error. Completion is one atomic transition.
- Authority (SYNC-03/04) checks the effect of a reply against the previous owner, time and validity.
  Cancellation (SYNC-17/18) requires invalidation or the original deadline. The runner checks the
  graph size to catch accidental loss of reachable states. Update it only after reviewing a changed
  graph in both engines. Removing the token guard and permitting cancellation during an outage must
  each produce a counterexample for the corresponding invariant.
- The fast-check runner uses the production claim, completion and release SQL templates and the
  job table in isolated in-memory SQLite databases. It binds the known template expressions,
  uses a relative Effect test clock and compares each step with an independent lease model.
  It assumes an eligible job, stubs the Account and Erasure tables and omits foreign keys.
  Keep the extraction in sync with SQL changes. Replay failures using the reported seed and path.
- Run `bun run --cwd apps/server test:cloudflare src/connections` to exercise the full adapter.
  One test blocks a provider read while another Account tries to start. Another forces expiration
  in storage while the first read is blocked, so it can exercise takeover before the 45-second
  fetch timeout. Distinct checkpoints identify the winning attempt.

## Scope of each model

**Synchronization** checks terminal progress under weak fairness of clock advancement and
invalidation. An open job eventually completes or is cancelled. Removing maintenance fairness
must produce a nonterminating trace. Successful data retrieval requires additional availability
and delivery assumptions. The clock represents the transaction's sampled time.

**Page** uses two successive pages with one shared movement reference. It permits abort,
replay of a captured request, replacement of the grant, Erasure and changes to processing Consent.
Withdrawing processing Consent blocks new recurring admission. A previously admitted page can
finish while the grant and Connection remain valid. Erasure fences further writes. It does not
model physical deletion. Commit and rollback are atomic abstractions verified separately by
injecting SQLite failures at Audit and cursor persistence.

**Dispatch** is a candidate shared admission policy for two continuously backlogged Users with
one Account each. The illustrative budget is two reads per refill and one remote request in flight.
These numbers are model bounds. The deployed adapter in `connections-runtime.ts` exposes
`synchronization: Option.none()`. No production institution limit, maximum request lifetime,
cancellation acknowledgement or centralized coordinator is established here.

Every start including retry consumes a credit. A local timeout releases the worker while the
remote request occupies capacity until EndRead. Coordinator outages block starts. The progress
check assumes eventual remote termination, refill when exhausted, recurring coordinator availability
and strong fairness of dispatch when enabled repeatedly. Rotation gives each User recurring starts
even with unlimited historical work. Removing rotation or remote exclusion, admitting during outage
or making retries free must produce counterexamples. A provider requiring strict external exclusion
must supply evidence of termination before another read. An expired lease alone cannot provide it.

## Traceability

IDs follow [the audit](https://github.com/B4rz99/fidy-ai/issues/2724) and ADR 0071.
Adapter evidence comes from `../native-connections.adapter.test.ts` using Miniflare.

| SYNC  | Guarantee                                 | Evidence and limits                                                                                        |
| ----- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 01    | Account and reference uniqueness          | Page, duplicate rows in the fixture, repeated reads, SQLite primary key                                    |
| 02    | Current authority                         | Page grant replacement, ended Connection, revoked grant and foreign User tests                             |
| 03–04 | Live owner only                           | Synchronization, SQL boundary checks, forced takeover with different checkpoints                           |
| 05    | Cursor identity                           | Page replay, changed cursor and repeated continuation tests. Longer cycles are outside this check          |
| 06    | Fixed deadline                            | Synchronization deadline and expired job with delayed response                                             |
| 07    | Atomic page commit                        | Page and rollback at Audit and cursor update                                                               |
| 08    | Erasure fence                             | Page and delayed reply during Erasure                                                                      |
| 09    | Idempotent delivery                       | Repeated Workflow packet, repeated reference and lost reply                                                |
| 10–11 | Recovery and terminal progress            | Forced takeover, owner maintenance and conditional temporal check                                          |
| 12    | One live claim per Connection             | Blocked first provider read and second Account retry. Outstanding requests can overlap after lease expiry  |
| 13    | Consent withdrawal                        | Page plus withdrawal, completion of admitted work and renewal test                                         |
| 14    | One pending or running job per Account    | Partial unique index connection_sync_pending and isolated SQL harness                                      |
| 15–16 | Aggregate limits and fair progress        | Dispatch model only. Production evidence tracked in [#2727](https://github.com/B4rz99/fidy-ai/issues/2727) |
| 17–18 | Domain invalidation and transient release | Synchronization, revoked grant and retry after storage failure                                             |

The three state spaces are checked independently. Their composition, arbitrary system sizes and
the deployed provider's behavior are outside the proofs.

### Two owners and one institution

The dispatch trace in `scripts/check-claims.ts` reopens two SQLite owner stores and a separate institution database. It executes the production job predicates. After lease takeover a delayed completion cannot commit, and the first remote read still holds the shared slot. Once that read ends, the waiting owner takes the second credit. A stale release cannot free that owner's read. The replacement must wait for refill.

The institution database is a test implementation of Dispatch with a one-read ceiling and two credits. Its alternating turns assume both accounts keep requesting work. It supplies no production scheduler or external termination signal. Those remain tracked in #2727.
