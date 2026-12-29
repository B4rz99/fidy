import { it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { expect } from "vitest";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { InProcessNamespace } from "~/test-support/in-process-objects.test-fixture";
import { pricingResponse, recoverPricing } from "~/subscription/internal/pricing-object";
import { publishPrice } from "~/subscription/internal/publish-price";
import { type OwnerStore, namespaceOf, pricingStore } from "./owner-store.test-fixture";
import type { BillingRegistration } from "./subscription-contract";
import { Pricing } from "./subscription-runtime";

const now = Date.UTC(2026, 10, 17, 10);

const minute = 60_000;

const deadline = now + 5 * minute;

const farFuture = Date.UTC(2100, 0);

const user = "10000000-0000-4000-8000-000000000051";

const otherUser = "10000000-0000-4000-8000-000000000052";

const id = (index: number): string => `40000000-0000-4000-8000-00000000000${index}`;

const encoded = (value: unknown): string => JSON.stringify(value);

const terms = (priceId: string, billingPeriod: string, amount: string) =>
  ({
    id: priceId,
    money: { amount, currency: "COP" },
    billingPeriod,
    serviceMarket: "CO",
    taxTreatment: "not-taxable",
    renewalTerms: {
      automaticRenewal: true,
      renewalReminder: "none",
      cancellation: "future-renewals-only",
      paidAccessEnds: "paid-period-end",
    },
    paymentMethods: ["card", "nequi", "daviplata"],
  }) as const;

const weekly = terms("22700000-0000-4000-8000-000000000001", "weekly", "9900");

const monthly = terms("22700000-0000-4000-8000-000000000002", "monthly", "28900");

const yearly = terms("22700000-0000-4000-8000-000000000003", "yearly", "289900");

const raised = terms(id(1), "weekly", "10900");

const raisedAgain = terms(id(2), "weekly", "11900");

const authority = {
  permission: "pricing.publish",
  operatorId: "pricing-operator",
  expiresAtMs: now + 1,
};

const publication = (publicationId: string, price: typeof raised, changes = {}): string =>
  encoded({ publicationId, price, authority: { ...authority, ...changes } });

type Registration = typeof BillingRegistration.Encoded;

const renewal: Registration = {
  userId: user,
  operationId: id(5),
  admission: { kind: "renewal", previousPaidAttemptId: id(6) },
  inputsDigest: "a".repeat(64),
  billingPeriod: "weekly",
  deadlineMs: deadline,
};

const enrollment = (acceptedPriceId: string): Registration => ({
  ...renewal,
  operationId: id(7),
  admission: { kind: "enrollment", enrollmentId: id(8), acceptedPriceId },
});

const bodyOf = Effect.fnUntraced(function* (response: Response) {
  const text = yield* Effect.tryPromise(() => response.text());

  return {
    status: response.status,
    body:
      text === "" ? null : yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text),
  };
});

