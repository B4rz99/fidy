import { CanonicalAdmissionUnavailable } from "~/canonical-admission/canonical-admission-contract";
import type { LocalIngestionRequest } from "~/ingestion/ingestion-contract";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";
import { activeProUserCondition } from "~/access-tier/operations";
import { protectConsentStatement } from "~/consent/operations";
import { ConsentSubject } from "~/consent/declarations";
import { UserId } from "~/identity/model.pure";
import { hourMs } from "~/kernel/time.pure";
import {
  knownUnsupportedStatementBytes,
  receiptPhotoType,
  statementSourceFormat,
} from "~/ingestion/operations";
import {
  SubmittedFileFormat,
  maximumOutstandingStatementSubmissions,
  maximumStatementSubmissionsPerHour,
  statementParserRevision,
  statementStagingLifetimeMilliseconds,
} from "~/ingestion/model.pure";
import { OutboundHttp } from "~/outbound-http/operations";
import { settleObservedOriginal, trackOriginalPut } from "./original-writers";
import { resumePrivateUpload, userPrivateObjectPrefix } from "~/private-objects/private-objects";
import { preserveStoreAlarm, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import type { StoreAlarm } from "~/runtime/sqlite/sqlite-contract";
import { newId } from "~/secret-material/secret-material";

import {
  type LocalIngestionEnvironment,
  NativeStatementDocument,
} from "~/ingestion/ingestion-contract";
import { retrieveWhatsAppMedia } from "./statement-document";

const isResponse = Schema.is(Schema.instanceOf(Response));

const statementIds = Schema.Array(Schema.String).pipe(Schema.fromJsonString);

const timestampResolutionMs = 1000;

export const newStatementKey = (user: UserId): string =>
  userPrivateObjectPrefix(user) + "staging/statement/v1/" + newId();

const serverErrorStatus = 500,
  forbidden = 403,
  conflict = 409,
  unprocessable = 422;

export const stageRetryMs = 60000;

const rowSchema = Schema.Struct({
  id: Schema.String,
  media_id: Schema.NullOr(Schema.String),
  endpoint: Schema.String,
  occurred_at_ms: Schema.Int,
  expires_at_ms: Schema.Int,
  object_key: Schema.String,
  unsupported: Schema.Int,
  disposition: Schema.Int,
});

type Document = typeof NativeStatementDocument.Type;

export type CapacityRefusal = "free-statement-used" | "too-many-files";

type Origin = (
  arrival: Readonly<{
    doc: Document;
    refusal: Option.Option<CapacityRefusal>;
    storage: DurableObjectStorage;
  }>
) => Effect.Effect<
  Option.Option<Response>,
  CanonicalAdmissionUnavailable,
  SqliteClient | StoreAlarm
>;

const live = Effect.fn(function* (doc: Document, current: number) {
  const sql = yield* SqliteClient;

  const query = protectConsentStatement({
    subject: ConsentSubject.User({ userId: UserId.make(doc.userId) }),
    requirement: "active",
    statement: {
      sql: "SELECT 1 FROM users WHERE id=? AND whatsapp_portfolio_id=? AND whatsapp_bsuid=? AND whatsapp_verified_at_ms<=? AND NOT EXISTS (SELECT 1 FROM erasure_requests WHERE user_id=?) AND NOT EXISTS(SELECT 1 FROM statement_document_origins WHERE user_id=users.id AND message=? AND (expires_at_ms<=? OR occurred_at_ms!=?))",
      params: [
        doc.userId,
        doc.portfolio,
        doc.bsuid,
        doc.occurredAt + timestampResolutionMs - 1,
        doc.userId,
        doc.message,
        current,
        doc.occurredAt,
      ],
    },
  });

  return (
    (yield* sql.unsafe(query.sql, query.params)).length === 1 &&
    current < doc.occurredAt + statementStagingLifetimeMilliseconds
  );
});

const resumeDocument = Effect.fn(function* (
  row: typeof rowSchema.Type,
  doc: Document,
  current: number
) {
  const sql = yield* SqliteClient;

  if (row.disposition !== 0) return new Response(null, { status: forbidden });

  if (
    row.media_id !== doc.mediaId ||
    row.endpoint !== doc.endpoint ||
    row.occurred_at_ms !== doc.occurredAt ||
    row.expires_at_ms <= current
  ) {
    return new Response(null, { status: 409 });
  }

  if (row.unsupported === 1) return new Response(null, { status: unprocessable });

  const [submission] =
    yield* sql`SELECT id FROM statement_submissions WHERE id=${row.id} AND user_id=${doc.userId}`;

  return submission === undefined ? row : new Response(null, { status: 202 });
});

export const capacityRefusal = Effect.fn(function* (
  userId: UserId,
  current: number,
  kind: "statement" | "photo" = "statement"
) {
  const sql = yield* SqliteClient;
  const pro = activeProUserCondition({ userId, nowEpochMs: current });

  const [admission] = yield* sql.unsafe(
    `SELECT ${pro.sql} AS pro,EXISTS(SELECT 1 FROM statement_backfill WHERE user_id=?) AS reserved,
    (SELECT COUNT(*) FROM statement_documents WHERE user_id=? AND kind=? AND received_at_ms>?) AS recent,
    (SELECT count(*) FROM statement_documents d LEFT JOIN statement_submissions s ON s.id=d.id WHERE d.user_id=? AND d.kind=? AND d.expires_at_ms>? AND d.unsupported=0 AND d.disposition=0 AND (s.id IS NULL OR s.status IN ('queued','processing'))) AS pending`,
    [...pro.params, userId, userId, kind, current - hourMs, userId, kind, current]
  );

  const budget = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      pro: Schema.Int,
      reserved: Schema.Int,
      recent: Schema.Int,
      pending: Schema.Int,
    })
  )(admission);

  if (kind === "statement" && budget.pro === 0 && budget.reserved === 1) {
    return Option.some<CapacityRefusal>("free-statement-used");
  }

  return budget.recent >= maximumStatementSubmissionsPerHour ||
    budget.pending >= maximumOutstandingStatementSubmissions
    ? Option.some<CapacityRefusal>("too-many-files")
    : Option.none<CapacityRefusal>();
});

