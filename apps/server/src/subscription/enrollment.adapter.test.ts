import { it } from "@effect/vitest";
import { DateTime, Effect, Match, Option, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Base64Url } from "effect/encoding";
import { expect } from "vitest";
import { UserId } from "~/identity/model.pure";
import { OutboundHttpRequest, type OutboundHttpResponse } from "~/outbound-http/declarations";
import { browserOrigins } from "~/runtime/runtime-contract";
import type {
  EnrollmentContext,
  NativeEnrollmentEnv,
} from "~/subscription/internal/enrollment-session";
import {
  answerRegistration,
  recoverLocalBilling,
} from "~/subscription/internal/local-billing-work";
import { nativeBillingRequest } from "~/subscription/internal/native-billing";
import { nativeEnrollment } from "~/subscription/internal/native-enrollment";
import { pricingResponse } from "~/subscription/internal/pricing-object";
import { BillingAttemptId, type Price } from "./model.pure";
import { LocalBillingCollection, collectUserBillingUrl } from "./subscription-contract";
import { type OwnerStore, namespaceOf, pricingStore, userStore } from "./owner-store.test-fixture";

const start = Date.parse("2026-03-10T15:00:00.000Z");

const minute = 60_000;

const alice = "10000000-0000-4000-8000-000000000051";

const bob = "10000000-0000-4000-8000-000000000052";

const requestId = "20000000-0000-4000-8000-000000000001";

const monthlyPrice = "22700000-0000-4000-8000-000000000002";

const newerPrice = "22700000-0000-4000-8000-000000000102";

const newestPrice = "22700000-0000-4000-8000-000000000103";

const enrollmentUrl = "https://user.invalid/web/subscription/payment-enrollments/";

const firstLogin = {
  session: "10000000-0000-4000-8000-000000000061",
  bearer: "1".repeat(43),
  at: start,
};

const laterLogin = {
  session: "10000000-0000-4000-8000-000000000062",
  bearer: "2".repeat(43),
  at: start + 14 * minute,
};

type Login = typeof firstLogin;

const priceTerms = (id: string, amount: string): typeof Price.Encoded => ({
  id,
  billingPeriod: "monthly",
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  money: { amount, currency: "COP" },
  renewalTerms: {
    automaticRenewal: true,
    renewalReminder: "none",
    cancellation: "future-renewals-only",
    paidAccessEnds: "paid-period-end",
  },
  paymentMethods: ["card", "nequi", "daviplata"],
});

const sandbox = {
  BROWSER_ORIGIN: browserOrigins.production,
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "pub_test_ownerfixture",
  WOMPI_PRIVATE_KEY: "prv_test_ownerfixture",
  WOMPI_INTEGRITY_SECRET: "test_integrity_ownerfixture",
} as const;

const production = {
  ...sandbox,
  WOMPI_ENVIRONMENT: "production",
  WOMPI_PUBLIC_KEY: "pub_prod_ownerfixture",
  WOMPI_PRIVATE_KEY: "prv_prod_ownerfixture",
  WOMPI_INTEGRITY_SECRET: "prod_integrity_ownerfixture",
} as const;

const answered = (status: number, body: unknown): OutboundHttpResponse => ({
  status,
  headers: {},
  body: new TextEncoder().encode(JSON.stringify(body)),
});

type Acceptance = Readonly<{ permalink: string; acceptance_token: string }>;

const acceptance = (name: string): Acceptance => {
  const permalink = `https://wompi.example/${name}.pdf`;
  const claims = Base64Url.encode(JSON.stringify({ permalink, file_hash: "a".repeat(64) }));

  return { permalink, acceptance_token: `header.${claims}.${name}` };
};

const merchant = {
  data: {
    presigned_acceptance: acceptance("terms"),
    presigned_personal_data_auth: acceptance("personal"),
  },
};

class Wompi {
  readonly created: Array<unknown> = [];
  sourceStatus: "AVAILABLE" | "DECLINED" = "AVAILABLE";
  duringCreation: Effect.Effect<void> = Effect.void;
  tokenStatus: "PENDING" | "APPROVED" = "PENDING";
  answer(request: OutboundHttpRequest): OutboundHttpResponse {
    return Match.value(request).pipe(
      Match.tags({
        WompiMerchant: () => answered(200, merchant),
        WompiNequiApproval: ({ token }) =>
          answered(200, { data: { id: Redacted.value(token), status: this.tokenStatus } }),
        WompiCreatePaymentSource: ({ body }) => {
          this.created.push(JSON.parse(body));

          return answered(201, { data: { id: 5101, status: this.sourceStatus } });
        },
        WompiVerifyPaymentSource: ({ sourceId }) =>
          answered(200, {
            data: {
              id: sourceId,
              type: this.tokenStatus === "APPROVED" ? "NEQUI" : "CARD",
              status: "AVAILABLE",
              customer_email: "payer@example.com",
            },
          }),
        WompiCreateTransaction: () =>
          answered(422, {
            error: {
              type: "INPUT_VALIDATION_ERROR",
              messages: { valid_amount_in_cents: ["El monto mínimo es $1,500"] },
            },
          }),
      }),
      Match.orElse(() => answered(404, {}))
    );
  }
}