const request = (path: string, body: string): Request =>
  new Request(`https://pricing.internal/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });

const send = (store: OwnerStore, path: string, body: string): ReturnType<typeof bodyOf> =>
  store
    .run(pricingResponse(request(path, body), store.storage, true))
    .pipe(Effect.orDie, Effect.flatMap(bodyOf));

const offersRequest = (): Request => new Request("https://pricing.internal/offers");

const offers = (store: OwnerStore): ReturnType<typeof bodyOf> =>
  store
    .run(pricingResponse(offersRequest(), store.storage, true))
    .pipe(Effect.orDie, Effect.flatMap(bodyOf));

const answered = (body: unknown): Effect.Success<ReturnType<typeof bodyOf>> => ({
  status: 200,
  body,
});

const empty = (status: number): Effect.Success<ReturnType<typeof bodyOf>> => ({
  status,
  body: null,
});

const receipt = (publicationId: string, priceId: string): ReturnType<typeof answered> =>
  answered({ publicationId, priceId });

const registrations = (store: OwnerStore): ReadonlyArray<unknown> =>
  store.storage.sql
    .exec("SELECT outcome,next_check_ms AS next FROM price_registrations ORDER BY operation_id")
    .toArray();

const ownerCheck = Effect.fnUntraced(function* (store: OwnerStore, hasUserRoute: boolean = true) {
  const response = yield* store.run(
    pricingResponse(new Request(ownerCheckUrl, { method: "POST" }), store.storage, hasUserRoute)
  );

  return [response.status, response.headers.get("fidy-alarm-repaired")];
});

const openPricing = TestClock.setTime(now).pipe(Effect.andThen(pricingStore()));

type Call = Readonly<{ name: string; url: string; body: string }>;

const usersAnswering = Effect.fnUntraced(function* (respond: (body: string) => Response) {
  const calls: Array<Call> = [];

  const users = yield* namespaceOf((name, sent) =>
    Effect.tryPromise(() => sent.text()).pipe(
      Effect.map((body) => {
        calls.push({ name, url: sent.url, body });

        return respond(body);
      })
    )
  );

  return { calls, users };
});

const unavailable = (): Response => new Response(null, { status: 503 });

it.effect("publishes a weekly Price once and keeps its receipt through later ones", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;
    expect(yield* offers(store)).toStrictEqual(answered([weekly, monthly, yearly]));

    const first = publication(id(3), raised);
    expect(
      yield* send(store, "publish", publication(id(3), raised, { expiresAtMs: now }))
    ).toStrictEqual(empty(403));
    expect(yield* offers(store)).toStrictEqual(answered([weekly, monthly, yearly]));
    expect(yield* send(store, "publish", first)).toStrictEqual(receipt(id(3), id(1)));
    expect(yield* send(store, "publish", first)).toStrictEqual(receipt(id(3), id(1)));
    expect(yield* offers(store)).toStrictEqual(answered([raised, monthly, yearly]));

    yield* send(store, "publish", publication(id(4), raisedAgain));
    const restarted = yield* store.restart;
    expect(yield* send(restarted, "publish", first)).toStrictEqual(receipt(id(3), id(1)));

    const conflicts = [
      publication(id(3), terms(id(9), "weekly", "10900")),
      publication(id(3), terms(id(1), "weekly", "10901")),
      publication(id(3), raised, { operatorId: "another-operator" }),
      publication(id(9), raised),
    ];

    expect(
      yield* Effect.forEach(conflicts, (body) => send(restarted, "publish", body))
    ).toStrictEqual(conflicts.map(() => empty(409)));
    expect(yield* send(restarted, "publish", "{}")).toStrictEqual(empty(400));
    expect(yield* offers(restarted)).toStrictEqual(answered([raisedAgain, monthly, yearly]));
    expect(
      store.storage.sql
        .exec(
          "SELECT id,price_id AS price,operator_id AS operator,published_at_ms AS at FROM price_publications ORDER BY id"
        )
        .toArray()
    ).toStrictEqual([
      { id: id(3), price: id(1), operator: "pricing-operator", at: now },
      { id: id(4), price: id(2), operator: "pricing-operator", at: now },
    ]);
  })
);

it.effect("registers work at the current Price and keeps that Price for a repeat", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;
    const captured = answered({ ...renewal, price: weekly });
    expect(yield* send(store, "register", encoded(renewal))).toStrictEqual(captured);
    expect(store.storage.alarm).toStrictEqual(Option.some(deadline));

    yield* send(store, "publish", publication(id(3), raised));
    const restarted = yield* store.restart;
    expect(yield* send(restarted, "register", encoded(renewal))).toStrictEqual(captured);

    const conflicts: ReadonlyArray<Registration> = [
      { ...renewal, deadlineMs: deadline + 1 },
      { ...renewal, inputsDigest: "b".repeat(64) },
      { ...renewal, userId: otherUser },
      { ...renewal, operationId: id(9) },
    ];

    expect(
      yield* Effect.forEach(conflicts, (body) => send(restarted, "register", encoded(body)))
    ).toStrictEqual(conflicts.map(() => empty(409)));

    const fresh: Registration = {
      ...renewal,
      operationId: id(9),
      admission: { kind: "renewal", previousPaidAttemptId: id(9) },
    };

    expect(
      yield* send(restarted, "register", encoded({ ...fresh, deadlineMs: now }))
    ).toStrictEqual(empty(410));
    expect(registrations(restarted)).toStrictEqual([{ outcome: null, next: deadline }]);
    expect(
      yield* send(restarted, "register", encoded({ ...fresh, deadlineMs: now + 1 }))
    ).toStrictEqual(answered({ ...fresh, deadlineMs: now + 1, price: raised }));
    expect(store.storage.alarm).toStrictEqual(Option.some(now + 1));
  })
);

it.effect("registers an enrollment only at the Price its User accepted", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;
    yield* send(store, "publish", publication(id(3), raised));
    expect(yield* send(store, "register", encoded(enrollment(weekly.id)))).toStrictEqual(
      empty(409)
    );
    expect(registrations(store)).toStrictEqual([]);
    expect(yield* send(store, "register", encoded(enrollment(raised.id)))).toStrictEqual(
      answered({ ...enrollment(raised.id), price: raised })
    );
  })
);

it.effect("repairs a missing alarm or wake and reports each repair once", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;
    expect(yield* ownerCheck(store, false)).toStrictEqual([204, "0"]);
    yield* send(store, "register", encoded(renewal));
    expect(yield* ownerCheck(store)).toStrictEqual([204, "0"]);
    expect(yield* ownerCheck(store, false)).toStrictEqual([503, null]);

    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    expect(yield* ownerCheck(store)).toStrictEqual([204, "1"]);
    expect(store.storage.alarm).toStrictEqual(Option.some(deadline));
    expect(yield* ownerCheck(store)).toStrictEqual([204, "0"]);

    store.storage.sql.exec("UPDATE price_registrations SET next_check_ms=NULL");
    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    expect(yield* ownerCheck(store)).toStrictEqual([204, "1"]);
    expect(store.storage.alarm).toStrictEqual(Option.some(deadline));
    expect(registrations(store)).toStrictEqual([{ outcome: null, next: deadline }]);
  })
);

it.effect("asks the User for the outcome at the deadline until one is stored", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;

    const later: Registration = {
      ...renewal,
      operationId: id(9),
      admission: { kind: "renewal", previousPaidAttemptId: id(9) },
      deadlineMs: farFuture,
    };

    const waiting = { outcome: null, next: farFuture };
    yield* send(store, "register", encoded(renewal));
    yield* send(store, "register", encoded(later));
    const down = yield* usersAnswering(unavailable);

    yield* TestClock.setTime(deadline - 1);
    yield* store.run(recoverPricing(store.storage, down.users));
    expect(down.calls).toStrictEqual([]);

    yield* TestClock.setTime(deadline);
    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    yield* store.run(recoverPricing(store.storage, down.users));
    expect(down.calls).toStrictEqual([
      {
        name: user,
        url: "https://user.invalid/billing/registration-outcome",
        body: encoded(renewal),
      },
    ]);
    const retry = deadline + minute;
    expect(registrations(store)).toStrictEqual([{ outcome: null, next: retry }, waiting]);
    expect(store.storage.alarm).toStrictEqual(Option.some(retry));
    expect(
      yield* send(store, "publish", publication(id(3), raised, { expiresAtMs: farFuture }))
    ).toStrictEqual(receipt(id(3), id(1)));

    const restarted = yield* store.restart;

    const confused = yield* usersAnswering(() =>
      Response.json({ request: later, outcome: "committed" })
    );

    yield* TestClock.setTime(retry);
    yield* restarted.run(recoverPricing(restarted.storage, confused.users));
    expect(confused.calls).toHaveLength(1);
    expect(registrations(store)).toStrictEqual([{ outcome: null, next: retry + minute }, waiting]);

    const decided = yield* usersAnswering(() =>
      Response.json({ request: renewal, outcome: "committed" })
    );

    yield* TestClock.setTime(retry + minute);
    yield* restarted.run(recoverPricing(restarted.storage, decided.users));
    expect(registrations(store)).toStrictEqual([{ outcome: "committed", next: null }, waiting]);

    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    yield* TestClock.setTime(retry + 10 * minute);
    yield* restarted.run(recoverPricing(restarted.storage, decided.users));
    expect(decided.calls).toHaveLength(1);
    expect(yield* ownerCheck(restarted)).toStrictEqual([204, "0"]);
    expect(store.storage.alarm).toStrictEqual(Option.some(farFuture));
  })
);

it.effect("asks an erasing User to cancel the registration", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;
    yield* send(store, "register", encoded(renewal));
    store.storage.sql.exec(
      "INSERT INTO erasure_barriers(user_id,reference,requested_at_ms) VALUES(?,'case',?)",
      user,
      now
    );

    const { users, calls } = yield* usersAnswering(() =>
      Response.json({ request: renewal, outcome: "cancelled" })
    );

    yield* store.run(recoverPricing(store.storage, users));
    expect(calls).toMatchObject([{ url: "https://user.invalid/billing/registration-cancel" }]);
    expect(registrations(store)).toStrictEqual([{ outcome: "cancelled", next: null }]);
    expect(yield* send(store, "register", encoded(renewal))).toStrictEqual(empty(410));
  })
);

it.effect("stores one acknowledged outcome for exactly the registered work", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;

    const outcome = (work: Registration, decision: string): string =>
      encoded({ request: work, outcome: decision });

    expect(yield* send(store, "ack", outcome(renewal, "cancelled"))).toStrictEqual(empty(204));
    expect(yield* send(store, "ack", outcome(renewal, "committed"))).toStrictEqual(empty(409));

    yield* send(store, "register", encoded(renewal));
    expect(
      yield* send(store, "ack", outcome({ ...renewal, deadlineMs: deadline + 1 }, "committed"))
    ).toStrictEqual(empty(409));
    expect(registrations(store)).toStrictEqual([{ outcome: null, next: deadline }]);
    expect(yield* send(store, "ack", outcome(renewal, "committed"))).toStrictEqual(empty(204));
    expect(yield* send(store, "ack", outcome(renewal, "committed"))).toStrictEqual(empty(204));
    expect(yield* send(store, "ack", outcome(renewal, "cancelled"))).toStrictEqual(empty(409));
    expect(registrations(store)).toStrictEqual([{ outcome: "committed", next: null }]);
  })
);

const ceilingBytes = 2_000_000;

const fillerBytes = 1_700_000;

it.effect("answers 503 for new work above the growth limit and still serves accepted work", () =>
  Effect.gen(function* () {
    const owners = new InProcessNamespace(Pricing, () => ({
      CF_VERSION_METADATA: { id: "release" },
      SQLITE_STORE_CAPACITY_BYTES: String(ceilingBytes),
    }));

    const owner = owners.getByName("pricing");

    const post = (path: string, body: string): ReturnType<typeof bodyOf> =>
      Effect.tryPromise(() => owner.fetch(request(path, body))).pipe(
        Effect.orDie,
        Effect.flatMap(bodyOf)
      );

    const live = { expiresAtMs: farFuture };
    const kept: Registration = { ...renewal, deadlineMs: farFuture };
    expect(yield* post("register", encoded(kept))).toStrictEqual(
      answered({ ...kept, price: weekly })
    );
    const elsewhere = owners.getByName("another-pricing");
    expect(
      (yield* Effect.tryPromise(() =>
        elsewhere.fetch(request("publish", publication(id(3), raised, live)))
      )).status
    ).toBe(404);

    const readOffers = Effect.tryPromise(() => owner.fetch(offersRequest())).pipe(
      Effect.flatMap(bodyOf)
    );

    owner.storage.sql.exec(
      "CREATE TRIGGER lose_receipt BEFORE INSERT ON price_publications BEGIN SELECT RAISE(ABORT,'lost receipt'); END"
    );
    expect(yield* post("publish", publication(id(3), raised, live))).toStrictEqual(empty(503));
    expect(yield* readOffers).toStrictEqual(answered([weekly, monthly, yearly]));
    owner.storage.sql.exec("DROP TRIGGER lose_receipt");
    expect(yield* post("publish", publication(id(3), raised, live))).toStrictEqual(
      receipt(id(3), id(1))
    );

    owner.storage.sql.exec(`INSERT INTO prices VALUES('filler',hex(zeroblob(${fillerBytes / 2})))`);
    owner.evict();
    expect(yield* post("publish", publication(id(4), raisedAgain, live))).toStrictEqual(empty(503));
    expect(
      yield* post("register", encoded({ ...enrollment(raised.id), deadlineMs: farFuture }))
    ).toStrictEqual(empty(503));
    expect(yield* post("publish", publication(id(3), raised, live))).toStrictEqual(
      receipt(id(3), id(1))
    );
    expect(yield* post("register", encoded(kept))).toStrictEqual(
      answered({ ...kept, price: weekly })
    );
    expect(yield* readOffers).toStrictEqual(answered([raised, monthly, yearly]));
    expect(
      owner.storage.sql.exec("SELECT operation_id AS operation FROM price_registrations").toArray()
    ).toStrictEqual([{ operation: renewal.operationId }]);
  })
);

const issuer = "https://pricing-publish.cloudflareaccess.com";

const signedAt = now / 1000;

const operatorAccess = Effect.fnUntraced(function* () {
  const keys = yield* Effect.tryPromise(() => generateKeyPair("RS256"));
  const jwk = yield* Effect.tryPromise(() => exportJWK(keys.publicKey));

  return {
    assertion: yield* Effect.tryPromise(() =>
      new SignJWT({ type: "app", email: "pricing@example.test" })
        .setProtectedHeader({ alg: "RS256", kid: "pricing" })
        .setIssuer(issuer)
        .setAudience("pricing-audience")
        .setSubject("pricing-operator")
        .setIssuedAt(signedAt)
        .setExpirationTime(signedAt + 600)
        .sign(keys.privateKey)
    ),
    keySet: new TextEncoder().encode(encoded({ keys: [{ ...jwk, alg: "RS256", kid: "pricing" }] })),
  };
});

it.effect("publishes over HTTP for the operator that Access names", () =>
  Effect.gen(function* () {
    const store = yield* openPricing;
    const { assertion, keySet } = yield* operatorAccess();

    const owner = yield* namespaceOf((name, sent) =>
      name === "pricing"
        ? store.run(pricingResponse(sent, store.storage, true))
        : Effect.succeed(unavailable())
    );

    const publish = (token: string): ReturnType<typeof bodyOf> =>
      publishPrice({
        request: new Request("https://api.fidyapp.com/internal/support/prices", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-access-jwt-assertion": token },
          body: encoded({ publicationId: id(3), price: raised }),
        }),
        environment: {
          CLOUDFLARE_ACCESS_ISSUER: issuer,
          CLOUDFLARE_ACCESS_AUDIENCE: "support-audience",
          PRICING_PUBLISH_AUDIENCE: "pricing-audience",
          PRICING: owner,
        },
        http: {
          execute: () => Effect.succeed({ status: 200, headers: {}, body: keySet }),
        },
      }).pipe(Effect.flatMap(bodyOf));

    expect(yield* publish("untrusted")).toStrictEqual(empty(401));
    expect(yield* offers(store)).toStrictEqual(answered([weekly, monthly, yearly]));
    expect(yield* publish(assertion)).toStrictEqual(receipt(id(3), id(1)));
    expect(
      store.storage.sql.exec("SELECT operator_id AS operator FROM price_publications").toArray()
    ).toStrictEqual([{ operator: "pricing-operator" }]);
  })
);