export const holdFreeStatement = Effect.fn(function* ({
  id,
  user,
  current,
}: Readonly<{ id: string; user: UserId; current: number }>) {
  const sql = yield* SqliteClient;
  const pro = activeProUserCondition({ userId: user, nowEpochMs: current });

  yield* sql.unsafe(
    `INSERT INTO statement_backfill(user_id,submission_id) SELECT ?,? WHERE NOT(${pro.sql})`,
    [user, id, ...pro.params]
  );
});

type RestoredStatements = Readonly<{
  statements: ReadonlySet<string>;
  user: UserId;
  current: number;
}>;

const ReleasedStatement = Schema.Struct({ id: Schema.String, taken: Schema.Int });

const releasedFreeStatements = Effect.fn(function* ({
  statements,
  user,
  current,
}: RestoredStatements) {
  const sql = yield* SqliteClient;
  const pro = activeProUserCondition({ userId: user, nowEpochMs: current });
  const ids = yield* Schema.encodeEffect(statementIds)([...statements]);

  const released = yield* sql.unsafe(
    `SELECT s.id,EXISTS(SELECT 1 FROM statement_backfill WHERE user_id=s.user_id) AS taken FROM statement_submissions s
    WHERE s.user_id=? AND s.used_free_statement=1 AND s.id IN(SELECT value FROM json_each(?)) AND NOT(${pro.sql})
    AND NOT EXISTS(SELECT 1 FROM statement_backfill WHERE submission_id=s.id)`,
    [user, ids, ...pro.params]
  );

  return yield* Schema.decodeUnknownEffect(Schema.Array(ReleasedStatement))(released);
});