const seedUser = (store: OwnerStore, user: string): void => {
  store.storage.sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?)",
    user,
    start
  );
};

const grantProcessing = (store: OwnerStore, user: string): void => {
  store.storage.sql.exec(
    "INSERT INTO consent_history(user_id,record_type,occurred_at_ms) VALUES(?,'processing_grant',?)",
    user,
    start
  );
};

const logIn = Effect.fn(function* (store: OwnerStore, { session, bearer, at }: Login) {
  const digest = yield* Effect.tryPromise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer))
  ).pipe(Effect.orDie);

  store.storage.sql.exec(
    "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES(?,?,?,?,?,?,?,?)",
    session,
    session,
    alice,
    digest,
    at,
    at + 10 * minute,
    at + 60 * minute,
    at + 90 * 24 * 60 * minute
  );
});

const Registered = Schema.Struct({
  operationId: Schema.String,
  deadlineMs: Schema.Int,
});

type Call = Readonly<{ path: string; login: Login; body: Option.Option<unknown> }>;

const requestOf = ({ path, login, body }: Call): Request =>
  new Request(enrollmentUrl + path, {
    method: Option.isSome(body) ? "POST" : "GET",
    headers: {
      origin: browserOrigins.production,
      cookie: `__Host-fidy_session=${login.bearer}`,
      "Fidy-Session-Binding": login.session,
      "content-type": "application/json",
    },
    ...Option.match(body, {
      onNone: () => ({}),
      onSome: (value) => ({ body: JSON.stringify(value) }),
    }),
  });

type Answer = Readonly<{ status: number; body: unknown }>;

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const answerOf = Effect.fn(function* (response: Response) {
  const text = yield* Effect.tryPromise(() => response.text());

  const answer: Answer = {
    status: response.status,
    body: text === "" ? "" : yield* decodeJson(text),
  };

  return answer;
}, Effect.orDie);

const unavailable = { status: 503, body: "" };

const answeringOwner = <E, R>(
  work: Effect.Effect<Response, E, R>
): Effect.Effect<Answer, never, R> =>
  work.pipe(
    Effect.catchCause(() => Effect.succeed(new Response(null, { status: 503 }))),
    Effect.flatMap(answerOf)
  );

const publicationOf = (id: string, amount: string): Request =>
  new Request("https://pricing.internal/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      publicationId: id,
      price: priceTerms(id, amount),
      authority: {
        permission: "pricing.publish",
        operatorId: "operator",
        expiresAtMs: start + 365 * 24 * 60 * minute,
      },
    }),
  });

