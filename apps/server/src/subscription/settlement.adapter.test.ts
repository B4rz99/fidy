import { it } from "@effect/vitest";
import { Effect, Exit, Match, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { externalLookupUrl, externalReserveUrl } from "~/directory/directory-contract";
import { UserId } from "~/identity/model.pure";
import {
  OutboundHttpFailure,
  OutboundHttpRequest,
  type OutboundHttpResponse,
} from "~/outbound-http/declarations";
import { nativeBillingRequest, routeBillingEvent } from "~/subscription/internal/native-billing";
import { BillingAttemptId, type Price } from "./model.pure";
import { type OwnerStore, namespaceOf, userStore } from "./owner-store.test-fixture";
import {
  LocalBillingCollection,
  WompiBillingEvent,
  collectUserBillingUrl,
  settleUserBillingUrl,
} from "./subscription-contract";

const start = Date.parse("2026-11-17T09:59:00.000Z");

const finalizedAt = Date.parse("2026-11-17T10:00:00.000Z");

const paidThrough = Date.parse("2026-12-17T10:00:00.000Z");

const alice = "10000000-0000-4000-8000-000000000051";

const bob = "10000000-0000-4000-8000-000000000052";

const attemptId = "30000000-0000-4000-8000-000000000001";

const transactionId = "12345-1700000000-12345";

const reference = `fidy-${attemptId}`;

const signedAt = 1_795_000_000;

const sandbox = {
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "pub_test_ownerfixture",
  WOMPI_PRIVATE_KEY: "prv_test_ownerfixture",
  WOMPI_INTEGRITY_SECRET: "test_integrity_ownerfixture",
} as const;

const terms: typeof Price.Encoded = {
  id: "22700000-0000-4000-8000-000000000002",
  billingPeriod: "monthly",
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  money: { amount: "28900", currency: "COP" },
  renewalTerms: {
    automaticRenewal: true,
    renewalReminder: "none",
    cancellation: "future-renewals-only",
    paidAccessEnds: "paid-period-end",
  },
  paymentMethods: ["card", "nequi", "daviplata"],
};

const seedArmedAttempt = ({ storage: { sql } }: OwnerStore): void => {
  sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?)",
    alice,
    start
  );
  sql.exec(
    "INSERT INTO consent_history(user_id,record_type,occurred_at_ms) VALUES(?,'processing_grant',?)",
    alice,
    start
  );
  sql.exec("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", alice);
  sql.exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment,billing_email) VALUES('source','subscription','card',5101,'sandbox','payer@example.com')"
  );
  sql.exec(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_reference,amount,currency,billing_period,time_zone,wompi_environment,created_at_ms,collection_state,price_terms,next_offer_ms) VALUES(?,'subscription','source',?,'28900','COP','monthly','America/Bogota','sandbox',?,'armed',?,?)",
    attemptId,
    reference,
    start,
    JSON.stringify(terms),
    start
  );
};

const beginErasure = ({ storage: { sql } }: OwnerStore): void => {
  sql.exec("INSERT INTO erasure_requests(id,user_id,state) VALUES('erasure',?,'Draining')", alice);
};

const approved = { status: "APPROVED", finalized_at: "2026-11-17T10:00:00.000Z" } as const;

const pending = { status: "PENDING", finalized_at: null } as const;

type Reported = typeof approved | typeof pending;

const transactionBody = (reported: Reported): OutboundHttpResponse => ({
  status: 200,
  headers: {},
  body: new TextEncoder().encode(
    JSON.stringify({
      data: {
        id: transactionId,
        reference,
        amount_in_cents: 2_890_000,
        currency: "COP",
        payment_source_id: 5101,
        ...reported,
      },
    })
  ),
});

const observed = {
  userId: alice,
  attemptId,
  environment: "sandbox",
  transactionId,
  reference,
  status: "APPROVED",
  amountInCents: 2_890_000,
  currency: "COP",
  sourceId: 5101,
  finalizedAt,
};

const undated = { finalizedAt: null };

