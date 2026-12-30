import { it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { expect } from "vitest";
import { UserId } from "~/identity/model.pure";
import { OutboundHttpRequest } from "~/outbound-http/declarations";
import type { OutboundHttpService } from "~/outbound-http/operations";
import { handleLocalRefund } from "~/subscription/internal/native-refund";
import {
  offerRefunds,
  runOwnerRefund,
  runRefundStep,
} from "~/subscription/internal/native-refund-work";
import { handleRefundSupport } from "~/subscription/internal/refund-support";
import { RefundAttemptId, RefundRequestId, type StartRefundInput } from "./model.pure";
import { type OwnerStore, namespaceOf, userStore } from "./owner-store.test-fixture";
import {
  LocalRefundWork,
  RefundRead,
  RefundSupportAdmission,
  RefundWorkFailure,
  VoidRecheck,
  type WompiBindings,
} from "./subscription-contract";

const user = "10000000-0000-4000-8000-000000000051";

const otherUser = "10000000-0000-4000-8000-000000000052";

const subscription = "20000000-0000-4000-8000-000000000001";

const charge = "20000000-0000-4000-8000-000000000002";

const otherCharge = "20000000-0000-4000-8000-000000000003";

const price = "22700000-0000-4000-8000-000000000002";

const transaction = "12345-1000000000-12345";

const now = Date.UTC(2026, 10, 17, 10);

const minute = 60_000;

const encoded = (value: unknown): string => JSON.stringify(value);

const paidEnd = Date.UTC(2026, 11, 17, 10);

const addCharge = (
  { storage: { sql } }: OwnerStore,
  { id = charge, transactionId = transaction, reference = "charge", environment = "sandbox" } = {}
): void => {
  sql.exec(
    `INSERT INTO billing_attempts(id,subscription_id,payment_source_id,paid_starts_at_ms,paid_ends_at_ms,wompi_environment,wompi_reference,amount,currency,billing_period,time_zone,collection_state,status,finalized_at_ms,paid_renewal_anchor_ms,followup_due_at_ms,created_at_ms,price_terms)
     VALUES(?,?,'source',?,?,?,'fidy-'||?,'28900','COP','monthly','America/Bogota','sent','succeeded',?,?,?,?,json_object('id',?,'serviceMarket','CO','taxTreatment','not-taxable'))`,
    id,
    subscription,
    now - minute,
    paidEnd,
    environment,
    reference,
    now - minute,
    now,
    paidEnd,
    now - minute,
    price
  );
  sql.exec(
    "INSERT INTO billing_provider_transactions(transaction_id,attempt_id,status,finalized_at_ms) VALUES(?,?,'APPROVED',?)",
    transactionId,
    id,
    now - minute
  );
};

const seedCharge = (store: OwnerStore, { method = "card", environment = "sandbox" } = {}): void => {
  const { sql } = store.storage;
  sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES(?,'CO','es-CO','America/Bogota',1)",
    user
  );
  sql.exec("INSERT INTO subscriptions(id,user_id) VALUES(?,?)", subscription, user);
  sql.exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source',?,?,5101,?)",
    subscription,
    method,
    environment
  );
  addCharge(store, { environment });
  sql.exec("UPDATE subscriptions SET current_paid_attempt_id=?", charge);
};

const chargedStore = Effect.fnUntraced(function* (
  charged: Parameters<typeof seedCharge>[1] = {},
  ceilingBytes?: number
) {
  yield* TestClock.setTime(now);
  const store = yield* userStore(ceilingBytes);
  seedCharge(store, charged);

  return store;
});

const requestId = (index: number): string => `30000000-0000-4000-8000-00000000000${index}`;

type Intent = (typeof StartRefundInput.Encoded)["intent"];

const partial = (amount: string): Intent => ({
  kind: "refund",
  money: { amount, currency: "COP" },
});

const cardVoid: Intent = { kind: "card-void" };

type Answer = Readonly<{ status: number; body: string }>;

type Wompi = Readonly<{ requests: Array<OutboundHttpRequest>; http: OutboundHttpService }>;

const wompi = (respond: () => Answer): Wompi => {
  const requests: Array<OutboundHttpRequest> = [];

  return {
    requests,
    http: {
      execute: (request) =>
        Effect.sync(() => {
          requests.push(request);
          const { status, body } = respond();

          return { status, headers: {}, body: new TextEncoder().encode(body) };
        }),
    },
  };
};

const lost: Answer = { status: 503, body: "" };

const bindings: WompiBindings = {
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "pub_test_refund",
  WOMPI_PRIVATE_KEY: "prv_test_refund",
  WOMPI_INTEGRITY_SECRET: "test_integrity_refund",
};

const production: WompiBindings = { ...bindings, WOMPI_ENVIRONMENT: "production" };

const liveKey: WompiBindings = { ...bindings, WOMPI_PRIVATE_KEY: "prv_prod_refund" };

const contextOf = (
  { storage }: OwnerStore,
  { http }: Wompi,
  { owner, env }: Readonly<{ owner: string; env: WompiBindings }>
): Parameters<typeof runOwnerRefund>[1] => ({
  storage,
  owns: (id) => id === owner,
  env,
  transport: () => Effect.succeed(http),
});

