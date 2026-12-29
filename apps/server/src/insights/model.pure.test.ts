import { Data, Result, Schema } from "effect";
import { expect, it } from "vitest";
import {
  ConfirmationDay,
  DeliveryEvidenceInput,
  InsightDeliveryDecision,
  InsightEvent,
  InsightGenerationInput,
  ProactivityMessageRole,
  RecurringDigestPayload,
  ReminderAnchorDate,
  ReminderCadence,
  ReminderStanding,
  WeeklyPeriods,
  WeeklyTiming,
} from "./model.pure";

const decoded = <Decoded, Encoded>(
  schema: Schema.Codec<Decoded, Encoded>,
  input: unknown
): Result.Result<unknown, Schema.SchemaError> => {
  const codec = Schema.toCodecJson(schema);

  return Result.map(Schema.decodeUnknownResult(codec)(input), Schema.encodeSync(codec));
};

const accepts = <Decoded, Encoded>(
  schema: Schema.Codec<Decoded, Encoded>,
  input: unknown
): boolean => Result.isSuccess(decoded(schema, input));

const problem = <Decoded, Encoded>(
  schema: Schema.Codec<Decoded, Encoded>,
  input: unknown
): string =>
  Result.match(decoded(schema, input), { onSuccess: () => "accepted", onFailure: String });

const money = (amount: string, currency = "COP"): Schema.Json => ({ amount, currency });

const group = (currency: string, inflow = "10", outflow = "9007199254740993.15"): Schema.Json => ({
  currency,
  inflow: money(inflow, currency),
  outflow: money(outflow, currency),
});

const generation = {
  kind: "weekly-summary",
  scheduleId: "20000000-0000-4000-8000-000000000001",
  scheduleVersion: 1,
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
  scheduledAt: "2026-10-12T23:00:00.000Z",
  moneyGroups: [group("COP"), group("USD", "0", "20.25")],
};

const event = {
  ...generation,
  id: "30000000-0000-4000-8000-000000000001",
  lifecycleState: "pending",
};

it("keeps seven proactive message roles, apart from the weekly summary", () => {
  const roles = [
    "budget-threshold",
    "manual-entry-reminder",
    "budget-offer",
    "recurring-offer",
    "reminder-offer",
    "reminder-question",
    "new-recurring-series",
  ];

  expect([...roles, "weekly-summary"].filter(Schema.is(ProactivityMessageRole))).toEqual(roles);
});

it("keeps an InsightEvent's exact amounts and its schedule version from 1", () => {
  expect(decoded(InsightEvent, event)).toEqual(Result.succeed(event));
  expect(accepts(InsightEvent, { ...event, scheduleVersion: 0 })).toBe(false);
});

it("generates an Insight from its event facts without identity or lifecycle", () => {
  expect(decoded(InsightGenerationInput, event)).toEqual(Result.succeed(generation));
});

it.each([
  { groups: [group("COP"), group("USD"), group("USD")], at: 'at ["moneyGroups"][2]["currency"]' },
  { groups: [group("USD"), group("COP")], at: 'at ["moneyGroups"][1]["currency"]' },
  {
    groups: [{ currency: "COP", inflow: money("1", "USD"), outflow: money("1") }],
    at: 'at ["moneyGroups"][0]["inflow"]["currency"]',
  },
  {
    groups: [{ currency: "COP", inflow: money("1"), outflow: money("1", "USD") }],
    at: 'at ["moneyGroups"][0]["outflow"]["currency"]',
  },
  { groups: [group("COP"), group("USD", "0", "0")], at: 'at ["moneyGroups"][1]' },
])("refuses inconsistent Currency groups $at", ({ groups, at }) => {
  expect(problem(InsightEvent, { ...event, moneyGroups: groups })).toContain(at);
});

