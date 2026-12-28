import {
  type ModelSafeText,
  ReceiptReading,
  StatementLayout,
  type StatementSourceFormat,
  maximumStatementBytes,
  readModelSafeText,
  toModelSafeText,
} from "./model.pure";
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect";
import { encodeMoneyAmount } from "~/kernel/money.pure";
import type { Category, CategoryId } from "~/categories/model.pure";
import { TransactionExtraction } from "~/transactions/model.pure";
import {
  type HostedInferenceError,
  type HostedInferenceService,
  type HostedPhoto,
  approvedOpenAiModel,
} from "~/hosted-inference/declarations";
import {
  NotificationEmailCategoryOutput,
  type NotificationEmailModelInput,
  NotificationEmailModelOutcome,
  NotificationEmailModelOutput,
  type ParsedStatement,
  StatementParseFailed,
  StatementParseFailureReason,
  notificationEmailModelRevision,
} from "./declarations";

import { parseEmailDocument } from "~/ingestion/internal/email-interpretation/document";
import { startsWith } from "~/ingestion/internal/receipt-photo";

export { receiptPhotoType } from "~/ingestion/internal/receipt-photo";

export { readNotificationEmail } from "~/ingestion/internal/email-interpretation/interpret";

export { verifyEmailAuthentication } from "~/ingestion/internal/dkim-verification";

export { readWhatsAppMedia } from "~/ingestion/internal/whatsapp-media";

export const readableEmailHtml = (html: string): Option.Option<string> =>
  Option.map(parseEmailDocument(html), ({ text }) => text.readable);

const zipFirstByte = 0x50;

const zipSecondByte = 0x4b;

const unsupportedSignatures = ["JVBERg==", "iVBORw==", "/9j/", "R0lGOA==", "Qk0=", "UklGRg=="].map(
  (signature) => Uint8Array.fromBase64(signature)
);

const protectedOfficeSignature = Uint8Array.fromBase64("0M8R4KGxGuE=");

export const knownUnsupportedStatementBytes = (bytes: Uint8Array): boolean =>
  unsupportedSignatures.some((signature) => startsWith({ bytes, signature })) ||
  startsWith({ bytes, signature: protectedOfficeSignature });

export const statementSourceFormat = (bytes: Uint8Array): StatementSourceFormat =>
  bytes.slice(0, 2).join(",") === `${zipFirstByte},${zipSecondByte}` ? "xlsx" : "csv";

const statementParseFailure = (failure: unknown): StatementParseFailed =>
  Predicate.isTagged(failure, "StatementParseFailed") &&
  Predicate.hasProperty(failure, "safeReason") &&
  Schema.is(StatementParseFailureReason)(failure.safeReason)
    ? new StatementParseFailed({ safeReason: failure.safeReason })
    : new StatementParseFailed({ safeReason: "malformed-file" });

export const parseStatementFile = (
  bytes: Uint8Array
): Effect.Effect<ParsedStatement, StatementParseFailed> =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        if (bytes.length === 0) throw new StatementParseFailed({ safeReason: "malformed-file" });

        if (bytes.length > maximumStatementBytes) {
          throw new StatementParseFailed({ safeReason: "resource-limit" });
        }

        if (knownUnsupportedStatementBytes(bytes)) {
          throw new StatementParseFailed({ safeReason: "unsupported-format" });
        }
      },
      catch: statementParseFailure,
    });

    const parser = yield* Effect.tryPromise(() => import("~/ingestion/internal/parser")).pipe(
      Effect.orDie
    );

    return yield* Effect.try({
      try: () =>
        statementSourceFormat(bytes) === "xlsx" ? parser.parseXlsx(bytes) : parser.parseCsv(bytes),
      catch: statementParseFailure,
    });
  });

const modelReview = NotificationEmailModelOutcome.NeedsReview({ reason: "model-uncertain" });

const decodeModelOutput = (
  output: typeof NotificationEmailModelOutput.Type
): NotificationEmailModelOutcome => {
  if (output.confidence === "uncertain") return modelReview;

  const facts = {
    money: { amount: output.amount, currency: output.currency },
    direction: output.direction,
    occurredAt: output.occurredAt,
  };

  const extraction = Schema.decodeUnknownOption(TransactionExtraction)(
    output.counterparty === null ? facts : { ...facts, counterparty: output.counterparty }
  );

  return Option.match(extraction, {
    onNone: () => modelReview,
    onSome: (value) =>
      NotificationEmailModelOutcome.ModelExtracted({
        extraction: value,
        evidence: {
          extractor: "hosted-model",
          model: approvedOpenAiModel,
          revision: notificationEmailModelRevision,
        },
      }),
  });
};

