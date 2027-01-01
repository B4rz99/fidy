import { it } from "@effect/vitest";
import { Duration, Effect, Schema } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";

const path = "/ingestion/email-forwarding";

const lastInstantOfFebruary = Date.UTC(2027, 2, 1, 4, 59, 59, 999);

const february = Date.UTC(2027, 1, 1, 5);

const march = Date.UTC(2027, 2, 1, 5);

type Answer = Readonly<{ status: number; body: unknown }>;

const read = (user: InProcessUser): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    const response = yield* user.app(path);
    const body: unknown = yield* Effect.orDie(Effect.tryPromise(() => response.json()));

    return { status: response.status, body };
  });

const Status = Schema.Struct({
  data: Schema.Struct({ address: Schema.Struct({ id: Schema.String, address: Schema.String }) }),
});

const routes = (journey: Journey): ReadonlyArray<unknown> =>
  journey.directoryRows(
    "SELECT endpoint,lookup,user_id,operation_id,family FROM external_event_routes WHERE kind='forwarding'"
  );

type Standing = Readonly<{
  status: number;
  body: Readonly<{ data: Readonly<Record<string, number | string>> }>;
}>;

const standing = (remainingThisMonth: number, resetsAt: string): Standing => ({
  status: 200,
  body: {
    data: { remainingThisMonth, resetsAt, deferredEmails: 1, deferredCapacityRemaining: 49 },
  },
});

type Charge = Readonly<{ allowance: string; period: number; units: number }>;

const charge = (user: InProcessUser, times: number, { allowance, period, units }: Charge): void => {
  Array.from({ length: times }, () =>
    user.rows(
      "INSERT INTO commercial_allowance_consumptions VALUES(?,?,?,?,?,?)",
      user.user,
      allowance,
      newId(),
      period,
      period,
      units
    )
  );
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: lastInstantOfFebruary });
});

afterEach(() => {
  vi.useRealTimers();
});

it.live("gives each consenting User one permanent, unguessable Forwarding address", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const [user, other] = [yield* journey.join(), yield* journey.join()];
    const first = yield* read(user);
    const { address } = (yield* Schema.decodeUnknownEffect(Status)(first.body)).data;

    expect(address.address).toMatch(/^[a-z0-9]{24,64}@fidymail\.com$/u);
    expect(first).toMatchObject({
      status: 200,
      body: {
        data: {
          address: { ...address, createdAt: "2027-03-01T04:59:59.999Z" },
          remainingThisMonth: 30,
          deferredEmails: 0,
          deferredCapacityRemaining: 50,
          resetsAt: "2027-03-01T05:00:00.000Z",
        },
        next: [],
      },
    });
    expect(yield* read(user)).toEqual(first);
    expect(routes(journey)).toEqual([
      {
        endpoint: "fidymail.com",
        lookup: address.address.split("@")[0],
        user_id: user.user,
        operation_id: address.id,
        family: "forwarding",
      },
    ]);

    const second = yield* Schema.decodeUnknownEffect(Status)((yield* read(other)).body);
    expect(second.data.address.address).not.toBe(address.address);
  })
);

it.live("discloses no address until the Directory registers its route", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    journey.directoryRows(
      "CREATE TRIGGER refuse_route BEFORE INSERT ON external_event_routes BEGIN SELECT RAISE(ABORT,'refused'); END"
    );

    const unavailable = {
      status: 503,
      body: {
        error: { code: "unavailable", message: "The operation is unavailable. Retry later." },
        next: [],
      },
    };

    expect(yield* read(user)).toEqual(unavailable);
    journey.directoryRows("DROP TRIGGER refuse_route");
    journey.directoryRows(
      "CREATE TRIGGER lose_route BEFORE INSERT ON external_event_routes BEGIN SELECT RAISE(IGNORE); END"
    );
    expect(yield* read(user)).toEqual(unavailable);
    expect(user.rows("SELECT route_registered FROM forwarding_addresses")).toEqual([
      { route_registered: 0 },
    ]);
    journey.directoryRows("DROP TRIGGER lose_route");
    expect((yield* read(user)).status).toBe(200);
    expect(routes(journey)).toHaveLength(1);
  })
);

it.live("counts only this Bogotá month's charged emails against the 30 Free ones", () =>
  Effect.gen(function* () {
    const user = yield* startJourney().join();
    const email = { allowance: "forwarded_email", units: 1 };
    charge(user, 3, { ...email, period: february });
    charge(user, 2, { ...email, period: march });

    for (const period of [february, march]) {
      charge(user, 1, { ...email, period, units: 0 });
      charge(user, 1, { allowance: "media_submission", period, units: 1 });
      charge(user, 1, { allowance: "canonical_call", period, units: 1 });
    }

    user.rows(
      "INSERT INTO forwarded_email_receipts(id,user_id,deferred_checked_at_ms) VALUES(?,?,0)",
      newId(),
      user.user
    );
    user.rows("INSERT INTO forwarded_email_receipts(id,user_id) VALUES(?,?)", newId(), user.user);

    expect(yield* read(user)).toMatchObject(standing(27, "2027-03-01T05:00:00.000Z"));
    vi.setSystemTime(march);
    expect(yield* read(user)).toMatchObject(standing(28, "2027-04-01T05:00:00.000Z"));
    charge(user, 27, { ...email, period: march });
    expect(yield* read(user)).toMatchObject(standing(1, "2027-04-01T05:00:00.000Z"));
    charge(user, 2, { ...email, period: march });
    expect(yield* read(user)).toMatchObject(standing(0, "2027-04-01T05:00:00.000Z"));

    user.rows(
      "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
      march,
      march + Duration.toMillis("7 days")
    );
    const trial = yield* read(user);
    expect(trial).toMatchObject({ status: 200, body: { data: { deferredEmails: 1 } } });
    expect(trial).not.toHaveProperty("body.data.remainingThisMonth");
  })
);
