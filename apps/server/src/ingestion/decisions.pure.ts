import {
  Array as Arr,
  BigDecimal,
  Data,
  DateTime,
  Match,
  Option,
  Predicate,
  Schema,
  type Types,
} from "effect";
import { allowancePeriod } from "~/quotas/decisions.pure";
import type { AccessTier } from "~/access-tier/model.pure";
import { Currency, Money, encodeMoneyAmount } from "~/kernel/money.pure";
import type { CapturedInterpretationContext } from "~/interpretation-evidence/model.pure";
import { Counterparty, TransactionExtraction } from "~/transactions/model.pure";
import {
  type AuthenticatableSender,
  type ByteView,
  type CaptureInterpretation,
  type CaptureInterpretationEvidence,
  type CaptureInterpretationInput,
  type CaptureOccurrence,
  type CaptureProposal,
  type EmailAuthenticationClaim,
  type EmailForwardingSetupStep,
  type ReceiptReading,
  ReviewDraft,
  type SupportedSender,
  captureInterpretationRevision,
  forwardedEmailOutstandingCap,
  freeForwardedEmailCap,
  freeForwardedEmailDeferredCap,
  freeMediaSubmissionCap,
  googleForwardingSender,
  supportedSenders,
} from "./model.pure";
import {
  findGmailConfirmation,
  findQuotedSender,
  findSupportedSender,
  parseMailbox,
} from "~/ingestion/internal/email-admission.pure";
import { readSignedMessage } from "~/ingestion/internal/dkim.pure";

export { isGmailConfirmation } from "~/ingestion/internal/email-admission.pure";

export { parseDkimPublicKey } from "~/ingestion/internal/dkim.pure";

export { bogotaAllowancePeriod as emailAllowancePeriod };

const earliestPlausibleYear = 2000;

const captureDateParts = (
  source: Types.ExtractTag<CaptureOccurrence, "LocalDate">
): Readonly<DateTime.DateTime.Parts> => {
  const [year = 0, month = 0, day = 0] = source.date.split("-").map(Number);

  const [hour = 0, minute = 0, second = 0] = Option.getOrElse(source.time, () => "00:00:00")
    .split(":")
    .map(Number);

  return { year, month, day, hour, minute, second, millisecond: 0 };
};

const sameCalendarParts = (
  actual: Readonly<DateTime.DateTime.PartsWithWeekday>,
  expected: Readonly<DateTime.DateTime.Parts>
): boolean =>
  actual.year === expected.year &&
  actual.month === expected.month &&
  actual.day === expected.day &&
  actual.hour === expected.hour &&
  actual.minute === expected.minute &&
  actual.second === expected.second;

const captureOccurrence = (
  occurrence: Option.Option<CaptureOccurrence>,
  context: CapturedInterpretationContext,
  submittedAt: DateTime.Utc
): Option.Option<DateTime.Utc> =>
  Option.match(occurrence, {
    onNone: () => Option.some(submittedAt),
    onSome: Match.type<CaptureOccurrence>().pipe(
      Match.tag("Instant", (source) => Option.some(source.value)),
      Match.tag("LocalDate", (source) => localCaptureOccurrence(source, context)),
      Match.exhaustive
    ),
  });

const localCaptureOccurrence = (
  source: Types.ExtractTag<CaptureOccurrence, "LocalDate">,
  context: CapturedInterpretationContext
): Option.Option<DateTime.Utc> => {
  const parts = captureDateParts(source);

  if (parts.year < earliestPlausibleYear) return Option.none();

  const date = DateTime.makeZoned(parts, {
    timeZone: context.timeZone,
    adjustForTimeZone: true,
    disambiguation: "reject",
  });

  if (Option.isNone(date)) return Option.none();

  return sameCalendarParts(DateTime.toParts(date.value), parts)
    ? date.value.pipe(DateTime.toUtc, Option.some)
    : Option.none();
};

type SingleCaptureProposal = Types.ExtractTag<CaptureProposal, "SingleMovement">;

const Interpretation = Data.taggedEnum<CaptureInterpretation>();

const Occurrence = Data.taggedEnum<CaptureOccurrence>();

const captureEvidence = ({
  currency,
  occurrence,
}: SingleCaptureProposal): CaptureInterpretationEvidence => ({
  currencyBasis: Option.isSome(currency) ? "explicit" : "default",
  dateBasis: Option.isSome(occurrence) ? "explicit" : "submission-date-default",
  revision: captureInterpretationRevision,
});

