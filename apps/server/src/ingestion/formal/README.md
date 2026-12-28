# Ingestion verification

Ingestion models one two-row submission, two owner identities and the
three-attempt source parse budget. Each commit stands for one atomic chunk.
The offset abstracts the current durable cursor, not a queue-supplied
position. Failed transactions stutter. Replay can revisit any offset.

- IG-01, IG-02 and IG-08 use Complete to check the committed prefix and
  terminal state. Native statement tests omit a review insert before retry.
- IG-03 through IG-05 use Authorized to reject foreign, stale or canceled
  commits. The implementation reloads live authority and checks the object
  key, hash and expiry after reading storage.
- IG-06 uses Custody in the erasure slice. Unknown writes can delay cleanup.
- IG-07 uses Bounded for source parses. Dispatch retries are time-based.
  The parse bound does not apply to every queue delivery.

The witness reaches completion on the last allowed parse. Email and media
share the ownership and accounting principles but have different state
machines. Their coverage here is partial and relies on adapter tests and
the Allowance and Capacity models in the quotas slice. Parser semantics,
provider behavior and eventual delivery are outside these state spaces.