const isTaken = (released: ReadonlyArray<typeof ReleasedStatement.Type>): boolean =>
  released.length > 1 || released.some(({ taken }) => taken === 1);

export const mayReclaimFreeStatement = Effect.fn(function* (restored: RestoredStatements) {
  return !isTaken(yield* releasedFreeStatements(restored));
});

export const reclaimFreeStatement = Effect.fn(function* (restored: RestoredStatements) {
  const released = yield* releasedFreeStatements(restored);

  if (isTaken(released)) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "free_statement" });
  }

  yield* Effect.forEach(released, ({ id }) => holdFreeStatement({ ...restored, id }), {
    discard: true,
  });
});

export const releaseFreeStatement = Effect.fn(function* (current: number) {
  const sql = yield* SqliteClient;

  yield* sql`DELETE FROM statement_backfill WHERE consumed_at_ms IS NULL AND NOT EXISTS(SELECT 1 FROM statement_documents WHERE id=submission_id AND expires_at_ms>${current}) AND NOT EXISTS(SELECT 1 FROM ingestion_review_items r WHERE r.statement_submission_id=submission_id AND coalesce(r.workspace_state,'pending')='pending' AND r.evidence_expires_at_ms>${current})`;
});

const holdDocument = Effect.fn(function* (
  doc: Document,
  { current, attemptedAt }: Readonly<{ current: number; attemptedAt: number }>,
  storage: DurableObjectStorage
) {
  const sql = yield* SqliteClient;

  const id = newId(),
    expires = doc.occurredAt + statementStagingLifetimeMilliseconds,
    key = newStatementKey(UserId.make(doc.userId));

  yield* sql`INSERT INTO statement_documents VALUES(${id},${doc.userId},${doc.portfolio},${doc.bsuid},${doc.message},${doc.endpoint},${doc.mediaId},${doc.occurredAt},${doc.receivedAt},${expires},${key},${attemptedAt},0,0,'statement',0)`;

  yield* holdFreeStatement({ id, user: UserId.make(doc.userId), current });
  yield* preserveStoreAlarm(storage, Math.min(expires, attemptedAt + stageRetryMs));

  return {
    id,
    object_key: key,
    unsupported: 0,
    disposition: 0,
    expires_at_ms: expires,
    media_id: doc.mediaId,
    endpoint: doc.endpoint,
    occurred_at_ms: doc.occurredAt,
  };
});

export const holdWaitingDocument = Effect.fn(function* (
  doc: Document,
  current: number,
  storage: DurableObjectStorage
) {
  yield* holdDocument(doc, { current, attemptedAt: current - stageRetryMs }, storage);
});

const reserve = Effect.fn(function* (
  doc: Document,
  current: number,
  { storage, origin }: { storage: DurableObjectStorage; origin: Option.Option<Origin> }
) {
  const sql = yield* SqliteClient;

  if (!(yield* live(doc, current))) return new Response(null, { status: 403 });

  const [prior] =
    yield* sql`SELECT * FROM statement_documents WHERE user_id=${doc.userId} AND portfolio=${doc.portfolio} AND message=${doc.message}`;

  if (prior !== undefined) {
    return yield* resumeDocument(yield* Schema.decodeUnknownEffect(rowSchema)(prior), doc, current);
  }

  if (Option.isNone(origin)) return new Response(null, { status: conflict });
  const refusal = yield* capacityRefusal(UserId.make(doc.userId), current);
  const answered = yield* origin.value({ doc, refusal, storage });

  return Option.isSome(answered)
    ? answered.value
    : yield* holdDocument(doc, { current, attemptedAt: current }, storage);
});

const storedMaterial = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  format: SubmittedFileFormat,
  purpose: Schema.Literal("statement"),
});

type TrackedPut = ReturnType<typeof trackOriginalPut>;

type Original = Readonly<{ user: UserId; key: string; expiresAt: number }>;

