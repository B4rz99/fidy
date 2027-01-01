# Select each effective fact independently in a linked pair

- **Status:** Accepted
- **Date:** 2026-12-26
- **Related:** [Transactions audit](https://github.com/B4rz99/fidy/issues/2734), [regression](https://github.com/B4rz99/fidy/issues/2735), [verification](https://github.com/B4rz99/fidy/issues/2736)

Two purchases recorded as COP 45,000 are linked. The User corrects the hidden member to
COP 90,000, then edits the visible member's notes. Ranking the last edit to either record
restored COP 45,000 without a financial decision.

## Decision

- **TX-47** A Correction can transfer authority only for the fields in its changed-fields list.
- **TX-48** Select Money, direction, occurrence time, Category, counterparty and notes independently.
  Keep amount with Currency and Category with its taxonomy revision.
- **TX-49** Explicit Corrections win. Otherwise prefer statement evidence for financial facts
  and original User decisions for descriptive facts. Among such candidates use newer creation
  time then larger ID. Fall back to the visible member.
- **TX-50** More recent correction time wins within a field. Equal timestamps favor the
  lexicographically larger member ID. Use the winning member's current value, including a cleared value.
- **TX-51** Require equal Money and direction at link time. Subsequent divergence preserves the link.
  The earlier creation time then smaller ID determines visibility. Each write compares the addressed
  member's revision. Unlinking restores two rows with each member's own edits.
- **TX-52** Incremental and rebuilt projections must agree and count the pair once. Migration 54
  replaces the view and refreshes linked leaves in ready stores through the existing aggregate
  triggers. Other affected stores require repair. Cost grows with linked pairs and correction history.

## Evidence and limits

Run `bun run formal:check`. Set `TLC_JAR` to a local TLC jar for a second execution of the models.
The three specifications in `apps/server/src/transactions/formal` are separate finite abstractions.

- Reconciliation covers both address orders, three eligible records and one foreign record.
  The links are unordered sets. Refused commands and failed commits leave state unchanged.
- Correction covers two members and revisions zero through two. Failed writes stutter.
- EffectiveTransaction represents financial facts by two amounts, two correction timestamps
  and up to two edits per member, including unrelated edits. The leaf represents the sum. A negative control transfers Money
  authority to the notes author and reproduces the failure mechanism.

The SQLite property check exercises the migration on a reduced schema and compares the view
after each edit to an independent per-field oracle. Miniflare exercises real API reads,
stale revisions and materialization. The models do not prove equivalence with TypeScript,
SQL, unbounded histories or every possible storage failure.
