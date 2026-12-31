import { hourMs } from "~/kernel/time.pure";
import { CanonicalAdmissionUnavailable } from "~/canonical-admission/canonical-admission-contract";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, DateTime, Effect, Schema } from "effect";
import { Hex } from "effect/encoding";
import { UserId } from "~/identity/model.pure";
import { freeAllowanceLimits } from "~/quotas/model.pure";
import { allowancePeriod } from "~/quotas/decisions.pure";
import { activeProUserCondition } from "~/access-tier/operations";
import { protectConsentStatement } from "~/consent/operations";
import { ConsentSubject } from "~/consent/declarations";
import { allowanceConsumptionCount } from "~/quotas/quotas";
import { preserveStoreAlarm, withStoreAdmission, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { newId } from "~/secret-material/secret-material";
import { noticeWasStaged } from "~/whatsapp/whatsapp";
import { type LocalIngestionRequest, NativeMedia } from "~/ingestion/ingestion-contract";
import { claimIngestionCapacity, updateSharedCapacity } from "./email-capacity";
import { PhotoAnswer, answerPhoto, hourlyPhotoLimit } from "./photo-notices";
import { reviewEvidenceLifetimeMs } from "./review-retention";

const isResponse = Schema.is(Schema.instanceOf(Response));

type Inbound = typeof NativeMedia.Type;

const endOfProviderSecond = 999;

const stageLifetimeMs = 60_000,
  pageSize = 32;

const answered = 200,
  paymentRequired = 402,
  denied = 403,
  conflict = 409,
  limited = 429,
  unavailable = 503,
  accepted = 202;

const noStore = { "cache-control": "no-store" };

const failure = (code: string, status: number): Response =>
  Response.json(
    {
      error: {
        code,
        message:
          status === unavailable
            ? "Media admission could not be confirmed. Retry the same event."
            : "Media submission could not be admitted.",
      },
      next: [],
    },
    { status, headers: code === "rate_limited" ? { ...noStore, "retry-after": "1" } : noStore }
  );

export const appPhotoOrigin = "app";

type PhotoMoment = Readonly<{ user: UserId; current: number; sentAt: number }>;

export const photoStanding = Effect.fn(function* ({ user, current, sentAt }: PhotoMoment) {
  const sql = yield* SqliteClient;
  const { startsAt, resetsAt } = allowancePeriod(DateTime.makeUnsafe(sentAt));
  const month = [DateTime.toEpochMillis(startsAt), DateTime.toEpochMillis(resetsAt)];

  const pro = activeProUserCondition({ userId: user, nowEpochMs: sentAt }),
    used = allowanceConsumptionCount({
      userId: user,
      allowance: "media_submission",
      current: sentAt,
    });

  const [raw] = yield* sql.unsafe(
    `SELECT ${pro.sql} AS pro,(${used.sql})
      +(SELECT count(*) FROM media_submissions WHERE user_id=? AND work_published_at_ms IS NOT NULL AND sent_at_ms>=? AND sent_at_ms<?)
      +(SELECT count(*) FROM statement_documents d WHERE d.user_id=? AND d.kind='photo' AND d.disposition=0 AND d.expires_at_ms>? AND d.received_at_ms>=? AND d.received_at_ms<? AND NOT EXISTS(SELECT 1 FROM media_submissions m WHERE m.id=d.id)) AS used`,
    [...pro.params, ...used.params, user, ...month, user, current, ...month]
  );

  return yield* Schema.decodeUnknownEffect(Schema.Struct({ pro: Schema.Int, used: Schema.Int }))(
    raw
  );
});

const sentTime = ({ occurredAt }: Inbound, current: number): number =>
  Math.min(occurredAt, current);

const standing = Effect.fn(function* (input: Inbound, current: number) {
  const user = UserId.make(input.userId),
    sql = yield* SqliteClient;

  const live = protectConsentStatement({
    subject: ConsentSubject.User({ userId: user }),
    requirement: "active",
    statement: {
      sql: "SELECT 1 FROM users WHERE id=? AND whatsapp_portfolio_id=? AND whatsapp_bsuid=? AND whatsapp_verified_at_ms<=? AND NOT EXISTS(SELECT 1 FROM erasure_requests)",
      params: [user, input.portfolio, input.bsuid, input.occurredAt + endOfProviderSecond],
    },
  });

  if ((yield* sql.unsafe(live.sql, live.params)).length !== 1) {
    return failure("user_action_required", denied);
  }

  return yield* photoStanding({ user, current, sentAt: sentTime(input, current) });
});

type Standing = Exclude<Effect.Success<ReturnType<typeof standing>>, Response>;

const queued = (id: string): Response =>
  Response.json(
    { data: { submissionId: id, status: "queued" }, next: [] },
    { status: accepted, headers: noStore }
  );

const freeLimit = freeAllowanceLimits.media_submission;

export const freePhotosSpent = ({ pro, used }: Standing): boolean => pro === 0 && used >= freeLimit;

export const refuseSpentPhotos = (sentAt: number): Response =>
  Response.json(
    {
      error: {
        code: "quota_exhausted",
        message: "Your Free receipt/screenshot allowance is exhausted.",
        allowance: "media_submission",
        resetsAt: DateTime.formatIso(allowancePeriod(DateTime.makeUnsafe(sentAt)).resetsAt),
      },
      next: [],
    },
    { status: paymentRequired, headers: noStore }
  );

const acknowledged = (): Response => new Response(null, { status: answered, headers: noStore });

type Publication = { input: Inbound; digest: string; current: number };

const inspect = Effect.fn(function* ({ input, digest, current }: Publication) {
  const meter = yield* standing(input, current);

  if (isResponse(meter)) return meter;
  const sql = yield* SqliteClient;

  const [published] =
    yield* sql`SELECT id,input_digest FROM media_submissions WHERE user_id=${input.userId} AND portfolio_id=${input.portfolio} AND message_id=${input.message}`;

  if (published === undefined) {
    const answeredBefore = yield* noticeWasStaged({
      user: UserId.make(input.userId),
      kind: "PhotoOutcome",
      naturalKey: input.message,
    });

    if (answeredBefore) return acknowledged();

    return freePhotosSpent(meter) ? refuseSpentPhotos(sentTime(input, current)) : meter;
  }

  return published.input_digest === digest
    ? queued(yield* Schema.decodeUnknownEffect(Schema.String)(published.id))
    : failure("validation_failed", conflict);
});

const hold = Effect.fn(function* (
  { input, digest, current }: Publication,
  storage: DurableObjectStorage
) {
  const sql = yield* SqliteClient;

  return yield* withStoreAdmission((admitGrowth) =>
    Effect.gen(function* () {
      const admission = yield* inspect({ input, digest, current });

      if (isResponse(admission)) return admission;

      const [slot] =
        yield* sql`SELECT id,input_digest,state FROM media_capacity_receipts WHERE user_id=${input.userId} AND portfolio=${input.portfolio} AND message=${input.message}`;

      if (slot !== undefined) {
        if (slot.input_digest !== digest) return failure("validation_failed", conflict);

        return slot.state === "storing"
          ? yield* Schema.decodeUnknownEffect(Schema.String)(slot.id)
          : failure("unavailable", unavailable);
      }

      const [size] =
        yield* sql`SELECT count(*) AS used FROM (SELECT id FROM media_capacity_receipts WHERE user_id=${input.userId} UNION SELECT id FROM media_submissions WHERE user_id=${input.userId} AND (capacity_held=1 OR accepted_at_ms>${current - hourMs}))`;

      yield* admitGrowth;

      if ((yield* Schema.decodeUnknownEffect(Schema.Int)(size?.used)) >= hourlyPhotoLimit) {
        yield* answerPhoto({
          user: UserId.make(input.userId),
          message: input.message,
          sentAt: sentTime(input, current),
          answer: PhotoAnswer.HourSpent(),
          storage,
        });

        return acknowledged();
      }

      const id = newId(),
        due = current + stageLifetimeMs;

      yield* sql`INSERT INTO media_capacity_receipts(id,user_id,portfolio,message,input_digest,accepted_at_ms,expires_at_ms,due_ms,state) VALUES(${id},${input.userId},${input.portfolio},${input.message},${digest},${current},${current + reviewEvidenceLifetimeMs},${due},'storing')`;
      yield* preserveStoreAlarm(storage, due);

      return id;
    })
  );
});

const publish = Effect.fn(function* (
  { input, digest, current }: Publication,
  id: string,
  storage: DurableObjectStorage
) {
  const sql = yield* SqliteClient,
    meter = yield* inspect({ input, digest, current });

  if (isResponse(meter)) return meter;

  const [claimed] =
    yield* sql`UPDATE media_capacity_receipts SET state='retained',due_ms=expires_at_ms WHERE id=${id} AND user_id=${input.userId} AND input_digest=${digest} AND state='storing' AND capacity_claimed=1 AND due_ms>${current} RETURNING id`;

  if (claimed === undefined) return failure("unavailable", unavailable);
  yield* sql`INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,media_id,caption,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,endpoint,sent_at_ms,work_published_at_ms) SELECT r.id,u.id,r.portfolio,${input.bsuid},r.message,r.input_digest,${input.mediaId},nullif(${input.caption},''),r.accepted_at_ms,r.expires_at_ms,u.service_market,u.locale,u.time_zone,${input.endpoint},${sentTime(input, current)},${current} FROM media_capacity_receipts r JOIN users u ON u.id=r.user_id WHERE r.id=${id}`;
  yield* sql`INSERT INTO audit_entries(record_type,id,user_id,outcome,occurred_at_ms) VALUES('media_admission',${id},${input.userId},'accepted',${current})`;

  const [evidence] =
    yield* sql`SELECT 1 FROM media_submissions m JOIN audit_entries a ON a.user_id=m.user_id AND a.record_type='media_admission' AND a.outcome='accepted' AND a.id=m.id WHERE m.id=${id} AND m.user_id=${input.userId} AND m.input_digest=${digest}`;

  if (evidence === undefined) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "media_publication" });
  }

  yield* preserveStoreAlarm(storage, current);

  return queued(id);
});

