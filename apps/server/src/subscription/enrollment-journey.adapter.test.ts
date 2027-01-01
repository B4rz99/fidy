import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { Hex } from "effect/encoding";
import { expect } from "vitest";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import type { Price } from "./model.pure";
import { admitPurge, caseDriver } from "~/test-support/erasure-purge.test-fixture";
import {
  alice,
  makeNativeTransactionJourney,
  nativeBrowserWrite,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativeBillingPlatform,
  providerStateOf,
  releaseProvider,
  settledRows,
  userStoreOf,
  workflowReaches,
} from "~/test-support/user-store.test-fixture";

const host = `https://${productionTopology.ingress.hostname}`;

const enrollments = "/web/subscription/payment-enrollments/";

const unknownId = "90000000-0000-4000-8000-000000000001";

const monthlyPrice = "22700000-0000-4000-8000-000000000002";

const transactionId = "provider-callback-id";

const renewalTerms = {
  automaticRenewal: true,
  renewalReminder: "none",
  cancellation: "future-renewals-only",
  paidAccessEnds: "paid-period-end",
} as const;

const priceOf = (
  suffix: number,
  billingPeriod: "weekly" | "monthly" | "yearly",
  amount: string
): typeof Price.Encoded => ({
  id: `22700000-0000-4000-8000-00000000000${suffix}`,
  billingPeriod,
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  money: { amount, currency: "COP" },
  renewalTerms,
  paymentMethods: ["card", "nequi", "daviplata"],
});

const launchPrices = [
  priceOf(1, "weekly", "9900"),
  priceOf(2, "monthly", "28900"),
  priceOf(3, "yearly", "289900"),
];

const endpoints = [
  { path: `${enrollments}availability`, method: "GET", wrong: "POST" },
  { path: `${enrollments}prepare`, method: "POST", wrong: "GET" },
  { path: `${enrollments}submit`, method: "POST", wrong: "GET" },
  { path: `${enrollments}${unknownId}`, method: "GET", wrong: "POST" },
  { path: `/web/subscription/billing-attempts/${unknownId}`, method: "GET", wrong: "POST" },
];

const session = {
  origin: browserOrigins.production,
  cookie: `__Host-fidy_session=${alice.bearer}`,
  "Fidy-Session-Binding": alice.session,
};

const { cookie: _cookie, ...withoutCookie } = session;

const { origin: _origin, ...withoutOrigin } = session;

const { "Fidy-Session-Binding": _binding, ...withoutBinding } = session;

const openJourney = Effect.gen(function* () {
  const db = yield* makeNativeTransactionJourney(undefined, nativeBillingPlatform);
  const { runtime } = db;

  const provider = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", { name: "provider" })
  );

  const exec = Effect.fn(function* (sql: string, ...values: ReadonlyArray<string | number>) {
    return yield* native(() => db.exec(sql, ...values));
  });

  const grant = exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',1)",
    alice.user
  );

  const status = Effect.fn(function* (
    path: string,
    method: string,
    headers: Readonly<Record<string, string>>
  ) {
    const response = yield* native(() => db.send(new Request(host + path, { method, headers })));

    return response.status;
  });

  return {
    ...db,
    exec,
    grant,
    status,
    provider: Effect.fn(function* (sql: string, ...values: ReadonlyArray<string | number>) {
      return yield* native(() => provider.exec(sql, ...values));
    }),
    providerRows: yield* providerStateOf(runtime),
    user: yield* userStoreOf(runtime)(alice.user),
    write: (path: string, body: unknown): Effect.Effect<Response> =>
      nativeBrowserWrite(db)(alice, { path, method: "POST", body }),
  };
});

type Journey = Effect.Success<typeof openJourney>;

const Prepared = Schema.Struct({ enrollmentId: Schema.String });

const submit = Effect.fn(function* (
  journey: Journey,
  cardToken: string,
  billingEmail: string = "payer@example.com"
) {
  const prepared = yield* journey.write(`${enrollments}prepare`, {
    priceId: monthlyPrice,
    method: "card",
  });

  expect(prepared.status).toBe(200);

  const { enrollmentId } = yield* native(() => prepared.json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Prepared))
  );

  return yield* journey.write(`${enrollments}submit`, {
    enrollmentId,
    paymentRequestId: "20000000-0000-4000-8000-000000000001",
    method: "card",
    paymentSourceMode: "create",
    billingEmail,
    cardToken,
    decisions: {
      acceptedEndUserPolicy: true,
      acceptedPersonalDataAuthorization: true,
      authorizedRecurringCharges: true,
    },
  });
});

const cancelRegistration = Effect.fn(function* (journey: Journey) {
  const [admission] = yield* journey.exec("SELECT request FROM billing_admissions");
  const body = yield* Schema.decodeUnknownEffect(Schema.String)(admission?.request);

  const response = yield* native(() =>
    journey.user.fetch("https://user.invalid/billing/registration-cancel", {
      method: "POST",
      body,
    })
  );

  expect(response.status).toBe(200);
});

const Posted = Schema.Struct({
  reference: Schema.String,
  amount: Schema.Int,
  currency: Schema.String,
  source: Schema.Int,
});