const openOwners = Effect.gen(function* () {
  yield* TestClock.setTime(start);
  const wompi = new Wompi();
  const owners = { user: yield* userStore(), pricing: yield* pricingStore() };
  const network = { losesRegistration: false, owner: alice };
  const offers: Array<unknown> = [];
  seedUser(owners.user, alice);
  grantProcessing(owners.user, alice);
  yield* logIn(owners.user, firstLogin);

  const PRICING = yield* namespaceOf((_name, request) =>
    owners.pricing.run(pricingResponse(request, owners.pricing.storage, true)).pipe(
      Effect.orDie,
      Effect.filterOrFail(
        () => !(network.losesRegistration && request.url.endsWith("/register")),
        () => "lost reply" as const
      )
    )
  );

  const env = {
    ...sandbox,
    PRICING,
    BILLING_COLLECTION_QUEUE: {
      send: (work: unknown): Promise<void> => {
        offers.push(work);

        return Promise.resolve();
      },
    },
  };

  const context = (): EnrollmentContext & { env: typeof env } => ({
    env,
    storage: owners.user.storage,
    transport: () =>
      Effect.succeed({
        execute: (request) =>
          Effect.andThen(
            OutboundHttpRequest.$is("WompiCreatePaymentSource")(request)
              ? wompi.duringCreation
              : Effect.void,
            Effect.sync(() => wompi.answer(request))
          ),
      }),
  });

  const enroll = (
    path: string,
    body: Option.Option<unknown> = Option.none(),
    login: Login = firstLogin
  ): Effect.Effect<Answer> =>
    answeringOwner(
      owners.user.run(
        nativeEnrollment(context(), requestOf({ path, login, body }), (id) => id === network.owner)
      )
    );

  const publish = Effect.fn(function* (id: string, amount: string) {
    const response = yield* owners.pricing.run(
      pricingResponse(publicationOf(id, amount), owners.pricing.storage, true)
    );

    expect(response.status).toBe(200);
  });

  const registration = (
    action: "outcome" | "cancel",
    owns: (id: string) => boolean = (id) => id === alice
  ): Effect.Effect<Answer> => {
    const { request } = owners.user.storage.sql
      .exec("SELECT request FROM billing_admissions")
      .one();

    return answeringOwner(
      owners.user.run(
        answerRegistration(
          new Request(`https://user.invalid/billing/registration-${action}`, {
            method: "POST",
            body: Schema.decodeUnknownSync(Schema.String)(request),
          }),
          owns
        )
      )
    );
  };

  const restart = Effect.gen(function* () {
    owners.user = yield* owners.user.restart;
    owners.pricing = yield* owners.pricing.restart;
  });

  const check = Effect.suspend(() =>
    owners.user.run(recoverLocalBilling({ ...context(), env, owns: (id) => id === alice }))
  );

  const DIRECTORY = yield* namespaceOf(() => Effect.succeed(new Response(null, { status: 204 })));

  const refuseCharge = Effect.suspend(() =>
    Schema.encodeUnknownEffect(Schema.fromJsonString(LocalBillingCollection))(offers.at(-1))
  ).pipe(
    Effect.flatMap((body) =>
      owners.user.run(
        nativeBillingRequest({
          ...context(),
          env: { ...env, DIRECTORY },
          request: new Request(collectUserBillingUrl, { method: "POST", body }),
          owns: (id) => id === alice,
        })
      )
    )
  );

  const rows = (sql: string): ReadonlyArray<unknown> => owners.user.storage.sql.exec(sql).toArray();

  return {
    owners,
    wompi,
    network,
    offers,
    refuseCharge,
    enroll,
    publish,
    registration,
    restart,
    check,
    rows,
  };
});

type Owners = Effect.Success<typeof openOwners>;

const Prepared = Schema.Struct({ enrollmentId: Schema.String });

const prepare = Effect.fn(function* (
  owners: Owners,
  input: { priceId: string; method: string } = { priceId: monthlyPrice, method: "card" }
) {
  const prepared = yield* owners.enroll("prepare", Option.some(input));
  expect(prepared.status).toBe(200);

  return {
    prepared,
    enrollmentId: (yield* Schema.decodeUnknownEffect(Prepared)(prepared.body)).enrollmentId,
  };
});

const decisions = {
  acceptedEndUserPolicy: true,
  acceptedPersonalDataAuthorization: true,
  authorizedRecurringCharges: true,
};

type CardSubmission = Readonly<{
  enrollmentId: string;
  paymentRequestId: string;
  method: "card";
  paymentSourceMode: "create";
  billingEmail: string;
  cardToken: string;
  decisions: typeof decisions;
}>;

const cardPayload = (enrollmentId: string): CardSubmission => ({
  enrollmentId,
  paymentRequestId: requestId,
  method: "card",
  paymentSourceMode: "create",
  billingEmail: "payer@example.com",
  cardToken: "tok_test_card",
  decisions,
});

const custody = "SELECT count(*) AS attempts,(SELECT count(*) FROM payment_sources) AS sources";

const custodyOf = (owners: Owners): ReadonlyArray<unknown> =>
  owners.rows(`${custody} FROM billing_attempts`);

const nothingKept = [{ attempts: 0, sources: 0 }];

const oneAttempt = [{ attempts: 1, sources: 1 }];

const pendingReport = (
  owners: Owners,
  { enrollmentId, priceId, amount }: { enrollmentId: string; priceId: string; amount: string }
): Answer => {
  const { id, created } = owners.owners.user.storage.sql
    .exec("SELECT id,created_at_ms AS created FROM billing_attempts")
    .one();

  return {
    status: 200,
    body: {
      status: "payment-pending",
      enrollmentId,
      billingAttempt: {
        status: "pending",
        id,
        priceId,
        money: { amount, currency: "COP" },
        billingPeriod: "monthly",
        serviceMarket: "CO",
        taxTreatment: "not-taxable",
        timeZone: "America/Bogota",
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(Number(created))),
      },
    },
  };
};

