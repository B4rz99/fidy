import { Data, DateTime, Effect, Exit } from "effect";
import { expect, it } from "vitest";
import { IanaTimeZone } from "~/kernel/context.pure";
import {
  budgetAlertDeadline,
  captureConfirmationDay,
  decideInsightDelivery,
  insightDeliveryDeadline,
  latestReminderOccurrence,
  latestWeeklyOccurrence,
  nextReminderOccurrence,
  nextWeeklyOccurrence,
  recurringDigestTiming,
  transitionInsight,
  weeklyPeriods,
} from "./decisions.pure";
import {
  type InsightDeliveryDecision,
  type InsightLifecycleState,
  InvalidInsightTransition,
  type ReminderCadence,
} from "./model.pure";

const utc = (instant: string): DateTime.Utc => DateTime.makeUnsafe(instant);

const bogota = IanaTimeZone.make("America/Bogota");

const newYork = IanaTimeZone.make("America/New_York");

const apia = IanaTimeZone.make("Pacific/Apia");

it.each([
  {
    zone: bogota,
    at: "2026-10-13T04:59:59.999Z",
    date: "2026-10-12",
    from: "2026-10-12T05:00Z",
    to: "2026-10-13T05:00Z",
  },
  {
    zone: newYork,
    at: "2026-10-12T04:00:00Z",
    date: "2026-10-12",
    from: "2026-10-12T04:00Z",
    to: "2026-10-13T04:00Z",
  },
  {
    zone: newYork,
    at: "2026-03-08T12:00:00Z",
    date: "2026-03-08",
    from: "2026-03-08T05:00Z",
    to: "2026-03-09T04:00Z",
  },
  {
    zone: newYork,
    at: "2026-11-01T12:00:00Z",
    date: "2026-11-01",
    from: "2026-11-01T04:00Z",
    to: "2026-11-02T05:00Z",
  },
])("captures the whole local day $date in $zone", ({ zone, at, date, from, to }) => {
  expect(captureConfirmationDay({ confirmedAt: utc(at), timeZone: zone })).toEqual({
    localDate: date,
    timeZone: zone,
    from: utc(from),
    toExclusive: utc(to),
  });
});

it("schedules a digest for 09:00 local on the next day and expires it 24 hours later", () => {
  const day = captureConfirmationDay({ confirmedAt: utc("2026-03-07T20:00Z"), timeZone: newYork });

  expect(recurringDigestTiming(day)).toEqual({
    scheduledAt: utc("2026-03-08T13:00Z"),
    expiresAt: utc("2026-03-09T13:00Z"),
  });
});

const evening = { hour: 18, minute: 5 };

const everyThreeDays = (anchorDate: string): ReminderCadence => ({
  kind: "every-three-days",
  anchorDate,
});

it.each<{
  name: string;
  cadence: ReminderCadence;
  zone: IanaTimeZone;
  previous: string;
  next: string;
}>([
  {
    name: "daily, weekends included",
    cadence: { kind: "daily" },
    zone: bogota,
    previous: "2026-10-16T23:05Z",
    next: "2026-10-17T23:05Z",
  },
  {
    name: "on weekdays",
    cadence: { kind: "weekdays" },
    zone: bogota,
    previous: "2026-10-16T23:05Z",
    next: "2026-10-19T23:05Z",
  },
  {
    name: "weekly on its weekday",
    cadence: { kind: "weekly", weekday: 3 },
    zone: bogota,
    previous: "2026-10-14T23:05Z",
    next: "2026-10-21T23:05Z",
  },
  {
    name: "every three days across a month end",
    cadence: everyThreeDays("2026-01-27"),
    zone: bogota,
    previous: "2026-01-30T23:05Z",
    next: "2026-02-02T23:05Z",
  },
  {
    name: "every three days across a daylight-saving change",
    cadence: everyThreeDays("2026-03-06"),
    zone: newYork,
    previous: "2026-03-06T23:05Z",
    next: "2026-03-09T22:05Z",
  },
  {
    name: "every three days across a skipped date",
    cadence: everyThreeDays("2011-12-28"),
    zone: apia,
    previous: "2011-12-29T04:05Z",
    next: "2011-12-31T04:05Z",
  },
])("reminds $name", ({ cadence, zone, previous, next }) => {
  const schedule = { cadence, timing: evening, timeZone: zone };
  const occurrence = utc(next);
  const justBefore = DateTime.subtract(occurrence, { milliseconds: 1 });

  expect(nextReminderOccurrence({ ...schedule, after: utc(previous) })).toEqual(occurrence);
  expect(nextReminderOccurrence({ ...schedule, after: justBefore })).toEqual(occurrence);
  expect(latestReminderOccurrence({ ...schedule, atOrBefore: justBefore })).toEqual(utc(previous));
  expect(latestReminderOccurrence({ ...schedule, atOrBefore: occurrence })).toEqual(occurrence);
  expect(
    latestReminderOccurrence({
      ...schedule,
      atOrBefore: DateTime.add(occurrence, { milliseconds: 59_999 }),
    })
  ).toEqual(occurrence);
});

