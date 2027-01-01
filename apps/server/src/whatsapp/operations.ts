import { type ReadonlyMoney, encodeMoneyAmount } from "~/kernel/money.pure";
import { listLaunchCategories } from "~/categories/decisions.pure";
import {
  type HostedDeliveryCorrelationToken,
  type InsightTemplateSender,
  type NoticeTemplateConfiguration,
  type NoticeTemplateSender,
  type ProactivityTemplateSender,
  type WeeklyQuestionSender,
  WhatsAppBatchTooLarge,
  type WhatsAppBusinessPhoneNumberId,
  type WhatsAppDelivery,
  WhatsAppDeliveryKey,
  type WhatsAppIdentityChangeEvent,
  type WhatsAppLifecycleAuthentication,
  type WhatsAppWebhookReceipt,
  maxWhatsAppDeliveryEvents,
} from "./declarations";
import {
  Context,
  DateTime,
  Effect,
  Array as EffectArray,
  Layer,
  Option,
  type Redacted,
  Schema,
} from "effect";
import type { HttpClient } from "effect/http";
import {
  type E164PhoneNumber,
  WhatsAppBusinessPortfolioId,
  type WhatsAppBusinessScopedUserId,
} from "~/identity/model.pure";
import { TranscriptText } from "~/agent/model.pure";
import {
  RawKapsoEnvelope,
  RawMetaEnvelope,
  authenticateAndDecodeKapsoBody,
  decodeLifecycleStatus,
  invalidKapsoPayload,
  projectEvent,
  projectHostedStatus,
  projectIdentityChange,
} from "~/whatsapp/internal/kapso-webhook";
import {
  makeWhatsAppDelivery,
  maximumReplyButtonBodyLength,
} from "~/whatsapp/internal/kapso-client";
import { buildInsightTemplateSender } from "~/whatsapp/internal/insight-template";
import { buildNoticeTemplateSender } from "~/whatsapp/internal/notice-template";
import { buildProactivityTemplateSender } from "~/whatsapp/internal/proactivity-template";
import { buildWeeklyQuestionSender } from "~/whatsapp/internal/weekly-question";
import { OutboundHttp, makeKapsoOutboundHttp } from "~/outbound-http/operations";

export const authenticateWhatsAppInbound = Effect.fn(function* (input: {
  readonly rawBody: Uint8Array;
  readonly secret: Redacted.Redacted<string>;
  readonly signature: string;
  readonly deliveryKey: string;
  readonly businessPortfolioId: string;
  readonly receivedAt: DateTime.Utc;
}) {
  const unknown = yield* authenticateAndDecodeKapsoBody(input);

  const deliveryKey = yield* Schema.decodeEffect(WhatsAppDeliveryKey)(input.deliveryKey).pipe(
    Effect.mapError(invalidKapsoPayload)
  );

  const businessPortfolioId = yield* Schema.decodeEffect(WhatsAppBusinessPortfolioId)(
    input.businessPortfolioId
  ).pipe(Effect.mapError(invalidKapsoPayload));

  const envelope = yield* Schema.decodeUnknownEffect(RawKapsoEnvelope)(unknown).pipe(
    Effect.mapError(invalidKapsoPayload)
  );

  const rawEvents = "data" in envelope ? envelope.data : [envelope];

  if (rawEvents.length > maxWhatsAppDeliveryEvents) {
    return yield* new WhatsAppBatchTooLarge();
  }

  const events = yield* Effect.forEach(
    rawEvents,
    (event) => projectEvent(event, businessPortfolioId, input.receivedAt),
    {
      concurrency: 1,
    }
  ).pipe(Effect.mapError(invalidKapsoPayload));

  const [first, ...rest] = events;

  return { deliveryKey, events: [first, ...rest] } satisfies WhatsAppWebhookReceipt;
});

export const authenticateHostedStatus = Effect.fn(function* (
  input: WhatsAppLifecycleAuthentication
) {
  const latest = yield* decodeLifecycleStatus(input);

  if (Option.isNone(latest)) return yield* invalidKapsoPayload("uncorrelated hosted status");

  return projectHostedStatus(latest.value);
});

export const authenticateDisclosureStatus = Effect.fn(function* (
  input: WhatsAppLifecycleAuthentication
) {
  const latest = yield* decodeLifecycleStatus(input);

  if (Option.isNone(latest)) return yield* invalidKapsoPayload("uncorrelated disclosure status");

  return { ...latest.value.evidence, businessPhoneNumberId: latest.value.businessPhoneNumberId };
});