const wallets = {
  sandbox: {
    WOMPI_DAVIPLATA_OTP_SEND_URL: "https://sandbox.wompi.co/v1/otp/send",
    WOMPI_DAVIPLATA_OTP_CONFIRM_URL: "https://sandbox.wompi.co/v1/otp/confirm",
  },
  production: {
    WOMPI_DAVIPLATA_OTP_SEND_URL: "https://production.wompi.co/v1/otp/send",
    WOMPI_DAVIPLATA_OTP_CONFIRM_URL: "https://production.wompi.co/v1/otp/confirm",
  },
} as const;

type Deployment = Omit<NativeEnrollmentEnv, "PRICING">;

const deployments: ReadonlyArray<
  readonly [name: string, deployment: Deployment, methods: ReadonlyArray<string>]
> = [
  ["a sandbox without an OTP policy", sandbox, ["card", "nequi"]],
  [
    "a sandbox with its OTP policy",
    { ...sandbox, ...wallets.sandbox },
    ["card", "nequi", "daviplata"],
  ],
  [
    "a sandbox with a production OTP policy",
    { ...sandbox, ...wallets.production },
    ["card", "nequi"],
  ],
  [
    "production before activation",
    { ...production, ...wallets.production, WOMPI_DAVIPLATA_ACTIVATED: "disabled" },
    ["card", "nequi"],
  ],
  [
    "production after activation",
    { ...production, ...wallets.production, WOMPI_DAVIPLATA_ACTIVATED: "enabled" },
    ["card", "nequi", "daviplata"],
  ],
  [
    "production after activation with a sandbox OTP policy",
    { ...production, ...wallets.sandbox, WOMPI_DAVIPLATA_ACTIVATED: "enabled" },
    ["card", "nequi"],
  ],
];

it.effect("lists the payment methods that each deployment can enroll", () =>
  Effect.gen(function* () {
    const { owners } = yield* openOwners;
    const PRICING = yield* namespaceOf(() => Effect.succeed(new Response(null, { status: 503 })));

    const listed = yield* Effect.forEach(
      deployments,
      Effect.fnUntraced(function* ([name, deployment]) {
        const response = yield* owners.user.run(
          nativeEnrollment(
            {
              env: { ...deployment, PRICING },
              storage: owners.user.storage,
              transport: () => Effect.die("availability asked Wompi"),
            },
            requestOf({ path: "availability", login: firstLogin, body: Option.none() }),
            () => true
          )
        );

        const { status, body } = yield* answerOf(response);

        return [name, status, response.headers.get("cache-control"), body];
      })
    );

    expect(listed).toStrictEqual(
      deployments.map(([name, , enabledMethods]) => [name, 200, "no-store", { enabledMethods }])
    );
  })
);

it.effect("enrolls only from the fresh session of a User who granted processing", () =>
  Effect.gen(function* () {
    const { owners, enroll } = yield* openOwners;
    yield* TestClock.setTime(start + 10 * minute - 1);
    expect((yield* enroll("availability")).status).toBe(200);
    yield* TestClock.setTime(start + 10 * minute);
    expect((yield* enroll("availability")).status).toBe(401);

    const ungranted = yield* userStore();
    seedUser(ungranted, alice);
    yield* logIn(ungranted, firstLogin);
    owners.user = ungranted;
    yield* TestClock.setTime(start + 10 * minute - 1);
    expect((yield* enroll("availability")).status).toBe(401);
    grantProcessing(ungranted, alice);
    expect((yield* enroll("availability")).status).toBe(200);
  })
);

