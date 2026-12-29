import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { dayMs, hourMs } from "~/kernel/time.pure";
import { type OfferJourney, openOfferJourney } from "./offer-journey.test-fixture";

const reminder = ["fidy_provider_link_reminder"];

const withdrawn = [{ outcome: "withdrawn" }];

const trialDays = 7;

const leadDays = 3;

const remindedAt = ({ signedUpAt }: OfferJourney): number =>
  signedUpAt + (trialDays - leadDays) * dayMs;

const subscribe = ({ user, userId, signedUpAt }: OfferJourney): void => {
  user.rows("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", userId);
  user.rows(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_environment,wompi_source_id) VALUES('source','subscription','card','sandbox',78001)"
  );
  user.rows(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,paid_starts_at_ms,paid_ends_at_ms,wompi_environment) VALUES('paid','subscription','source',?,?,'sandbox')",
    signedUpAt,
    signedUpAt + trialDays * dayMs
  );
  user.rows("UPDATE subscriptions SET current_paid_attempt_id='paid'");
};

it.live.each([
  { opens: "at once by day", utcHour: 15, waitMs: 0 },
  { opens: "at 09:00 in Bogota after a night start", utcHour: 5, waitMs: 9 * hourMs },
])("reminds a WhatsApp-only User once, three days before the trial ends, $opens", (window) =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(window.utcHour);
    const { templates, workAt } = journey;
    const due = remindedAt(journey) + window.waitMs;

    yield* workAt(due - 1);
    expect(yield* templates).toEqual([]);

    yield* workAt(due);
    expect(yield* templates).toEqual(reminder);

    yield* workAt(due + dayMs);
    expect(yield* templates).toEqual(reminder);
  })
);

it.live.each([
  {
    who: "linked a provider",
    arrange: ({ user, userId, signedUpAt }: OfferJourney): void => {
      user.rows(
        "INSERT INTO provider_credentials(issuer,subject,user_id,established_at_ms) VALUES('https://accounts.google.com','linked',?,?)",
        userId,
        signedUpAt
      );
    },
    notice: withdrawn,
    lateDays: 0,
  },
  {
    who: "pays a Subscription",
    arrange: subscribe,
    notice: withdrawn,
    lateDays: 0,
  },
  {
    who: "was unreachable until the trial ended",
    arrange: (): void => undefined,
    notice: [],
    lateDays: leadDays,
  },
])("sends no reminder to a User who $who", ({ arrange, notice, lateDays }) =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    arrange(journey);
    yield* journey.workAt(remindedAt(journey) + lateDays * dayMs);

    expect(yield* journey.templates).toEqual([]);
    expect(
      journey.user.rows("SELECT outcome FROM whatsapp_notices WHERE kind='ProviderLinkReminder'")
    ).toEqual(notice);
  })
);
