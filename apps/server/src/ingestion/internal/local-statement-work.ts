import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, DateTime, Effect, Option, Predicate, Schema } from "effect";
import { UserContext, UserId } from "~/identity/model.pure";
import {
  InterpretedStatementRow,
  type NeedsReviewStatementRow,
  ReviewDraft,
  type StatementFailureReason,
  StatementLineInterpretation,
  StatementRowEvidence,
  type StatementSheet,
  statementParserRevision,
} from "~/ingestion/model.pure";
import { StatementParseFailed } from "~/ingestion/declarations";
import { parseStatementFile, recognizeStatementLayout } from "~/ingestion/operations";
import { readStatement, statementSample } from "~/ingestion/statement-reading.pure";
import { LocalHostedInference } from "~/ai/ai-runtime";
import type { OpenAiEnvironment } from "~/ai/ai-contract";
import { protectConsentStatement } from "~/consent/operations";
import { ConsentSubject } from "~/consent/declarations";
import { commitLocalPlan } from "~/canonical-admission/canonical-admission";
import { CanonicalAdmissionUnavailable } from "~/canonical-admission/canonical-admission-contract";
import { prepareSourcedCapture } from "~/transactions/transactions";
import { preserveStoreAlarm, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { userPrivateObjectPrefix } from "~/private-objects/private-objects";
import { newId } from "~/secret-material/secret-material";
import {
  type LocalIngestionEnvironment,
  StatementCoordinatorActivity,
  StatementWork,
} from "~/ingestion/ingestion-contract";
import { type PhotoEnvironment, advancePhoto, findReadablePhoto } from "./local-photo";
import { admitIngestionModel, isLastingModelFailure } from "./model-admission";
import {
  materializedHeaderBytes,
  materializedStatementBytes,
  statementReviewAdmission,
} from "./statement-review-budget";
import {
  maximumMaterializedHeaderBytes,
  maximumMaterializedStatementBytes,
  maximumStatementSourceParses,
  statementChunkSize,
} from "./statement-processing-limits";
import { maximumRetainedReviewEvidence, reviewEvidenceLifetimeMs } from "./review-retention";

const isResponse = Schema.is(Schema.instanceOf(Response));

const createdStatus = 201;

const processedStatus = 200;

const notFoundStatus = 404;

const maximumPartBytes = 1_900_000;

type StatementEnvironment = OpenAiEnvironment &
  Pick<LocalIngestionEnvironment, "DIRECTORY" | "STATEMENT_STAGING_BUCKET">;

const Stored = Schema.Struct({
  ...UserContext.fields,
  user: UserId,
  id: Schema.String,
  format: Schema.Literals(["csv", "xlsx"]),
  revision: Schema.String,
  expires: Schema.Int,
  key: Schema.String,
  sha: Schema.String,
  size: Schema.Int,
  total: Schema.NullOr(Schema.Int),
  processed: Schema.Int,
  attempts: Schema.Int,
});

const find = Effect.fn(function* (work: typeof StatementWork.Type, current: number) {
  const sql = yield* SqliteClient;

  const guard = protectConsentStatement({
    subject: ConsentSubject.User({ userId: UserId.make(work.userId) }),
    requirement: "granted",
    statement: {
      sql: `SELECT s.id,s.user_id AS user,s.service_market AS serviceMarket,s.locale,s.time_zone AS timeZone,s.source_format AS format,
    s.parser_revision AS revision,s.retention_expires_at_ms AS expires,m.object_key AS key,m.sha256 AS sha,m.byte_length AS size,s.materialized_rows AS total,s.processed_rows AS processed,s.source_parse_attempts AS attempts FROM statement_submissions s JOIN statement_staging_objects m ON m.id=s.staging_id AND m.user_id=s.user_id AND m.published_submission_id=s.id WHERE s.id=? AND s.user_id=? AND s.status IN ('queued','processing') AND s.retention_expires_at_ms>? AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=s.user_id)`,
      params: [work.submissionId, work.userId, current],
    },
  });

  const [raw] = yield* sql.unsafe(guard.sql, guard.params);

  return raw === undefined
    ? Option.none()
    : Option.some(yield* Schema.decodeUnknownEffect(Stored)(raw));
});

const finishedStatus = 200;

const finished = (): Response => new Response(null, { status: finishedStatus });

const fail = Effect.fn(function* (
  row: typeof Stored.Type,
  now: number,
  reason: typeof StatementFailureReason.Type
) {
  const sql = yield* SqliteClient;
  yield* sql`UPDATE statement_submissions SET status='failed',failure_reason=${reason},started_at_ms=coalesce(started_at_ms,${now}),completed_at_ms=${now},work_published_at_ms=NULL,work_last_attempt_at_ms=NULL WHERE id=${row.id} AND user_id=${row.user} AND status IN ('queued','processing')`;
  yield* sql`DELETE FROM statement_parts WHERE submission_id=${row.id}`;
  yield* sql`DELETE FROM statement_backfill WHERE user_id=${row.user} AND submission_id=${row.id} AND consumed_at_ms IS NULL`;

  return finished();
});

const rowCodec = InterpretedStatementRow.pipe(Schema.toCodecJson, Schema.fromJsonString);

const headerCodec = Schema.String.pipe(Schema.Array, Schema.fromJsonString);

const readStatementObject = Effect.fn(function* (row: typeof Stored.Type, bucket: R2Bucket) {
  if (
    !row.key.startsWith(userPrivateObjectPrefix(UserId.make(row.user)) + "staging/statement/v1/")
  ) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "statement_object" });
  }

  const object = yield* Effect.tryPromise(() => bucket.get(row.key));

  if (
    object === null ||
    object.size !== row.size ||
    object.customMetadata?.sha256 !== row.sha ||
    object.checksums.sha256 === undefined ||
    Uint8Array.from(new Uint8Array(object.checksums.sha256)).toHex() !== row.sha
  ) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "statement_object" });
  }

  return new Uint8Array(yield* Effect.tryPromise(() => object.arrayBuffer()));
});