it.effect("submits the registered Price once and repeats its report after a restart", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const { prepared, enrollmentId } = yield* prepare(owners);
    expect(prepared.body).toMatchObject({
      status: "prepared",
      method: "card",
      price: priceTerms(monthlyPrice, "28900"),
      paymentSourceMode: "create",
      wompiPublicKey: "pub_test_ownerfixture",
      expiresAt: "2026-03-10T15:15:00.000Z",
      contracts: { endUserPolicy: { providerContentHash: "a".repeat(64) } },
    });

    const submission = cardPayload(enrollmentId);
    const first = yield* owners.enroll("submit", Option.some(submission));
    expect(first).toStrictEqual(
      pendingReport(owners, { enrollmentId, priceId: monthlyPrice, amount: "28900" })
    );
    expect(owners.wompi.created).toStrictEqual([
      {
        type: "CARD",
        token: "tok_test_card",
        customer_email: "payer@example.com",
        acceptance_token: merchant.data.presigned_acceptance.acceptance_token,
        accept_personal_auth: merchant.data.presigned_personal_data_auth.acceptance_token,
      },
    ]);

    yield* owners.restart;
    expect(yield* owners.enroll("submit", Option.some(submission))).toStrictEqual(first);
    expect(
      (yield* owners.enroll(
        "submit",
        Option.some({ ...submission, billingEmail: "other@example.com" })
      )).status
    ).toBe(400);
    expect(custodyOf(owners)).toStrictEqual(oneAttempt);
    expect(owners.wompi.created).toHaveLength(1);
    expect(
      owners.rows("SELECT operation,outcome,occurred_at_ms AS at FROM audit_entries")
    ).toStrictEqual([
      { operation: "subscription.submitPaymentEnrollment", outcome: "success", at: start },
    ]);

    expect((yield* owners.registration("cancel")).body).toMatchObject({
      outcome: "committed",
      request: { deadlineMs: start + 15 * minute },
    });
  })
);

it.effect.each([
  { card: "the same card", choice: {}, mode: "reuse" },
  { card: "another card", choice: { replaceFailedSource: true }, mode: "create" },
])("lets a User pay again with $card after Wompi refuses the charge", ({ choice, mode }) =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const card = { priceId: monthlyPrice, method: "card" };
    const { enrollmentId } = yield* prepare(owners, card);
    yield* owners.enroll("submit", Option.some(cardPayload(enrollmentId)));
    yield* owners.check;
    yield* owners.refuseCharge;

    const again = yield* prepare(owners, { ...card, ...choice });
    expect(again.prepared.body).toMatchObject({ paymentSourceMode: mode });
    const newCard = cardPayload(again.enrollmentId);
    const { method: _method, cardToken: _cardToken, ...sameCard } = newCard;
    const form = mode === "create" ? newCard : sameCard;

    const submitted = yield* owners.enroll(
      "submit",
      Option.some({
        ...form,
        paymentSourceMode: mode,
        paymentRequestId: "20000000-0000-4000-8000-000000000002",
      })
    );

    expect(submitted).toMatchObject({ status: 200, body: { status: "payment-pending" } });
    expect(
      owners.rows("SELECT collection_state AS state,status FROM billing_attempts ORDER BY rowid")
    ).toStrictEqual([
      { state: "rejected", status: "failed" },
      { state: "armed", status: "pending" },
    ]);
  })
);

it.effect("keeps a committed attempt with its own User", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const { enrollmentId } = yield* prepare(owners);
    const body = Option.some(cardPayload(enrollmentId));
    const neighbor = yield* userStore();
    seedUser(neighbor, bob);
    grantProcessing(neighbor, bob);
    const own = owners.owners.user;
    owners.owners.user = neighbor;
    expect((yield* owners.enroll("submit", body)).status).toBe(401);
    owners.owners.user = own;
    owners.network.owner = bob;
    expect((yield* owners.enroll("submit", body)).status).toBe(401);
    owners.network.owner = alice;
    expect((yield* owners.enroll("submit", body)).body).toMatchObject({
      status: "payment-pending",
    });

    const { id } = own.storage.sql.exec("SELECT id FROM billing_attempts").one();
    expect(yield* owners.check).toStrictEqual({ attempted: 1, failed: 0 });
    expect(owners.offers).toStrictEqual([
      LocalBillingCollection.make({
        userId: UserId.make(alice),
        attemptId: yield* Schema.decodeUnknownEffect(BillingAttemptId)(id),
      }),
    ]);
    expect(
      owners.owners.pricing.storage.sql
        .exec("SELECT user_id,operation_id,outcome FROM price_registrations")
        .toArray()
    ).toStrictEqual([{ user_id: alice, operation_id: id, outcome: "committed" }]);
    expect(neighbor.storage.sql.exec("SELECT id FROM billing_attempts").toArray()).toStrictEqual(
      []
    );
  })
);

it.effect("refuses to charge a Price that replaced the displayed one", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const { enrollmentId } = yield* prepare(owners);
    yield* owners.publish(newerPrice, "31900");
    expect(yield* owners.enroll("submit", Option.some(cardPayload(enrollmentId)))).toStrictEqual({
      status: 200,
      body: { status: "refused", enrollmentId, reason: "terms-changed" },
    });
    expect(custodyOf(owners)).toStrictEqual(nothingKept);
    expect(owners.wompi.created).toStrictEqual([]);
  })
);