export const observeOriginal = Effect.fn(function* (bucket: R2Bucket, key: string) {
  const head = Option.fromNullOr(yield* Effect.tryPromise(() => bucket.head(key)));

  yield* settleObservedOriginal("statement", key, head);

  const material = Option.gen(function* () {
    const object = yield* head;
    const stored = yield* Schema.decodeUnknownOption(storedMaterial)(object.customMetadata);
    const checksum = yield* Option.fromUndefinedOr(object.checksums.sha256);

    return new Uint8Array(checksum).toHex() === stored.sha256
      ? { sha256: stored.sha256, sourceFormat: stored.format, byteLength: object.size }
      : yield* Option.none();
  });

  return { head, material };
});

export const storeOriginal = Effect.fn(function* <E, R>(
  { user, key, expiresAt }: Original,
  { bytes, sha256 }: Readonly<{ bytes: Uint8Array; sha256: string }>,
  {
    bucket,
    head,
    authorise,
  }: Readonly<{
    bucket: R2Bucket;
    head: Option.Option<R2Object>;
    authorise: Effect.Effect<boolean, E, R>;
  }>
) {
  const sourceFormat = Option.isSome(receiptPhotoType(bytes))
    ? "photo"
    : statementSourceFormat(bytes);

  yield* resumePrivateUpload<E | Effect.Error<TrackedPut>, R | Effect.Services<TrackedPut>>(
    {
      bucket,
      userId: user,
      put: (target, content, options) =>
        trackOriginalPut(
          { bucket, kind: "statement", user },
          { key: target, bytes: content, options }
        ),
      key,
      bytes,
      metadata: {
        purpose: "statement",
        format: sourceFormat,
        sha256,
        expiresAtMs: String(expiresAt),
      },
      digest: Option.some(Uint8Array.fromHex(sha256)),
      predecessor: Option.none(),
      authorise,
    },
    head
  );

  return { sha256, sourceFormat, byteLength: bytes.length };
});

const stageDocument = Effect.fn(function* (
  row: typeof rowSchema.Type,
  doc: Document,
  { env, current }: { env: LocalIngestionEnvironment; current: number }
) {
  const bucket = env.STATEMENT_STAGING_BUCKET;
  const user = UserId.make(doc.userId);

  if (!row.object_key.startsWith(userPrivateObjectPrefix(user) + "staging/statement/v1/")) {
    return new Response(null, { status: 409 });
  }

  const { head, material } = yield* observeOriginal(bucket, row.object_key);

  if (Option.isSome(material)) return material.value;

  const httpClient = yield* HttpClient.HttpClient;

  const media = yield* retrieveWhatsAppMedia({
    outbound: OutboundHttp.kapso({ httpClient, apiKey: Redacted.make(env.KAPSO_API_KEY) }),
    mediaId: doc.mediaId,
    businessPhoneNumberId: doc.endpoint,
    current,
  }).pipe(
    Effect.catchTag("WhatsAppMediaTooLarge", () =>
      Effect.succeed(new Response(null, { status: unprocessable }))
    )
  );

  if (isResponse(media)) return media;

  if (knownUnsupportedStatementBytes(media.bytes)) return new Response(null, { status: 422 });

  return yield* storeOriginal({ user, key: row.object_key, expiresAt: row.expires_at_ms }, media, {
    bucket,
    head,
    authorise: Effect.flatMap(Clock.currentTimeMillis, (now) => live(doc, now)),
  });
});

