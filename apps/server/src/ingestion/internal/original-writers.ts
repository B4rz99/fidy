import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import type { LocalIngestionEnvironment } from "~/ingestion/ingestion-contract";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { newId } from "~/secret-material/secret-material";
import { PrivateObjectUnavailable } from "~/private-objects/private-objects-contract";
import { userPrivateObjectPrefix } from "~/private-objects/private-objects";
import { UserId } from "~/identity/model.pure";

import { closeMarker, createMarker } from "./object-marker";

const Bucket = Schema.Literals(["email", "statement"]);

const Writer = Schema.Struct({
  nonce: Schema.String,
  bucket: Bucket,
  object_key: Schema.String,
  upload_id: Schema.NullOr(Schema.String),
  replacement: Schema.Int,
});

const pageSize = 8;

const recoveryDelayMs = 60_000;

export const trackOriginalPut = Effect.fn(function* (
  scope: { bucket: R2Bucket; kind: typeof Bucket.Type; user: string },
  { key, bytes, options }: { key: string; bytes: Uint8Array; options: R2PutOptions }
) {
  const { bucket, kind, user } = scope;
  const sql = yield* SqliteClient;
  const nonce = newId();

  const now = yield* Clock.currentTimeMillis;

  const replacement = options.onlyIf !== undefined && "etagMatches" in options.onlyIf;

  if (!replacement) yield* recoverStalledMarker(scope, key, now);

  const saved = yield* withStoreCapacity("growth")(
    sql`INSERT INTO original_writers(nonce,bucket,object_key,upload_id,replacement,started_ms) SELECT ${nonce},${kind},${key},'',${Number(replacement)},${now} FROM users WHERE id=${user} AND NOT EXISTS(SELECT 1 FROM erasure_requests)
      AND (${Number(replacement)}=1 OR NOT EXISTS(SELECT 1 FROM original_writers WHERE bucket=${kind} AND object_key=${key}))
      AND ((${kind}='email' AND EXISTS(SELECT 1 FROM forwarded_email_receipts WHERE user_id=${user} AND object_key=${key} AND state='storing' AND capacity_claimed=1 AND expires_at_ms>${now}))
      OR (${kind}='statement' AND EXISTS(SELECT 1 FROM statement_documents WHERE user_id=${user} AND object_key=${key} AND disposition=0 AND expires_at_ms>${now}))) RETURNING nonce`
  );

  if (saved.length !== 1) return yield* new PrivateObjectUnavailable({ cause: Option.none() });

  const customMetadata = { ...options.customMetadata, writer: nonce };

  const output = replacement
    ? yield* Effect.tryPromise(() =>
        bucket.put(key, Uint8Array.from(bytes), { ...options, customMetadata })
      )
    : yield* createMarker({ bucket, key, nonce, customMetadata, kind });

  yield* sql`DELETE FROM original_writers WHERE nonce=${nonce}`;

  return output;
});

export const settleObservedOriginal = Effect.fn(function* (
  bucket: typeof Bucket.Type,
  key: string,
  observed: Option.Option<R2Object>
) {
  const nonce = Option.flatMap(observed, (object) =>
    Option.fromUndefinedOr(object.customMetadata?.writer)
  );

  if (Option.isNone(nonce)) return;
  const sql = yield* SqliteClient;
  yield* sql`DELETE FROM original_writers WHERE nonce=${nonce.value} AND bucket=${bucket} AND object_key=${key}`;
});

const reconcileWriter = Effect.fnUntraced(function* (bucket: R2Bucket, writer: typeof Writer.Type) {
  const sql = yield* SqliteClient;
  const { nonce, object_key: key, upload_id: uploadId } = writer;

  yield* sql`UPDATE original_writers SET checked_ms=coalesce((SELECT max(checked_ms) FROM original_writers),0)+1 WHERE nonce=${nonce}`;

  if (uploadId === null) {
    const head = yield* Effect.tryPromise(() => bucket.head(key));

    if (head?.customMetadata?.writer !== nonce) return;
  } else if (writer.replacement === 0) {
    if (!(yield* closeMarker(bucket, key, { uploadId, nonce }))) return;
  }

  yield* sql`DELETE FROM original_writers WHERE nonce=${nonce} AND upload_id IS ${uploadId}`;
});

const recoverStalledMarker = Effect.fnUntraced(function* (
  { bucket, kind }: Readonly<{ bucket: R2Bucket; kind: typeof Bucket.Type }>,
  key: string,
  now: number
) {
  const sql = yield* SqliteClient;

  const [stalled] =
    yield* sql`SELECT * FROM original_writers WHERE bucket=${kind} AND object_key=${key} AND replacement=0 AND upload_id IS NOT NULL AND started_ms<=${now - recoveryDelayMs} LIMIT 1`;

  if (stalled === undefined) return;

  yield* reconcileWriter(bucket, yield* Schema.decodeUnknownEffect(Writer)(stalled));
});

export const settleBeforeDisposal = Effect.fn(function* (
  kind: typeof Bucket.Type,
  bucket: R2Bucket,
  row: { user_id: string; object_key: string }
) {
  const user = yield* Schema.decodeEffect(UserId)(row.user_id);

  if (!row.object_key.startsWith(userPrivateObjectPrefix(user))) {
    return yield* new PrivateObjectUnavailable({ cause: Option.none() });
  }

  const sql = yield* SqliteClient;

  const pending = sql`SELECT 1 FROM original_writers WHERE bucket=${kind} AND object_key=${row.object_key} LIMIT 1`;

  if ((yield* pending).length === 0) return true;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Writer))(
    yield* sql`SELECT * FROM original_writers WHERE bucket=${kind} AND object_key=${row.object_key} ORDER BY checked_ms,nonce LIMIT ${pageSize}`
  );

  yield* Effect.forEach(rows, (writer) => reconcileWriter(bucket, writer), { discard: true });

  return (yield* pending).length === 0;
});

export const reconcileOriginals = Effect.fn(function* (
  user: UserId,
  env: LocalIngestionEnvironment
) {
  const sql = yield* SqliteClient;

  const writers = yield* Schema.decodeUnknownEffect(Schema.Array(Writer))(
    yield* sql`SELECT * FROM original_writers ORDER BY checked_ms,nonce LIMIT ${pageSize}`
  );

  yield* Effect.forEach(
    writers,
    Effect.fnUntraced(function* (writer) {
      if (!writer.object_key.startsWith(userPrivateObjectPrefix(user))) {
        return yield* new PrivateObjectUnavailable({ cause: Option.none() });
      }

      const bucket = writer.bucket === "email" ? env.EMAIL_BUCKET : env.STATEMENT_STAGING_BUCKET;
      yield* reconcileWriter(bucket, writer).pipe(Effect.result);
    }),
    { discard: true }
  );
});