it.effect("charges the registered terms after the registration reply was lost", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const { enrollmentId } = yield* prepare(owners);
    const submission = Option.some(cardPayload(enrollmentId));
    owners.network.losesRegistration = true;
    expect(yield* owners.enroll("submit", submission)).toStrictEqual(unavailable);
    expect(owners.rows("SELECT outcome,terms FROM billing_admissions")).toStrictEqual([
      { outcome: null, terms: null },
    ]);
    owners.network.losesRegistration = false;
    yield* owners.publish(newerPrice, "31900");
    yield* owners.restart;

    const [registered] = owners.owners.pricing.storage.sql
      .exec("SELECT price_id,request,next_check_ms FROM price_registrations")
      .toArray();

    expect(registered).toMatchObject({
      price_id: monthlyPrice,
      next_check_ms: start + 15 * minute,
    });
    expect(
      yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Registered))(registered?.request)
    ).toMatchObject({ deadlineMs: start + 15 * minute });

    const settled = yield* owners.enroll("submit", submission);
    expect(settled).toStrictEqual(
      pendingReport(owners, { enrollmentId, priceId: monthlyPrice, amount: "28900" })
    );
  })
);

const refusals = ["ABORT,'refused'", "IGNORE"];

it.effect.each(
  ["billing_transition_audit", "audit_entries"].flatMap((table) =>
    refusals.map((refusal) => ({ table, refusal }))
  )
)(
  "keeps neither an attempt nor a source when the write to $table ends in $refusal",
  ({ table, refusal }) =>
    Effect.gen(function* () {
      const owners = yield* openOwners;
      const { enrollmentId } = yield* prepare(owners);
      const submission = Option.some(cardPayload(enrollmentId));
      const { sql } = owners.owners.user.storage;
      sql.exec(
        `CREATE TRIGGER refuse_audit BEFORE INSERT ON ${table} BEGIN SELECT RAISE(${refusal}); END`
      );
      expect(yield* owners.enroll("submit", submission)).toStrictEqual(unavailable);
      expect(custodyOf(owners)).toStrictEqual(nothingKept);
      sql.exec("DROP TRIGGER refuse_audit");
      yield* TestClock.adjust("3 seconds");
      expect(yield* owners.enroll("submit", submission)).toStrictEqual(
        pendingReport(owners, { enrollmentId, priceId: monthlyPrice, amount: "28900" })
      );
      expect(owners.wompi.created).toHaveLength(1);
    })
);

it.effect("fences a late submit once the cancellation of its registration is stored", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const { enrollmentId } = yield* prepare(owners);
    const submission = Option.some(cardPayload(enrollmentId));
    owners.network.losesRegistration = true;
    yield* owners.enroll("submit", submission);
    owners.network.losesRegistration = false;

    expect((yield* owners.registration("cancel", (id) => id === bob)).status).toBe(404);
    expect((yield* owners.registration("outcome")).status).toBe(409);
    const { sql } = owners.owners.user.storage;
    yield* Effect.forEach(
      refusals,
      Effect.fnUntraced(function* (refusal) {
        sql.exec(
          `CREATE TRIGGER refuse_fence BEFORE UPDATE OF outcome ON billing_admissions BEGIN SELECT RAISE(${refusal}); END`
        );
        expect(yield* owners.registration("cancel")).toStrictEqual(unavailable);
        expect(
          owners.rows(
            "SELECT a.outcome,e.state FROM billing_admissions a JOIN payment_enrollments e ON e.id=a.subject_id"
          )
        ).toStrictEqual([{ outcome: null, state: "prepared" }]);
        sql.exec("DROP TRIGGER refuse_fence");
      })
    );
    expect(yield* owners.registration("cancel")).toMatchObject({
      status: 200,
      body: { outcome: "cancelled", request: { deadlineMs: start + 15 * minute } },
    });
    expect(yield* owners.enroll("submit", submission)).toStrictEqual({
      status: 200,
      body: { status: "refused", enrollmentId, reason: "expired" },
    });
    expect(custodyOf(owners)).toStrictEqual(nothingKept);
    expect(owners.wompi.created).toStrictEqual([]);
  })
);