const supportDefaults = {
  owner: user,
  env: bindings,
  operator: "billing-operator",
  expiresAtMs: now + 1,
  billingAttemptId: charge,
  request: requestId(1),
};

type Support = Partial<Readonly<typeof supportDefaults>>;

const Reply = Schema.Struct({ status: Schema.Finite, body: Schema.Unknown });

const answer = Effect.fnUntraced(function* (
  store: OwnerStore,
  command: typeof RefundRead.Type | typeof RefundSupportAdmission.Type | typeof VoidRecheck.Type,
  { support, provider }: Readonly<{ support: typeof supportDefaults; provider: Wompi }>
) {
  const response = yield* store.run(
    handleLocalRefund(
      new Request("https://user.invalid/billing/refund-support", {
        method: "POST",
        body: encoded(command),
      }),
      contextOf(store, provider, support)
    )
  );

  const text = yield* Effect.tryPromise(() => response.text());

  return Reply.make({
    status: response.status,
    body:
      text === "" ? null : yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text),
  });
});

const authorityOf = ({
  operator,
  expiresAtMs,
}: typeof supportDefaults): typeof RefundRead.Type.authority => ({
  operatorId: operator,
  expiresAtMs,
  permission: "billing.refund",
});

const start = (
  store: OwnerStore,
  intent: Intent,
  changes: Support = {}
): ReturnType<typeof answer> => {
  const support = { ...supportDefaults, ...changes };

  return answer(
    store,
    RefundSupportAdmission.make({
      authority: authorityOf(support),
      input: {
        userId: user,
        billingAttemptId: support.billingAttemptId,
        requestId: support.request,
        intent,
        reason: "user-request",
      },
    }),
    { support, provider: wompi(() => lost) }
  );
};

const Accepted = Schema.Struct({ data: Schema.Struct({ id: RefundAttemptId }) });

const accept = Effect.fnUntraced(function* (
  store: OwnerStore,
  intent: Intent,
  request: string = requestId(1)
) {
  const reply = yield* start(store, intent, { request });
  expect(reply.status).toBe(202);

  return (yield* Schema.decodeUnknownEffect(Accepted)(reply.body)).data.id;
});

const read = (
  store: OwnerStore,
  refundAttemptId: string,
  changes: Support = {}
): ReturnType<typeof answer> => {
  const support = { ...supportDefaults, expiresAtMs: Number.MAX_SAFE_INTEGER, ...changes };

  return answer(
    store,
    RefundRead.make({
      authority: authorityOf(support),
      userId: UserId.make(user),
      refundAttemptId: RefundAttemptId.make(refundAttemptId),
    }),
    { support, provider: wompi(() => lost) }
  );
};

const recheck = (
  store: OwnerStore,
  provider: Wompi,
  { id, ...changes }: Support & Readonly<{ id: RefundAttemptId }>
): ReturnType<typeof answer> => {
  const support = { ...supportDefaults, expiresAtMs: Number.MAX_SAFE_INTEGER, ...changes };

  return answer(
    store,
    VoidRecheck.make({
      authority: authorityOf(support),
      userId: UserId.make(user),
      refundAttemptId: id,
      requestId: RefundRequestId.make(support.request),
    }),
    { support, provider }
  );
};

const rechecks = ({ storage }: OwnerStore): ReadonlyArray<unknown> =>
  storage.sql
    .exec(
      "SELECT request_id AS request,refund_id AS refund,operator_id AS operator,claimed_at_ms AS at FROM card_void_rechecks ORDER BY request_id"
    )
    .toArray();

const failure = (status: number, code: string): typeof Reply.Type => ({
  status,
  body: { error: { code } },
});

const refund = (store: OwnerStore, id: string): ReadonlyArray<unknown> =>
  store.storage.sql
    .exec(
      "SELECT status,progress,provider_refund_id AS provider,failure,verification_attempts AS checks,access_ends_at_ms AS access,renewal_stopped_at_ms AS stopped FROM refund_attempts WHERE id=?",
      id
    )
    .toArray();

const pendingRow = {
  status: "pending",
  progress: "queued",
  provider: null,
  failure: null,
  checks: 0,
  access: null,
  stopped: null,
};

const renewalState = (store: OwnerStore): ReadonlyArray<unknown> =>
  store.storage.sql
    .exec(
      "SELECT followup_due_at_ms AS followup,(SELECT count(*) FROM subscription_renewal_fences) AS fences FROM billing_attempts"
    )
    .toArray();

const beginErasure = ({ storage }: OwnerStore, state = "Draining"): void => {
  storage.sql.exec(
    "INSERT INTO erasure_requests(id,user_id,state) VALUES('erasure',?,?) ON CONFLICT(user_id) DO UPDATE SET state=excluded.state",
    user,
    state
  );
};

const workOf = (
  refundAttemptId: RefundAttemptId,
  verification = 0,
  userId = user
): typeof LocalRefundWork.Type =>
  LocalRefundWork.make({ userId: UserId.make(userId), refundAttemptId, verification });