type Changed = Omit<typeof observed, "finalizedAt"> &
  (typeof undated | Pick<typeof observed, "finalizedAt">) &
  Readonly<{ generation: Readonly<{ signedAt: number; signedStatus: string }> }>;

const posted = (url: string, body: unknown): Request =>
  new Request(url, { method: "POST", body: JSON.stringify(body) });

const work = LocalBillingCollection.make({
  userId: UserId.make(alice),
  attemptId: BillingAttemptId.make(attemptId),
});

const event = WompiBillingEvent.make({
  environment: "sandbox",
  transactionId,
  signedAt,
  signedStatus: "APPROVED",
});

const lostReply = new OutboundHttpFailure({
  reason: "transport-failed",
  responseStatus: Option.none(),
  responseHeaders: {},
});

type Wompi = {
  reported: Reported;
  duringCharge: Effect.Effect<void>;
  charged: Effect.Effect<OutboundHttpResponse, OutboundHttpFailure>;
};

const openOwner = Effect.gen(function* () {
  yield* TestClock.setTime(start);
  const owner = { store: yield* userStore() };
  seedArmedAttempt(owner.store);
  const routes = new Map<string, unknown>();
  const steps: Array<unknown> = [];

  const posts: Array<OutboundHttpRequest> = [];

  const wompi: Wompi = {
    reported: approved,
    duringCharge: Effect.void,
    charged: Effect.succeed(transactionBody(pending)),
  };

  const ownerRequest = (
    url: string,
    body: unknown,
    owns: (id: string) => boolean = (id) => id === alice
  ): Effect.Effect<number> =>
    Effect.suspend(() =>
      owner.store.run(
        nativeBillingRequest({
          request: posted(url, body),
          env: { ...sandbox, DIRECTORY },
          owns,
          transport,
          storage: owner.store.storage,
        })
      )
    ).pipe(
      Effect.map((response) => response.status),
      Effect.catchCause(() => Effect.succeed(503))
    );

  const DIRECTORY = yield* namespaceOf((_name, request) =>
    Effect.gen(function* () {
      const route = yield* Effect.tryPromise(() => request.json());

      const { lookup } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ lookup: Schema.String })
      )(route);

      if (request.url === externalReserveUrl) {
        routes.set(lookup, route);
        steps.push(route);

        return new Response(null, { status: 204 });
      }

      expect(request.url).toBe(externalLookupUrl);
      const known = routes.get(lookup);

      return known === undefined ? new Response(null, { status: 404 }) : Response.json(known);
    })
  );

  const USER_STORE = yield* namespaceOf((name, request) =>
    Effect.tryPromise(() => request.json()).pipe(
      Effect.flatMap((body) => ownerRequest(request.url, body, (id) => id === name)),
      Effect.map((status) => new Response(null, { status }))
    )
  );

  const answer = (
    request: OutboundHttpRequest
  ): Effect.Effect<OutboundHttpResponse, OutboundHttpFailure> =>
    Match.value(request).pipe(
      Match.tags({
        WompiCreateTransaction: () => {
          steps.push(request);
          posts.push(request);

          return Effect.andThen(wompi.duringCharge, wompi.charged);
        },
        WompiFindTransaction: () => Effect.sync(() => transactionBody(wompi.reported)),
      }),
      Match.orElse(() => Effect.fail(lostReply))
    );

  const transport = (): Effect.Effect<{ execute: typeof answer }> =>
    Effect.succeed({ execute: answer });

  const callback = (hint: typeof event = event): ReturnType<typeof routeBillingEvent> =>
    routeBillingEvent(hint, { ...sandbox, DIRECTORY, USER_STORE }, transport);

  const rows = (sql: string): ReadonlyArray<unknown> => owner.store.storage.sql.exec(sql).toArray();

  const attempt = (): ReadonlyArray<unknown> =>
    rows(
      "SELECT collection_state AS collection,status,paid_starts_at_ms AS starts,paid_ends_at_ms AS ends,followup_due_at_ms AS followup,(SELECT current_paid_attempt_id FROM subscriptions) AS current FROM billing_attempts"
    );

  const evidence = (): ReadonlyArray<unknown> =>
    rows(
      "SELECT transaction_id AS id,status,event_signed_at AS signed FROM billing_provider_transactions"
    );

  const audit = (): ReadonlyArray<unknown> =>
    rows("SELECT attempt_id AS attempt,transition FROM billing_transition_audit");

  const markSent = (): void => {
    owner.store.storage.sql.exec(
      "UPDATE billing_attempts SET collection_state='sent',collection_sent_at_ms=?",
      start
    );
  };

  return {
    owner,
    wompi,
    steps,
    posts,
    callback,
    collect: ownerRequest(collectUserBillingUrl, work),
    recollect: (id: string): Effect.Effect<number> =>
      ownerRequest(collectUserBillingUrl, { ...work, attemptId: BillingAttemptId.make(id) }),
    collectAt: (name: string): Effect.Effect<number> =>
      ownerRequest(collectUserBillingUrl, work, (id) => id === name),
    observe: (changed: Partial<Changed> = {}, name: string = alice): Effect.Effect<number> =>
      ownerRequest(settleUserBillingUrl, { ...observed, ...changed }, (id) => id === name),
    attempt,
    evidence,
    audit,
    markSent,
  };
});

