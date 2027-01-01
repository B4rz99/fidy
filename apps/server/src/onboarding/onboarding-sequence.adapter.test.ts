import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { expect } from "vitest";
import { dayMs, hourMs } from "~/kernel/time.pure";
import { native } from "~/test-support/user-store.test-fixture";
import type { FidyObject } from "./in-process-fidy.test-fixture";
import {
  type OfferJourney,
  expense,
  openOfferJourney,
  seedWebSession,
  webOf,
} from "./offer-journey.test-fixture";

const emailOffer = "¿Quieres que se registren automáticamente los gastos que llegan a tu correo?";

const dailyReminder = ["fidy_reminder"];

const noticeSpendLimit = 64;

const disclosureLimit = 8;

const enableForwarding = [{ name: "ingestion__enableEmailForwarding", arguments: "{}" }];

const readForwarding = [{ name: "ingestion__getEmailForwarding", arguments: "{}" }];

const addressed = /[0-9a-f]{48}@fidymail\.com/u;

const addressAlone = /^[0-9a-f]{48}@fidymail\.com$/u;

const addressInAnswer = /Tu dirección de reenvío es [0-9a-f]{48}@fidymail\.com/u;

const activate = Effect.fn(function* (journey: OfferJourney) {
  const answer = yield* journey.answerTo("almuerzo 25 mil", [expense("25000")]);
  expect(answer).toContain("Registré un gasto de");

  return { answer, due: journey.signedUpAt + 2000 + dayMs };
});

const forwardingOutcome = ({ user }: OfferJourney): ReturnType<FidyObject["rows"]> =>
  user.rows("SELECT outcome FROM notices WHERE kind='ForwardingAddress'");

const sharedNoticeSpend = ({ fidy }: OfferJourney): ReturnType<FidyObject["rows"]> =>
  fidy.directory.rows(
    "SELECT count(*) AS notices FROM provider_spend_attempts WHERE phase='noticeSend'"
  );

it.live("asks about email capture in the first Transaction's answer and never again", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { answer } = yield* activate(journey);
    expect(answer.split(emailOffer)).toHaveLength(2);

    const prompt = yield* journey.control("/system-prompt");
    const instructions = yield* native(() => prompt.text());

    expect(instructions).toContain("Consulta onboarding.getOnboarding");
    expect(instructions).toContain("No escribas esa pregunta");

    expect(yield* journey.answerTo("no")).toBe("Listo.");
    const second = yield* journey.answerTo("cena 40 mil", [expense("40000")]);
    expect(second).toContain("Registré un gasto de");
    expect(second).not.toContain(emailOffer);
  })
);

it.live("repeats a rejected email offer and sends the Forwarding address alone on acceptance", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    yield* journey.admit("almuerzo 25 mil", [expense("25000")]);
    yield* journey.control("/kapso-reject");
    yield* journey.work;
    expect(journey.user.rows("SELECT state FROM hosted_turns ORDER BY rowid DESC LIMIT 1")).toEqual(
      [{ state: "failed" }]
    );
    expect(yield* journey.sent).not.toContainEqual(expect.stringContaining(emailOffer));

    expect(yield* journey.answerTo("hola")).toBe("Listo.\n\n" + emailOffer);

    yield* journey.control("/kapso-accept");
    const answer = yield* journey.answerTo("sí", enableForwarding);
    expect(answer).toContain("Te envié tu dirección de reenvío en un mensaje aparte");
    expect(answer).toContain("compra reciente de tu banco");
    expect(answer).not.toMatch(addressed);
    expect((yield* journey.sent).slice(-2)).toEqual([expect.stringMatching(addressAlone), answer]);
  })
);

it.live("does not offer email capture to a User who already read the Forwarding address", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    expect(yield* journey.answerTo("dame mi dirección", readForwarding)).toMatch(addressInAnswer);

    expect((yield* activate(journey)).answer).not.toContain(emailOffer);
  })
);