type Delivery = Readonly<{
  work: typeof LocalRefundWork.Type;
}> &
  Partial<Readonly<{ owner: string; env: WompiBindings }>>;

const deliver = (
  store: OwnerStore,
  provider: Wompi,
  { work, owner = user, env = bindings }: Delivery
): Effect.Effect<void> =>
  store.run(runOwnerRefund(work, contextOf(store, provider, { owner, env }))).pipe(Effect.orDie);

const deliverChecks = (
  store: OwnerStore,
  provider: Wompi,
  { id, through }: Readonly<{ id: RefundAttemptId; through: number }>
): Effect.Effect<void> =>
  Effect.forEach(
    Array.from({ length: through + 1 }, (_, verification) => workOf(id, verification)),
    (work) => deliver(store, provider, { work }),
    { discard: true }
  );

const offer = Effect.fnUntraced(function* (
  store: OwnerStore,
  current: number,
  available: boolean = true
) {
  const sent: Array<typeof LocalRefundWork.Type> = [];

  const result = yield* store.run(
    offerRefunds({
      storage: store.storage,
      current,
      queue: {
        send: (work) => {
          sent.push(work);

          return available ? Promise.resolve() : Promise.reject(new Error("queue unavailable"));
        },
      },
    })
  );

  return { ...result, sent };
});

const refundEvidence = {
  id: 91,
  status: "APPROVED",
  transaction_id: transaction,
  amount_in_cents: 1_000_050,
};

type RefundEvidence = Partial<typeof refundEvidence & { references: ReadonlyArray<string> }>;

const refundAnswer = (id: string, changes: RefundEvidence = {}): Answer => ({
  status: 201,
  body: encoded({
    data: { ...refundEvidence, references: [id], ...changes },
  }),
});

const voidEvidence = {
  id: transaction,
  status: "VOIDED",
  reference: "fidy-charge",
  amount_in_cents: 2_890_000,
  currency: "COP",
  payment_source_id: 5101,
};

const voidAnswer = (changes: Partial<typeof voidEvidence> = {}): Answer => ({
  status: 200,
  body: encoded({ data: { ...voidEvidence, ...changes } }),
});

const refundTerms = {
  userId: user,
  subscriptionId: subscription,
  billingAttemptId: charge,
  requestId: requestId(1),
  priceId: price,
  kind: "refund",
  money: { amount: "10000.5", currency: "COP" },
  reason: "user-request",
  createdAt: "2026-11-17T10:00:00.000Z",
  treatment: {
    policyId: "refund-ends-paid-period-v1",
    taxTreatment: "not-taxable",
    paidPeriodEffect: "end-refunded-period-at-verification",
    renewalEffect: "stop-future-renewals",
    accounting: { kind: "sandbox-only" },
  },
};

it.effect("refuses refund support without a live authority, the owning store or the sandbox", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const refused = failure(403, "unsupported");

    expect(yield* start(store, partial("100"), { owner: otherUser })).toStrictEqual(refused);
    expect(yield* start(store, partial("100"), { expiresAtMs: now })).toStrictEqual(refused);
    expect(yield* start(store, partial("100"), { env: production })).toStrictEqual(refused);
    expect(store.storage.sql.exec("SELECT id FROM refund_attempts").toArray()).toStrictEqual([]);

    const id = yield* accept(store, partial("100"));
    expect(yield* read(store, id, { owner: otherUser })).toStrictEqual(refused);
    expect(yield* read(store, id, { expiresAtMs: now })).toStrictEqual(refused);
    expect((yield* read(store, id)).status).toBe(200);
    expect(yield* read(store, requestId(9))).toStrictEqual(failure(404, "charge-unavailable"));

    beginErasure(store);
    expect(yield* start(store, partial("100"), { request: requestId(2) })).toStrictEqual(refused);
    expect(store.storage.sql.exec("SELECT id FROM refund_attempts").toArray()).toStrictEqual([
      { id },
    ]);
  })
);

it.effect("reserves each request once and never more than the charge still holds", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const first = yield* start(store, partial("10000.50"));
    const { id } = (yield* Schema.decodeUnknownEffect(Accepted)(first.body)).data;

    expect(first).toStrictEqual({
      status: 202,
      body: {
        data: { ...refundTerms, id, status: "pending", progress: "queued", recovery: "unclaimed" },
      },
    });
    expect(store.storage.alarm).toMatchObject({ value: now });
    expect(yield* start(store, partial("10000.50"))).toStrictEqual(first);
    expect(yield* start(store, partial("10000.51"))).toStrictEqual(
      failure(409, "idempotency-conflict")
    );

    const request = requestId(2);
    expect(yield* start(store, partial("18899.51"), { request })).toStrictEqual(
      failure(409, "amount-exceeds-remaining")
    );
    yield* accept(store, partial("18899.50"), request);
    expect(
      store.storage.sql
        .exec(
          "SELECT amount_in_cents AS cents,operator_id AS operator,transaction_id AS charge FROM refund_attempts ORDER BY request_id"
        )
        .toArray()
    ).toStrictEqual([
      { cents: 1_000_050, operator: "billing-operator", charge: transaction },
      { cents: 1_889_950, operator: "billing-operator", charge: transaction },
    ]);
  })
);

