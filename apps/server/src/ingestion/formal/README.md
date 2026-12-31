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

## Source recovery (#2835)

SourceRecovery starts with two independent manual purchases (4 and 5). Deliveries 1 and 2 represent email and photo for the first owner. Delivery 3 represents the same email for a second owner. Source IDs already include owner and channel. The adapter tests exercise that mapping. The model assumes serialized commits and abstracts redelivery as stuttering after the first charge.

- SRC-01–03 check one charge per delivered source and retention of manual and linked sources. Native email tests replay both channels around two identical manual captures and after linking and eviction. A fast-check sequence (seed 2835) varies retry order. The adapter checks effective IDs against creation time and ID ordering, separately from retained source rows.
- SRC-04 permits one failed upgrade while a photo release is outstanding. Restart represents opening a corrected release. The migration probe uses a synthetic pending receipt with the real migration runtime. A failing step deletes it before hitting invalid SQL. The corrected release must see the original receipt and deadline. The pre-budget-currency User store also carries a real media capacity receipt across eviction and upgrade. Native photo tests separately evict the owner after directory release and before local cleanup succeeds.
- SRC-05 keeps the release pending while its outcome is unknown. Acknowledgement is optional. After acknowledgement, progress assumes weak fairness for reopening and release. This implies neither remote acknowledgement nor a deadline.

Both checkers exercise duplicate charging, lost pending state, premature release and missing release fairness. The witness reaches a linked history with both owners after recovery and acknowledged cleanup. Provider scheduling, refund resolution and exact external delivery remain outside this model.