it.effect.each([
  { first: "erasure", held: "creating", answered: "refused" },
  { first: "cancellation", held: "expired", answered: "expired" },
])(
  "leaves a held source creation unsettled until Wompi answers when $first came first",
  ({ first, held, answered: settledState }) =>
    Effect.gen(function* () {
      const owners = yield* openOwners;
      const { enrollmentId } = yield* prepare(owners);

      const creation = (): ReadonlyArray<unknown> =>
        owners.rows("SELECT state,source_creation AS creation FROM payment_enrollments");

      const erase = Effect.sync(() => {
        owners.owners.user.storage.sql.exec(
          "INSERT INTO erasure_requests(id,user_id,state) VALUES('erasure',?,'Draining')",
          alice
        );
      });

      const cancel = owners.registration;
      const whileHeld: Array<unknown> = [];
      owners.wompi.sourceStatus = "DECLINED";
      owners.wompi.duringCreation = Effect.gen(function* () {
        if (first === "erasure") yield* erase;
        whileHeld.push((yield* cancel("cancel")).status);

        if (first === "cancellation") yield* erase;
        whileHeld.push(...creation());
      });

      expect(yield* owners.enroll("submit", Option.some(cardPayload(enrollmentId)))).toStrictEqual({
        status: 200,
        body: { status: "refused", enrollmentId, reason: "provider-declined" },
      });
      expect(whileHeld).toStrictEqual([200, { state: held, creation: "issued" }]);
      expect(creation()).toStrictEqual([{ state: settledState, creation: "settled" }]);
      expect(owners.wompi.created).toHaveLength(1);
      expect(custodyOf(owners)).toStrictEqual(nothingKept);
    })
);

it.effect("waits for Wompi to approve a Nequi token before charging it", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    const { enrollmentId } = yield* prepare(owners, { priceId: monthlyPrice, method: "nequi" });
    const { cardToken: _cardToken, ...payload } = cardPayload(enrollmentId);

    const submission = Option.some({
      ...payload,
      method: "nequi",
      nequiToken: "nequi_test_wallet",
    });

    expect((yield* owners.enroll("submit", submission)).status).toBe(400);
    expect(owners.wompi.created).toStrictEqual([]);
    expect(custodyOf(owners)).toStrictEqual(nothingKept);
    owners.wompi.tokenStatus = "APPROVED";
    expect(yield* owners.enroll("submit", submission)).toStrictEqual(
      pendingReport(owners, { enrollmentId, priceId: monthlyPrice, amount: "28900" })
    );
    expect(owners.rows("SELECT method,wompi_source_id FROM payment_sources")).toStrictEqual([
      { method: "nequi", wompi_source_id: 5101 },
    ]);
  })
);

it.effect("accepts a submit until the enrollment deadline and expires it from then on", () =>
  Effect.gen(function* () {
    const submitAt = Effect.fnUntraced(function* (elapsed: number, losesRegistration: boolean) {
      const owners = yield* openOwners;
      const { enrollmentId } = yield* prepare(owners);
      yield* logIn(owners.owners.user, laterLogin);
      yield* TestClock.setTime(start + elapsed);
      owners.network.losesRegistration = losesRegistration;

      const answer = yield* owners.enroll(
        "submit",
        Option.some(cardPayload(enrollmentId)),
        laterLogin
      );

      return { owners, enrollmentId, answer };
    });

    const inTime = yield* submitAt(15 * minute - 1, false);
    expect(inTime.answer.body).toMatchObject({ status: "payment-pending" });

    const late = yield* submitAt(15 * minute, true);
    expect(late.answer).toStrictEqual({
      status: 200,
      body: { status: "refused", enrollmentId: late.enrollmentId, reason: "expired" },
    });
    expect(custodyOf(late.owners)).toStrictEqual(nothingKept);
    expect(yield* late.owners.enroll(late.enrollmentId, Option.none(), laterLogin)).toStrictEqual({
      status: 200,
      body: {
        status: "expired",
        enrollmentId: late.enrollmentId,
        method: "card",
        priceId: monthlyPrice,
      },
    });
  })
);

const renewedAt = Date.parse("2026-02-28T15:00:00.000Z");

const day = 24 * 60 * minute;

const paidAttempt = "30000000-0000-4000-8000-000000000001";

const seedPaidPeriod = ({ owners }: Owners): void => {
  const { sql } = owners.user.storage;
  const startsAt = Date.parse("2026-01-31T15:00:00.000Z");
  sql.exec("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", alice);
  sql.exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment,billing_email) VALUES('source','subscription','card',5101,'sandbox','payer@example.com')"
  );
  sql.exec(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_reference,amount,currency,billing_period,time_zone,wompi_environment,created_at_ms,collection_state,status,price_terms,paid_starts_at_ms,paid_ends_at_ms,paid_renewal_anchor_ms,finalized_at_ms,followup_due_at_ms) VALUES(?,'subscription','source',?,'28900','COP','monthly','America/Bogota','sandbox',?,'sent','succeeded',?,?,?,?,?,?)",
    paidAttempt,
    `fidy-${paidAttempt}`,
    startsAt,
    JSON.stringify(priceTerms(monthlyPrice, "28900")),
    startsAt,
    renewedAt,
    renewedAt,
    startsAt,
    renewedAt
  );
  sql.exec("UPDATE subscriptions SET current_paid_attempt_id=?", paidAttempt);
};