it.live("keeps one email question when the model already asked it", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    journey.user.rows(
      "INSERT INTO onboarding_progress(user_id,activated_ms,next_offer_ms) VALUES(?,?,?)",
      journey.userId,
      journey.signedUpAt,
      journey.signedUpAt + dayMs
    );
    yield* journey.control("/email-offer");

    expect(yield* journey.answerTo("hola")).toBe(emailOffer);
  })
);

it.live.each([
  { outcome: "rejected", control: "/kapso-reject", messages: 1 },
  { outcome: "ambiguous", control: "/sends", messages: 2 },
])("puts the Forwarding address in the answer when its Notice is $outcome", (failure) =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    yield* journey.admit("activa mi correo", enableForwarding);
    yield* journey.control(failure.control);
    yield* journey.work;
    const answer = yield* journey.answer;
    const sent = yield* journey.sent;

    expect(answer).toMatch(addressInAnswer);
    expect(answer).not.toContain("en un mensaje aparte");
    expect(forwardingOutcome(journey)).toEqual([{ outcome: failure.outcome }]);
    expect(sent.at(-1)).toBe(answer);
    expect(sent.filter((text) => addressed.test(text))).toHaveLength(failure.messages);
  })
);

it.live("holds the answer while the User's notice spend delays the Forwarding address", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { control, fidy, user, work } = journey;
    const before = yield* journey.sent;
    const spent = sharedNoticeSpend(journey);
    user.rows(
      `WITH RECURSIVE n(i) AS(VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<${noticeSpendLimit}) INSERT INTO provider_spend_attempts(phase,at_ms,units) SELECT 'noticeSend',?,1 FROM n`,
      journey.signedUpAt
    );
    yield* journey.admit("activa mi correo", enableForwarding);
    yield* work;

    expect(yield* journey.sent).toEqual(before);
    expect(forwardingOutcome(journey)).toEqual([{ outcome: null }]);
    expect(sharedNoticeSpend(journey)).toEqual(spent);

    user.rows("DELETE FROM provider_spend_attempts");
    yield* fidy.advance(1000);
    yield* control("/kapso-accept");
    yield* control("/kapso-accept");
    yield* work;
    expect((yield* journey.sent).slice(before.length)).toEqual([
      expect.stringMatching(addressAlone),
      expect.stringContaining("en un mensaje aparte"),
    ]);
  })
);

it.live("sends the daily reminder once a day later unless an Automatic forward arrived", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15, { WEEKLY_SUMMARY_ENABLED: "enabled" });
    const { user, userId, signedUpAt } = journey;
    const { due } = yield* activate(journey);
    user.rows(
      "INSERT INTO notices(id,user_id,kind,natural_key,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,outcome) VALUES('gmail',?1,'GmailForwardingVerified','gmail','gmail',?2,?2,?3,?3,'accepted')",
      userId,
      signedUpAt,
      signedUpAt + 7 * dayMs
    );
    user.rows("UPDATE forwarding_addresses SET route_registered=1");
    user.rows(
      "INSERT INTO forwarded_email_receipts(id,user_id,admission) VALUES('manual',?,'manual')",
      userId
    );

    yield* journey.workAt(due - 1);
    expect(yield* journey.templates).toEqual([]);
    expect(yield* journey.inspected).toEqual(Option.some(due));

    yield* journey.workAt(due);
    expect(yield* journey.templates).toEqual(dailyReminder);
    yield* journey.workAt(due + dayMs);
    expect(yield* journey.templates).toEqual(dailyReminder);
  })
);