it.effect("refuses a correction that its charge or the store cannot take", () =>
  Effect.gen(function* () {
    const nequi = yield* chargedStore({ method: "nequi" });
    expect(yield* start(nequi, cardVoid)).toStrictEqual(failure(403, "unsupported"));
    expect(yield* start(nequi, partial("1"), { billingAttemptId: requestId(8) })).toStrictEqual(
      failure(404, "charge-unavailable")
    );
    expect(
      yield* start(nequi, { kind: "refund", money: { amount: "1", currency: "USD" } })
    ).toStrictEqual(failure(400, "currency-mismatch"));

    const live = yield* chargedStore({ environment: "production" });
    expect(yield* start(live, partial("1"))).toStrictEqual(failure(403, "unsupported"));

    const full = yield* chargedStore({}, 1);
    expect(yield* start(full, partial("1"))).toStrictEqual(failure(503, "unavailable"));

    const busy = yield* chargedStore();
    yield* Effect.forEach([1, 2, 3, 4], (index) => accept(busy, partial("1"), requestId(index)));
    expect(yield* start(busy, partial("1"), { request: requestId(5) })).toStrictEqual(
      failure(429, "limited")
    );

    expect(
      [nequi, live, full].flatMap(({ storage }) =>
        storage.sql.exec("SELECT id FROM refund_attempts").toArray()
      )
    ).toStrictEqual([]);
  })
);

it.effect("posts a refund once across deliveries and stops renewals when it succeeds", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const id = yield* accept(store, partial("10000.50"));
    const work = workOf(id);
    const provider = wompi(() => refundAnswer(id));

    expect(yield* offer(store, now)).toStrictEqual({ attempted: 1, failed: 0, sent: [work] });
    expect(yield* offer(store, now + minute - 1)).toStrictEqual({
      attempted: 0,
      failed: 0,
      sent: [],
    });
    expect(yield* offer(store, now + minute, false)).toStrictEqual({
      attempted: 1,
      failed: 1,
      sent: [work],
    });

    yield* deliver(store, provider, { work, owner: otherUser });
    yield* deliver(store, provider, { work: workOf(id, 0, otherUser), owner: otherUser });
    yield* deliver(store, provider, { work, env: production });
    yield* deliver(store, provider, { work, env: liveKey });
    expect(provider.requests).toStrictEqual([]);
    expect(refund(store, id)).toStrictEqual([pendingRow]);
    expect(renewalState(store)).toStrictEqual([{ followup: paidEnd, fences: 0 }]);

    yield* TestClock.setTime(now + 2 * minute);
    yield* deliver(store, provider, { work });

    const settled = {
      ...pendingRow,
      status: "succeeded",
      progress: "verifying",
      provider: "91",
      access: now + 2 * minute,
      stopped: now + 2 * minute,
    };

    expect(refund(store, id)).toStrictEqual([settled]);
    yield* TestClock.setTime(now + 3 * minute);
    yield* deliver(store, provider, { work });
    yield* deliver(yield* store.restart, provider, { work });

    expect(provider.requests).toStrictEqual([
      OutboundHttpRequest.WompiSandboxRefund({
        body: encoded({
          transaction_id: transaction,
          region: "CO",
          currency: "COP",
          amount_in_cents: 1_000_050,
          total_freeze_amount: 1_000_050,
          idempotency_key: id,
          references: [id],
        }),
      }),
    ]);
    expect(refund(store, id)).toStrictEqual([settled]);
    expect(renewalState(store)).toStrictEqual([{ followup: null, fences: 1 }]);
    expect((yield* offer(store, now + 10 * minute)).sent).toStrictEqual([]);
    expect(yield* read(store, id)).toStrictEqual({
      status: 200,
      body: {
        data: {
          ...refundTerms,
          id,
          status: "succeeded",
          verifiedAt: "2026-11-17T10:02:00.000Z",
        },
      },
    });
  })
);

it.effect("releases the amount and keeps renewals when Wompi declines or cancels a refund", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();

    yield* Effect.forEach(
      [
        { index: 1, status: "DECLINED", failure: "provider-declined" },
        { index: 2, status: "CANCELLED", failure: "provider-cancelled" },
      ],
      Effect.fnUntraced(function* ({ index, status, failure: cause }) {
        const id = yield* accept(store, partial("28900"), requestId(index));
        yield* deliver(
          store,
          wompi(() => refundAnswer(id, { id: 90 + index, status, amount_in_cents: 2_890_000 })),
          { work: workOf(id) }
        );
        expect(refund(store, id)).toStrictEqual([
          {
            ...pendingRow,
            status: "failed",
            progress: "verifying",
            provider: String(90 + index),
            failure: cause,
          },
        ]);
        expect(yield* read(store, id)).toMatchObject({
          status: 200,
          body: {
            data: { status: "failed", failure: cause, failedAt: "2026-11-17T10:00:00.000Z" },
          },
        });
      }),
      { discard: true }
    );

    expect(renewalState(store)).toStrictEqual([{ followup: paidEnd, fences: 0 }]);
  })
);