it("finds the weekly occurrence strictly after an instant and the latest one missed", () => {
  const schedule = { timing: { weekday: 0, hour: 18, minute: 30 }, timeZone: newYork };
  const previous = utc("2026-03-01T23:30Z");
  const occurrence = utc("2026-03-08T22:30Z");
  const justBefore = DateTime.subtract(occurrence, { milliseconds: 1 });

  expect(nextWeeklyOccurrence({ ...schedule, after: previous })).toEqual(occurrence);
  expect(nextWeeklyOccurrence({ ...schedule, after: justBefore })).toEqual(occurrence);
  expect(latestWeeklyOccurrence({ ...schedule, atOrBefore: justBefore })).toEqual(previous);
  expect(latestWeeklyOccurrence({ ...schedule, atOrBefore: occurrence })).toEqual(occurrence);
});

it("compares seven local days with the seven before across a daylight-saving change", () => {
  const scheduledAt = utc("2026-03-08T22:00Z");

  expect(weeklyPeriods({ scheduledAt, timeZone: newYork })).toEqual({
    current: { from: utc("2026-03-01T23:00Z"), toExclusive: scheduledAt },
    previous: { from: utc("2026-02-22T23:00Z"), toExclusive: utc("2026-03-01T23:00Z") },
  });
});

it.each([
  { limit: "2026-10-31T12:00:00.001Z", deadline: "2026-10-31T12:00:00.000Z" },
  { limit: "2026-10-31T05:00:00.000Z", deadline: "2026-10-31T05:00:00.000Z" },
])("expires at $deadline when the next limit is $limit", ({ limit, deadline }) => {
  const start = utc("2026-10-30T12:00:00.000Z");

  expect(budgetAlertDeadline({ detectedAt: start, monthEnd: utc(limit) })).toEqual(utc(deadline));
  expect(insightDeliveryDeadline({ scheduledAt: start, nextScheduledAt: utc(limit) })).toEqual(
    utc(deadline)
  );
});

const Delivery = Data.taggedEnum<InsightDeliveryDecision>();

const ready = Delivery.Ready();

const expired = Delivery.Expired();

const deferred = (until: string): InsightDeliveryDecision =>
  Delivery.Deferred({ nextEligibleAt: utc(until) });

it.each([
  {
    name: "before opening",
    now: "2026-10-12T13:59:59.999Z",
    window: deferred("2026-10-12T14:00:00.000Z"),
  },
  { name: "at opening", now: "2026-10-12T14:00:00.000Z", window: ready },
  { name: "just before closing", now: "2026-10-12T23:59:59.999Z", window: ready },
  {
    name: "at closing",
    now: "2026-10-13T00:00:00.000Z",
    window: deferred("2026-10-13T14:00:00.000Z"),
  },
  {
    name: "after local midnight",
    now: "2026-10-13T06:07:08.009Z",
    window: deferred("2026-10-13T14:00:00.000Z"),
  },
  {
    name: "before its schedule",
    now: "2026-10-12T14:00:00.000Z",
    scheduledAt: "2026-10-12T16:30:12.345Z",
    window: deferred("2026-10-12T16:30:12.345Z"),
  },
  {
    name: "scheduled within the opening hour",
    now: "2026-10-12T13:00:00.000Z",
    scheduledAt: "2026-10-12T14:30:00.000Z",
    window: deferred("2026-10-12T14:30:00.000Z"),
  },
  {
    name: "at expiry",
    now: "2026-10-12T15:00:00.000Z",
    expiresAt: "2026-10-12T15:00:00.000Z",
    window: expired,
  },
  {
    name: "when the next opening is the expiry",
    now: "2026-10-12T13:00:00.000Z",
    expiresAt: "2026-10-12T14:00:00.000Z",
    window: expired,
  },
  {
    name: "when the next opening is just before expiry",
    now: "2026-10-12T13:00:00.000Z",
    expiresAt: "2026-10-12T14:00:00.001Z",
    window: deferred("2026-10-12T14:00:00.000Z"),
  },
])("decides delivery in Bogotá $name", ({ now, scheduledAt, expiresAt, window }) => {
  const decision = decideInsightDelivery({
    now: utc(now),
    scheduledAt: utc(scheduledAt ?? "2026-10-12T12:00:00.000Z"),
    expiresAt: utc(expiresAt ?? "2026-10-14T12:00:00.000Z"),
    timeZone: bogota,
  });

  expect(decision).toEqual(window);
});

it.each<{ current: InsightLifecycleState; allowed: ReadonlyArray<InsightLifecycleState> }>([
  { current: "pending", allowed: ["delivered", "read", "dismissed"] },
  { current: "delivered", allowed: ["read", "dismissed"] },
  { current: "read", allowed: ["dismissed"] },
  { current: "dismissed", allowed: [] },
])("moves a $current Insight only to $allowed", ({ current, allowed }) => {
  const targets: ReadonlyArray<InsightLifecycleState> = [
    "pending",
    "delivered",
    "read",
    "dismissed",
  ];

  expect(
    targets.map((target) => Effect.runSyncExit(transitionInsight({ current, target })))
  ).toStrictEqual(
    targets.map((target) =>
      allowed.includes(target)
        ? Exit.succeed(target)
        : Exit.fail(new InvalidInsightTransition({ current, target, allowedTargets: allowed }))
    )
  );
});
