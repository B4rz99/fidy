import { Clock, Effect, Option, Result } from "effect";
import { TranscriptText } from "~/agent/model.pure";
import type { Sha256Digest } from "~/consent/model.pure";
import type { UserId } from "~/identity/model.pure";
import { ManualForwardResult, Notice } from "~/notices/model.pure";
import { formatWhatsAppCategory, formatWhatsAppMoney } from "~/whatsapp/operations";
import { GmailForwardingHttp } from "~/outbound-http/operations";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import {
  chargeLocalProvider,
  reserveSharedProviderSpend,
} from "~/resource-admission/resource-admission";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { admitNotice, stageNotice } from "~/whatsapp/whatsapp";
import type { LocalIngestionEnvironment } from "~/ingestion/ingestion-contract";
import { echoedCounterparty, safeCounterparty } from "~/ingestion/internal/counterparty-echo";
import { EmailOutcome } from "./reading";

const gmailForwardingGuide = "https://docs.fidyapp.com/correo/gmail";

const reviewReply = TranscriptText.make(
  "Recibí tu correo, pero no pude registrarlo automáticamente, así que lo dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y lo completamos aquí."
);

const unsupportedSender = TranscriptText.make(
  "Recibí el correo que reenviaste, pero todavía no reconozco correos de ese remitente, así que no lo guardé. Consulta los bancos compatibles en " +
    gmailForwardingGuide
);

const manualForwardText = (outcome: EmailOutcome): TranscriptText =>
  EmailOutcome.$match(outcome, {
    NeedsReview: () => reviewReply,
    Uncategorized: () => reviewReply,
    Duplicate: ({ extraction }) =>
      TranscriptText.make(
        `El gasto de ${formatWhatsAppMoney(extraction.money)}${echoedCounterparty(extraction.counterparty)} ya estaba registrado, así que no lo registré otra vez.`
      ),
    Captured: ({ extraction, categoryId }) =>
      TranscriptText.make(
        `Registré ${formatWhatsAppMoney(extraction.money)}${echoedCounterparty(extraction.counterparty)}` +
          Option.match(formatWhatsAppCategory(categoryId), {
            onNone: () => "",
            onSome: (label) => ` (${label})`,
          }) +
          `. Para que los próximos correos de tu banco se registren solos, configura el reenvío automático en Gmail desde un computador con esta guía: ${gmailForwardingGuide}`
      ),
  });

const manualForwardResult = (outcome: EmailOutcome): ManualForwardResult =>
  EmailOutcome.$match(outcome, {
    NeedsReview: () => ManualForwardResult.cases.NeedsReview.make({}),
    Uncategorized: () => ManualForwardResult.cases.NeedsReview.make({}),
    Duplicate: ({ extraction }) =>
      ManualForwardResult.cases.Duplicate.make({
        money: extraction.money,
        counterparty: safeCounterparty(extraction.counterparty),
      }),
    Captured: ({ extraction, categoryId }) =>
      ManualForwardResult.cases.Captured.make({
        money: extraction.money,
        counterparty: safeCounterparty(extraction.counterparty),
        categoryId,
      }),
  });

export const stageManualForwardOutcome = (
  input: Readonly<{
    user: UserId;
    receipt: string;
    outcome: EmailOutcome;
    storage: DurableObjectStorage;
  }>
): ReturnType<typeof stageNotice> =>
  stageNotice(
    input.user,
    Notice.cases.ManualForwardOutcome.make({
      receipt: input.receipt,
      text: manualForwardText(input.outcome),
      outcome: manualForwardResult(input.outcome),
    }),
    input.storage
  );

export const explainUnsupportedSender = Effect.fn(function* ({
  user,
  digest,
  storage,
}: Readonly<{
  user: UserId;
  digest: Sha256Digest;
  storage: DurableObjectStorage;
}>) {
  yield* withStoreCapacity("growth")(
    stageNotice(
      user,
      Notice.cases.UnsupportedSender.make({ digest, text: unsupportedSender }),
      storage
    )
  );
});

export const confirmGmailForwarding = Effect.fn(function* ({
  user,
  digest,
  confirmation,
  directory,
  storage,
}: Readonly<{
  user: UserId;
  digest: Sha256Digest;
  confirmation: URL;
  directory: LocalIngestionEnvironment["DIRECTORY"];
  storage: DurableObjectStorage;
}>) {
  const notice = Notice.cases.GmailForwardingVerified.make({
    digest,
  });

  const admitted = yield* admitNotice(user, notice);

  if (admitted !== "staged") return admitted === "repeated" ? "accepted" : "refused";
  const sql = yield* SqliteClient;
  const now = yield* Clock.currentTimeMillis;

  const reserved = yield* sql
    .withTransaction(chargeLocalProvider({ phase: "gmailConfirmation", units: 1 }, "user", now))
    .pipe(withStoreCapacity("growth"));

  if (!reserved) return "refused";

  if (!(yield* reserveSharedProviderSpend(directory, { phase: "gmailConfirmation", units: 1 }))) {
    return "refused";
  }

  const gmail = yield* GmailForwardingHttp;
  const confirmed = yield* Effect.result(gmail.confirm(confirmation));

  if (Result.isFailure(confirmed)) return yield* confirmed.failure;

  if (!confirmed.success) return "refused";
  const staged = yield* withStoreCapacity("growth")(stageNotice(user, notice, storage));

  return staged === "limited" ? "refused" : "accepted";
});
