import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import {
  admitLocalRequest,
  localSessionAuthority,
  noAuthority,
  rateLimited,
} from "~/canonical-admission/canonical-admission";
import { collectBoundedRequestBody } from "~/http/http";
import type { UserId } from "~/identity/model.pure";
import type { StatementSubmissionId } from "~/ingestion/declarations";
import type { LocalIngestionRequest } from "~/ingestion/ingestion-contract";
import {
  maximumStatementBytes,
  statementStagingLifetimeMilliseconds,
} from "~/ingestion/model.pure";
import { knownUnsupportedStatementBytes, receiptPhotoType } from "~/ingestion/operations";
import { CanonicalAdmissionUnavailable } from "~/canonical-admission/canonical-admission-contract";
import { preserveStoreAlarm, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { newId } from "~/secret-material/secret-material";
import {
  availableCapacity,
  holdFreeStatement,
  insertSubmission,
  newStatementKey,
  observeOriginal,
  storeOriginal,
} from "./local-document";
import { appPhotoOrigin, freePhotosSpent, photoStanding, refuseSpentPhotos } from "./local-media";
import { localSubmission } from "./local-review-list";
import { reviewEvidenceLifetimeMs } from "./review-retention";

const isResponse = Schema.is(Schema.instanceOf(Response));

const accepted = 202,
  paymentRequired = 402,
  conflict = 409,
  tooLarge = 413,
  unsupported = 422;

const refusals = {
  [paymentRequired]: {
    code: "paywall_required",
    message: "The Free statement is already used. More statements require Pro access.",
  },
  [conflict]: { code: "validation_failed", message: "This id already names a different file." },
  [tooLarge]: { code: "validation_failed", message: "The file is larger than 5 MiB." },
  [unsupported]: { code: "validation_failed", message: "Submit a CSV, XLSX, JPEG or PNG file." },
} as const;

const refuse = (status: keyof typeof refusals): Response =>
  Response.json(
    { error: refusals[status], next: [] },
    { status, headers: { "cache-control": "no-store" } }
  );

const refusedCapacity = (response: Response): Response =>
  response.status === paymentRequired ? refuse(paymentRequired) : rateLimited();

const Reservation = Schema.Struct({
  key: Schema.String,
  expiresAt: Schema.Int,
  stagedAt: Schema.Int,
});

type Reservation = typeof Reservation.Type;

const FoundReservation = Schema.Struct({
  ...Reservation.fields,
  resumable: Schema.BooleanFromBit,
});

type Caller<E, R> = Readonly<{
  user: UserId;
  session: string;
  authorise: Effect.Effect<boolean, E, R>;
}>;

type Upload = Readonly<{
  id: StatementSubmissionId;
  user: UserId;
  sha256: string;
  kind: "statement" | "photo";
}>;

const submitted = Effect.fn(function* ({ user, id }: Pick<Upload, "id" | "user">) {
  const { body } = yield* localSubmission(user, id);

  return Response.json(body, { status: accepted, headers: { "cache-control": "no-store" } });
});

const findRetainedDigest = Effect.fn(function* ({ id, user }: Pick<Upload, "id" | "user">) {
  const sql = yield* SqliteClient;

  const [row] =
    yield* sql`SELECT sha256 FROM statement_staging_objects WHERE id=${id} AND user_id=${user} UNION ALL SELECT input_digest AS sha256 FROM media_submissions WHERE id=${id} AND user_id=${user}`;

  return yield* Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.String))(row?.sha256).pipe(
    Effect.map(Option.fromUndefinedOr)
  );
});

const answerRetained = Effect.fn(function* (upload: Upload) {
  const retained = yield* findRetainedDigest(upload);

  if (Option.isNone(retained)) return Option.none<Response>();

  return Option.some(
    retained.value === upload.sha256 ? yield* submitted(upload) : refuse(conflict)
  );
});

const refuseSpentAllowance = Effect.fn(function* ({ user, kind }: Upload, current: number) {
  const budget = yield* availableCapacity(user, current, kind);

  if ("refused" in budget) return Option.some(refusedCapacity(budget.refused));

  if (kind === "statement") return Option.none<Response>();
  const standing = yield* photoStanding({ user, current, sentAt: current });

  return freePhotosSpent(standing)
    ? Option.some(refuseSpentPhotos(current))
    : Option.none<Response>();
});

const reserve = Effect.fn(function* (upload: Upload, storage: DurableObjectStorage) {
  const sql = yield* SqliteClient;
  const current = yield* Clock.currentTimeMillis;
  const retained = yield* answerRetained(upload);

  if (Option.isSome(retained)) return retained.value;

  const [row] =
    yield* sql`SELECT object_key AS key,expires_at_ms AS expiresAt,received_at_ms AS stagedAt,kind=${upload.kind} AND message IS NULL AND disposition=0 AND expires_at_ms>${current} AS resumable FROM statement_documents WHERE id=${upload.id} AND user_id=${upload.user}`;

  if (row !== undefined) {
    const { resumable, ...found } = yield* Schema.decodeUnknownEffect(FoundReservation)(row);

    return resumable ? found : refuse(conflict);
  }

  const refused = yield* refuseSpentAllowance(upload, current);

  if (Option.isSome(refused)) return refused.value;

  const key = newStatementKey(upload.user);
  const expiresAt = current + statementStagingLifetimeMilliseconds;

  yield* sql`INSERT INTO statement_documents(id,user_id,occurred_at_ms,received_at_ms,expires_at_ms,object_key,last_stage_attempt_at_ms,kind) VALUES(${upload.id},${upload.user},${current},${current},${expiresAt},${key},${current},${upload.kind})`;

  if (upload.kind === "statement") yield* holdFreeStatement({ ...upload, current });
  yield* preserveStoreAlarm(storage, expiresAt);

  return { key, expiresAt, stagedAt: current };
});

