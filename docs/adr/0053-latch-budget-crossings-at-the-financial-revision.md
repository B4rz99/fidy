# Latch Budget crossings at the financial revision

BudgetMonth identifies the local calendar month while the applied IANA zone supplies its
half-open UTC boundaries. Each Budget records its own Currency by month. Evaluate spending in that Currency and preserve same-snapshot unbudgeted outflows.

Each threshold latches once even after a correction reduces spending. A crossing freezes the
cap, observed spending and other financial facts at the triggering revision. It can be delivered
later without recomputing the historical decision. In the D1 adapter, the Transaction commit
writes a versioned evaluation intent, and subsequent corrections drain it before changing the
facts it needs. The native owner records the crossing from its owned revision. Unique threshold
occurrences keep retries from creating another crossing.

Detection freezes the eligibility and exact Consent grant at the revision of the crossing.
Drain earlier financial revisions before a category opt-in can take effect. Pending publication
must not consult a later grant, and acknowledgment commits with the peer occurrence under the
same User. Old crossings without retained facts stay unavailable. A drain coalesces timestamps
by their own applied month and removes only the version it read so a concurrent writer stays
pending. Unavailable after reconciliation does not prove rollback.

The Currency and the cap of each Budget are versioned by month. A Budget Group is the Budgets that
store its name, and changing its Currency writes the new one to every member from that month
until its next Currency change.
Freeze inherited caps at the change boundary. After every write, refuse an amount that does not fit
the Currency of its month, in any month, and a second Budget of one Category and Currency. Preserve
the exact amounts; only the one shown before a Budget starts is rounded up when it does not fit. A rename
changes every Budget of the group and never joins another group. The workspace reads plans, spending and unbudgeted
Cash Flow in one authorized snapshot. It validates the common period once and retains each
status's financial checks.
