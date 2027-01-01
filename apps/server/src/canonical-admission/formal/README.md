# ConfirmedBatch

CO-01–08 describe a replayable OAuth batch with two children, two users, one retry key and two competing bodies. Start stages private work. Rollback discards it. Commit publishes the mutations, receipt and consumed confirmation together. A lost reply leaves durable state unchanged. Replay represents an identical result when allowed by current authorization. An incompatible request cannot receive it.

This specification assumes serialized admission, current authority at start and a retained receipt. Verify transaction boundaries in local-batch.ts and local-batch-plans.ts separately. It does not require replay after receipt expiry, allow bypassing reauthorization or model irreversible provider effects. PAT operations use different admission rules.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.

## Confirmed OAuth retries

For batches requiring native confirmation, the stored input digest also binds the OAuth connection and the accepted confirmation reference. After current authority and child access checks, an exact retry can read the unexpired receipt even when the original operation removed the reviewed object. It cannot execute children using a spent confirmation. A missing or mismatched receipt goes through normal confirmation and conflict checks. Receipts created before this binding was introduced cannot satisfy the new exact lookup.

The OAuth batch adapter uses the in-process UserStore with persistent SQLite state and evicts the live instance between commit and retry. A trigger expires the confirmation during the first child to exercise rollback. The client discards the successful response for retry purposes and the test compares the recovered result to it. This covers a lost response after commit, not a transport interruption during commit.

## Hosted action authorization and atomic batches

HostedBatch checks AG-01 and AG-10 for a sensitive two-child action. A valid command and a successful conditional claim are both necessary before staging. The first child is private until both children and their success audits commit. A storage failure at the final audit rolls back the claim and all staged writes. Refusal and failure are distinct. The model covers one attempt. Its two witnesses reach commit and rollback, and the controls remove each claim requirement and leak a partial write.

Validity abstracts owner, channel, reviewed input and time. The model assumes serialized owner storage and does not establish authentication, transport delivery, concurrent consumption or remote atomicity. The hosted UserStore adapter exercises real confirmation commands and SQLite failures. Seed 2833 varies the elapsed time and number of ignored claims before a successful retry. The final audit fault only fires after both mutations and the first child audit are visible inside the transaction.

## Hosted confirmation replay

HostedReplay checks AG-02–09 for one reviewed action, two competing turns and two ordered bodies. The command belongs to the first body. Replacement invalidates that command. A completed review, current authority, an unexpired command and explicit confirmation are necessary for execution. A retained response may be recovered after response loss only with current authority. Recovery cannot execute the action again. The witness reaches recovery after the second turn wins. Expiry concerns the permission to execute, independently of the lifetime of a committed response.

The model assumes serialized storage, stable identity, atomic consumption with the effect and one retained result. It abstracts time as a boundary and classifies an explicit confirmation at ingress. Web adapter tests cover competing requests, replacement, expiry, revocation before execution and after commit, and response recovery after eviction. The WhatsApp webhook accepts hosted confirmation commands only from interactive replies. Plain text and voice transcripts matching the command are ignored. Documents and photos follow separate attachment handling. The long review test evicts the owner before delivery acknowledgement. These checks do not prove provider delivery or that a person read every part of a review.

## Channel isolation (#2834)

ChannelIsolation starts with one pending web confirmation. Principals 1 and 2 are the original and replacement browser sessions, 3 belongs to another owner, and 4 and 5 represent independent OAuth and WhatsApp access for the first owner. Two owners may write their respective values under the same client key in either order. Zero denotes absence. Lookup compares the routed value with the expected owner snapshot. Rotation invalidates only the original session. Restart marks a post-rotation observation point and assumes durable state survives.

ISO-01–03 check owner routing, revocation at the next protected operation and confirmation binding. Three controls alias the lookup, admit the revoked session and accept any same-owner principal. The witness reaches an OAuth read after both writes, rotation and restart. The model assumes serialized durable writes, authenticated identities and independent grants. It abstracts rejected attempts as no change and makes no eventual-delivery claim.

The adapters check the storage assumptions with eviction, replay and different inputs under one key (fast-check seed 2834), held browser work and a WhatsApp command tried on web before use on WhatsApp. ISO-04 compares complete transaction responses at a fixed revision in separate web/MCP and web/WhatsApp scenarios, including a decimal beyond safe integer precision. Session replacement in the held-turn fixture uses local SQL. The recovery adapter separately exercises the recovery path.