const sameObject = (row: typeof Stored.Type, other: typeof Stored.Type): boolean =>
  row.key === other.key && row.sha === other.sha && row.expires === other.expires;

type ReadingInput = Readonly<{
  work: typeof StatementWork.Type;
  row: typeof Stored.Type;
  env: StatementEnvironment;
  lastAttempt: boolean;
}>;

const recognizeSheet = Effect.fnUntraced(function* (
  sheet: StatementSheet,
  { work, env, lastAttempt }: ReadingInput
) {
  const sample = statementSample(sheet);

  if (Option.isNone(sample)) return { sheet, layout: Option.none() };

  const layout = yield* recognizeStatementLayout({
    rows: sample.value,
    inference: LocalHostedInference.make({
      environment: env,
      admit: admitIngestionModel({
        directory: env.DIRECTORY,
        findLive: (current) => find(work, current),
      }),
    }),
  }).pipe(
    Effect.asSome,
    Effect.catchIf(
      (failure) => lastAttempt || isLastingModelFailure(failure),
      (failure) => Effect.as(Effect.logDebug(failure), Option.none())
    )
  );

  return { sheet, layout };
});

const readSubmission = Effect.fn(function* (input: ReadingInput) {
  const bytes = yield* readStatementObject(input.row, input.env.STATEMENT_STAGING_BUCKET);
  const parsed = yield* parseStatementFile(bytes);
  const [first, ...others] = parsed.sheets;

  if (
    materializedStatementBytes([first, ...others].flatMap(({ rows }) => rows)) >
    maximumMaterializedStatementBytes
  ) {
    return yield* new StatementParseFailed({ safeReason: "resource-limit" });
  }

  const reading = readStatement({
    sheets: [
      yield* recognizeSheet(first, input),
      ...(yield* Effect.forEach(others, (sheet) => recognizeSheet(sheet, input))),
    ],
    timeZone: input.row.timeZone,
    readAt: yield* DateTime.now,
  });

  if (materializedHeaderBytes(reading.headers) > maximumMaterializedHeaderBytes) {
    return yield* new StatementParseFailed({ safeReason: "resource-limit" });
  }

  return reading;
});