it.effect("holds the full charge across restart when approval names two refunds", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const id = yield* accept(store, partial("28900"));

    const provider = wompi(() =>
      refundAnswer(id, { amount_in_cents: 2_890_000, references: [id, "other"] })
    );

    yield* deliver(store, provider, { work: workOf(id) });
    const restarted = yield* store.restart;
    yield* TestClock.setTime(now + 10 * minute);
    yield* deliver(restarted, provider, { work: workOf(id) });
    expect(refund(restarted, id)).toStrictEqual([{ ...pendingRow, progress: "outcome-unknown" }]);
    expect(
      yield* start(restarted, partial("1"), {
        request: requestId(2),
        expiresAtMs: now + 10 * minute + 1,
      })
    ).toStrictEqual(failure(409, "amount-exceeds-remaining"));
    expect(provider.requests).toHaveLength(1);
  })
);

it.effect.each<Readonly<{ title: string; status: number; changes: RefundEvidence }>>([
  { title: "is a server error", status: 503, changes: {} },
  { title: "omits all references", status: 201, changes: { references: [] } },
  { title: "is still pending", status: 201, changes: { status: "PENDING" } },
  { title: "reports an error", status: 201, changes: { status: "ERROR" } },
  { title: "names another amount", status: 201, changes: { amount_in_cents: 1_000_051 } },
  { title: "names another refund", status: 201, changes: { references: ["another"] } },
  {
    title: "names another charge",
    status: 201,
    changes: { transaction_id: "12345-1000000001-12345" },
  },
])(
  "keeps a refund pending through erasure and never repeats it when the answer $title",
  ({ status, changes }) =>
    Effect.gen(function* () {
      const store = yield* chargedStore();
      const id = yield* accept(store, partial("10000.50"));
      const provider = wompi(() => ({ ...refundAnswer(id, changes), status }));
      const unknown = { ...pendingRow, progress: "outcome-unknown" };
      yield* deliver(store, provider, { work: workOf(id) });
      expect(refund(store, id)).toStrictEqual([unknown]);
      expect(yield* read(store, id)).toMatchObject({
        body: { data: { recovery: "provider-evidence-required" } },
      });

      yield* deliver(store, provider, { work: workOf(id) });
      expect((yield* offer(store, now + minute)).sent).toStrictEqual([]);

      beginErasure(store);
      yield* deliver(store, provider, { work: workOf(id) });
      yield* deliver(store, provider, { work: workOf(id, 1) });
      expect((yield* offer(store, now + 10 * minute)).sent).toStrictEqual([]);
      expect(provider.requests).toHaveLength(1);
      expect(refund(store, id)).toStrictEqual([unknown]);
    })
);

it.effect("drains previously accepted refunds once and stops at sealing", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const posted = yield* accept(store, partial("10000.50"));
    const waiting = yield* accept(store, partial("1"), requestId(2));

    yield* deliver(
      store,
      wompi(() => {
        beginErasure(store);

        return refundAnswer(posted);
      }),
      { work: workOf(posted) }
    );
    expect(refund(store, posted)).toMatchObject([{ status: "succeeded", provider: "91" }]);

    const late = wompi(() => refundAnswer(waiting, { id: 92, amount_in_cents: 100 }));
    expect((yield* offer(store, now + minute)).sent).toStrictEqual([workOf(waiting)]);
    yield* deliver(store, late, { work: workOf(waiting) });
    yield* deliver(store, late, { work: workOf(waiting) });
    expect(late.requests).toHaveLength(1);
    expect(refund(store, waiting)).toMatchObject([{ status: "succeeded", provider: "92" }]);

    const sealed = yield* chargedStore();
    const id = yield* accept(sealed, partial("10000.50"));

    const sealing = wompi(() => {
      beginErasure(sealed, "Sealing");

      return refundAnswer(id);
    });

    expect(yield* Effect.exit(deliver(sealed, sealing, { work: workOf(id) }))).toStrictEqual(
      Exit.die(new RefundWorkFailure({ reason: "unavailable" }))
    );
    expect(refund(sealed, id)).toStrictEqual([{ ...pendingRow, progress: "verifying" }]);
  })
);

