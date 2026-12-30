# ConfirmedBatch

CO-01–08 describe a replayable OAuth batch with two children, two users, one retry key and two competing bodies. Start stages private work. Rollback discards it. Commit publishes the mutations, receipt and consumed confirmation together. A lost reply leaves durable state unchanged. Replay represents an identical result when allowed by current authorization. An incompatible request cannot receive it.

This specification assumes serialized admission, current authority at start and a retained receipt. Verify transaction boundaries in local-batch.ts and local-batch-plans.ts separately. It does not require replay after receipt expiry, allow bypassing reauthorization or model irreversible provider effects. PAT operations use different admission rules.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.
