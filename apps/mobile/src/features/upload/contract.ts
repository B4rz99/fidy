import { StatementSubmissionId, Transaction } from "@fidy/server/client";
import { Context, type Effect, type Option, Schema } from "effect";

export const FileSource = Schema.Literals(["statement", "camera", "photo"]);

export type FileSource = typeof FileSource.Type;

export const PickedFile = Schema.Struct({
  name: Schema.String,
  bytes: Schema.Uint8ArrayFromBase64,
});

export type PickedFile = typeof PickedFile.Type;

export class FileNotPicked extends Schema.TaggedError<
  FileNotPicked,
  { readonly brand: unique symbol }
>()("FileNotPicked", { reason: Schema.Literals(["CameraDenied", "Failed"]) }) {}

export class PhoneFiles extends Context.Service<
  PhoneFiles,
  {
    readonly pick: (source: FileSource) => Effect.Effect<Option.Option<PickedFile>, FileNotPicked>;
    readonly openSettings: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/upload/contract/PhoneFiles") {}

export const UploadFailure = Schema.Literals([
  "SeveralMovements",
  "UnreadablePhoto",
  "UnreadableFile",
  "PhotosSpent",
  "StatementSpent",
  "Unavailable",
]);

export type UploadFailure = typeof UploadFailure.Type;

export const Reading = Schema.TaggedStruct("Reading", {});

export const Recorded = Schema.TaggedStruct("Recorded", {
  recorded: Schema.Int,
  toReview: Schema.Int,
  isPartial: Schema.Boolean,
});

export const Delayed = Schema.TaggedStruct("Delayed", {});

export const Failed = Schema.TaggedStruct("Failed", { reason: UploadFailure });

export const UploadOutcome = Schema.Union([Reading, Recorded, Delayed, Failed]);

export type UploadOutcome = typeof UploadOutcome.Type;

export const Upload = Schema.Struct({
  id: StatementSubmissionId,
  source: FileSource,
  name: Schema.String,
  outcome: UploadOutcome,
});

export type Upload = typeof Upload.Type;

export const MovementsLoading = Schema.TaggedStruct("Loading", {});

export const MovementsListed = Schema.TaggedStruct("Listed", {
  transactions: Transaction.pipe(Schema.toCodecJson, Schema.Array),
  cursor: Schema.OptionFromNullOr(Schema.String),
  moreFailed: Schema.Boolean,
});

export const MovementsFailed = Schema.TaggedStruct("Failed", {});

export const UploadMovements = Schema.Union([MovementsLoading, MovementsListed, MovementsFailed]);

export type UploadMovements = typeof UploadMovements.Type;

export const SourcesWindow = Schema.TaggedStruct("Sources", {});

export const CameraDeniedWindow = Schema.TaggedStruct("CameraDenied", {});

export const RecordedWindow = Schema.TaggedStruct("Recorded", { id: StatementSubmissionId });

export const UploadWindow = Schema.Union([SourcesWindow, CameraDeniedWindow, RecordedWindow]);

export type UploadWindow = typeof UploadWindow.Type;

export const UploadState = Schema.Struct({
  window: Schema.OptionFromNullOr(UploadWindow),
  movements: UploadMovements,
  uploads: Schema.Array(Upload),
  arrivals: Schema.Int,
  latestArrival: Schema.OptionFromNullOr(Recorded),
  unseenFailures: Schema.Array(StatementSubmissionId),
});

export type UploadState = typeof UploadState.Type;

export const OpenUploadWindow = Schema.TaggedStruct("upload-window", {
  window: Schema.OptionFromNullOr(UploadWindow),
});

export const RetryUpload = Schema.TaggedStruct("retry-upload", { id: StatementSubmissionId });

export const DismissUpload = Schema.TaggedStruct("dismiss-upload", { id: StatementSubmissionId });

export const HideUploadFailure = Schema.TaggedStruct("hide-upload-failure", {
  id: StatementSubmissionId,
});

export const UploadCommand = Schema.Union([
  OpenUploadWindow,
  RetryUpload,
  DismissUpload,
  HideUploadFailure,
]);