it.effect("voids a card charge once and confirms it only from exact evidence", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const id = yield* accept(store, cardVoid);
    let evidence = lost;
    const provider = wompi(() => evidence);
    expect((yield* offer(store, now)).sent).toStrictEqual([workOf(id)]);
    yield* deliver(store, provider, { work: workOf(id, 1) });
    expect(provider.requests).toStrictEqual([]);
    yield* deliver(store, provider, { work: workOf(id) });
    yield* deliver(store, provider, { work: workOf(id) });
    expect(provider.requests).toStrictEqual([
      OutboundHttpRequest.WompiSandboxCardVoid({ transactionId: transaction }),
    ]);

    const refusals = [
      lost,
      voidAnswer({ reference: "another-charge" }),
      voidAnswer({ amount_in_cents: 2_889_999 }),
    ];

    yield* Effect.forEach(
      refusals,
      Effect.fnUntraced(function* (refusal, index) {
        const verification = index + 1;
        evidence = refusal;
        const at = now + verification * minute;
        expect((yield* offer(store, at - 1)).sent).toStrictEqual([]);
        expect((yield* offer(store, at)).sent).toStrictEqual([workOf(id, verification)]);
        yield* TestClock.setTime(at);
        yield* deliver(store, provider, { work: workOf(id, verification + 1) });
        yield* deliver(store, provider, { work: workOf(id, verification), owner: otherUser });
        yield* deliver(store, provider, { work: workOf(id, verification) });
        yield* deliver(store, provider, { work: workOf(id, verification) });
        expect(provider.requests).toHaveLength(1 + verification);
        expect(refund(store, id)).toStrictEqual([
          {
            ...pendingRow,
            progress: "outcome-unknown",
            checks: verification,
          },
        ]);
      }),
      { discard: true }
    );

    evidence = voidAnswer();
    beginErasure(store);
    const at = now + 4 * minute;
    expect((yield* offer(store, at)).sent).toStrictEqual([workOf(id, 4)]);
    yield* TestClock.setTime(at);
    yield* deliver(store, provider, { work: workOf(id, 4) });
    expect(provider.requests.at(-1)).toStrictEqual(
      OutboundHttpRequest.WompiFindTransaction({ transactionId: transaction })
    );
    expect(refund(store, id)).toStrictEqual([
      {
        ...pendingRow,
        status: "succeeded",
        progress: "outcome-unknown",
        provider: transaction,
        checks: 4,
        access: at,
        stopped: at,
      },
    ]);
    expect(
      store.storage.sql.exec("SELECT verified_status AS status FROM refund_attempts").toArray()
    ).toStrictEqual([{ status: "VOIDED" }]);
  })
);

const lookup = OutboundHttpRequest.WompiFindTransaction({ transactionId: transaction });

const exhaustedRow = { ...pendingRow, progress: "outcome-unknown", checks: 8 };

const Recorded = Schema.Struct({
  request: Schema.String,
  refund: RefundAttemptId,
  operator: Schema.String,
  at: Schema.Finite,
});

const recorded = (request: number, id: RefundAttemptId, at: number): typeof Recorded.Type => ({
  request: requestId(request),
  refund: id,
  operator: "billing-operator",
  at,
});

it.effect("rechecks a card void only after eight checks, once per request and minute", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const id = yield* accept(store, cardVoid);
    const automatic = wompi(() => lost);
    let evidence = voidAnswer({ amount_in_cents: 2_889_999 });
    const provider = wompi(() => evidence);
    const first = { id, request: requestId(5) };
    const second = { id, request: requestId(6) };
    const pending = { status: 202, body: null };
    const refused = failure(403, "unsupported");

    yield* deliverChecks(store, automatic, { id, through: 7 });
    expect(yield* read(store, id)).toMatchObject({
      body: { data: { recovery: "automatic-void-checks" } },
    });
    expect(yield* recheck(store, provider, first)).toStrictEqual(
      failure(404, "charge-unavailable")
    );
    expect((yield* offer(store, now + minute)).sent).toStrictEqual([workOf(id, 8)]);
    yield* deliver(store, automatic, { work: workOf(id, 8) });
    expect((yield* offer(store, now + 10 * minute)).sent).toStrictEqual([]);
    expect(automatic.requests).toHaveLength(9);
    expect(yield* read(store, id)).toMatchObject({
      body: { data: { recovery: "operator-void-check" } },
    });

    const at = now + minute;
    yield* TestClock.setTime(at - 1);
    expect(yield* recheck(store, provider, first)).toStrictEqual(failure(429, "limited"));
    yield* TestClock.setTime(at);
    expect(yield* recheck(store, provider, { ...first, owner: otherUser })).toStrictEqual(refused);
    expect(yield* recheck(store, provider, { ...first, expiresAtMs: at })).toStrictEqual(refused);
    expect(yield* recheck(store, provider, { ...first, env: production })).toStrictEqual(refused);
    expect(yield* recheck(store, provider, { ...first, env: liveKey })).toStrictEqual(refused);
    expect(rechecks(store)).toStrictEqual([]);
    expect(provider.requests).toStrictEqual([]);

    expect(yield* recheck(store, provider, { ...first, expiresAtMs: at + 1 })).toStrictEqual(
      pending
    );
    evidence = lost;
    yield* TestClock.setTime(at + minute - 1);
    expect(yield* recheck(store, provider, second)).toStrictEqual(failure(429, "limited"));
    expect(yield* recheck(store, provider, first)).toStrictEqual(pending);
    expect(yield* recheck(store, provider, { ...first, operator: "another" })).toStrictEqual(
      failure(409, "idempotency-conflict")
    );
    expect(rechecks(store)).toStrictEqual([recorded(5, id, at)]);
    expect(provider.requests).toStrictEqual([lookup]);

    yield* TestClock.setTime(at + minute);
    expect(yield* recheck(store, provider, second)).toStrictEqual(pending);
    expect(rechecks(store)).toStrictEqual([recorded(5, id, at), recorded(6, id, at + minute)]);
    expect(provider.requests).toStrictEqual([lookup, lookup]);
    expect(refund(store, id)).toStrictEqual([exhaustedRow]);
  })
);