const beginCharge = Effect.fn(function* (journey: Journey) {
  yield* journey.provider(
    "CREATE TABLE charge_posts(reference TEXT,amount INTEGER,currency TEXT,source INTEGER)"
  );
  yield* journey.provider(
    "CREATE TABLE charge_control(reference TEXT,amount INTEGER,source INTEGER,released INTEGER)"
  );
  const submitted = yield* submit(journey, "tok_test_card");
  expect(submitted.status).toBe(200);

  const [posted] = yield* settledRows(
    journey.providerRows,
    "SELECT reference,amount,currency,source FROM charge_posts"
  );

  const charge = yield* Schema.decodeUnknownEffect(Posted)(posted);
  yield* journey.provider(
    "INSERT INTO charge_control VALUES(?,?,?,0)",
    charge.reference,
    charge.amount,
    charge.source
  );

  return { charge, attempt: charge.reference.slice("fidy-".length) };
});

const signedEvent = Effect.fn(function* (environment: "test" | "prod", secret: string) {
  const timestamp = 1_795_000_000;

  const digest = yield* native(() =>
    crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${transactionId}APPROVED${timestamp}${secret}`)
    )
  );

  return {
    event: "transaction.updated",
    environment,
    data: { transaction: { id: transactionId, status: "APPROVED" } },
    signature: {
      properties: ["transaction.id", "transaction.status"],
      checksum: Hex.encode(new Uint8Array(digest)),
    },
    timestamp,
  };
});

const deliverEvent = Effect.fn(function* (
  journey: Journey,
  environment: "test" | "prod" = "test",
  secret: string = "test_events_callback_fixture"
) {
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
    yield* signedEvent(environment, secret)
  );

  const response = yield* native(() =>
    journey.send(
      new Request(`${host}/providers/wompi/billing-events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
    )
  );

  return response.status;
});

const settlement = `SELECT status,collection_state AS collection,followup_due_at_ms AS followup,paid_starts_at_ms AS starts,paid_ends_at_ms AS ends,
  (SELECT current_paid_attempt_id FROM subscriptions)=id AS standing,
  (SELECT count(*) FROM billing_transition_audit WHERE transition='succeeded') AS audits
  FROM billing_attempts WHERE status='succeeded'`;

const settled = {
  status: "succeeded",
  collection: "sent",
  followup: null,
  starts: Date.parse("2026-11-17T10:00:00.000Z"),
  ends: Date.parse("2026-12-17T10:00:00.000Z"),
  standing: 1,
  audits: 1,
};

const reachExternalPending = Effect.fn(function* (
  driver: Effect.Success<ReturnType<typeof caseDriver>>
) {
  expect(
    yield* driver
      .step()
      .pipe(Effect.repeat({ until: (state) => state === "ExternalPending", times: 12 }))
  ).toBe("ExternalPending");
  expect(
    yield* native(() =>
      driver.storage.exec(
        "SELECT observed_use,status FROM erasure_case_custodians WHERE custodian='Wompi'"
      )
    )
  ).toStrictEqual([{ observed_use: 1, status: "Pending" }]);
});