const armed = {
  collection: "armed",
  status: "pending",
  starts: null,
  ends: null,
  followup: null,
  current: null,
};

const settled = {
  collection: "sent",
  status: "succeeded",
  starts: finalizedAt,
  ends: paidThrough,
  followup: paidThrough,
  current: attemptId,
};

const settlementAudit = [{ attempt: attemptId, transition: "succeeded" }];

const route = {
  kind: "wompi",
  endpoint: "sandbox",
  lookup: reference,
  family: "billing",
  userId: alice,
  operationId: attemptId,
};

const charge = OutboundHttpRequest.WompiCreateTransaction({
  body: {
    amountInCents: 2_890_000,
    currency: "COP",
    billingEmail: "payer@example.com",
    sourceId: 5101,
    reference,
    method: "card",
  },
});

it.effect.each([
  { erasing: false, followup: paidThrough },
  { erasing: true, followup: null },
])(
  "settles from a callback that overtakes the charge reply when erasing is $erasing",
  ({ erasing, followup }) =>
    Effect.gen(function* () {
      const owner = yield* openOwner;
      const callbacks: Array<unknown> = [];

      owner.wompi.duringCharge = Effect.gen(function* () {
        if (erasing) beginErasure(owner.owner.store);
        callbacks.push(yield* Effect.exit(owner.callback()));
      });

      owner.wompi.charged = Effect.fail(lostReply);

      expect(yield* owner.collect).toBe(204);
      expect(callbacks).toStrictEqual([Exit.void]);
      expect(owner.steps).toStrictEqual([route, charge]);
      expect(owner.attempt()).toStrictEqual([{ ...settled, followup }]);

      yield* owner.callback();
      expect(yield* owner.collect).toBe(204);
      expect(owner.posts).toStrictEqual([charge]);
      expect(owner.audit()).toStrictEqual(settlementAudit);
      expect(owner.attempt()).toStrictEqual([{ ...settled, followup }]);
    })
);

const refusedWith = (status: number, error?: unknown): OutboundHttpResponse => ({
  status,
  headers: {},
  body: new TextEncoder().encode(JSON.stringify({ error })),
});

const refusedFor = (field: string): OutboundHttpResponse =>
  refusedWith(422, { type: "INPUT_VALIDATION_ERROR", messages: { [field]: ["Inválido"] } });

const uncertain = {
  collected: 204,
  kept: { ...armed, collection: "sent" },
  callback: "billing-callback-unavailable",
  final: settled,
  audit: settlementAudit,
};

const refused = { ...armed, collection: "rejected", status: "failed" };