it.live("waits for 09:00 in Bogota and offers the weekly summary after an Automatic forward", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(1, { WEEKLY_SUMMARY_ENABLED: "enabled" });
    const { due } = yield* activate(journey);
    journey.user.rows(
      "INSERT INTO forwarded_email_receipts(id,user_id,admission) VALUES('automatic',?,'automatic')",
      journey.userId
    );
    const opening = journey.signedUpAt + dayMs + 13 * hourMs;

    yield* journey.workAt(due);
    yield* journey.workAt(opening - 1);
    expect(yield* journey.templates).toEqual([]);

    yield* journey.workAt(opening);
    expect(yield* journey.templates).toEqual(["fidy_weekly_question"]);
  })
);

it.live("holds both offers of a User who was activated on the web until they write", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { fidy, signedUpAt, userId } = journey;
    const session = yield* seedWebSession(fidy, userId);

    const recorded = yield* webOf(fidy)(session).post({
      path: "/transactions",
      body: {
        direction: "outflow",
        money: { amount: "25000", currency: "COP" },
        occurredAt: "2026-10-10T17:00:00Z",
        categoryId: "10000000-0000-4000-8000-000000000016",
      },
    });

    expect(recorded.status).toBe(201);
    yield* journey.workAt(signedUpAt + dayMs);

    expect(yield* journey.answerTo("hola")).toBe("Listo.\n\n" + emailOffer);
    expect(yield* journey.answerTo("gracias")).toBe("Listo.");

    yield* journey.workAt(signedUpAt + 2 * dayMs - 1);
    expect(yield* journey.templates).toEqual([]);
    yield* journey.workAt(signedUpAt + 2 * dayMs);
    expect(yield* journey.templates).toEqual(dailyReminder);
  })
);

it.live("never sends the next-day offer to a User without a WhatsAppIdentity", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { due } = yield* activate(journey);
    journey.user.rows(
      "UPDATE users SET whatsapp_portfolio_id=NULL,whatsapp_bsuid=NULL,whatsapp_verified_at_ms=NULL"
    );

    yield* journey.workAt(due);
    yield* journey.workAt(due + dayMs);
    expect(yield* journey.templates).toEqual([]);
    expect(journey.user.rows("SELECT next_offer FROM onboarding_progress")).toEqual([
      { next_offer: "none" },
    ]);
  })
);

it.live("moves the next-day offer one day when the User reached the disclosure limit", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { user, userId } = journey;
    const { due } = yield* activate(journey);
    const asked = due - hourMs;
    user.rows(
      `WITH RECURSIVE n(i) AS(VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${disclosureLimit}) INSERT INTO reminder_disclosures(id,user_id,portfolio,bsuid,endpoint,request_message,created_ms,expires_ms,attempt_ms,correlation,disclosure,body,digest,kind,state) SELECT 'asked-'||i,?1,'portfolio','bsuid','endpoint','asked-'||i,?2,?2,?2,'asked-'||i,'{}','{}','digest','budget-threshold','claimed' FROM n`,
      userId,
      asked
    );
    user.rows(
      "INSERT INTO reminder_choices(user_id,message,offer_id,choice) SELECT user_id,id,id,'decline' FROM reminder_disclosures"
    );

    yield* journey.workAt(due);
    yield* journey.workAt(due + dayMs - 1);
    expect(yield* journey.templates).toEqual([]);

    yield* journey.workAt(due + dayMs);
    expect(yield* journey.templates).toEqual(dailyReminder);
  })
);

it.live("retries a failed next-day offer at the same time on the next day", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { user } = journey;
    const { due } = yield* activate(journey);
    user.rows(
      "CREATE TRIGGER fail BEFORE INSERT ON reminder_disclosures BEGIN SELECT RAISE(ABORT,'unavailable'); END"
    );

    yield* journey.workAt(due - 1);
    yield* journey.workAt(due);
    expect(yield* journey.templates).toEqual([]);
    expect(yield* user.scheduledAlarm).toEqual(Option.some(due + dayMs));

    user.rows("DROP TRIGGER fail");
    yield* journey.workAt(due + dayMs);
    expect(yield* journey.templates).toEqual(dailyReminder);
  })
);
