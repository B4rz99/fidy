import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { activeProUserCondition } from "~/access-tier/operations";
import { runBetaUserCommand } from "~/beta-pro/beta-pro";
import type { BetaUserCommand } from "~/beta-pro/beta-pro-contract";
import { UserId } from "~/identity/model.pure";
import { SubscriptionStatus } from "./model.pure";
import { getSubscriptionStatus } from "./operations";
import { type OwnerStore, userStore } from "./owner-store.test-fixture";

const user = UserId.make("10000000-0000-4000-8000-000000000051");

const otherUser = UserId.make("10000000-0000-4000-8000-000000000052");

const trialStart = Date.UTC(2026, 10, 10, 10);

const trialEnd = trialStart + 604_800_000;

const now = trialEnd + 1;

const requestId = (index: number): string => `30000000-0000-4000-8000-00000000000${index}`;

const authority = {
  issuer: "https://fidy.cloudflareaccess.com",
  subject: "beta-operator",
  email: "beta@example.test",
  deadline: Number.MAX_SAFE_INTEGER,
};

type Command = (typeof BetaUserCommand.Encoded)["command"];

const openStore = Effect.fnUntraced(function* (at: number = now, ceilingBytes?: number) {
  yield* TestClock.setTime(at);
  const store = yield* userStore(ceilingBytes);

  store.storage.sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,trial_started_at_ms,trial_ends_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?,?,?)",
    user,
    trialStart,
    trialStart,
    trialEnd
  );

  return store;
});

const requestOf = (command: Command, changes: Partial<typeof authority>): Request =>
  new Request("https://user.invalid/beta-pro", {
    method: "POST",
    body: JSON.stringify({ command, authority: { ...authority, ...changes } }),
  });

const send = Effect.fnUntraced(function* (
  store: OwnerStore,
  command: Command,
  changes: Partial<typeof authority> = {}
) {
  const response = yield* store.run(
    runBetaUserCommand(requestOf(command, changes), (id) => id === user)
  );

  const text = yield* Effect.tryPromise(() => response.text());

  return {
    status: response.status,
    body:
      text === "" ? null : yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text),
  };
});

type Decision = Partial<
  Readonly<{ request: number; mailbox: Readonly<{ email: string; revision: number }> }>
>;

const decide =
  (action: "grant" | "revoke") =>
  ({ request = 1, ...mailbox }: Decision = {}): Command => ({
    action,
    userId: user,
    requestId: requestId(request),
    ...mailbox,
  });

const grant = decide("grant");

const revoke = decide("revoke");

const inspect: Command = { action: "inspect", userId: user };

const refused = (status: number): Effect.Success<ReturnType<typeof send>> => ({
  status,
  body: null,
});

const granted = { status: 200, body: { userId: user, action: "grant" } };

const revoked = { status: 200, body: { userId: user, action: "revoke" } };

const events = ({ storage }: OwnerStore): ReadonlyArray<unknown> =>
  storage.sql
    .exec(
      "SELECT user_id,action,operator,operator_issuer,operator_subject,occurred_at_ms,request_id,mailbox_revision FROM pro_grant_events ORDER BY sequence"
    )
    .toArray();

const event = {
  user_id: user,
  action: "grant",
  operator: "beta@example.test",
  operator_issuer: "https://fidy.cloudflareaccess.com",
  operator_subject: "beta-operator",
  occurred_at_ms: now,
  request_id: requestId(1),
  mailbox_revision: null,
};

const statusOf = (store: OwnerStore): Effect.Effect<typeof SubscriptionStatus.Encoded> =>
  store.run(getSubscriptionStatus(user)).pipe(
    Effect.flatMap(({ data }) => Schema.encodeEffect(SubscriptionStatus)(data)),
    Effect.orDie
  );

const isPro = ({ storage }: OwnerStore, userId: string, nowEpochMs: number): boolean => {
  const { sql, params } = activeProUserCondition({ userId, nowEpochMs });

  return storage.sql.exec(`SELECT 1 WHERE ${sql}`, ...params).toArray().length === 1;
};

