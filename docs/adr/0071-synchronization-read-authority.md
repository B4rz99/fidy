# Limit Synchronization reads and separate attempt ownership from job validity

- **Status:** Accepted
- **Date:** 2026-12-26
- **Related:** [Connection requirements](https://github.com/B4rz99/fidy-ai/issues/303) and [Synchronization audit](https://github.com/B4rz99/fidy-ai/issues/2724)

One Connection can expose several Accounts sharing an institution authorization. A job requests one
Synchronization page for one Account. Each claim creates a new attempt with temporary authority.
A worker can lose that authority while the institution is still processing its request.

## Admission and progress

- **SYNC-12** defaults to one admitted read at a time per Connection. Coalesce refresh triggers into one pending
  refresh per Connection as required by [#309](https://github.com/B4rz99/fidy-ai/issues/309). Multiple Accounts may wait.
  Raise the limit only when the SupportedInstitution contract explicitly permits concurrent reads.
- **SYNC-14** allows at most one pending or running job per Account.
- **SYNC-15** requires dispatch across Connections and Users to respect the SupportedInstitution's
  aggregate request budget and concurrency limits, including retries.
- **SYNC-16** requires fair scheduling across eligible Accounts. Given continuing service, recurring
  capacity and fair delivery, a long history must eventually yield to other waiting Accounts.

Lease expiry alone cannot establish that an earlier external request stopped. Track outstanding
requests separately from claims. Where the contract requires strict external serialization, defer
a replacement read until completion, confirmed cancellation or a provider-guaranteed bound.
Record any dependence on that evidence when assessing progress.

## Attempt authority and job validity

- **SYNC-03, SYNC-04** require the current token and an unexpired lease to complete or release an
  attempt. Recovery may reclaim an expired lease with a fresh token. Late replies and errors from
  an earlier attempt leave a valid successor untouched.
- **SYNC-17** permits invalidation without the attempt token only when the same transaction
  establishes a domain reason such as revocation, grant replacement or the original deadline.
  Erasure blocks financial commits and retains control of cleanup.
- **SYNC-18** defers eligible work with bounded backoff after transient failures, including temporary
  provider unavailability. **SYNC-06** preserves the original job deadline across all attempts.

Completion must still recheck eligibility and atomically persist financial effects and progress.
Preserve **SYNC-13** for withdrawal and recurring admission. The pilot must exercise both reply
orders, expiry at equality and two Accounts on one Connection. These are acceptance criteria for
the implementation. The audit records current evidence and gaps.