it.effect.each([
  {
    ...uncertain,
    reply: "a pending transaction",
    charged: Effect.succeed(transactionBody(pending)),
    collected: 202,
  },
  { ...uncertain, reply: "a 503", charged: Effect.succeed(refusedWith(503)) },
  { ...uncertain, reply: "no answer", charged: Effect.fail(lostReply) },
  {
    ...uncertain,
    reply: "a refusal of its reference",
    charged: Effect.succeed(refusedFor("reference")),
  },
  {
    reply: "a refusal of its amount",
    charged: Effect.succeed(refusedFor("valid_amount_in_cents")),
    collected: 204,
    kept: refused,
    callback: "ignored",
    final: { ...settled, collection: "rejected" },
    audit: [{ attempt: attemptId, transition: "failed" }, ...settlementAudit],
  },
])("posts a charge once and accepts its approval after Wompi replies with $reply", (row) =>
  Effect.gen(function* () {
    const owner = yield* openOwner;
    owner.wompi.reported = pending;
    owner.wompi.charged = row.charged;
    expect(yield* owner.collectAt(bob)).toBe(204);
    expect(owner.steps).toStrictEqual([]);

    expect(yield* owner.collect).toBe(row.collected);
    expect(owner.attempt()).toStrictEqual([row.kept]);
    owner.owner.store = yield* owner.owner.store.restart;
    yield* owner.collect;
    expect(owner.posts).toStrictEqual([charge]);
    expect(owner.attempt()).toStrictEqual([row.kept]);
    expect(
      yield* owner
        .callback({ ...event, signedStatus: "PENDING" })
        .pipe(Effect.match({ onFailure: (failure) => failure, onSuccess: () => "ignored" }))
    ).toStrictEqual(row.callback);

    owner.wompi.reported = approved;
    yield* owner.callback({ ...event, signedAt: signedAt + 1 });
    expect(owner.attempt()).toStrictEqual([row.final]);
    expect(owner.audit()).toStrictEqual(row.audit);
  })
);

const foreignFacts: ReadonlyArray<Partial<Changed>> = [
  { sourceId: 5102 },
  { currency: "USD" },
  { environment: "production" },
  { reference: `fidy-${bob}` },
  { amountInCents: 2_890_001 },
  { userId: bob },
  undated,
];

it.effect("records only the observation that matches a sent attempt of this User", () =>
  Effect.gen(function* () {
    const owner = yield* openOwner;
    expect(yield* owner.observe()).toBe(204);
    expect(owner.attempt()).toStrictEqual([armed]);
    expect(owner.evidence()).toStrictEqual([]);
    owner.markSent();

    const generation = { signedAt, signedStatus: "APPROVED" };

    const answers = yield* Effect.forEach(foreignFacts, (facts) =>
      owner.observe({ ...facts, generation })
    );

    expect(answers).toStrictEqual(foreignFacts.map(() => 204));
    expect(yield* owner.observe({ userId: bob, generation }, bob)).toBe(204);
    expect(yield* owner.observe({ generation }, bob)).toBe(204);
    expect(owner.evidence()).toStrictEqual([]);
    expect(owner.audit()).toStrictEqual([]);
    expect(owner.attempt()).toStrictEqual([{ ...armed, collection: "sent" }]);

    expect(yield* owner.observe({ generation })).toBe(204);
    expect(owner.attempt()).toStrictEqual([settled]);
  })
);

const signed = (status: string, at: number): Partial<Changed> => ({
  status,
  generation: { signedAt: at, signedStatus: status },
});

it.effect("orders signed observations and lets an approval of the same second win", () =>
  Effect.gen(function* () {
    const owner = yield* openOwner;
    owner.markSent();
    expect(yield* owner.observe(signed("DECLINED", signedAt))).toBe(202);
    expect(yield* owner.observe(signed("APPROVED", signedAt - 1))).toBe(204);
    expect(yield* owner.observe(signed("VOIDED", signedAt))).toBe(204);
    expect(owner.evidence()).toStrictEqual([
      { id: transactionId, status: "DECLINED", signed: signedAt },
    ]);
    expect(owner.attempt()).toStrictEqual([{ ...armed, collection: "sent" }]);

    expect(yield* owner.observe(signed("APPROVED", signedAt))).toBe(204);
    expect(owner.evidence()).toStrictEqual([
      { id: transactionId, status: "APPROVED", signed: signedAt },
    ]);
    expect(owner.attempt()).toStrictEqual([settled]);
  })
);