it.effect("settles a rechecked void only with stored evidence and never from sealing on", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const { sql } = store.storage;
    const id = yield* accept(store, cardVoid);
    yield* deliverChecks(
      store,
      wompi(() => lost),
      { id, through: 8 }
    );
    const provider = wompi(() => voidAnswer());
    const unstored = { id, request: requestId(5) };
    const confirming = { id, request: requestId(6) };
    const verified = { status: 204, body: null };
    const at = now + minute;

    sql.exec(
      "CREATE TRIGGER lose_evidence BEFORE UPDATE OF verified_status ON refund_attempts BEGIN SELECT RAISE(IGNORE); END"
    );
    yield* TestClock.setTime(at);
    expect(yield* recheck(store, provider, unstored)).toStrictEqual(failure(503, "unavailable"));
    sql.exec("DROP TRIGGER lose_evidence");
    expect(yield* recheck(store, provider, unstored)).toStrictEqual({ status: 202, body: null });
    expect(refund(store, id)).toStrictEqual([exhaustedRow]);
    expect(provider.requests).toStrictEqual([lookup]);

    beginErasure(store);
    yield* TestClock.setTime(at + minute);
    expect(yield* recheck(store, provider, confirming)).toStrictEqual(verified);
    expect(yield* recheck(store, provider, confirming)).toStrictEqual(verified);
    yield* TestClock.setTime(at + 2 * minute);
    expect(yield* recheck(store, provider, { id, request: requestId(7) })).toStrictEqual(
      failure(404, "charge-unavailable")
    );
    expect(refund(store, id)).toStrictEqual([
      {
        ...exhaustedRow,
        status: "succeeded",
        provider: transaction,
        access: at + minute,
        stopped: at + minute,
      },
    ]);
    expect(renewalState(store)).toStrictEqual([{ followup: null, fences: 1 }]);
    expect(rechecks(store)).toStrictEqual([recorded(5, id, at), recorded(6, id, at + minute)]);
    expect(provider.requests).toStrictEqual([lookup, lookup]);

    beginErasure(store, "Sealing");
    expect(yield* recheck(store, provider, confirming)).toStrictEqual(
      failure(404, "charge-unavailable")
    );
  })
);

it.effect("keeps a recheck ID with its card void and rechecks no partial refund", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    addCharge(store, {
      id: otherCharge,
      transactionId: "12345-1000000002-12345",
      reference: "other-charge",
    });
    const provider = wompi(() => lost);
    const id = yield* accept(store, cardVoid);

    const other = yield* start(store, cardVoid, {
      billingAttemptId: otherCharge,
      request: requestId(2),
    });

    const { id: otherId } = (yield* Schema.decodeUnknownEffect(Accepted)(other.body)).data;
    yield* deliverChecks(store, provider, { id, through: 8 });
    yield* deliverChecks(store, provider, { id: otherId, through: 8 });
    const request = requestId(5);
    yield* TestClock.setTime(now + minute);
    expect((yield* recheck(store, provider, { id, request })).status).toBe(202);
    expect(yield* recheck(store, provider, { id: otherId, request })).toStrictEqual(
      failure(409, "idempotency-conflict")
    );
    expect(rechecks(store)).toStrictEqual([recorded(5, id, now + minute)]);
    expect(provider.requests).toHaveLength(19);

    const partly = yield* chargedStore();
    const refunded = yield* accept(partly, partial("100"));
    const untouched = wompi(() => voidAnswer());
    yield* deliver(
      partly,
      wompi(() => lost),
      { work: workOf(refunded) }
    );
    partly.storage.sql.exec(
      "UPDATE refund_attempts SET verification_attempts=8,last_verification_at_ms=1"
    );
    expect(yield* recheck(partly, untouched, { id: refunded, request })).toStrictEqual(
      failure(404, "charge-unavailable")
    );
    expect(rechecks(partly)).toStrictEqual([]);
    expect(untouched.requests).toStrictEqual([]);
  })
);

it.effect("fails a refund step when the User it names is unavailable", () =>
  Effect.gen(function* () {
    const users = yield* namespaceOf((name) =>
      Effect.succeed(new Response(null, { status: name === user ? 503 : 204 }))
    );

    const work = workOf(RefundAttemptId.make(requestId(1)));
    expect(yield* Effect.exit(runRefundStep(work, users))).toStrictEqual(
      Exit.fail(new RefundWorkFailure({ reason: "unavailable" }))
    );
  })
);

const issuer = "https://refund-support.cloudflareaccess.com";

const farFuture = Date.UTC(2100, 0) / 1000;