export const authenticateIdentityChange = Effect.fn(function* (input: {
  readonly rawBody: Uint8Array;
  readonly secret: Redacted.Redacted<string>;
  readonly signature: string;
  readonly businessPortfolioId: string;
  readonly receivedAt: DateTime.Utc;
}) {
  const unknown = yield* authenticateAndDecodeKapsoBody(input);

  const businessPortfolioId = yield* Schema.decodeEffect(WhatsAppBusinessPortfolioId)(
    input.businessPortfolioId
  ).pipe(Effect.mapError(invalidKapsoPayload));

  const envelope = yield* Schema.decodeUnknownEffect(RawMetaEnvelope)(unknown).pipe(
    Effect.mapError(invalidKapsoPayload)
  );

  const messages = envelope.entry.flatMap((entry) =>
    entry.changes.flatMap((change) => change.value.messages ?? [])
  );

  if (messages.length > maxWhatsAppDeliveryEvents) return yield* new WhatsAppBatchTooLarge();

  const projected = yield* Effect.forEach(
    messages,
    (message) => projectIdentityChange(message, businessPortfolioId, input.receivedAt),
    { concurrency: 1 }
  );

  const changes: ReadonlyArray<WhatsAppIdentityChangeEvent> = EffectArray.getSomes(projected);

  return changes;
});

export const formatWhatsAppAmount = ({ amount }: ReadonlyMoney): string => {
  const [whole = "", fraction] = encodeMoneyAmount(amount).split(".");

  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ".")}${fraction === undefined ? "" : `,${fraction}`}`;
};

export const formatWhatsAppMoney = (money: ReadonlyMoney): string =>
  `${formatWhatsAppAmount(money)} ${money.currency === "COP" ? "pesos" : money.currency}`;

const months = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

export const formatWhatsAppMonth = (yearAndMonth: string): string => {
  const [year, month] = yearAndMonth.split("-");

  return `${months[Number(month) - 1]} de ${year}`;
};

export const formatWhatsAppDate = (date: string): string => {
  const [year, month, day] = date.split("-");

  return `${Number(day)} de ${formatWhatsAppMonth(`${year}-${month}`)}`;
};

export const formatWhatsAppLocalDate = ({
  date,
  timeZone,
}: Readonly<{ date: DateTime.Utc; timeZone: string }>): Option.Option<string> =>
  date.pipe(
    DateTime.setZoneNamed(timeZone),
    Option.map((local) => local.pipe(DateTime.formatIsoDate, formatWhatsAppDate))
  );

export const formatWhatsAppTimeZone = (zone: string): string =>
  zone === "America/Bogota" ? "Bogotá" : (zone.split("/").at(-1)?.replaceAll("_", " ") ?? zone);

const echoedTextLength = 40;

const linkLike = /:\/\/|^www\.|@|[\p{L}\p{N}-]\.\p{L}{2,}/iu;

export const formatWhatsAppWords = (text: string): string =>
  text
    .split(/\s+/u)
    .filter((word) => !linkLike.test(word))
    .join(" ")
    .replaceAll(/[*_~`\p{Cc}\p{Cf}]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

const echoedText = (text: string): string =>
  Array.from(formatWhatsAppWords(text)).slice(0, echoedTextLength).join("").trim();

export const formatWhatsAppCounterparty = (name: string): Option.Option<string> => {
  const echoed = echoedText(name);

  return /[\p{L}\p{N}]/u.test(echoed) ? Option.some(echoed) : Option.none();
};

export const quoteWhatsAppText = (text: string): string =>
  `«${text.replaceAll(/[«»\p{Cc}\p{Cf}]/gu, " ")}»`;

export const quoteUntrustedWhatsAppText = (text: string): string => {
  const shown = echoedText(text.replaceAll(/[«»\p{Cf}]/gu, " "));

  return quoteWhatsAppText(shown === text.trim() ? shown : `${shown}…`);
};

export const formatWhatsAppCategory = (id: string): Option.Option<string> =>
  Option.map(
    Option.fromUndefinedOr(listLaunchCategories().find((category) => category.id === id)),
    ({ label }) => label
  );

const maximumTextLength = 4096;

const longText = /\S[^]{2047,4095}(?=\n|$)|\S[^]{0,4095}(?=\s|$)|\S[^]{0,4094}[^\uD800-\uDBFF]/g;

