import { expect, it } from "@effect/vitest";
import { Option } from "effect";
import { IanaTimeZone } from "~/kernel/context.pure";
import { decideNextDay, nextDayDue, nextDayEarliest } from "./decisions.pure";
import { type NextDayFacts, NextDayStep } from "./model.pure";

const hourMs = 3_600_000;

const dayMs = 24 * hourMs;

const now = Date.parse("2026-03-10T15:00:00Z");

const facts = (overrides: Partial<NextDayFacts> = {}): NextDayFacts => ({
  now,
  due: now - hourMs,
  automaticForwarding: false,
  whatsAppIdentity: true,
  unansweredSince: Option.none(),
  timeZone: IanaTimeZone.make("America/Bogota"),
  window: { status: "ready" },
  ...overrides,
});

const reminder = NextDayStep.Offer({ kind: "manual-entry-reminder" });

const sleep = (until: number): NextDayStep => NextDayStep.Sleep({ until });

it("is due exactly 24 hours after Activation", () => {
  expect(nextDayDue(now)).toBe(Date.parse("2026-03-11T15:00:00Z"));
});

it.each<readonly [string, Partial<NextDayFacts>, NextDayStep]>([
  ["offers the daily reminder when due", {}, reminder],
  [
    "offers the weekly summary while Automatic forwarding is active",
    { automaticForwarding: true },
    NextDayStep.Offer({ kind: "weekly-summary" }),
  ],
  ["sleeps one millisecond before it is due", { due: now + 1 }, sleep(now + 1)],
  ["offers at the due instant", { due: now }, reminder],
  ["offers one millisecond after it was due", { due: now - 1 }, reminder],
  [
    "sleeps until the delivery window opens",
    { window: { status: "deferred", until: now + 1 } },
    sleep(now + 1),
  ],
  [
    "offers when the delivery window opens",
    { window: { status: "deferred", until: now } },
    reminder,
  ],
  [
    "offers one millisecond after the delivery window opened",
    { window: { status: "deferred", until: now - 1 } },
    reminder,
  ],
  [
    "sleeps one millisecond before an unanswered disclosure is 24 hours old",
    { unansweredSince: Option.some(now - dayMs + 1) },
    sleep(now + 1),
  ],
  [
    "offers once an unanswered disclosure is 24 hours old",
    { unansweredSince: Option.some(now - dayMs) },
    reminder,
  ],
  [
    "offers one millisecond after an unanswered disclosure is 24 hours old",
    { unansweredSince: Option.some(now - dayMs - 1) },
    reminder,
  ],
])("%s", (_, overrides, step) => {
  expect(decideNextDay(facts(overrides))).toStrictEqual(step);
});

it("looks for the delivery window from the latest of now, the due instant and the disclosure's day", () => {
  const unansweredSince = Option.some(now - hourMs);

  expect([
    nextDayEarliest(facts()),
    nextDayEarliest(facts({ due: now + hourMs })),
    nextDayEarliest(facts({ due: now + hourMs, unansweredSince })),
    nextDayEarliest(facts({ due: now + dayMs, unansweredSince })),
  ]).toStrictEqual([now, now + hourMs, now + 23 * hourMs, now + dayMs]);
});

it("drops the offer when the User has no WhatsAppIdentity", () => {
  expect(decideNextDay(facts({ whatsAppIdentity: false }))).toEqual(NextDayStep.Drop());
});