const operatorAccess = Effect.fnUntraced(function* () {
  const keys = yield* Effect.tryPromise(() => generateKeyPair("RS256"));
  const jwk = yield* Effect.tryPromise(() => exportJWK(keys.publicKey));

  const assertion = yield* Effect.tryPromise(() =>
    new SignJWT({ email: "support@example.test" })
      .setProtectedHeader({ alg: "RS256", kid: "refund-support" })
      .setIssuer(issuer)
      .setAudience("refund-audience")
      .setSubject("billing-operator")
      .setIssuedAt(now / 1000)
      .setExpirationTime(farFuture)
      .sign(keys.privateKey)
  );

  return {
    assertion,
    http: wompi(() => ({
      status: 200,
      body: encoded({ keys: [{ ...jwk, alg: "RS256", kid: "refund-support" }] }),
    })).http,
  };
});

it.effect(
  "starts, reads and rechecks a card void over HTTP at the store of the User it names",
  () =>
    Effect.gen(function* () {
      const store = yield* chargedStore();
      const { assertion, http } = yield* operatorAccess();
      const provider = wompi(() => voidAnswer());

      const users = yield* namespaceOf((name, request) =>
        store.run(
          handleLocalRefund(request, {
            ...contextOf(store, provider, { owner: user, env: bindings }),
            owns: (id) => id === name && name === user,
          })
        )
      );

      const support = (
        path: string,
        init: RequestInit = {},
        token = assertion
      ): Effect.Effect<Response> =>
        handleRefundSupport({
          request: new Request(`https://api.fidyapp.com/internal/support/billing-refunds${path}`, {
            ...init,
            headers: { "content-type": "application/json", "cf-access-jwt-assertion": token },
          }),
          environment: {
            WOMPI_ENVIRONMENT: "sandbox",
            CLOUDFLARE_ACCESS_ISSUER: issuer,
            CLOUDFLARE_ACCESS_AUDIENCE: "support-audience",
            BILLING_SUPPORT_AUDIENCE: "refund-audience",
            USER_STORE: users,
          },
          http,
        });

      const body = encoded({
        userId: user,
        billingAttemptId: charge,
        requestId: requestId(1),
        intent: cardVoid,
        reason: "user-request",
      });

      expect((yield* support("", { method: "POST", body }, "")).status).toBe(401);
      expect((yield* support("", { method: "POST", body: "{}" })).status).toBe(400);
      expect(store.storage.sql.exec("SELECT id FROM refund_attempts").toArray()).toStrictEqual([]);

      const started = yield* support("", { method: "POST", body });
      expect(started.status).toBe(202);

      const { id } = (yield* Schema.decodeUnknownEffect(Accepted)(
        yield* Effect.tryPromise(() => started.json())
      )).data;

      const found = yield* support(`/${user}/${id}`);
      expect(found.status).toBe(200);
      expect(yield* Effect.tryPromise(() => found.json())).toMatchObject({
        data: { id, kind: "card-void", money: { amount: "28900", currency: "COP" } },
      });
      expect((yield* support(`/${otherUser}/${id}`)).status).toBe(403);
      expect((yield* support(`/${user}/unknown`)).status).toBe(404);

      yield* deliverChecks(
        store,
        wompi(() => lost),
        { id, through: 8 }
      );
      const at = now + minute;
      yield* TestClock.setTime(at);
      const verify = { action: "verify-card-void", requestId: requestId(5) };

      const others = [
        { requestId: requestId(5) },
        { ...verify, action: "card-void" },
        { ...verify, requestId: "unknown" },
      ];

      const refused = yield* Effect.forEach(others, (other) =>
        support(`/${user}/${id}`, { method: "POST", body: encoded(other) })
      );

      expect(refused.map(({ status }) => status)).toStrictEqual([400, 400, 400]);
      const recheckVoid = { method: "POST", body: encoded(verify) };
      expect((yield* support(`/${user}/${id}`, { ...recheckVoid, method: "PUT" })).status).toBe(
        405
      );
      expect((yield* support(`/${user}/${id}`, { method: "DELETE" })).status).toBe(405);
      expect((yield* support(`/${otherUser}/${id}`, recheckVoid)).status).toBe(403);
      expect(rechecks(store)).toStrictEqual([]);
      expect((yield* support(`/${user}/${id}`, recheckVoid)).status).toBe(204);
      expect(rechecks(store)).toStrictEqual([recorded(5, id, at)]);
      expect(provider.requests).toStrictEqual([lookup]);
    })
);

it.effect("reports a lost unknown-outcome write without authorizing another refund", () =>
  Effect.gen(function* () {
    const store = yield* chargedStore();
    const id = yield* accept(store, partial("10000.50"));
    const provider = wompi(() => lost);
    const work = workOf(id);
    store.storage.sql.exec(
      "CREATE TRIGGER skip_unknown BEFORE UPDATE OF progress ON refund_attempts WHEN NEW.progress='outcome-unknown' BEGIN SELECT RAISE(IGNORE); END"
    );

    expect(yield* Effect.exit(deliver(store, provider, { work }))).toStrictEqual(
      Exit.die(new RefundWorkFailure({ reason: "unavailable" }))
    );
    store.storage.sql.exec("DROP TRIGGER skip_unknown");
    yield* deliver(yield* store.restart, provider, { work });
    expect(provider.requests).toHaveLength(1);
    expect(yield* read(store, id)).toMatchObject({
      body: {
        data: { status: "pending", progress: "verifying", recovery: "provider-evidence-required" },
      },
    });
  })
);