const admit = Effect.fn(function* (
  { input, digest, current }: Publication,
  { env, storage }: Pick<LocalIngestionRequest, "env" | "storage">
) {
  const id = yield* hold({ input, digest, current }, storage);

  if (isResponse(id)) return id;

  if (
    !(yield* claimIngestionCapacity({ directory: env.DIRECTORY, purpose: "media" }, id, storage))
  ) {
    return failure("rate_limited", limited);
  }

  return yield* publish(
    { input, digest, current: yield* Clock.currentTimeMillis },
    id,
    storage
  ).pipe(withStoreCapacity("growth"));
});

export const admitLocalMedia = Effect.fn(function* ({
  request,
  env,
  owns,
  storage,
}: LocalIngestionRequest) {
  const input = yield* Schema.decodeUnknownEffect(NativeMedia)(
    yield* Effect.tryPromise(() => request.json())
  );

  if (!owns(input.userId)) return failure("user_action_required", denied);

  const encoded = yield* Schema.encodeEffect(
    Schema.String.pipe(Schema.Array, Schema.fromJsonString)
  )([input.mediaId, input.caption]);

  const digest = Hex.encode(
    new Uint8Array(
      yield* Effect.tryPromise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(encoded))
      )
    )
  );

  const current = yield* Clock.currentTimeMillis;
  const admission = yield* admit({ input, digest, current }, { env, storage });

  if (admission.status !== paymentRequired) return admission;
  const sentAt = sentTime(input, current);
  const { resetsAt } = allowancePeriod(DateTime.makeUnsafe(sentAt));

  yield* withStoreCapacity("growth")(
    answerPhoto({
      user: UserId.make(input.userId),
      message: input.message,
      sentAt,
      answer: PhotoAnswer.Exhausted({ resetsAt }),
      storage,
    })
  );

  return acknowledged();
});

export const releaseDueMedia = Effect.fn(function* (
  directory: DurableObjectNamespace,
  current: number,
  erasing?: UserId
) {
  const sql = yield* SqliteClient;
  const filter = erasing === undefined ? sql`due_ms<=${current}` : sql`user_id=${erasing}`;

  const work = yield* withStoreCapacity("required")(
    sql`UPDATE media_capacity_receipts SET state='discarding' WHERE id IN(SELECT id FROM media_capacity_receipts WHERE ${filter} ORDER BY due_ms LIMIT ${pageSize}) RETURNING id`
  );

  yield* Effect.forEach(
    work,
    Effect.fnUntraced(function* (row) {
      const id = yield* Schema.decodeUnknownEffect(Schema.String)(row.id);
      yield* updateSharedCapacity({ directory, purpose: "media" }, id, "Release");
      yield* sql`DELETE FROM media_capacity_receipts WHERE id=${id} AND state='discarding'`;
    }),
    { discard: true }
  );
});
