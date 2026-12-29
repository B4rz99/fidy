import { BigDecimal, Cause, DateTime, Exit, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { TelemetryHttpStatus } from "~/observability/declarations";
import { RecurringDigestReport } from "~/insights/model.pure";
import { InsightTemplateUnavailable, WhatsAppSendFailed } from "~/whatsapp/declarations";
import { WhatsAppProviderMessageId } from "~/provider-evidence/model.pure";
import { disclosureWindowAt } from "./category-window";
import { activeChoiceText } from "./local-reminder-choice";
import { presentation, sortedDigestItems } from "./recurring-presentation";
import { sendEvidence } from "./weekly-execution";

const decodeReport = Schema.decodeUnknownSync(Schema.toCodecJson(RecurringDigestReport));

const eventId = "30000000-0000-4000-8000-000000000001";

const report = (
  items: ReadonlyArray<readonly [counterparty: string, amount: string, currency: string]>
): RecurringDigestReport =>
  decodeReport({
    insightEventId: eventId,
    serviceMarket: "CO",
    locale: "es-CO",
    scheduledAt: "2026-10-13T14:00:00.000Z",
    expiresAt: "2026-10-14T14:00:00.000Z",
    payload: {
      confirmationDay: {
        localDate: "2026-10-12",
        timeZone: "America/Bogota",
        from: "2026-10-12T05:00:00.000Z",
        toExclusive: "2026-10-13T05:00:00.000Z",
      },
      items: items.map(([counterparty, amount, currency], index) => ({
        confirmationId: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        seriesId: `50000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        counterparty,
        money: { amount, currency },
        cadence: { kind: "monthly" },
        confirmedAt: "2026-10-12T12:00:00.000Z",
      })),
    },
  });

const heading =
  "Nuevos patrones históricos de cargos recurrentes del 2026-10-12. No indica que sigan activos.";

it("lists every recurring charge, or links to the report when they do not fit", () => {
  expect(
    presentation(
      report([
        ["Netflix", "44900.5", "COP"],
        ["Spotify", "12", "USD"],
      ])
    )
  ).toBe(`${heading} Netflix: 44900.5 COP; mensual. Spotify: 12 USD; mensual.`);

  const many = Array.from(
    { length: 60 },
    (_, index) => [`Comercio ${index + 10}`, "10", "COP"] as const
  );

  expect(presentation(report(many))).toBe(
    `${heading} 60 patrones. Informe completo: https://app.fidyapp.com/insights/recurring/${eventId}`
  );
});

it("sorts recurring charges by Currency, then Counterparty, then confirmation", () => {
  const sorted = report([
    ["Netflix", "9", "COP"],
    ["Netflix", "10", "COP"],
    ["Spotify", "2", "COP"],
    ["Agua", "1", "USD"],
  ]).payload.items;

  const [first, second, third, fourth] = sorted;

  expect(
    sortedDigestItems([fourth, second, third, first].filter((item) => item !== undefined)).map(
      ({ money }) => BigDecimal.format(money.amount)
    )
  ).toEqual(["9", "10", "2", "1"]);
});

it.each([
  { text: " Reactivar el resumen semanal ", choice: true },
  { text: "Activar alertas de presupuesto", choice: true },
  { text: "SÍ", choice: true },
  { text: "Desactivar", choice: true },
  { text: `weekly:${eventId}:decline`, choice: true },
  { text: `p:budget-threshold:${eventId}:revoke`, choice: true },
  { text: "Activar otra cosa", choice: false },
  { text: "Sí, gracias", choice: false },
  { text: `p:weekly-summary:${eventId}:accept`, choice: false },
])("reads «$text» as a choice: $choice", ({ text, choice }) => {
  expect(activeChoiceText(text)).toBe(choice);
});

const failed = (deliveryCertainty: "ambiguous" | "rejected"): WhatsAppSendFailed =>
  new WhatsAppSendFailed({
    safeReason: "provider_unavailable",
    deliveryCertainty,
    automaticRetry: false,
    responseStatus: Option.none(),
  });

it("trusts a send only when the provider named the message", () => {
  const providerMessageId = WhatsAppProviderMessageId.make("wamid.1");

  const accepted = Exit.succeed({
    messageEvidence: { channel: "whatsapp", provider: "kapso", providerMessageId },
    sentAt: DateTime.makeUnsafe("2026-10-12T15:00:00.000Z"),
    responseStatus: TelemetryHttpStatus.make(200),
  } as const);

  expect(sendEvidence(accepted)).toEqual({
    certainty: "accepted",
    providerMessageId: Option.some(providerMessageId),
  });

  expect(
    [
      Exit.fail(failed("ambiguous")),
      Exit.fail(failed("rejected")),
      Exit.fail(new InsightTemplateUnavailable({ cause: "fixture" })),
      Exit.failCause(Cause.interrupt()),
      Exit.die("fixture"),
    ].map((exit) => sendEvidence(exit))
  ).toEqual(
    ["ambiguous", "rejected", "rejected", "ambiguous", "ambiguous"].map((certainty) => ({
      certainty,
      providerMessageId: Option.none(),
    }))
  );
});

it.each([
  { now: "2026-10-15T13:59:59.999Z", offered: "2026-10-15T14:00:00.000Z" },
  { now: "2026-10-15T14:00:00.000Z", offered: "2026-10-15T14:00:00.000Z" },
  { now: "2026-10-15T23:59:59.999Z", offered: "2026-10-15T23:59:59.999Z" },
  { now: "2026-10-16T00:00:00.000Z", offered: "2026-10-16T14:00:00.000Z" },
])("offers at $offered in Bogotá when asked at $now", ({ now, offered }) => {
  expect(disclosureWindowAt(Date.parse(now))).toBe(Date.parse(offered));
});