const Attempt = Schema.Struct({ attempts: Schema.Int });

const confirmWrite = Effect.fnUntraced(function* (rows: ReadonlyArray<unknown>) {
  if (rows.length !== 1) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "statement_cursor" });
  }
});

const reserveParse = Effect.fnUntraced(function* (
  work: typeof StatementWork.Type,
  row: typeof Stored.Type,
  now: number
) {
  const sql = yield* SqliteClient;

  const reserved = yield* withStoreCapacity("required")(
    sql`UPDATE statement_submissions SET source_parse_attempts=source_parse_attempts+1,status='processing',started_at_ms=coalesce(started_at_ms,${now}) WHERE id=${row.id} AND user_id=${row.user} AND NOT EXISTS(SELECT 1 FROM erasure_requests) AND retention_expires_at_ms>${now} AND materialized_rows IS NULL AND source_parse_attempts<${maximumStatementSourceParses} AND status IN ('queued','processing') RETURNING source_parse_attempts AS attempts`
  );

  const [reservation] = reserved;

  if (reservation === undefined) {
    return yield* withStoreCapacity("required")(
      Effect.gen(function* () {
        const live = yield* find(work, yield* Clock.currentTimeMillis);

        if (Option.isNone(live)) return "finished" as const;

        if (live.value.total !== null) return "ready" as const;

        if (live.value.attempts < maximumStatementSourceParses) {
          return yield* new CanonicalAdmissionUnavailable({ cause: "statement_cursor" });
        }

        yield* fail(live.value, now, "resource-limit");

        return "finished" as const;
      })
    );
  }

  return yield* Schema.decodeUnknownEffect(Attempt)(reservation);
});

const materialize = Effect.fn(function* (
  work: typeof StatementWork.Type,
  row: typeof Stored.Type,
  env: StatementEnvironment
) {
  const sql = yield* SqliteClient;
  const now = yield* Clock.currentTimeMillis;

  const claim = yield* reserveParse(work, row, now);

  if (claim === "finished") return finished();

  if (claim === "ready") return undefined;

  const reading = yield* readSubmission({
    work,
    row,
    env,
    lastAttempt: claim.attempts === maximumStatementSourceParses,
  }).pipe(Effect.catchTag("StatementParseFailed", (failure) => Effect.succeed(failure)));

  return yield* withStoreCapacity("growth")(
    Effect.gen(function* () {
      const current = yield* Clock.currentTimeMillis;

      const live = Option.filter(yield* find(work, current), (candidate) =>
        sameObject(row, candidate)
      );

      if (Option.isNone(live)) return finished();

      if (live.value.total !== null) return undefined;

      if (Predicate.isTagged(reading, "StatementParseFailed")) {
        return yield* fail(row, current, reading.safeReason);
      }

      const { headers, rows } = reading;

      const values = yield* Effect.forEach(rows, (value) => Schema.encodeEffect(rowCodec)(value));

      if (values.some((value) => new TextEncoder().encode(value).byteLength > maximumPartBytes)) {
        return yield* fail(row, current, "resource-limit");
      }

      yield* Effect.forEach(
        values.entries(),
        Effect.fnUntraced(function* ([index, value]) {
          const saved =
            yield* sql`INSERT INTO statement_parts VALUES(${row.id},${index},${value}) RETURNING 1`;

          yield* confirmWrite(saved);
        }),
        { discard: true }
      );

      const published =
        yield* sql`UPDATE statement_submissions SET materialized_rows=${values.length},headers_json=${yield* Schema.encodeEffect(headerCodec)(headers)} WHERE id=${row.id} RETURNING 1`;

      yield* confirmWrite(published);

      return undefined;
    })
  );
});