it.each([
  { field: "channel", limit: 32 },
  { field: "provider", limit: 64 },
  { field: "providerMessageId", limit: 256 },
])("bounds the $field of delivery evidence at $limit characters", ({ field, limit }) => {
  const evidence = (length: number): Schema.Json => ({
    sentAt: "2026-10-12T23:00:00.000Z",
    channel: "whatsapp",
    provider: "kapso",
    providerMessageId: "wamid.1",
    [field]: "x".repeat(length),
  });

  expect(
    [limit, limit + 1].map((length) => accepts(DeliveryEvidenceInput, evidence(length)))
  ).toEqual([true, false]);
});

const Standing = Data.taggedEnum<typeof ReminderStanding.Encoded>();

const pausedAt = "2026-10-12T23:00:00.000Z";

it.each([
  { name: "Attentive", state: Standing.Attentive({ unanswered: 0 }), counts: [0, 1, 2] },
  { name: "QuestionPending", state: Standing.QuestionPending({ unanswered: 3 }), counts: [3] },
  {
    name: "QuestionDelivered",
    state: Standing.QuestionDelivered({ unanswered: 3 }),
    counts: [3, 4],
  },
  { name: "Paused", state: Standing.Paused({ unanswered: 5, pausedAt }), counts: [5] },
  { name: "undated Paused", state: Standing.Paused({ unanswered: 5, pausedAt: "" }), counts: [] },
])("allows $name only with $counts unanswered reminders", ({ state, counts }) => {
  expect(
    [-1, 0, 1, 2, 3, 4, 5, 6].filter((unanswered) =>
      accepts(ReminderStanding, { ...state, unanswered })
    )
  ).toEqual(counts);
});

const Decision = Data.taggedEnum<typeof InsightDeliveryDecision.Encoded>();

it("round-trips every reminder cadence and delivery decision", () => {
  const cadences = [
    { kind: "daily" },
    { kind: "weekdays" },
    { kind: "every-three-days", anchorDate: "2028-02-29" },
    { kind: "weekly", weekday: 0 },
    { kind: "weekly", weekday: 6 },
  ];

  const decisions = [
    Decision.Ready(),
    Decision.Deferred({ nextEligibleAt: "2026-10-12T14:00:00.000Z" }),
    Decision.Expired(),
  ];

  expect(cadences.map((cadence) => decoded(ReminderCadence, cadence))).toEqual(
    cadences.map((cadence) => Result.succeed(cadence))
  );
  expect(decisions.map((decision) => decoded(InsightDeliveryDecision, decision))).toEqual(
    decisions.map((decision) => Result.succeed(decision))
  );
  expect(accepts(ReminderCadence, { kind: "weekly", weekday: 7 })).toBe(false);
  expect(accepts(ReminderCadence, { kind: "every-three-days" })).toBe(false);
});

it("anchors reminders only to real, zero-padded calendar dates", () => {
  const dates = ["2028-02-29", "2026-02-29", "2026-04-31", "2026-4-01", "2026-04-1", "+2026-04-01"];

  expect(
    [...dates, "2026-04-01T00:00:00Z"].filter((date) => accepts(ReminderAnchorDate, date))
  ).toEqual(["2028-02-29"]);
  expect(
    Schema.toJsonSchemaDocument(ReminderAnchorDate).definitions.ReminderAnchorDate
  ).toMatchObject({ pattern: String.raw`^\d{4}-\d{2}-\d{2}$` });
});

it.each([
  {
    name: "adjacent weeks",
    from: "10-05",
    middle: "10-12",
    current: "10-12",
    to: "10-19",
    ok: true,
  },
  { name: "a gap", from: "10-05", middle: "10-11", current: "10-12", to: "10-19", ok: false },
  { name: "an overlap", from: "10-05", middle: "10-13", current: "10-12", to: "10-19", ok: false },
  {
    name: "an empty period",
    from: "10-05",
    middle: "10-12",
    current: "10-12",
    to: "10-12",
    ok: false,
  },
  {
    name: "a reversed period",
    from: "10-05",
    middle: "10-12",
    current: "10-12",
    to: "10-11",
    ok: false,
  },
])(
  "checks that reporting periods follow each other: $name",
  ({ from, middle, current, to, ok }) => {
    const at = (day: string): string => `2026-${day}T23:00:00.000Z`;

    expect(
      accepts(WeeklyPeriods, {
        previous: { from: at(from), toExclusive: at(middle) },
        current: { from: at(current), toExclusive: at(to) },
      })
    ).toBe(ok);
  }
);