const excerpt = /^[^]{1,200}/u;

const longReviewPrompt = (review: TranscriptText): TranscriptText =>
  TranscriptText.make(
    `Revisa arriba el detalle completo. ¿Confirmas estos cambios?\n\n${review.match(excerpt)?.[0].trimEnd() ?? ""}…`
  );

const messageParts = (text: TranscriptText, hasButton: boolean): ReadonlyArray<string> => {
  if (text.length <= (hasButton ? maximumReplyButtonBodyLength : maximumTextLength)) return [text];
  const parts = text.match(longText) ?? [];

  return hasButton ? [...parts, longReviewPrompt(text)] : parts;
};

export const makeHostedSender = ({
  apiKey,
  httpClient,
  sandboxPhoneNumberId,
}: Readonly<{
  apiKey: Redacted.Redacted<string>;
  httpClient: HttpClient.HttpClient;
  sandboxPhoneNumberId: Option.Option<string>;
}>) => {
  const client = makeWhatsAppDelivery({
    deliveryMode: "bsuid",
    sandboxPhoneNumberId,
    outboundHttp: makeKapsoOutboundHttp({ apiKey, httpClient }),
  });

  return ({
    recipient,
    sandboxPhone,
    businessPhoneNumberId,
    text,
    correlationToken,
    confirmation,
  }: Readonly<{
    recipient: WhatsAppBusinessScopedUserId;
    sandboxPhone: Option.Option<E164PhoneNumber>;
    businessPhoneNumberId: WhatsAppBusinessPhoneNumberId;
    text: TranscriptText;
    confirmation: Parameters<WhatsAppDelivery["sendText"]>[0]["confirmation"];
    correlationToken: HostedDeliveryCorrelationToken;
  }>): ReturnType<WhatsAppDelivery["sendText"]> =>
    Effect.gen(function* () {
      const contact = { businessPhoneNumberId, destination: { recipient, sandboxPhone } };
      const parts = messageParts(text, Option.isSome(confirmation));

      yield* Effect.forEach(
        parts.slice(0, -1),
        (part) =>
          client.sendText({
            ...contact,
            text: TranscriptText.make(part),
            opaqueCallbackData: Option.none(),
            confirmation: Option.none(),
          }),
        { discard: true }
      );

      return yield* client.sendText({
        ...contact,
        text: TranscriptText.make(parts.at(-1) ?? text),
        opaqueCallbackData: Option.some(correlationToken),
        confirmation,
      });
    });
};

export class HostedSender extends Context.Service<
  HostedSender,
  ReturnType<typeof makeHostedSender>
>()("@fidy/server/whatsapp/operations/HostedSender") {
  static readonly make = (
    input: Parameters<typeof makeHostedSender>[0]
  ): Effect.Effect<ReturnType<typeof makeHostedSender>> =>
    Effect.sync(() => makeHostedSender(input));

  static readonly layer = (
    input: Parameters<typeof makeHostedSender>[0]
  ): Layer.Layer<HostedSender> => Layer.effect(HostedSender, HostedSender.make(input));
}

type TemplateSendersService = Readonly<{
  insight: (configuration: unknown) => InsightTemplateSender;
  proactivity: (configuration: unknown) => ProactivityTemplateSender;
  weeklyQuestion: (configuration: unknown) => WeeklyQuestionSender;
  notice: (configuration: NoticeTemplateConfiguration) => NoticeTemplateSender;
}>;

export class TemplateSenders extends Context.Service<TemplateSenders, TemplateSendersService>()(
  "@fidy/server/whatsapp/operations/TemplateSenders"
) {
  static readonly make: Effect.Effect<TemplateSendersService, never, OutboundHttp> =
    OutboundHttp.pipe(
      Effect.service,
      Effect.map((outboundHttp) => ({
        insight: (configuration: unknown) =>
          buildInsightTemplateSender({ configuration, outboundHttp }),
        proactivity: (configuration: unknown) =>
          buildProactivityTemplateSender({ configuration, outboundHttp }),
        weeklyQuestion: (configuration: unknown) =>
          buildWeeklyQuestionSender({ configuration, outboundHttp }),
        notice: (configuration: NoticeTemplateConfiguration) =>
          buildNoticeTemplateSender({ configuration, outboundHttp }),
      }))
    );

  static readonly layer: Layer.Layer<TemplateSenders, never, OutboundHttp> = Layer.effect(
    this,
    this.make
  );
}