const retainedEvidence = Effect.fnUntraced(function* (current: number) {
  const sql = yield* SqliteClient;

  const [quota] =
    yield* sql`SELECT count(*) AS n FROM ingestion_review_items WHERE evidence_state='retained' AND evidence_expires_at_ms>${current}`;

  return Number(quota?.n);
});

const retainRejected = Effect.fn(function* (
  row: typeof Stored.Type,
  current: number,
  { value, retain }: Readonly<{ value: NeedsReviewStatementRow; retain: boolean }>
) {
  const sql = yield* SqliteClient;

  const review =
    yield* sql`INSERT INTO ingestion_review_items(id,user_id,source_kind,statement_submission_id,record_number,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,source_format,parser_revision,extractor_revision,original_evidence,issues_json,evidence_state,suggestions_json)
        VALUES(${newId()},${row.user},'statement',${row.id},${value.recordNumber},${value.reason},${current},${current + reviewEvidenceLifetimeMs},${row.serviceMarket},${row.locale},${row.timeZone},${row.format},${row.revision},${statementParserRevision},${retain ? yield* Schema.encodeEffect(StatementRowEvidence.pipe(Schema.toCodecJson, Schema.fromJsonString))(value.evidence) : null},${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value.issues)},${retain ? "retained" : "expired"},${Option.isSome(value.suggestions) ? yield* Schema.encodeEffect(ReviewDraft.pipe(Schema.toCodecJson, Schema.fromJsonString))(value.suggestions.value) : null}) RETURNING 1`;

  yield* confirmWrite(review);
});

const captureRow = Effect.fn(function* (
  row: typeof Stored.Type,
  current: number,
  value: Extract<InterpretedStatementRow, { outcome: "accepted" }>
) {
  const plan = yield* prepareSourcedCapture(
    { ...value.extraction, notes: Option.none(), categoryId: Option.none() },
    { userId: row.user, current },

    {
      kind: "statement-line",
      context: row,
      revision: row.revision,
      submissionId: row.id,
      recordNumber: value.recordNumber,
      sha256: row.sha,
      format: row.format,
      interpretation: yield* Schema.encodeEffect(StatementLineInterpretation)({
        currencyBasis: value.currencyBasis,
      }),
    }
  );

  if ((yield* commitLocalPlan(plan)).status !== createdStatus) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "statement_capture" });
  }
});

const settleRows = Effect.fn(function* (
  row: typeof Stored.Type,
  current: number,
  results: ReadonlyArray<InterpretedStatementRow>
) {
  let accepted = 0;

  let retained = results.every(({ outcome }) => outcome === "accepted")
    ? 0
    : yield* retainedEvidence(current);

  yield* Effect.forEach(
    results,
    Effect.fnUntraced(function* (value) {
      if (value.outcome === "accepted") {
        yield* captureRow(row, current, value);
        accepted += 1;

        return;
      }

      const retain = retained < maximumRetainedReviewEvidence;
      yield* retainRejected(row, current, { value, retain });

      if (retain) retained += 1;
    }),
    { discard: true }
  );

  return accepted;
});

const readChunk = Effect.fnUntraced(function* (row: typeof Stored.Type) {
  const sql = yield* SqliteClient;

  const raw =
    yield* sql`SELECT part,rows_json FROM statement_parts WHERE submission_id=${row.id} AND part>=${row.processed} ORDER BY part LIMIT ${statementChunkSize}`;

  if (
    row.total === null ||
    raw.length !== Math.min(statementChunkSize, row.total - row.processed) ||
    raw.some((entry, index) => entry.part !== row.processed + index)
  ) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "statement_cursor" });
  }

  return yield* Effect.forEach(raw, (entry) =>
    Schema.decodeUnknownEffect(rowCodec)(entry.rows_json)
  );
});