const proposedCurrency = ({ currency }: SingleCaptureProposal): Option.Option<Currency> =>
  Option.match(currency, {
    onNone: () => Option.some(Currency.make("COP")),
    onSome: Schema.decodeUnknownOption(Currency),
  });

const interpretSingleCapture = (
  proposal: SingleCaptureProposal,
  input: CaptureInterpretationInput
): CaptureInterpretation => {
  if (Option.isNone(proposal.amount) || Option.isNone(proposal.direction)) {
    return Interpretation.NeedsReview({ reason: "missing-required-fact" });
  }

  const money = Option.all({ amount: proposal.amount, currency: proposedCurrency(proposal) }).pipe(
    Option.flatMap(Money.makeOption)
  );

  if (Option.isNone(money)) {
    return Interpretation.NeedsReview({ reason: "canonical-validation-failed" });
  }

  const occurrence = captureOccurrence(proposal.occurrence, input.context, input.submittedAt);

  if (Option.isNone(occurrence) || DateTime.isGreaterThan(occurrence.value, input.now)) {
    return Interpretation.NeedsReview({ reason: "invalid-occurrence" });
  }

  const occurredAt = occurrence.value;

  const extraction = TransactionExtraction.makeOption({
    money: money.value,
    direction: proposal.direction.value,
    counterparty: proposal.counterparty,
    occurredAt,
  });

  if (Option.isNone(extraction)) {
    return Interpretation.NeedsReview({ reason: "canonical-validation-failed" });
  }

  return Interpretation.Extracted({
    extraction: extraction.value,
    evidence: captureEvidence(proposal),
  });
};

export const interpretCapture = (input: CaptureInterpretationInput): CaptureInterpretation =>
  Match.value(input.proposal).pipe(
    Match.tagsExhaustive({
      Unparseable: () => Interpretation.NeedsReview({ reason: "unparseable-material" }),
      MultipleMovements: () => Interpretation.NeedsReview({ reason: "multiple-movements" }),
      SingleMovement: (proposal) => interpretSingleCapture(proposal, input),
    })
  );

const Proposal = Data.taggedEnum<CaptureProposal>();

const mayGroupThousands = /[.]\d{3}$/u;

export const proposeReceiptCapture = (reading: ReceiptReading): CaptureProposal => {
  if (reading.outcome === "multiple") return Proposal.MultipleMovements();

  if (reading.outcome === "unreadable") return Proposal.Unparseable();

  return Proposal.SingleMovement({
    amount: Option.fromNullOr(reading.amount).pipe(
      Option.filter((amount) => !mayGroupThousands.test(amount)),
      Option.flatMap(BigDecimal.fromString)
    ),
    currency: Option.fromNullOr(reading.currency),
    direction: Option.fromNullOr(reading.direction),
    counterparty: Schema.decodeUnknownOption(Counterparty)(reading.counterparty?.trim()),
    occurrence: Option.fromNullOr(reading.date).pipe(
      Option.map((date) =>
        Occurrence.LocalDate({
          date,
          time: Option.map(Option.fromNullOr(reading.time), (time) => `${time}:00`),
        })
      )
    ),
  });
};

export const captureReviewDraft = ({
  proposal,
  context,
  submittedAt,
}: Omit<CaptureInterpretationInput, "now">): Option.Option<ReviewDraft> => {
  if (!Predicate.isTagged(proposal, "SingleMovement")) return Option.none();

  const { amount, direction, counterparty, occurrence } = proposal;

  return Option.some({
    amount: amount.pipe(
      Option.map(encodeMoneyAmount),
      Option.map(reviewText),
      Option.getOrElse(() => "")
    ),
    currency: proposedCurrency(proposal),
    direction,
    counterparty: Option.getOrElse(counterparty, () => ""),
    occurredAt: Option.match(captureOccurrence(occurrence, context, submittedAt), {
      onNone: () => "",
      onSome: DateTime.formatIso,
    }),
    categoryId: Option.none(),
    userProvidedFields: [],
  });
};

type AllowanceWindow = Readonly<{ from: DateTime.Utc; toExclusive: DateTime.Utc }>;

const bogotaAllowancePeriod = (now: DateTime.Utc): AllowanceWindow => {
  const period = allowancePeriod(now);

  return { from: period.startsAt, toExclusive: period.resetsAt };
};