it.each([
  { field: "weekday", last: 6 },
  { field: "hour", last: 23 },
  { field: "minute", last: 59 },
])("accepts a weekly $field from 0 to $last", ({ field, last }) => {
  expect(
    [-1, 0, last, last + 1].filter((value) =>
      accepts(WeeklyTiming, { weekday: 1, hour: 1, minute: 1, [field]: value })
    )
  ).toEqual([0, last]);
});

const day = {
  localDate: "2026-10-12",
  timeZone: "America/Bogota",
  from: "2026-10-12T05:00:00.000Z",
  toExclusive: "2026-10-13T05:00:00.000Z",
};

it.each([
  { changed: "nothing", input: {}, ok: true },
  { changed: "the date", input: { localDate: "2026-10-13" }, ok: false },
  { changed: "the zone", input: { timeZone: "America/Caracas" }, ok: false },
  { changed: "the opening midnight", input: { from: "2026-10-12T05:00:00.001Z" }, ok: false },
  {
    changed: "the closing midnight",
    input: { toExclusive: "2026-10-13T04:59:59.999Z" },
    ok: false,
  },
])("ties a ConfirmationDay to its local midnights when $changed changes", ({ input, ok }) => {
  expect(accepts(ConfirmationDay, { ...day, ...input })).toBe(ok);
});

const item = (
  id: number,
  changes: Partial<
    Readonly<Record<"counterparty" | "currency" | "amount" | "confirmedAt", string>>
  > = {}
): Schema.Json => ({
  confirmationId: `40000000-0000-4000-8000-00000000000${id}`,
  seriesId: `50000000-0000-4000-8000-00000000000${id}`,
  counterparty: changes.counterparty ?? "Netflix",
  money: money(changes.amount ?? "44900", changes.currency),
  cadence: { kind: "monthly" },
  confirmedAt: changes.confirmedAt ?? "2026-10-12T12:00:00.000Z",
});

it("keeps a digest's exact Money, ordered by Currency, then Counterparty, then id", () => {
  const digest = {
    confirmationDay: day,
    items: [
      item(8, { counterparty: "Agua", confirmedAt: day.from }),
      item(3, { amount: "9007199254740993.15" }),
      item(5, { confirmedAt: "2026-10-13T04:59:59.999Z" }),
      item(1, { counterparty: "Agua", currency: "USD" }),
    ],
  };

  expect(decoded(RecurringDigestPayload, digest)).toEqual(Result.succeed(digest));
});

it.each([
  { name: "no items", items: [] },
  { name: "a repeated confirmation", items: [item(1), item(1, { counterparty: "Spotify" })] },
  { name: "a zero amount", items: [item(1, { amount: "0" })] },
  {
    name: "a confirmation before its day",
    items: [item(1, { confirmedAt: "2026-10-12T04:59:59.999Z" })],
  },
  {
    name: "a confirmation at the end of its day",
    items: [item(1, { confirmedAt: day.toExclusive })],
  },
  { name: "Currencies out of order", items: [item(1, { currency: "USD" }), item(2)] },
  { name: "Counterparties out of order", items: [item(1), item(2, { counterparty: "Agua" })] },
  { name: "ids out of order", items: [item(2), item(1)] },
])("refuses a recurring digest with $name", ({ items }) => {
  expect(accepts(RecurringDigestPayload, { confirmationDay: day, items })).toBe(false);
});