const finalize = Effect.fn(function* (work: typeof StatementWork.Type) {
  const current = yield* Clock.currentTimeMillis;
  const live = yield* find(work, current);

  if (Option.isNone(live)) return finished();
  const row = live.value;
  const sql = yield* SqliteClient;

  const results = yield* readChunk(row);

  const admit = statementReviewAdmission({
    userId: row.user,
    submissionId: row.id,
    serviceMarket: row.serviceMarket,
    locale: row.locale,
    timeZone: row.timeZone,
    sourceFormat: row.format,
    parserRevision: row.revision,
    extractorRevision: statementParserRevision,
    expiresAt: current + reviewEvidenceLifetimeMs,
    createdAt: current,
  });

  if (results.some((value) => value.outcome === "needs-review" && !admit(value))) {
    return yield* fail(row, current, "resource-limit");
  }

  const accepted = yield* settleRows(row, current, results);

  if (accepted > 0) {
    yield* sql`UPDATE statement_backfill SET consumed_at_ms=coalesce(consumed_at_ms,${current}) WHERE user_id=${row.user} AND submission_id=${row.id}`;
  }

  const complete = row.processed + results.length === row.total;

  const advanced =
    yield* sql`UPDATE statement_submissions SET processed_rows=processed_rows+${results.length},processed_accepted_rows=processed_accepted_rows+${accepted},processed_review_rows=processed_review_rows+${results.length - accepted} WHERE id=${row.id} RETURNING 1`;

  yield* confirmWrite(advanced);

  if (!complete) return new Response(null, { status: 202 });

  const completed =
    yield* sql`UPDATE statement_submissions SET status='completed',completed_at_ms=${current},work_published_at_ms=NULL,work_last_attempt_at_ms=NULL,clarification_state=CASE WHEN processed_review_rows>0 THEN 'awaiting' ELSE 'completed' END,clarification_expires_at_ms=${current + reviewEvidenceLifetimeMs} WHERE id=${row.id} RETURNING 1`;

  yield* confirmWrite(completed);
  yield* sql`DELETE FROM statement_parts WHERE submission_id=${row.id}`;

  return finished();
});

const advanceStatement = Effect.fn(function* (
  work: typeof StatementCoordinatorActivity.Type,
  row: typeof Stored.Type,
  env: StatementEnvironment
) {
  if (Predicate.isTagged(work, "StatementFailed")) {
    const now = yield* Clock.currentTimeMillis;

    return yield* withStoreCapacity("required")(fail(row, now, "mapping-unavailable"));
  }

  if (row.total === null) {
    const stop = yield* materialize(work, row, env);

    if (isResponse(stop)) return stop;
  }

  return yield* withStoreCapacity("growth")(finalize(work));
});

export const localStatementActivity = Effect.fn(function* (
  request: Request,
  {
    env,
    storage,
  }: Readonly<{ env: StatementEnvironment & PhotoEnvironment; storage: DurableObjectStorage }>,
  owns: (user: string) => boolean
) {
  const work = yield* Schema.decodeUnknownEffect(StatementCoordinatorActivity)(
    yield* Effect.tryPromise(() => request.json())
  );

  if (!owns(work.userId)) return new Response(null, { status: 404 });
  const now = yield* Clock.currentTimeMillis;
  const row = yield* find(work, now);

  if (Option.isNone(row)) {
    yield* advancePhoto(work, { env, storage });

    return finished();
  }

  const reply = yield* advanceStatement(work, row.value, env);

  if (reply.status === finishedStatus) yield* preserveStoreAlarm(storage, now);

  return reply;
});

export const localPendingStatement = Effect.fn(function* (
  request: Request,
  owns: (id: string) => boolean
) {
  const work = yield* Schema.decodeUnknownEffect(StatementWork)(
    yield* Effect.tryPromise(() => request.json())
  );

  if (!owns(work.userId)) return new Response(null, { status: 404 });
  const statement = yield* find(work, yield* Clock.currentTimeMillis);
  const pending = Option.isSome(statement) || Option.isSome(yield* findReadablePhoto(work));

  return new Response(null, { status: pending ? processedStatus : notFoundStatus });
});
