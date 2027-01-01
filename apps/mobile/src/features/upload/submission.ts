import { type StatementSubmission, submittedFilePathPrefix } from "@fidy/server/client";
import { Effect, type Option, Predicate, Schedule, Schema } from "effect";
import { HttpClientRequest, type HttpClientResponse } from "effect/http";
import { type SessionOf, ifStillCurrent } from "@/session/ledger-client";
import { type BearerTransport, RequestDeadline } from "@/transport/http";
import { type FileSource, UploadFailure } from "./contract";
import type { Outgoing } from "./state";

const uploadDeadline = "2 minutes";

const accepted = 202;

const unauthenticated = 401;

const paymentRequired = 402;

const conflict = 409;

const tooLarge = 413;

const unsupported = 422;

const refusedFileStatuses = new Set([tooLarge, unsupported]);

export class UploadRefused extends Schema.TaggedError<
  UploadRefused,
  { readonly brand: unique symbol }
>()("UploadRefused", { reason: UploadFailure }) {}

export class Unauthenticated extends Schema.TaggedError<
  Unauthenticated,
  { readonly brand: unique symbol }
>()("Unauthenticated", {}) {}

export class UploadUnanswered extends Schema.TaggedError<
  UploadUnanswered,
  { readonly brand: unique symbol }
>()("UploadUnanswered", { status: Schema.Int }) {}

export class StillReading extends Schema.TaggedError<
  StillReading,
  { readonly brand: unique symbol }
>()("StillReading", {}) {}

const unansweredRetries = 3;

const isUnanswered = (failure: unknown): boolean =>
  Predicate.isTagged(failure, "HttpClientError") || Predicate.isTagged(failure, "UploadUnanswered");

const PaymentRefusal = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

export const unreadable = (source: FileSource): UploadFailure =>
  source === "statement" ? "UnreadableFile" : "UnreadablePhoto";

const answered = Effect.fnUntraced(function* (
  { source }: Outgoing,
  response: HttpClientResponse.HttpClientResponse
) {
  if (response.status === accepted) return;

  if (response.status === unauthenticated) return yield* Unauthenticated.make({});

  if (refusedFileStatuses.has(response.status)) {
    return yield* UploadRefused.make({ reason: unreadable(source) });
  }

  if (response.status === conflict) return yield* UploadRefused.make({ reason: "Unavailable" });

  if (response.status !== paymentRequired) {
    return yield* UploadUnanswered.make({ status: response.status });
  }

  const { error } = yield* Effect.flatMap(
    response.json,
    Schema.decodeUnknownEffect(PaymentRefusal)
  );

  return yield* UploadRefused.make({
    reason: error.code === "quota_exhausted" ? "PhotosSpent" : "StatementSpent",
  });
});

export const submitFile = ({
  http,
  origin,
  session,
  sent,
}: Readonly<{
  http: BearerTransport["Service"]["client"];
  origin: string;
  session: SessionOf;
  sent: Outgoing;
}>): Effect.Effect<
  void,
  Effect.Error<ReturnType<typeof answered>> | Effect.Error<ReturnType<typeof http.execute>>
> =>
  HttpClientRequest.put(new URL(`${submittedFilePathPrefix}${sent.id}`, origin)).pipe(
    HttpClientRequest.bodyUint8Array(sent.file.bytes),
    http.execute,
    Effect.flatMap((response) => answered(sent, response)),
    Effect.provideService(RequestDeadline, uploadDeadline),
    (request) => ifStillCurrent({ ...session, request }),
    Effect.retry({
      while: isUnanswered,
      schedule: Schedule.exponential("1 second"),
      times: unansweredRetries,
    })
  );

type FailureReason = Extract<StatementSubmission, { status: "failed" }>["failureReason"];

const failures: Readonly<Record<FailureReason, UploadFailure>> = {
  "unsupported-format": "UnreadableFile",
  "resource-limit": "UnreadableFile",
  "malformed-file": "UnreadableFile",
  "mapping-unavailable": "Unavailable",
  "retention-expired": "Unavailable",
  "several-movements": "SeveralMovements",
  "unreadable-photo": "UnreadablePhoto",
  "reading-unavailable": "Unavailable",
};

const noRows = { acceptedRows: 0, needsReviewRows: 0 };

export type Settled = Readonly<{ recorded: number; toReview: number; isPartial: boolean }>;

export const settledSubmission = ({
  source,
  submission,
}: Readonly<{ source: FileSource; submission: StatementSubmission }>): Effect.Effect<
  Option.Option<Settled>,
  UploadRefused
> => {
  if (submission.status === "queued" || submission.status === "processing") {
    return Effect.succeedNone;
  }

  const { acceptedRows: recorded, needsReviewRows: toReview } = submission.accounting ?? noRows;

  if (recorded + toReview > 0) {
    return Effect.succeedSome({ recorded, toReview, isPartial: submission.status === "failed" });
  }

  return Effect.fail(
    UploadRefused.make({
      reason:
        submission.status === "failed" ? failures[submission.failureReason] : unreadable(source),
    })
  );
};
