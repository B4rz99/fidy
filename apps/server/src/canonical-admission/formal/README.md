# ConfirmedBatch

CO-01–08 describe a replayable OAuth batch with two children, two users, one retry key and two competing bodies. Start stages private work. Rollback discards it. Commit publishes the mutations, receipt and consumed confirmation together. A lost reply leaves durable state unchanged. Replay represents an identical result when allowed by current authorization. An incompatible request cannot receive it.

This specification assumes serialized admission, current authority at start and a retained receipt. Verify transaction boundaries in local-batch.ts and local-batch-plans.ts separately. It does not require replay after receipt expiry, allow bypassing reauthorization or model irreversible provider effects. PAT operations use different admission rules.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.

## Confirmed OAuth retries

For batches requiring native confirmation, the stored input digest also binds the OAuth connection and the accepted confirmation reference. After current authority and child access checks, an exact retry can read the unexpired receipt even when the original operation removed the reviewed object. It cannot execute children using a spent confirmation. A missing or mismatched receipt goes through normal confirmation and conflict checks. Receipts created before this binding was introduced cannot satisfy the new exact lookup.

The OAuth batch adapter uses the in-process UserStore with persistent SQLite state and evicts the live instance between commit and retry. A trigger expires the confirmation during the first child to exercise rollback. The client discards the successful response for retry purposes and the test compares the recovered result to it. This covers a lost response after commit, not a transport interruption during commit.