const beginErasure = ({ storage }: OwnerStore): void => {
  storage.sql.exec(
    "INSERT INTO erasure_requests(id,user_id,state) VALUES('erasure',?,'Draining')",
    user
  );
};

it.effect("records each operator decision once with who made it", () =>
  Effect.gen(function* () {
    const store = yield* openStore();
    expect(yield* send(store, inspect)).toStrictEqual({ status: 200, body: { active: false } });
    expect(yield* send(store, grant(), { deadline: now })).toStrictEqual(refused(401));
    expect(yield* send(store, grant(), { deadline: now + 1 })).toStrictEqual(granted);
    expect(yield* send(store, grant())).toStrictEqual(granted);
    expect(yield* send(store, inspect)).toStrictEqual({ status: 200, body: { active: true } });

    yield* TestClock.setTime(now + 5);
    expect(yield* send(store, revoke())).toStrictEqual(refused(409));
    expect(yield* send(store, revoke({ request: 2 }))).toStrictEqual(revoked);
    expect(yield* send(store, revoke({ request: 2 }))).toStrictEqual(revoked);
    expect(yield* send(store, grant())).toStrictEqual(granted);
    expect(yield* send(store, inspect)).toStrictEqual({ status: 200, body: { active: false } });

    const others = [
      { email: "another@example.test" },
      { issuer: "https://another.cloudflareaccess.com" },
      { subject: "another-operator" },
    ];

    expect(
      yield* Effect.forEach(others, (operator) => send(store, grant(), operator))
    ).toStrictEqual(others.map(() => refused(409)));
    expect(events(store)).toStrictEqual([
      event,
      { ...event, action: "revoke", occurred_at_ms: now + 5, request_id: requestId(2) },
    ]);
  })
);

it.effect("gives only its User pro after the trial ended, until it is revoked", () =>
  Effect.gen(function* () {
    const store = yield* openStore();

    const free = {
      hasProGrant: false,
      accessTier: "free",
      paidSubscription: null,
      cancellation: null,
      recentAttempts: [],
    };

    expect(yield* statusOf(store)).toMatchObject(free);
    yield* send(store, grant());
    expect(yield* statusOf(store)).toMatchObject({
      ...free,
      hasProGrant: true,
      accessTier: "pro",
    });
    expect(isPro(store, user, now)).toBe(true);
    expect(isPro(store, otherUser, now)).toBe(false);

    const elsewhere: Command = { action: "grant", userId: otherUser, requestId: requestId(3) };
    expect(yield* send(store, elsewhere)).toStrictEqual(refused(404));

    const misrouted = yield* store.run(
      runBetaUserCommand(requestOf(revoke({ request: 4 }), {}), () => false)
    );

    expect(misrouted.status).toBe(404);
    expect(events(store)).toStrictEqual([event]);

    yield* send(store, revoke({ request: 2 }));
    expect(yield* statusOf(store)).toMatchObject(free);
    expect(isPro(store, user, now)).toBe(false);
  })
);

const paidEnd = trialEnd + 2_592_000_000;

const seedPaidPeriod = ({ storage }: OwnerStore): void => {
  const { sql } = storage;
  sql.exec("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", user);
  sql.exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source','subscription','card',5101,'sandbox')"
  );
  sql.exec(
    `INSERT INTO billing_attempts(id,subscription_id,payment_source_id,paid_starts_at_ms,paid_ends_at_ms,amount,currency,billing_period,time_zone,status,finalized_at_ms,paid_renewal_anchor_ms,created_at_ms,price_terms)
     VALUES(?,'subscription','source',?,?,'28900','COP','monthly','America/Bogota','succeeded',?,?,?,json_object('id',?,'serviceMarket','CO','taxTreatment','not-taxable'))`,
    requestId(8),
    trialStart,
    paidEnd,
    trialStart,
    paidEnd,
    trialStart,
    requestId(9)
  );
  sql.exec("UPDATE subscriptions SET current_paid_attempt_id=?", requestId(8));
};

