import type { Miniflare } from "miniflare";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { localMiniflare } from "~/test-support/local-runtime";
import {
  durableObjectOf,
  native,
  settledRows,
  workerManifest,
} from "~/test-support/user-store.test-fixture";
import type { BillingRegistration } from "./subscription-contract";

const user = "10000000-0000-4000-8000-000000000051";

const farFuture = Date.UTC(2100, 0);

const id = (index: number): string => `40000000-0000-4000-8000-00000000000${index}`;

const weekly = "22700000-0000-4000-8000-000000000001";

const priceOf = (priceId: string, amount: string): Schema.Json => ({
  id: priceId,
  money: { amount, currency: "COP" },
  billingPeriod: "weekly",
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  renewalTerms: {
    automaticRenewal: true,
    renewalReminder: "none",
    cancellation: "future-renewals-only",
    paidAccessEnds: "paid-period-end",
  },
  paymentMethods: ["card", "nequi", "daviplata"],
});

const publication = (publicationId: string, price: Schema.Json): Schema.Json => ({
  publicationId,
  price,
  authority: {
    permission: "pricing.publish",
    operatorId: "pricing-operator",
    expiresAtMs: farFuture,
  },
});

const registration = {
  userId: user,
  operationId: id(5),
  admission: { kind: "renewal", previousPaidAttemptId: id(6) },
  inputsDigest: "a".repeat(64),
  billingPeriod: "weekly",
  deadlineMs: farFuture,
} satisfies typeof BillingRegistration.Encoded;

const encodedRegistration = JSON.stringify(registration);

const entry = `export * from "./index.mjs";
export default { fetch: () => new Response(null, { status: 404 }) };`;

const pricingPlatform = Effect.gen(function* () {
  const { modules } = yield* workerManifest("./subscription/pricing.test-fixture.ts");

  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      localMiniflare({
        unsafeInspectDurableObjects: true,
        workers: [
          {
            config: {
              type: "worker",
              name: "core",
              compatibilityDate: "2026-09-08",
              compatibilityFlags: ["nodejs_compat"],
              manifest: {
                mainModule: "entry.mjs",
                modules: { ...modules, "entry.mjs": { type: "esm", contents: entry } },
              },
              exports: {
                Pricing: { type: "durable-object", storage: "sqlite" },
                UserStore: { type: "durable-object", storage: "sqlite" },
              },
              env: {
                CF_VERSION_METADATA: { type: "version-metadata" },
                SQLITE_STORE_CAPACITY_BYTES: { type: "text", value: "1000000000" },
                PRICING: { type: "durable-object", worker: "core", exportName: "Pricing" },
                USER_STORE: { type: "durable-object", worker: "core", exportName: "UserStore" },
              },
            },
          },
        ],
      })
    ),
    (runtime) => native(() => runtime.dispose())
  );
});

const pricingOf = Effect.fnUntraced(function* (runtime: Miniflare) {
  const owner = durableObjectOf(runtime)({
    binding: "PRICING",
    worker: "core",
    name: "pricing",
  });

  const send = (path: string, body: Schema.Json): Effect.Effect<Schema.Json> =>
    owner.pipe(
      Effect.flatMap((pricing) =>
        native(() =>
          pricing.fetch(`https://pricing.internal/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        )
      ),
      Effect.flatMap((response) =>
        response.ok
          ? native(() => response.text()).pipe(
              Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Json))),
              Effect.orDie
            )
          : Effect.succeed(response.status)
      )
    );

  const check = owner.pipe(
    Effect.flatMap((pricing) => native(() => pricing.fetch(ownerCheckUrl, { method: "POST" }))),
    Effect.map((response) => [response.status, response.headers.get("fidy-alarm-repaired")])
  );

  yield* send("offers", null);

  return {
    owner,
    send,
    check,
    storage: yield* native(() =>
      runtime.unsafeGetDurableObjectStorage("core", "Pricing", { name: "pricing" })
    ),
    evict: native(() => runtime.unsafeEvictDurableObject("core", "Pricing", { name: "pricing" })),
  };
});

const published = `SELECT
  (SELECT count(*) FROM prices) AS prices,
  (SELECT count(*) FROM price_publications) AS publications,
  (SELECT price_id FROM selected_prices WHERE period='weekly') AS weekly`;

it.live("keeps receipts, work and its alarm through eviction and asks the User on time", () =>
  Effect.gen(function* () {
    const runtime = yield* pricingPlatform;
    const { owner, send, check, storage, evict } = yield* pricingOf(runtime);
    const publish = publication(id(3), priceOf(id(1), "10900"));

    yield* native(() =>
      storage.exec(
        "CREATE TRIGGER lose_receipt BEFORE INSERT ON price_publications BEGIN SELECT RAISE(ABORT,'lost receipt'); END"
      )
    );
    expect(yield* send("publish", publish)).toBe(503);
    yield* native(() => storage.exec("DROP TRIGGER lose_receipt"));
    yield* evict;
    expect(yield* native(() => storage.exec(published))).toStrictEqual([
      { prices: 3, publications: 0, weekly },
    ]);

    const receipt = { publicationId: id(3), priceId: id(1) };
    const captured = { ...registration, price: priceOf(id(1), "10900") };
    expect(yield* send("publish", publish)).toStrictEqual(receipt);
    expect(yield* send("register", registration)).toStrictEqual(captured);
    yield* send("publish", publication(id(4), priceOf(id(2), "11900")));
    yield* evict;
    expect(yield* check).toStrictEqual([204, "0"]);
    expect(yield* send("publish", publish)).toStrictEqual(receipt);
    expect(yield* send("register", registration)).toStrictEqual(captured);

    yield* native(() => storage.exec("UPDATE price_registrations SET next_check_ms=1"));
    expect(yield* check).toStrictEqual([204, "1"]);
    expect(
      yield* settledRows(
        yield* owner,
        "SELECT outcome,next_check_ms AS next FROM price_registrations WHERE outcome IS NOT NULL"
      )
    ).toStrictEqual([{ outcome: "committed", next: null }]);

    const asked = yield* native(() =>
      runtime
        .unsafeGetDurableObjectStorage("core", "UserStore", { name: user })
        .then((stored) => stored.exec("SELECT url,body FROM asked"))
    );

    expect(asked).toStrictEqual([
      {
        url: "https://user.invalid/billing/registration-outcome",
        body: encodedRegistration,
      },
    ]);
  })
);
