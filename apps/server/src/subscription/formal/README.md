# Renewal

BL-01–06 cover one renewal chain. Each claim consumes an armed attempt. A confirmed failure enables the next slot at day 1 or 2. Approval from any submitted attempt latches paid even after stop or expiry. Stop abstracts cancellation and erasure for new claims. Dispatch represents queue selection, not provider submission. The existing paid period is outside the model.

Compare local-renewal.ts, local-billing-work.ts and native-billing.ts with enrollment.adapter.test.ts and settlement.adapter.test.ts. Price snapshots, precise time boundaries, callback verification and end-of-period access need implementation tests. The model makes no progress assumption for an unknown result.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.

## Settlement

BL-01–05 track all three attempts separately, including delivery after a timeout, confirmed failures, publication of new terms, and late approval of an older attempt while a sibling is armed. A verified approval must never regress. The model permits approval of multiple attempts already sent before conclusive evidence arrived. It does not establish that the provider cannot double-charge. Terms represent an immutable bundle of price, currency and calendar. Matching, definitive failure and the original day boundary are inputs.