const probe = Effect.fn(function* (
  { send, status }: Journey,
  { path, method, wrong }: (typeof endpoints)[number]
) {
  const preflight = yield* native(() =>
    send(
      new Request(host + path, {
        method: "OPTIONS",
        headers: {
          origin: browserOrigins.production,
          "access-control-request-method": method,
          "access-control-request-headers": "content-type,fidy-session-binding",
        },
      })
    )
  );

  return {
    preflight: preflight.status,
    origin: preflight.headers.get("access-control-allow-origin"),
    wrong: yield* status(path, wrong, session),
    withoutCookie: yield* status(path, method, withoutCookie),
    withoutBinding: yield* status(path, method, withoutBinding),
    withoutOrigin: yield* status(path, method, withoutOrigin),
    bearer: yield* status(path, method, {
      ...withoutCookie,
      authorization: `Bearer ${alice.bearer}`,
    }),
  };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "serves enrollment, offers and status to the bound session of a consenting User until it is revoked",
    () =>
      Effect.gen(function* () {
        const journey = yield* openJourney;
        const available = journey.status(`${enrollments}availability`, "GET", session);
        expect(yield* available).toBe(401);
        yield* journey.grant;
        expect(yield* available).toBe(200);

        const answers = yield* Effect.forEach(endpoints, (endpoint) => probe(journey, endpoint), {
          concurrency: 5,
        });

        expect(answers).toStrictEqual(
          endpoints.map(() => ({
            preflight: 204,
            origin: "https://app.fidyapp.com",
            wrong: 405,
            withoutCookie: 401,
            withoutBinding: 401,
            withoutOrigin: 403,
            bearer: 401,
          }))
        );

        yield* journey.exec(
          "UPDATE users SET trial_started_at_ms=unixepoch()*1000,trial_ends_at_ms=unixepoch()*1000+604800000"
        );

        const [trial] = yield* journey.exec(
          "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',trial_started_at_ms/1000.0,'unixepoch') AS startedAt,strftime('%Y-%m-%dT%H:%M:%fZ',trial_ends_at_ms/1000.0,'unixepoch') AS endsAt FROM users"
        );

        const offers = yield* native(() => journey.browser(0, "/subscription/offers"));
        expect(offers.status).toBe(200);
        expect(yield* native(() => offers.json())).toMatchObject({ data: launchPrices });
        const standing = yield* native(() => journey.browser(0, "/subscription/status"));
        expect(standing.status).toBe(200);
        expect(yield* native(() => standing.json())).toMatchObject({
          data: {
            accessTier: "pro",
            hasProGrant: false,
            trialPeriod: trial,
            paidSubscription: null,
            cancellation: null,
            recentAttempts: [],
          },
        });

        const audits = journey.exec("SELECT count(*) AS n FROM audit_entries");
        const before = yield* audits;
        yield* journey.exec("UPDATE web_sessions SET revoked_at_ms=created_at_ms");
        expect((yield* native(() => journey.browser(0, "/subscription/status"))).status).toBe(401);
        expect(yield* audits).toStrictEqual(before);
      })
  );

  test.effect(
    "settles a held charge from its callback and leaves Wompi to answer for erasure",
    () =>
      Effect.gen(function* () {
        const journey = yield* openJourney;
        yield* journey.grant;
        const { charge, attempt } = yield* beginCharge(journey);
        expect(charge).toStrictEqual({
          reference: `fidy-${attempt}`,
          amount: 2_890_000,
          currency: "COP",
          source: 5101,
        });
        expect(
          yield* journey.exec(
            "SELECT id,status,collection_state AS collection FROM billing_attempts"
          )
        ).toStrictEqual([{ id: attempt, status: "pending", collection: "sent" }]);
        expect(yield* deliverEvent(journey, "prod")).toBe(400);
        expect(yield* deliverEvent(journey, "test", "test_events_forged")).toBe(400);

        const driver = yield* caseDriver(journey.runtime);
        expect((yield* admitPurge(journey.runtime)).status).toBe(202);
        expect(yield* driver.step()).toBe("Draining");
        expect(yield* deliverEvent(journey)).toBe(200);
        expect(yield* settledRows(journey.user, settlement)).toStrictEqual([settled]);
        yield* releaseProvider(journey.runtime)("charge_control");
        yield* workflowReaches(journey.runtime)({
          binding: "BILLING_COLLECTION_WORKFLOW",
          id: `collect-${alice.user}-${attempt}`,
          status: "complete",
        });
        expect(yield* deliverEvent(journey)).toBe(200);
        expect(yield* journey.exec(settlement)).toStrictEqual([settled]);
        expect(yield* journey.provider("SELECT count(*) AS n FROM charge_posts")).toStrictEqual([
          { n: 1 },
        ]);
        yield* reachExternalPending(driver);
      })
  );

  test.effect(
    "drains until Wompi answers a source creation that was cancelled before erasure",
    () =>
      Effect.gen(function* () {
        const journey = yield* openJourney;
        yield* journey.grant;
        yield* journey.provider("CREATE TABLE held_source(issued INTEGER,released INTEGER)");
        yield* journey.provider("INSERT INTO held_source VALUES(0,0)");
        const submission = yield* Effect.forkChild(submit(journey, "tok_test_held_source"));
        yield* settledRows(journey.providerRows, "SELECT 1 FROM held_source WHERE issued=1");
        const driver = yield* caseDriver(journey.runtime);

        yield* cancelRegistration(journey);
        expect((yield* admitPurge(journey.runtime)).status).toBe(202);
        expect(yield* driver.step()).toBe("Draining");
        expect(yield* driver.step()).toBe("Draining");
        yield* releaseProvider(journey.runtime)("held_source");
        yield* Fiber.join(submission);
        yield* reachExternalPending(driver);
        expect(yield* journey.provider("SELECT issued FROM held_source")).toStrictEqual([
          { issued: 1 },
        ]);
      })
  );

  test.effect.each([
    {
      ending: "failed without saying whether it exists",
      cardToken: "tok_test_lost_source",
      billingEmail: "payer@example.com",
      status: "source-verifying",
      cancelled: true,
    },
    {
      ending: "is still unknown while the checkout is open",
      cardToken: "tok_test_lost_source",
      billingEmail: "payer@example.com",
      status: "source-verifying",
      cancelled: false,
    },
    {
      ending: "belongs to another email",
      cardToken: "tok_test_card",
      billingEmail: "other@example.com",
      status: "refused",
      cancelled: true,
    },
  ])("erases a User whose Wompi source $ending", ({ cardToken, billingEmail, status, cancelled }) =>
    Effect.gen(function* () {
      const journey = yield* openJourney;
      yield* journey.grant;
      const submitted = yield* submit(journey, cardToken, billingEmail);
      expect(yield* native(() => submitted.json())).toMatchObject({ status });

      if (cancelled) yield* cancelRegistration(journey);
      const driver = yield* caseDriver(journey.runtime);
      expect((yield* admitPurge(journey.runtime)).status).toBe(202);
      yield* reachExternalPending(driver);
    })
  );
});
