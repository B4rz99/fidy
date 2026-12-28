# Quotas and shared capacity

Run `bun run formal:check` with TLC_JAR set to compare tla-ts and TLC.

Allowance checks QT-01, QT-03, QT-09 and QT-10 for a single Free meter,
three operation identities, two units and arbitrary tier switches within a
month. The accepted set includes zero-unit Pro uses. Failed writes cannot
authorize dispatch. Bogotá boundaries and actual limits are tested separately.
Concurrent decisions assume serialized transactions at the owner.

Capacity checks QT-02 through QT-07 and QT-10 for one shared slot, two
receipt identities and three generations. Offers and exact replays are
stutters. Releasing before claim consumes the offered generation. Expiry
frees the slot without restoring an old generation. A receipt abstracts a
unique owner-bound ID and expiry. Directory receives internal commands,
not user credentials. Native tests exercise both pools, real caps and
stale commands. Cross-owner authorization is only partially modeled.

QT-08 is conditional. Release retries require retained local responsibility
and a working Directory. Expiry permits reuse. Reachability witnesses show
progress is possible, not that outages must end. The model assumes successful
writes persist and ignores wall-clock scheduling and physical store pressure.
