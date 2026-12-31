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

QT-11 and QT-12 use StatementReview. A Free statement starts with two
pending rows and no automatic captures. Decisions on either surface share
one atomic transition. QT-11 (Reserved) holds the allowance while any row
is pending or recorded, releasing it on the last skip only if nothing was
recorded. QT-12 (Exclusive) prevents a restore from taking the allowance
from a second statement. The competing reservation stays active within
this model. A witness reaches completion after restoration and capture.
Adapter tests cover live and expired documents, actual revisions and
mixed app and tool decisions. The model excludes tier changes, expiry,
authorization, and release of the competing statement.

The seeded quota trace in `scripts/check-admission.ts` exercises the production statement hold, release, restoration lookup, email ledger insertion and monthly count SQL. An independent counter tracks first acceptance across Free and Pro and the Bogotá month boundary. The trace supplies the tier and period as inputs. A statement reservation belongs to the owner independently of calendar rollover. Email units remain in the month of first acceptance. Releasing twice models a lost acknowledgement. The photo adapter separately loses the local acknowledgement after Directory release and retries while consent is withdrawn.