export type MediaAdmissionDecision = Data.TaggedEnum<{
  Admit: { readonly consumesFreeAllowance: boolean; readonly remaining: Option.Option<number> };
  QuotaExhausted: { readonly resetsAt: DateTime.Utc };
}>;

export const MediaAdmissionDecision = Data.taggedEnum<MediaAdmissionDecision>();

export const decideMediaAdmission = (
  input: Readonly<{
    access: AccessTier;
    consumed: number;
    now: DateTime.Utc;
  }>
): MediaAdmissionDecision => {
  if (input.access === "pro") {
    return MediaAdmissionDecision.Admit({ consumesFreeAllowance: false, remaining: Option.none() });
  }

  if (input.consumed >= freeMediaSubmissionCap) {
    return MediaAdmissionDecision.QuotaExhausted({
      resetsAt: bogotaAllowancePeriod(input.now).toExclusive,
    });
  }

  return MediaAdmissionDecision.Admit({
    consumesFreeAllowance: true,
    remaining: Option.some(freeMediaSubmissionCap - input.consumed - 1),
  });
};

export type EmailAdmission = Data.TaggedEnum<{
  AutomaticForward: { readonly sender: SupportedSender };
  GmailForwardingVerification: { readonly confirmation: URL };
  ManualForward: { readonly sender: SupportedSender };
  UnsupportedManualForward: {};
  Refused: {};
}>;

export const EmailAdmission = Data.taggedEnum<EmailAdmission>();

const fnv1aOffsetBasis = 0x811c9dc5;

const fnv1aPrime = 0x01000193;

const hexadecimalBase = 16;

const fnv1aHexLength = 8;

const fnv1aHex = (text: string): string => {
  let hash = fnv1aOffsetBasis;

  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, fnv1aPrime) >>> 0;
  }

  return hash.toString(hexadecimalBase).padStart(fnv1aHexLength, "0");
};

export const gmailForwardingFilterCriteria = `from:(${supportedSenders.join(" OR ")})`;

export const gmailForwardingFilterRevision = `senders-${fnv1aHex(gmailForwardingFilterCriteria.toLowerCase())}`;

export const emailForwardingSetupSteps = [
  {
    id: "add-forwarding-address",
    instruction:
      "In Gmail on a computer, open Configuración, Ver toda la configuración, Reenvío y correo POP/IMAP, and add the User's Forwarding address with Agregar una dirección de reenvío. Never enable Reenviar una copia del correo entrante, which would forward every email.",
  },
  {
    id: "await-verification",
    instruction:
      "Gmail emails a verification request to the Forwarding address and Fidy confirms it automatically, staging a Notice. Wait until this query reports verification-confirmed before creating the filter.",
  },
  {
    id: "create-filter",
    instruction:
      "Create the Gmail filter with the exact criteria above and the action Reenviarlo a the Forwarding address, so new emails from the supported senders reach Fidy through Automatic forwarding.",
  },
] as const satisfies ReadonlyArray<EmailForwardingSetupStep>;

const authenticatableSender = (address: string): Option.Option<AuthenticatableSender> =>
  address.toLowerCase() === googleForwardingSender
    ? Option.some(googleForwardingSender)
    : findSupportedSender(address);

export const claimEmailAuthentication = ({
  raw,
  now,
}: Readonly<{ raw: ByteView; now: number }>): Option.Option<EmailAuthenticationClaim> =>
  Option.gen(function* () {
    const message = yield* readSignedMessage({ raw, addressOf: parseMailbox });
    const sender = yield* Option.flatMap(message.from, authenticatableSender);
    const domain = sender.slice(sender.lastIndexOf("@") + 1).toLowerCase();
    const verifications = message.verifications(domain, now);

    if (!Arr.isReadonlyArrayNonEmpty(verifications)) return yield* Option.none();

    return { sender, verifications };
  });

const gmailVerification = (confirmation: Option.Option<URL>): EmailAdmission =>
  Option.isSome(confirmation)
    ? EmailAdmission.GmailForwardingVerification({ confirmation: confirmation.value })
    : EmailAdmission.Refused();

export const decideEmailAdmission = (
  email: Readonly<{
    text: Option.Option<string>;
    html: Option.Option<string>;
    authenticated: Option.Option<AuthenticatableSender>;
  }>
): EmailAdmission =>
  Option.match(email.authenticated, {
    onNone: () =>
      Option.match(findQuotedSender(email), {
        onNone: () => EmailAdmission.Refused(),
        onSome: (quoted) =>
          Option.match(findSupportedSender(quoted), {
            onNone: () => EmailAdmission.UnsupportedManualForward(),
            onSome: (sender) => EmailAdmission.ManualForward({ sender }),
          }),
      }),
    onSome: (sender) =>
      sender === googleForwardingSender
        ? gmailVerification(findGmailConfirmation(email))
        : EmailAdmission.AutomaticForward({ sender }),
  });