const insertPhoto = Effect.fn(function* (
  { id, user, sha256 }: Upload,
  { stagedAt }: Reservation,
  current: number
) {
  const sql = yield* SqliteClient;

  yield* sql`INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,capacity_held,sent_at_ms,work_published_at_ms)
    SELECT ${id},id,${appPhotoOrigin},${appPhotoOrigin},${id},${sha256},${current},${current + reviewEvidenceLifetimeMs},service_market,locale,time_zone,0,${stagedAt},${current} FROM users WHERE id=${user}`;
});

const answering = Effect.fn(function* <A, E, R, AuthorityError, AuthorityRequirements>(
  { user, session, authorise }: Caller<AuthorityError, AuthorityRequirements>,
  work: Effect.Effect<A | Response, E, R>
) {
  return yield* withStoreCapacity("growth")(
    Effect.gen(function* () {
      if (!(yield* authorise)) return noAuthority();

      const result = yield* work;

      if (!isResponse(result)) return result;

      const sql = yield* SqliteClient;
      const outcome = result.status === accepted ? "success" : "validation_failed";

      const audited =
        yield* sql`INSERT INTO audit_entries(record_type,id,user_id,session_id,operation,outcome,occurred_at_ms) VALUES('session_call',${newId()},${user},${session},'ingestion.submitForExtraction',${outcome},${yield* Clock.currentTimeMillis}) RETURNING id`;

      return audited.length === 1
        ? result
        : yield* new CanonicalAdmissionUnavailable({ cause: "file_audit" });
    })
  );
});

const publish = Effect.fn(function* <E, R>(
  upload: Upload,
  bytes: Uint8Array,
  {
    env,
    storage,
    caller,
  }: Pick<LocalIngestionRequest, "env" | "storage"> & Readonly<{ caller: Caller<E, R> }>
) {
  const reserved = yield* answering(caller, reserve(upload, storage));

  if (isResponse(reserved)) return reserved;

  const bucket = env.STATEMENT_STAGING_BUCKET;
  const { head, material } = yield* observeOriginal(bucket, reserved.key);

  if (Option.exists(material, ({ sha256 }) => sha256 !== upload.sha256)) {
    return yield* answering(caller, Effect.succeed(refuse(conflict)));
  }

  const stored = Option.isSome(material)
    ? material.value
    : yield* storeOriginal(
        { user: upload.user, key: reserved.key, expiresAt: reserved.expiresAt },
        { bytes, sha256: upload.sha256 },
        {
          bucket,
          head,
          authorise: Effect.gen(function* () {
            return (
              (yield* caller.authorise) && (yield* Clock.currentTimeMillis) < reserved.expiresAt
            );
          }),
        }
      );

  return yield* answering(
    caller,
    Effect.gen(function* () {
      const current = yield* Clock.currentTimeMillis;
      const retained = yield* answerRetained(upload);

      if (Option.isSome(retained)) return retained.value;

      const sql = yield* SqliteClient;

      const live =
        yield* sql`SELECT id FROM statement_documents WHERE id=${upload.id} AND user_id=${upload.user} AND object_key=${reserved.key} AND disposition=0 AND expires_at_ms>${current}`;

      if (live.length !== 1) {
        return yield* new CanonicalAdmissionUnavailable({ cause: "file_reservation" });
      }

      yield* upload.kind === "photo"
        ? insertPhoto(upload, reserved, current)
        : insertSubmission(
            { id: upload.id, user: upload.user, key: reserved.key, expiresAt: reserved.expiresAt },
            stored,
            { message: Option.none(), stagedAt: reserved.stagedAt, current }
          );
      yield* preserveStoreAlarm(storage, current);

      return yield* submitted(upload);
    })
  );
});

const fileKind = (bytes: Uint8Array): Option.Option<Upload["kind"]> => {
  if (Option.isSome(receiptPhotoType(bytes))) return Option.some("photo");

  return bytes.length === 0 || knownUnsupportedStatementBytes(bytes)
    ? Option.none()
    : Option.some("statement");
};

export const admitAppFile = Effect.fn(function* ({
  id,
  request,
  env,
  owns,
  storage,
}: LocalIngestionRequest & Readonly<{ id: StatementSubmissionId }>) {
  const resolve = yield* localSessionAuthority(request, owns);
  const current = yield* Clock.currentTimeMillis;
  const session = yield* resolve(current);

  if (Option.isNone(session) || session.value.carrier !== "app") return noAuthority();

  const { userId: user, sessionId } = session.value;

  const caller = {
    user,
    session: sessionId,
    authorise: Clock.currentTimeMillis.pipe(Effect.flatMap(resolve), Effect.map(Option.isSome)),
  };

  const admitted = yield* withStoreCapacity("growth")(admitLocalRequest({ user, current }));

  if (admitted.length !== 1) return rateLimited();

  const bytes = yield* collectBoundedRequestBody(request, maximumStatementBytes).pipe(
    Effect.catchIf(
      ({ reason }) => reason === "resource-limit",
      () => Effect.succeed(refuse(tooLarge))
    )
  );

  if (isResponse(bytes)) return yield* answering(caller, Effect.succeed(bytes));

  const kind = fileKind(bytes);

  if (Option.isNone(kind)) return yield* answering(caller, Effect.succeed(refuse(unsupported)));

  const digest = yield* Effect.tryPromise(() => crypto.subtle.digest("SHA-256", bytes));

  return yield* publish(
    { id, user, sha256: new Uint8Array(digest).toHex(), kind: kind.value },
    bytes,
    { env, storage, caller }
  );
});