export const insertSubmission = Effect.fn(function* (
  { id, user, key, expiresAt }: Original & Readonly<{ id: string }>,
  { sha256, sourceFormat, byteLength }: Effect.Success<ReturnType<typeof storeOriginal>>,
  {
    message,
    stagedAt,
    current,
  }: Readonly<{ message: Option.Option<string>; stagedAt: number; current: number }>
) {
  const sql = yield* SqliteClient;

  yield* sql`INSERT INTO statement_staging_objects(id,user_id,object_key,byte_length,sha256,status,created_at_ms,expires_at_ms,published_submission_id,source_format)
      VALUES(${id},${user},${key},${byteLength},${sha256},'published',${stagedAt},${expiresAt},${id},${sourceFormat}) ON CONFLICT(id) DO NOTHING`;
  yield* sql`INSERT INTO statement_submissions(id,user_id,idempotency_key,staging_id,submitted_at_ms,source_format,parser_revision,service_market,locale,time_zone,retention_expires_at_ms,work_published_at_ms,hosted_session_id,hosted_turn_id,hosted_expires_at_ms,used_free_statement)
      SELECT ${id},id,${id},${id},${current},${sourceFormat},${statementParserRevision},service_market,locale,time_zone,${expiresAt},${current},origin.session_id,origin.turn_id,min(origin.expires_at_ms,${expiresAt}),EXISTS(SELECT 1 FROM statement_backfill WHERE submission_id=${id}) FROM users LEFT JOIN statement_document_origins origin ON origin.user_id=users.id AND origin.message=${Option.getOrNull(message)} WHERE users.id=${user} ON CONFLICT(id) DO NOTHING`;
});

const refuseUnsupported = Effect.fn(function* (
  id: string,
  user: string,
  storage: DurableObjectStorage
) {
  const sql = yield* SqliteClient;
  yield* withStoreCapacity("required")(
    Effect.gen(function* () {
      yield* sql`UPDATE statement_documents SET unsupported=1,last_stage_attempt_at_ms=expires_at_ms WHERE id=${id} AND user_id=${user}`;
      yield* sql`DELETE FROM statement_backfill WHERE user_id=${user} AND submission_id=${id} AND consumed_at_ms IS NULL`;
      yield* preserveStoreAlarm(storage, yield* Clock.currentTimeMillis);
    })
  );

  return new Response(null, { status: unprocessable });
});

const discardUnpublished = Effect.fn(function* (
  id: string,
  storage: DurableObjectStorage,
  now: number
) {
  const sql = yield* SqliteClient;

  const discarded =
    yield* sql`UPDATE statement_documents SET disposition=1,last_stage_attempt_at_ms=expires_at_ms WHERE id=${id} AND disposition=0 AND NOT EXISTS(SELECT 1 FROM statement_submissions WHERE id=${id}) RETURNING id`;

  if (discarded.length === 0) return;
  yield* sql`DELETE FROM statement_backfill WHERE submission_id=${id} AND consumed_at_ms IS NULL`;
  yield* preserveStoreAlarm(storage, now);
});

const publishDocument = Effect.fn(function* (
  doc: Document,
  storage: DurableObjectStorage,
  { env, origin }: { env: LocalIngestionEnvironment; origin: Option.Option<Origin> }
) {
  const current = yield* Clock.currentTimeMillis;
  const row = yield* withStoreCapacity("growth")(reserve(doc, current, { storage, origin }));

  if (isResponse(row)) return row;
  const material = yield* stageDocument(row, doc, { env, current });

  if (isResponse(material)) {
    return material.status === unprocessable
      ? yield* refuseUnsupported(row.id, doc.userId, storage)
      : material;
  }

  const sql = yield* SqliteClient;

  return yield* withStoreCapacity("growth")(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const exact =
        yield* sql`SELECT id FROM statement_documents WHERE id=${row.id} AND user_id=${doc.userId} AND disposition=0 AND expires_at_ms>${now}`;

      if (exact.length === 0 || !(yield* live(doc, now))) {
        yield* discardUnpublished(row.id, storage, now);

        return new Response(null, { status: 403 });
      }

      yield* insertSubmission(
        {
          id: row.id,
          user: UserId.make(doc.userId),
          key: row.object_key,
          expiresAt: row.expires_at_ms,
        },
        material,
        { message: Option.some(doc.message), stagedAt: doc.occurredAt, current: now }
      );
      yield* preserveStoreAlarm(storage, now);

      return new Response(null, { status: 202 });
    })
  );
});