export type ForwardedEmailProviderFailureReason =
  | "provider-unavailable"
  | "invalid-provider-response"
  | "resource-limit";

type ForwardedEmailProviderFailureIssue = Readonly<{ path: ""; message: string }>;

export const describeForwardedEmailProviderFailure = (
  reason: ForwardedEmailProviderFailureReason
): ForwardedEmailProviderFailureIssue => ({
  path: "",
  message: `Email retrieval stopped safely: ${reason}.`,
});

export type DeferredForwardedEmailActivation = Data.TaggedEnum<{
  Activate: { readonly consumesFreeAllowance: boolean };
  RemainDeferred: { readonly resumeAt: DateTime.Utc };
}>;

export const DeferredForwardedEmailActivation = Data.taggedEnum<DeferredForwardedEmailActivation>();

type DecideDeferredForwardedEmailActivation = (input: {
  readonly access: AccessTier;
  readonly consumed: number;
  readonly now: DateTime.Utc;
  readonly resumeAt: DateTime.Utc;
  readonly nextResumeAt: DateTime.Utc;
}) => DeferredForwardedEmailActivation;

export const decideDeferredForwardedEmailActivation: DecideDeferredForwardedEmailActivation = (
  input
) => {
  if (input.access === "pro") {
    return DeferredForwardedEmailActivation.Activate({ consumesFreeAllowance: false });
  }

  if (DateTime.Order(input.resumeAt, input.now) <= 0 && input.consumed < freeForwardedEmailCap) {
    return DeferredForwardedEmailActivation.Activate({ consumesFreeAllowance: true });
  }

  return DeferredForwardedEmailActivation.RemainDeferred({
    resumeAt: DateTime.Order(input.resumeAt, input.now) <= 0 ? input.nextResumeAt : input.resumeAt,
  });
};

export const forwardedEmailAllowanceRemaining = (input: {
  readonly access: AccessTier;
  readonly consumed: number;
}): Option.Option<number> =>
  input.access === "pro"
    ? Option.none()
    : Option.some(Math.max(0, freeForwardedEmailCap - input.consumed));

type DecideForwardedEmailAdmission = (input: {
  readonly access: AccessTier;
  readonly consumed: number;
  readonly deferred: number;
  readonly outstanding: number;
}) => Readonly<{
  status: "queued" | "deferred" | "backlog-full";
  remaining: Option.Option<number>;
}>;

export const decideForwardedEmailAdmission: DecideForwardedEmailAdmission = (input) => {
  if (input.outstanding >= forwardedEmailOutstandingCap) {
    return {
      status: "backlog-full",
      remaining: input.access === "pro" ? Option.none() : Option.some(0),
    };
  }

  if (input.access === "pro") return { status: "queued", remaining: Option.none() };

  if (input.consumed >= freeForwardedEmailCap) {
    return {
      status: input.deferred >= freeForwardedEmailDeferredCap ? "backlog-full" : "deferred",
      remaining: Option.some(0),
    };
  }

  return {
    status: "queued",
    remaining: Option.some(Math.max(0, freeForwardedEmailCap - input.consumed - 1)),
  };
};

const redactionEmail = "\uE000";

const redactionMoney = "\uE001";

const redactionDigits = "\uE002";

const redactionText = "\uE003";

export const redactEmailCandidate = (content: string): string =>
  content
    .replace(/[\uE000-\uE003]/gu, "")
    .replace(
      /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu,
      redactionEmail
    )
    .replace(/(?:[$€£]|COP\s*\$?)\s*\d[\d.,]*/giu, redactionMoney)
    .replace(/\b\d+\b/gu, redactionDigits)
    .replace(/\p{L}+/gu, redactionText)
    .replaceAll(redactionEmail, "[EMAIL]")
    .replaceAll(redactionMoney, "[MONEY]")
    .replaceAll(redactionDigits, "[DIGITS]")
    .replaceAll(redactionText, "[TEXT]");

const reviewText = (value: string): string =>
  Option.getOrElse(Schema.decodeOption(ReviewDraft.fields.amount)(value), () => "");
