import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Data, DateTime, Effect, Option, Predicate, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";
import type { OpenAiEnvironment } from "~/ai/ai-contract";
import { LocalHostedInference } from "~/ai/ai-runtime";
import { matchLocalKeywordRule } from "~/categories/categories";
import { listLaunchCategories } from "~/categories/decisions.pure";
import type { CategoryId } from "~/categories/model.pure";
import { CanonicalAdmissionUnavailable } from "~/canonical-admission/canonical-admission-contract";
import { ConsentSubject } from "~/consent/declarations";
import { protectConsentStatement } from "~/consent/operations";
import { UserContext, UserId } from "~/identity/model.pure";
import {
  captureReviewDraft,
  interpretCapture,
  proposeReceiptCapture,
} from "~/ingestion/decisions.pure";
import {
  type LocalIngestionEnvironment,
  type StatementCoordinatorActivity,
  type StatementWork,
} from "~/ingestion/ingestion-contract";
import type {
  CaptureInterpretation,
  CaptureInterpretationEvidence,
  ReceiptReading,
  ReviewDraft,
} from "~/ingestion/model.pure";
import { readReceiptPhoto, receiptPhotoType } from "~/ingestion/operations";
import { OutboundHttp } from "~/outbound-http/operations";
import { allowancePeriod } from "~/quotas/decisions.pure";
import { userPrivateObjectPrefix } from "~/private-objects/private-objects";
import { preserveStoreAlarm, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { newId } from "~/secret-material/secret-material";
import { CreateTransactionResponse } from "~/transactions/declarations";
import type { TransactionExtraction } from "~/transactions/model.pure";
import { prepareSourcedCapture } from "~/transactions/transactions";
import { WhatsAppBusinessPhoneNumberId, WhatsAppMediaId } from "~/whatsapp/declarations";
import { photoStanding } from "./local-media";
import { admitIngestionModel, isLastingModelFailure } from "./model-admission";
import { PhotoAnswer, answerPhoto } from "./photo-notices";
import { photoReadingLifetimeMs, reviewEvidenceLifetimeMs } from "./review-retention";
import { reviewDraftJson } from "./review-store";
import { retrieveWhatsAppMedia } from "./statement-document";

export type PhotoEnvironment = OpenAiEnvironment &
  Pick<LocalIngestionEnvironment, "DIRECTORY" | "KAPSO_API_KEY" | "STATEMENT_STAGING_BUCKET">;

type Work = Pick<typeof StatementWork.Type, "userId" | "submissionId">;

const Queued = Schema.Struct({
  ...UserContext.fields,
  id: Schema.String,
  user: UserId,
  message: Schema.String,
  endpoint: Schema.OptionFromNullOr(WhatsAppBusinessPhoneNumberId),
  mediaId: Schema.OptionFromNullOr(WhatsAppMediaId),
  key: Schema.OptionFromNullOr(Schema.String),
  digest: Schema.String,
  sentAt: Schema.Int,
});

type Queued = typeof Queued.Type;

const findQueuedPhoto = Effect.fn(function* (work: Work, publishedAfter: number) {
  const sql = yield* SqliteClient;

  const guard = protectConsentStatement({
    subject: ConsentSubject.User({ userId: UserId.make(work.userId) }),
    requirement: "granted",
    statement: {
      sql: `SELECT id,user_id AS user,message_id AS message,endpoint,media_id AS mediaId,input_digest AS digest,(SELECT object_key FROM statement_documents d WHERE d.id=media_submissions.id AND d.user_id=media_submissions.user_id) AS key,sent_at_ms AS sentAt,service_market AS serviceMarket,locale,time_zone AS timeZone
        FROM media_submissions WHERE id=? AND user_id=? AND work_published_at_ms>? AND NOT EXISTS(SELECT 1 FROM erasure_requests)`,
      params: [work.submissionId, work.userId, publishedAfter],
    },
  });

  const [raw] = yield* sql.unsafe(guard.sql, guard.params);

  return raw === undefined
    ? Option.none()
    : Option.some(yield* Schema.decodeUnknownEffect(Queued)(raw));
});

export const findReadablePhoto = Effect.fn(function* (work: Work) {
  return yield* findQueuedPhoto(work, (yield* Clock.currentTimeMillis) - photoReadingLifetimeMs);
});

type PhotoOutcome = Data.TaggedEnum<{
  Captured: {
    readonly extraction: TransactionExtraction;
    readonly evidence: CaptureInterpretationEvidence;
    readonly categoryId: Option.Option<CategoryId>;
    readonly sha256: string;
    readonly mediaType: string;
  };
  NeedsReview: {
    readonly draft: ReviewDraft;
    readonly reason: Data.TaggedEnum.Value<CaptureInterpretation, "NeedsReview">["reason"];
  };
  Several: {};
  Unreadable: {};
  Failed: {};
}>;

const PhotoOutcome = Data.taggedEnum<PhotoOutcome>();

const chooseCategory = Effect.fn(function* (
  user: UserId,
  { category }: ReceiptReading,
  counterparty: TransactionExtraction["counterparty"]
) {
  const rule = yield* matchLocalKeywordRule({ userId: user, counterparty });

  return Option.orElse(rule, () =>
    Option.map(
      Option.fromUndefinedOr(listLaunchCategories().find(({ label }) => label === category)),
      ({ id }) => id
    )
  );
});

const interpretReading = Effect.fn(function* (
  photo: Queued,
  reading: ReceiptReading,
  original: Readonly<{ sha256: string; mediaType: string }>
) {
  const proposal = proposeReceiptCapture(reading);
  const submittedAt = DateTime.makeUnsafe(photo.sentAt);
  const now = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
  const interpretation = interpretCapture({ proposal, context: photo, submittedAt, now });

  const categoryId = yield* chooseCategory(
    photo.user,
    reading,
    Predicate.isTagged(proposal, "SingleMovement") ? proposal.counterparty : Option.none()
  );

  if (Predicate.isTagged(interpretation, "Extracted")) {
    const { extraction, evidence } = interpretation;

    return PhotoOutcome.Captured({ extraction, evidence, categoryId, ...original });
  }

  const { reason } = interpretation;

  return Option.match(captureReviewDraft({ proposal, context: photo, submittedAt }), {
    onSome: (draft) => PhotoOutcome.NeedsReview({ draft: { ...draft, categoryId }, reason }),
    onNone: () =>
      reason === "multiple-movements" ? PhotoOutcome.Several() : PhotoOutcome.Unreadable(),
  });
});

const storedPhoto = Effect.fn(function* (photo: Queued, key: string, bucket: R2Bucket) {
  const object = yield* Effect.tryPromise(() => bucket.get(key));

  if (
    object === null ||
    !key.startsWith(userPrivateObjectPrefix(photo.user)) ||
    object.checksums.sha256 === undefined ||
    new Uint8Array(object.checksums.sha256).toHex() !== photo.digest
  ) {
    return yield* new CanonicalAdmissionUnavailable({ cause: "photo_object" });
  }

  return {
    bytes: new Uint8Array(yield* Effect.tryPromise(() => object.arrayBuffer())),
    sha256: photo.digest,
  };
});

const originalPhoto = Effect.fn(function* (photo: Queued, env: PhotoEnvironment) {
  if (Option.isSome(photo.key)) {
    return yield* storedPhoto(photo, photo.key.value, env.STATEMENT_STAGING_BUCKET);
  }

  const httpClient = yield* HttpClient.HttpClient;

  return yield* retrieveWhatsAppMedia({
    kind: "photo",
    outbound: OutboundHttp.kapso({ httpClient, apiKey: Redacted.make(env.KAPSO_API_KEY) }),
    mediaId: yield* Effect.fromOption(photo.mediaId),
    businessPhoneNumberId: yield* Effect.fromOption(photo.endpoint),
    current: yield* Clock.currentTimeMillis,
  });
});

const readPhoto = Effect.fn(function* (photo: Queued, work: Work, env: PhotoEnvironment) {
  const media = yield* originalPhoto(photo, env);
  const mediaType = receiptPhotoType(media.bytes);

  if (Option.isNone(mediaType)) return PhotoOutcome.Unreadable();

  const reading = yield* readReceiptPhoto({
    photo: { mediaType: mediaType.value, base64: media.bytes.toBase64() },
    inference: LocalHostedInference.make({
      environment: env,
      admit: admitIngestionModel({
        directory: env.DIRECTORY,
        findLive: () => findReadablePhoto(work),
      }),
    }),
  }).pipe(
    Effect.asSome,
    Effect.catchIf(isLastingModelFailure, (failure) =>
      Effect.as(Effect.logDebug(failure), Option.none())
    )
  );

  return Option.isNone(reading)
    ? PhotoOutcome.Failed()
    : yield* interpretReading(photo, reading.value, {
        sha256: media.sha256,
        mediaType: mediaType.value,
      });
});

const chargePhoto = Effect.fn(function* ({ user, id, sentAt }: Queued, current: number) {
  const sql = yield* SqliteClient;
  const { pro } = yield* photoStanding({ user, current, sentAt });
  const period = DateTime.toEpochMillis(allowancePeriod(DateTime.makeUnsafe(sentAt)).startsAt);

  yield* sql`INSERT INTO commercial_allowance_consumptions VALUES(${user},'media_submission',${id},${period},${current},${pro === 1 ? 0 : 1})`;
});

const capturePhoto = Effect.fn(function* (
  photo: Queued,
  {
    extraction,
    evidence,
    categoryId,
    sha256,
    mediaType,
  }: Data.TaggedEnum.Value<PhotoOutcome, "Captured">,
  current: number
) {
  yield* chargePhoto(photo, current);

  const plan = yield* prepareSourcedCapture(
    { ...extraction, notes: Option.none(), categoryId },
    { userId: photo.user, current },
    {
      kind: "receipt-photo",
      context: photo,
      revision: evidence.revision,
      submissionId: photo.id,
      sha256,
      format: mediaType,
      interpretation: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(evidence),
    }
  );

  const { body } = yield* plan.commit;

  const { data } = yield* Schema.decodeEffect(Schema.toCodecJson(CreateTransactionResponse))(body);

  return PhotoAnswer.Recorded({ extraction, categoryId: data.categoryId });
});

const reviewPhoto = Effect.fn(function* (
  photo: Queued,
  { draft, reason }: Data.TaggedEnum.Value<PhotoOutcome, "NeedsReview">,
  current: number
) {
  const sql = yield* SqliteClient;

  yield* chargePhoto(photo, current);
  yield* sql`INSERT INTO ingestion_review_items(id,user_id,source_kind,media_submission_id,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,suggestions_json)
    VALUES(${newId()},${photo.user},'media',${photo.id},${reason},${current},${current + reviewEvidenceLifetimeMs},${photo.serviceMarket},${photo.locale},${photo.timeZone},${yield* Schema.encodeEffect(reviewDraftJson)(draft)})`;

  return PhotoAnswer.NeedsReview();
});

const storedOutcomes = {
  Captured: "recorded",
  NeedsReview: "needs-review",
  Several: "several",
  Unreadable: "unreadable",
  Failed: "failed",
} as const;

const closePhoto = Effect.fn(function* (
  id: string,
  outcome: PhotoOutcome["_tag"],
  current: number
) {
  const sql = yield* SqliteClient;

  yield* sql`UPDATE media_submissions SET outcome=${storedOutcomes[outcome]},settled_at_ms=${current},work_published_at_ms=NULL,media_id=NULL,capacity_held=0,caption=CASE WHEN ${outcome}='NeedsReview' THEN caption END WHERE id=${id}`;
  yield* sql`UPDATE media_capacity_receipts SET due_ms=${current} WHERE id=${id}`;
  yield* sql`UPDATE statement_documents SET disposition=1 WHERE id=${id} AND disposition=0`;
});

const settlePhoto = Effect.fn(function* (
  photo: Queued,
  outcome: PhotoOutcome,
  storage: DurableObjectStorage
) {
  const current = yield* Clock.currentTimeMillis;

  yield* closePhoto(photo.id, outcome._tag, current);

  const answer: PhotoAnswer = yield* PhotoOutcome.$match(outcome, {
    Captured: (captured) => capturePhoto(photo, captured, current),
    NeedsReview: (uncertain) => reviewPhoto(photo, uncertain, current),
    Several: () => Effect.succeed(PhotoAnswer.Several()),
    Unreadable: () => Effect.succeed(PhotoAnswer.Unreadable()),
    Failed: () => Effect.succeed(PhotoAnswer.Failed()),
  });

  if (Option.isSome(photo.endpoint)) {
    yield* answerPhoto({ user: photo.user, message: photo.message, answer, storage });
  }

  yield* preserveStoreAlarm(storage, current);
});

export const abandonPhoto = Effect.fn(function* ({
  work,
  storage,
}: Readonly<{ work: Work; storage: DurableObjectStorage }>) {
  const photo = yield* findQueuedPhoto(work, 0);

  yield* Option.isSome(photo)
    ? settlePhoto(photo.value, PhotoOutcome.Failed(), storage)
    : closePhoto(work.submissionId, "Failed", yield* Clock.currentTimeMillis);
});

export const advancePhoto = Effect.fn(
  function* (
    work: typeof StatementCoordinatorActivity.Type,
    { env, storage }: Readonly<{ env: PhotoEnvironment; storage: DurableObjectStorage }>
  ) {
    const photo = yield* findReadablePhoto(work);

    if (Option.isNone(photo)) return;

    const outcome = Predicate.isTagged(work, "StatementFailed")
      ? PhotoOutcome.Failed()
      : yield* readPhoto(photo.value, work, env);

    yield* withStoreCapacity("growth")(
      Effect.gen(function* () {
        const live = yield* findReadablePhoto(work);

        if (Option.isSome(live)) yield* settlePhoto(live.value, outcome, storage);
      })
    );
  },
  Effect.mapError((cause) => new CanonicalAdmissionUnavailable({ cause }))
);