export const admitLocalDocument = Effect.fn(
  function* ({ request, env, owns, storage }: LocalIngestionRequest, origin: Origin) {
    const doc = yield* Schema.decodeUnknownEffect(NativeStatementDocument)(
      yield* Effect.tryPromise(() => request.json())
    );

    if (!owns(doc.userId)) return new Response(null, { status: 404 });

    return yield* publishDocument(doc, storage, { env, origin: Option.some(origin) });
  },
  Effect.mapError((cause) => new CanonicalAdmissionUnavailable({ cause }))
);

export const retainDocumentOrigin = Effect.fn(function* (input: {
  user: UserId;
  message: string;
  sessionId: string;
  turnId: string;
  occurredAt: number;
  expiresAt: number;
}) {
  const sql = yield* SqliteClient;
  const current = yield* Clock.currentTimeMillis;

  if (
    input.expiresAt <= current ||
    input.occurredAt + statementStagingLifetimeMilliseconds <= current
  ) {
    return false;
  }

  const [stored] =
    yield* sql`INSERT INTO statement_document_origins(user_id,message,session_id,turn_id,occurred_at_ms,expires_at_ms,forget_at_ms)
  SELECT ${input.user},${input.message},${input.sessionId},${input.turnId},${input.occurredAt},${input.expiresAt},${input.occurredAt + statementStagingLifetimeMilliseconds}
  WHERE NOT EXISTS(SELECT 1 FROM statement_documents WHERE user_id=${input.user} AND message=${input.message})
  AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=${input.user})
  ON CONFLICT(user_id,message) DO NOTHING RETURNING message`;

  if (stored !== undefined) return true;

  const existing =
    yield* sql`SELECT 1 FROM statement_document_origins WHERE user_id=${input.user} AND message=${input.message} AND session_id=${input.sessionId} AND turn_id=${input.turnId} AND occurred_at_ms=${input.occurredAt} AND expires_at_ms=${input.expiresAt}`;

  return existing.length === 1;
});

export const recoverDocumentStages = Effect.fn(function* (
  current: number,
  storage: DurableObjectStorage,
  env: LocalIngestionEnvironment
) {
  const sql = yield* SqliteClient;

  const rows = yield* withStoreCapacity("required")(
    sql`UPDATE statement_documents SET last_stage_attempt_at_ms=${current} WHERE id IN(SELECT d.id FROM statement_documents d WHERE NOT EXISTS(SELECT 1 FROM erasure_requests) AND d.message IS NOT NULL AND d.last_stage_attempt_at_ms<=${current - stageRetryMs} AND d.expires_at_ms>${current} AND NOT EXISTS(SELECT 1 FROM statement_submissions s WHERE s.id=d.id) ORDER BY d.last_stage_attempt_at_ms LIMIT 8) RETURNING id,user_id AS userId,portfolio,bsuid,message,endpoint,media_id AS mediaId,occurred_at_ms AS occurredAt,received_at_ms AS receivedAt`
  );

  let failed = 0;

  yield* Effect.forEach(
    rows,
    Effect.fnUntraced(function* (raw) {
      const doc = yield* Schema.decodeUnknownEffect(NativeStatementDocument)(raw);

      const publication = yield* Effect.option(
        publishDocument(doc, storage, { env, origin: Option.none() })
      );

      if (Option.isNone(publication) || publication.value.status >= serverErrorStatus) failed++;

      if (Option.isSome(publication) && publication.value.status === forbidden) {
        const id = yield* Schema.decodeUnknownEffect(Schema.String)(raw.id);
        yield* withStoreCapacity("required")(discardUnpublished(id, storage, current));
      } else if (
        Option.isSome(publication) &&
        [conflict, unprocessable].includes(publication.value.status)
      ) {
        yield* withStoreCapacity("required")(
          sql`UPDATE statement_documents SET last_stage_attempt_at_ms=expires_at_ms WHERE user_id=${doc.userId} AND portfolio=${doc.portfolio} AND message=${doc.message}`
        );
      }
    }),
    { discard: true }
  );

  return { attempted: rows.length, failed };
});