export const extractNotificationEmail = <Requirements>(
  input: Readonly<{
    modelInput: NotificationEmailModelInput;
    timeZone: string;
    inference: Effect.Effect<HostedInferenceService<Requirements>, HostedInferenceError>;
  }>
): Effect.Effect<NotificationEmailModelOutcome, never, Requirements> =>
  input.inference.pipe(
    Effect.flatMap((service) =>
      service.prepareStructured({
        purpose: "notification-email-extraction",
        context: {
          email: input.modelInput.text,
          receivedAt: input.modelInput.receivedAt,
          timeZone: input.timeZone,
        },
        outputSchema: NotificationEmailModelOutput,
      })
    ),
    Effect.flatMap((prepared) => prepared.execute),
    Effect.map(decodeModelOutput),
    Effect.tapError(Effect.logDebug),
    Effect.catchTag("HostedInferenceError", () => Effect.succeed(modelReview))
  );

export const readReceiptPhoto = <Requirements>({
  photo,
  inference,
}: Readonly<{
  photo: HostedPhoto;
  inference: Effect.Effect<HostedInferenceService<Requirements>, HostedInferenceError>;
}>): Effect.Effect<ReceiptReading, HostedInferenceError, Requirements> =>
  inference.pipe(
    Effect.flatMap((service) =>
      service.prepareStructured({
        purpose: "receipt-reading",
        context: photo,
        outputSchema: ReceiptReading,
      })
    ),
    Effect.flatMap((prepared) => prepared.execute)
  );

const maximumLayoutCellCharacters = 120;

const layoutCell = (cell: string): ModelSafeText =>
  toModelSafeText(readModelSafeText(toModelSafeText(cell)).slice(0, maximumLayoutCellCharacters));

export const recognizeStatementLayout = <Requirements>({
  rows,
  inference,
}: Readonly<{
  rows: ReadonlyArray<ReadonlyArray<string>>;
  inference: Effect.Effect<HostedInferenceService<Requirements>, HostedInferenceError>;
}>): Effect.Effect<StatementLayout, HostedInferenceError, Requirements> =>
  inference.pipe(
    Effect.flatMap((service) =>
      service.prepareStructured({
        purpose: "statement-layout",
        context: { rows: rows.map((row) => row.map(layoutCell)) },
        outputSchema: StatementLayout,
      })
    ),
    Effect.flatMap((prepared) => prepared.execute)
  );

const chosenCategory = (
  output: typeof NotificationEmailCategoryOutput.Type,
  categories: ReadonlyArray<Category>
): Option.Option<CategoryId> =>
  output.confidence === "uncertain"
    ? Option.none()
    : Option.map(
        Arr.findFirst(categories, (category) => category.label === output.category),
        (category) => category.id
      );

export const categorizeNotificationEmail = <Requirements>(
  input: Readonly<{
    extraction: TransactionExtraction;
    description: ModelSafeText;
    categories: ReadonlyArray<Category>;
    inference: Effect.Effect<HostedInferenceService<Requirements>, HostedInferenceError>;
  }>
): Effect.Effect<Option.Option<CategoryId>, never, Requirements> =>
  input.inference.pipe(
    Effect.flatMap((service) =>
      service.prepareStructured({
        purpose: "notification-email-categorization",
        context: {
          counterparty: Option.map(input.extraction.counterparty, toModelSafeText),
          amount: encodeMoneyAmount(input.extraction.money.amount),
          currency: input.extraction.money.currency,
          description: input.description,
          categories: input.categories.map((category) => category.label),
        },
        outputSchema: NotificationEmailCategoryOutput,
      })
    ),
    Effect.flatMap((prepared) => prepared.execute),
    Effect.map((output) => chosenCategory(output, input.categories)),
    Effect.tapError(Effect.logDebug),
    Effect.catchTag("HostedInferenceError", () => Effect.succeedNone)
  );