it.effect.each(["ABORT,'refused'", "IGNORE"])(
  "changes nothing when the settlement audit write ends in %s",
  (refusal) =>
    Effect.gen(function* () {
      const owner = yield* openOwner;
      owner.markSent();
      const { sql } = owner.owner.store.storage;
      sql.exec(
        `CREATE TRIGGER refuse_audit BEFORE INSERT ON billing_transition_audit BEGIN SELECT RAISE(${refusal}); END`
      );
      expect(yield* owner.observe()).toBe(503);
      expect(owner.attempt()).toStrictEqual([{ ...armed, collection: "sent" }]);
      expect(owner.evidence()).toStrictEqual([]);
      sql.exec("DROP TRIGGER refuse_audit");
      expect(yield* owner.observe()).toBe(204);
      expect(yield* owner.observe()).toBe(204);
      expect(owner.attempt()).toStrictEqual([settled]);
      expect(owner.audit()).toStrictEqual(settlementAudit);
    })
);

it.effect.each([false, true])(
  "retains both renewal approvals with one paid period across restart (retry first %s)",
  (retryFirst) =>
    Effect.gen(function* () {
      const owner = yield* openOwner;
      owner.markSent();
      expect(yield* owner.observe()).toBe(204);
      const end = Date.parse("2027-01-17T10:00:00.000Z");
      const first = "30000000-0000-4000-8000-000000000002";
      const retry = "30000000-0000-4000-8000-000000000003";
      const day = 86_400_000;
      yield* TestClock.setTime(paidThrough + day + 60000);

      for (const id of [first, retry]) {
        const at = id === first ? paidThrough : paidThrough + day;
        owner.owner.store.storage.sql.exec(
          `INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_reference,amount,currency,billing_period,time_zone,wompi_environment,created_at_ms,collection_state,status,price_terms,previous_paid_attempt_id,period_starts_at_ms,period_ends_at_ms,calendar_anchor_ms,renewal_attempt_number,collection_sent_at_ms)
SELECT ?,subscription_id,payment_source_id,?,amount,currency,billing_period,time_zone,wompi_environment,?,?,?,price_terms,id,?,?,?, ?,? FROM billing_attempts WHERE id=?`,
          id,
          `fidy-${id}`,
          at,
          "sent",
          id === first ? "failed" : "pending",
          paidThrough,
          end,
          finalizedAt,
          id === first ? 1 : 2,
          at,
          attemptId
        );
      }

      const approval = (id: string): Partial<Changed> => ({
        attemptId: id,
        reference: `fidy-${id}`,
        transactionId: id === first ? "12345-1700000000-12346" : "12345-1700000000-12347",
        finalizedAt: paidThrough + day + 30000,
      });

      const winner = retryFirst ? retry : first;
      expect(yield* owner.observe(approval(winner))).toBe(204);
      owner.owner.store = yield* owner.owner.store.restart;
      expect(yield* owner.observe(approval(retryFirst ? first : retry))).toBe(204);
      expect(yield* owner.recollect(first)).toBe(204);
      expect(yield* owner.recollect(retry)).toBe(204);
      expect(yield* owner.observe(approval(first))).toBe(204);
      expect(yield* owner.observe(approval(retry))).toBe(204);
      expect(owner.posts).toStrictEqual([]);
      expect(owner.evidence()).toHaveLength(3);
      expect(
        owner.owner.store.storage.sql
          .exec(
            "SELECT id,paid_starts_at_ms AS starts,paid_ends_at_ms AS ends,followup_due_at_ms AS due,(SELECT current_paid_attempt_id FROM subscriptions) AS current FROM billing_attempts WHERE status='succeeded' ORDER BY id"
          )
          .toArray()
      ).toStrictEqual([
        { id: attemptId, starts: finalizedAt, ends: paidThrough, due: null, current: winner },
        ...[first, retry].map((id) => ({
          id,
          starts: paidThrough,
          ends: end,
          due: id === winner ? end : null,
          current: winner,
        })),
      ]);
    })
);
