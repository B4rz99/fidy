import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Predicate } from "effect";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { sampleAuthority } from "./sample-authority";

type Marker = Readonly<{
  kind: "statement" | "email" | "sample";
  key: string;
  bucket: R2Bucket;
  nonce: string;
  customMetadata: Record<string, string>;
}>;

const bindUpload = Effect.fnUntraced(function* ({ kind, key, nonce }: Marker, uploadId: string) {
  if (uploadId.length === 0) return false;

  const sql = yield* SqliteClient;
  const now = yield* Clock.currentTimeMillis;

  if (kind === "sample") {
    const [owner] =
      yield* sql`SELECT user_id FROM ingest_sample_decisions WHERE 'samples/'||sample_id=${key} AND phase='approved'`;

    if (!Predicate.isString(owner?.user_id) || !(yield* sampleAuthority(owner.user_id))) {
      return false;
    }

    const saved =
      yield* sql`UPDATE ingest_sample_reservations SET upload_id=${uploadId} WHERE nonce=${nonce} AND 'samples/'||sample_id=${key} AND upload_id='' RETURNING nonce`;

    return saved.length === 1;
  }

  const saved = yield* sql`UPDATE original_writers SET upload_id=${uploadId}
    WHERE nonce=${nonce} AND bucket=${kind} AND object_key=${key} AND upload_id='' AND replacement=0
    AND NOT EXISTS(SELECT 1 FROM erasure_requests)
    AND ((bucket='email' AND EXISTS(SELECT 1 FROM forwarded_email_receipts WHERE object_key=${key} AND state='storing' AND capacity_claimed=1 AND expires_at_ms>${now}))
      OR (bucket='statement' AND EXISTS(SELECT 1 FROM statement_documents WHERE object_key=${key} AND disposition=0 AND expires_at_ms>${now}))) RETURNING nonce`;

  return saved.length === 1;
});

export const createMarker = Effect.fnUntraced(function* (input: Marker) {
  const { bucket, key, customMetadata, nonce } = input;

  if ((yield* Effect.tryPromise(() => bucket.head(key))) !== null) return null;

  const upload = yield* Effect.tryPromise(() =>
    bucket.createMultipartUpload(key, { customMetadata })
  );

  const bound = yield* bindUpload(input, upload.uploadId).pipe(
    withStoreCapacity("required"),
    Effect.tapError(() => Effect.tryPromise(() => upload.abort()).pipe(Effect.result))
  );

  if (!bound) {
    yield* Effect.tryPromise(() => upload.abort());

    return null;
  }

  const part = yield* Effect.tryPromise(() =>
    upload.uploadPart(1, new TextEncoder().encode(nonce))
  );

  return yield* Effect.tryPromise(() => upload.complete([part]));
});

export const closeMarker = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  key: string,
  { uploadId, nonce }: Readonly<{ uploadId: string; nonce: string }>
) {
  if (uploadId === "") return true;

  yield* Effect.tryPromise(() => bucket.resumeMultipartUpload(key, uploadId).abort());
  const current = yield* Effect.tryPromise(() => bucket.head(key));

  return (
    current === null ||
    current.customMetadata?.writer === nonce ||
    current.customMetadata?.nonce === nonce
  );
});