const renewals =
  "SELECT renewal_attempt_number AS number,amount,period_starts_at_ms AS starts,period_ends_at_ms AS ends,collection_state AS state,status FROM billing_attempts WHERE previous_paid_attempt_id IS NOT NULL ORDER BY renewal_attempt_number";

it.effect.each([
  {
    failure: "the bank declines",
    fail: ({ owners }: Owners): Effect.Effect<void> =>
      Effect.sync(() => {
        owners.user.storage.sql.exec(
          "UPDATE billing_attempts SET status='failed',collection_state='sent',finalized_at_ms=? WHERE renewal_attempt_number=1",
          renewedAt
        );
      }),
    state: "sent",
  },
  {
    failure: "Wompi refuses",
    fail: ({ refuseCharge }: Owners): Effect.Effect<void> =>
      refuseCharge.pipe(Effect.orDie, Effect.asVoid),
    state: "rejected",
  },
])("renews at the latest Price and retries on its own terms what $failure", ({ fail, state }) =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    seedPaidPeriod(owners);
    yield* owners.publish(newerPrice, "31900");
    yield* TestClock.setTime(renewedAt - 1);
    yield* owners.check;
    expect(owners.rows(renewals)).toStrictEqual([]);

    yield* TestClock.setTime(renewedAt);
    yield* owners.check;
    yield* owners.check;

    const renewal = {
      number: 1,
      amount: "31900",
      starts: renewedAt,
      ends: Date.parse("2026-03-31T15:00:00.000Z"),
      state: "armed",
      status: "pending",
    };

    expect(owners.rows(renewals)).toStrictEqual([renewal]);

    yield* fail(owners);
    yield* owners.publish(newestPrice, "35900");
    yield* TestClock.setTime(renewedAt + day - 1);
    yield* owners.check;
    expect(owners.rows(renewals)).toHaveLength(1);
    yield* TestClock.setTime(renewedAt + day);
    yield* owners.check;
    expect(owners.rows(renewals)).toStrictEqual([
      { ...renewal, state, status: "failed" },
      { ...renewal, number: 2 },
    ]);
  })
);

it.effect("retires only unclaimed renewals at the original grace boundary after restart", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    seedPaidPeriod(owners);
    yield* owners.publish(newerPrice, "31900");
    yield* TestClock.setTime(renewedAt);
    yield* owners.check;
    expect(owners.rows(renewals)).toHaveLength(1);
    yield* owners.restart;
    yield* TestClock.setTime(renewedAt + 3 * day - 1);
    yield* owners.check;
    expect(owners.offers).toHaveLength(2);
    const before = owners.offers.length;
    yield* TestClock.setTime(renewedAt + 3 * day);
    yield* owners.check;
    yield* TestClock.setTime(renewedAt + 4 * day);
    yield* owners.check;
    expect(owners.offers.slice(before)).toStrictEqual([]);
    expect(
      owners.rows(
        "SELECT status, no_charge_confirmed_at_ms AS closed FROM billing_attempts WHERE previous_paid_attempt_id IS NOT NULL"
      )
    ).toStrictEqual([{ status: "failed", closed: renewedAt + 3 * day }]);
  })
);

it.effect("keeps a sent renewal unresolved beyond grace for late evidence", () =>
  Effect.gen(function* () {
    const owners = yield* openOwners;
    seedPaidPeriod(owners);
    yield* owners.publish(newerPrice, "31900");
    yield* TestClock.setTime(renewedAt);
    yield* owners.check;
    owners.owners.user.storage.sql.exec(
      "UPDATE billing_attempts SET collection_state='sent',collection_sent_at_ms=? WHERE renewal_attempt_number=1",
      renewedAt
    );
    yield* owners.restart;
    yield* TestClock.setTime(renewedAt + 4 * day);
    yield* owners.check;
    expect(
      owners.rows(
        "SELECT collection_state AS state,status,no_charge_confirmed_at_ms AS closed FROM billing_attempts WHERE renewal_attempt_number=1"
      )
    ).toStrictEqual([{ state: "sent", status: "pending", closed: null }]);
  })
);