const billing = ({ storage }: OwnerStore): ReadonlyArray<unknown> =>
  ["users", "subscriptions", "payment_sources", "billing_attempts"].map((table) =>
    storage.sql.exec(`SELECT * FROM ${table}`).toArray()
  );

it.effect("keeps a trial and a paid period when the grant beside them is revoked", () =>
  Effect.gen(function* () {
    const store = yield* openStore(trialEnd - 1);
    yield* send(store, grant());
    yield* send(store, revoke({ request: 2 }));
    expect(yield* statusOf(store)).toMatchObject({ hasProGrant: false, accessTier: "pro" });
    expect(isPro(store, user, trialEnd - 1)).toBe(true);

    yield* TestClock.setTime(now);
    seedPaidPeriod(store);
    const before = billing(store);
    const paid = yield* statusOf(store);
    expect(paid).toMatchObject({
      hasProGrant: false,
      accessTier: "pro",
      paidSubscription: { priceId: requestId(9), endsAt: "2026-12-17T10:00:00.000Z" },
    });
    yield* send(store, grant({ request: 3 }));
    yield* send(store, revoke({ request: 4 }));
    expect(yield* statusOf(store)).toStrictEqual(paid);
    expect(isPro(store, user, now)).toBe(true);
    expect(billing(store)).toStrictEqual(before);
  })
);

it.effect("grants through a mailbox only while its User still holds that revision", () =>
  Effect.gen(function* () {
    const store = yield* openStore();
    const { sql } = store.storage;
    const mailbox = { email: "ana@example.test", revision: 3 };
    const resolve: Command = { action: "resolve", userId: user, mailbox };
    expect(yield* send(store, resolve)).toStrictEqual(refused(404));

    sql.exec(
      "INSERT INTO verified_email_credentials(user_id,normalized_address,revision,verified_at_ms) VALUES(?,?,3,?)",
      user,
      mailbox.email,
      now
    );
    expect(yield* send(store, resolve)).toStrictEqual({
      status: 200,
      body: { userId: user, revision: 3 },
    });

    sql.exec("UPDATE verified_email_credentials SET revision=4");
    expect(yield* send(store, resolve)).toStrictEqual(refused(404));
    expect(yield* send(store, grant({ mailbox }))).toStrictEqual(refused(404));
    sql.exec(
      "UPDATE verified_email_credentials SET revision=3,normalized_address='new@example.test'"
    );
    expect(yield* send(store, grant({ mailbox }))).toStrictEqual(refused(404));
    expect(events(store)).toStrictEqual([]);

    sql.exec("UPDATE verified_email_credentials SET normalized_address=?", mailbox.email);
    expect(yield* send(store, grant({ mailbox }))).toStrictEqual(granted);
    expect(yield* send(store, grant())).toStrictEqual(refused(409));
    expect(events(store)).toStrictEqual([{ ...event, mailbox_revision: 3 }]);
  })
);

it.effect("refuses a grant above the storage limit and still revokes", () =>
  Effect.gen(function* () {
    const store = yield* openStore(now, 1);
    expect(yield* send(store, grant())).toStrictEqual(refused(503));
    expect(events(store)).toStrictEqual([]);
    expect(yield* send(store, revoke())).toStrictEqual(revoked);
    expect(events(store)).toStrictEqual([{ ...event, action: "revoke" }]);
  })
);

it.effect("keeps grant events unchanged and refuses new ones once erasure started", () =>
  Effect.gen(function* () {
    const store = yield* openStore();
    yield* send(store, grant());
    expect(() =>
      store.storage.sql.exec("UPDATE pro_grant_events SET operator='another@example.test'")
    ).toThrow("Pro grant evidence is immutable");

    beginErasure(store);
    expect(yield* send(store, grant({ request: 2 }))).toStrictEqual(refused(404));
    expect(yield* send(store, revoke({ request: 3 }))).toStrictEqual(refused(404));
    expect(events(store)).toStrictEqual([event]);
  })
);
