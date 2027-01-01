import { it } from "@effect/vitest";
import { type Context, DateTime, Effect, Layer, Match, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { recoverLocalReceipts } from "~/canonical-admission/canonical-admission";
import { UserId } from "~/identity/model.pure";
import {
  OutboundHttpFailure,
  OutboundHttpRequest,
  type OutboundHttpResponse,
} from "~/outbound-http/declarations";
import { openSqliteStore, sqliteStoreLayer, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import {
  InProcessStorage,
  asDurableObjectStorage,
} from "~/test-support/in-process-storage.test-fixture";
import { recoverUserWork, userStoreHistory } from "~/user-store/user-store";
import {
  dispatchCancellations,
  observeCancellation,
  repairCancellationAlarm,
  retainCancellation,
} from "~/subscription/internal/local-cancellation";
import { BillingAttemptId } from "./model.pure";
import { type OwnerStore, namespaceOf, userStore } from "./owner-store.test-fixture";
import {
  BillingCollectionFailure,
  type LocalSourceCancellationWork,
} from "./subscription-contract";
import { handleSourceCancellationWork, receiveBillingHandoff } from "./subscription-runtime";

const start = Date.parse("2026-05-04T15:00:00.000Z");

const paidThrough = Date.parse("2026-05-20T15:00:00.000Z");

const minute = 60_000;

const alice = "10000000-0000-4000-8000-000000000051";

const attemptOf = (index: number): string =>
  `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const paidAttempt = attemptOf(1);

const wompiSource = 78_001;

const workOf = (attempt: string): typeof LocalSourceCancellationWork.Type => ({
  version: 3,
  kind: "source-cancellation",
  userId: UserId.make(alice),
  paidAttemptId: BillingAttemptId.make(attempt),
});

const work = workOf(paidAttempt);

const seedPaid = (
  { storage: { sql } }: OwnerStore,
  method: "card" | "daviplata" = "daviplata"
): void => {
  sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?)",
    alice,
    start
  );
  sql.exec("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", alice);
  sql.exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source','subscription',?,?,'sandbox')",
    method,
    wompiSource
  );
  seedAttempt(sql, paidAttempt);
  sql.exec("UPDATE subscriptions SET current_paid_attempt_id=?", paidAttempt);
};

const seedAttempt = (sql: SqlStorage, attempt: string): void => {
  sql.exec(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_environment,status,paid_starts_at_ms,paid_ends_at_ms) VALUES(?,'subscription','source','sandbox','succeeded',?,?)",
    attempt,
    start - minute,
    paidThrough
  );
};

const cancel = Effect.fn(function* ({ run, storage }: OwnerStore, current: number) {
  return yield* run(
    retainCancellation({ userId: alice, current, storage }).pipe(withStoreCapacity("required"))
  );
});

const cancellations = ({ storage: { sql } }: OwnerStore): ReadonlyArray<unknown> =>
  sql
    .exec(
      "SELECT source_cancellation_state AS state,cancelled_at_ms AS cancelled,paid_through_ms AS paid,next_offer_at_ms AS offer FROM subscription_cancellations"
    )
    .toArray();

const alarmOf = ({ storage }: OwnerStore): Option.Option<number> => storage.alarm;

const openPaid = Effect.fn(function* (method: "card" | "daviplata" = "daviplata") {
  yield* TestClock.setTime(start);
  const store = yield* userStore();
  seedPaid(store, method);

  return store;
});

class OfferedWork {
  readonly offers: Array<typeof work> = [];
  refuses = false;
  send(offer: typeof work): Promise<void> {
    this.offers.push(offer);

    return this.refuses ? Promise.reject(new Error("queue unavailable")) : Promise.resolve();
  }
}

const dispatch = Effect.fn(function* (
  { run, storage }: OwnerStore,
  current: number,
  queue: OfferedWork
) {
  return yield* run(
    dispatchCancellations({ current, storage, queue: { send: (offer) => queue.send(offer) } })
  );
});

it.effect("stores a cancellation and its recovery alarm together or not at all", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    expect(
      yield* store.run(
        retainCancellation({ userId: alice, current: start, storage: store.storage }).pipe(
          Effect.andThen(Effect.fail("receipt refused" as const)),
          withStoreCapacity("required"),
          Effect.flip
        )
      )
    ).toBe("receipt refused");
    expect(cancellations(yield* store.restart)).toStrictEqual([]);
    expect(alarmOf(store)).toStrictEqual(Option.none());

    const accepted = Option.some({
      cancelledAt: DateTime.makeUnsafe(start),
      paidThrough: DateTime.makeUnsafe(paidThrough),
      sourceCancellation: "void-pending",
    });

    expect(yield* cancel(store, start)).toStrictEqual(accepted);
    expect(yield* cancel(yield* store.restart, start + minute)).toStrictEqual(accepted);
    expect(cancellations(store)).toStrictEqual([
      { state: "void-pending", cancelled: start, paid: paidThrough, offer: start },
    ]);
    expect(alarmOf(store)).toStrictEqual(Option.some(start));

    const busy = yield* openPaid();
    yield* Effect.tryPromise(() => busy.storage.setAlarm(start - minute));
    yield* cancel(busy, start);
    expect(alarmOf(busy)).toStrictEqual(Option.some(start - minute));
  })
);

it.effect("detaches a card without any work for Wompi", () =>
  Effect.gen(function* () {
    const store = yield* openPaid("card");
    yield* cancel(store, start);
    expect(cancellations(store)).toStrictEqual([
      { state: "detached", cancelled: start, paid: paidThrough, offer: null },
    ]);
    expect(alarmOf(store)).toStrictEqual(Option.none());
  })
);

it.effect("waits a minute after every offer, also a failed one and across a restart", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    const queue = new OfferedWork();
    yield* cancel(store, start);
    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    queue.refuses = true;
    expect(yield* dispatch(store, start, queue)).toStrictEqual({ attempted: 1, failed: 1 });
    expect(queue.offers).toStrictEqual([work]);
    expect(alarmOf(store)).toStrictEqual(Option.some(start + minute));

    queue.refuses = false;
    const restarted = yield* store.restart;
    expect(yield* dispatch(restarted, start + minute - 1, queue)).toStrictEqual({
      attempted: 0,
      failed: 0,
    });
    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    expect(yield* restarted.run(repairCancellationAlarm(store.storage))).toBe(true);
    expect(yield* restarted.run(repairCancellationAlarm(store.storage))).toBe(false);
    expect(alarmOf(store)).toStrictEqual(Option.some(start + minute));
    expect(yield* dispatch(restarted, start + minute, queue)).toStrictEqual({
      attempted: 1,
      failed: 0,
    });
    expect(queue.offers).toStrictEqual([work, work]);
  })
);

it.effect("offers 32 due cancellations at once and wakes immediately for the rest", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    const { sql } = store.storage;
    const queue = new OfferedWork();
    const attempts = Array.from({ length: 33 }, (_, index) => attemptOf(index + 1));

    for (const attempt of attempts) {
      if (attempt !== paidAttempt) seedAttempt(sql, attempt);
      sql.exec(
        "INSERT INTO subscription_cancellations(paid_attempt_id,subscription_id,payment_source_id,cancelled_at_ms,paid_through_ms,source_cancellation_state,next_offer_at_ms) VALUES(?,'subscription','source',?,?,'void-pending',?)",
        attempt,
        start,
        paidThrough,
        start
      );
    }

    expect(yield* dispatch(store, start, queue)).toStrictEqual({ attempted: 32, failed: 0 });
    expect(alarmOf(store)).toStrictEqual(Option.some(start));
    yield* Effect.tryPromise(() => store.storage.deleteAlarm());
    expect(yield* dispatch(store, start, queue)).toStrictEqual({ attempted: 1, failed: 0 });
    expect(alarmOf(store)).toStrictEqual(Option.some(start + minute));
    expect(queue.offers).toStrictEqual(attempts.map(workOf));
  })
);

const answered = (status: number, data: unknown): OutboundHttpResponse => ({
  status,
  headers: {},
  body: new TextEncoder().encode(JSON.stringify({ data })),
});

const voided = { id: wompiSource, type: "DAVIPLATA", status: "VOIDED" };

const inconclusive = [
  answered(200, { ...voided, status: "AVAILABLE" }),
  answered(200, { ...voided, id: wompiSource + 1 }),
  answered(200, { ...voided, type: "NEQUI" }),
  answered(503, voided),
];

const voidRequest = OutboundHttpRequest.WompiVoidPaymentSource({ sourceId: wompiSource });

const lookup = OutboundHttpRequest.WompiVerifyPaymentSource({ sourceId: wompiSource });

const lostReply = new OutboundHttpFailure({
  reason: "transport-failed",
  responseStatus: Option.none(),
  responseHeaders: {},
});

it.effect("claims one void before sending it and trusts only the exact source's answer", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    yield* cancel(store, start);
    const requests: Array<OutboundHttpRequest> = [];

    const progress = (): ReadonlyArray<unknown> =>
      store.storage.sql
        .exec(
          "SELECT source_cancellation_state AS state,void_started_at_ms AS started,void_verified_at_ms AS verified,verification_count AS checks FROM subscription_cancellations"
        )
        .toArray();

    const claimed = { state: "void-pending", started: start, verified: null, checks: 1 };
    const beforeVoid: Array<unknown> = [];

    const observe = Effect.fn(function* (elapsed: number, reply: OutboundHttpResponse) {
      yield* TestClock.setTime(start + elapsed);
      const reopened = yield* store.restart;

      return yield* Effect.exit(
        reopened.run(
          observeCancellation({
            work,
            current: start + elapsed,
            environment: "sandbox",
            http: {
              execute: (request) => {
                requests.push(request);

                return Match.value(request).pipe(
                  Match.tag("WompiVoidPaymentSource", () => {
                    beforeVoid.push(...progress());

                    return Effect.fail(lostReply);
                  }),
                  Match.orElse(() => Effect.succeed(reply))
                );
              },
            },
          })
        )
      );
    });

    const confirmation = answered(200, voided);

    yield* Effect.forEach(
      inconclusive,
      Effect.fnUntraced(function* (reply, round) {
        const checked = { ...claimed, checks: round + 1 };
        yield* observe(round * minute, reply);
        expect(progress()).toStrictEqual([checked]);
        yield* observe((round + 1) * minute - 1, confirmation);
        expect(progress()).toStrictEqual([checked]);
      })
    );

    expect(beforeVoid).toStrictEqual([claimed]);
    yield* observe(4 * minute, confirmation);

    const confirmed = {
      state: "voided",
      started: start,
      verified: start + 4 * minute,
      checks: 5,
    };

    expect(progress()).toStrictEqual([confirmed]);
    yield* observe(6 * minute, confirmation);
    expect(progress()).toStrictEqual([confirmed]);
    expect(requests).toStrictEqual([voidRequest, lookup, lookup, lookup, lookup, lookup]);
    expect(cancellations(store)).toMatchObject([{ offer: null }]);
  })
);

it.effect("refuses to point a cancelled payment source at another Wompi source", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    const { sql } = store.storage;
    yield* cancel(store, start);
    expect(() => sql.exec("UPDATE payment_sources SET wompi_source_id=78002")).toThrow(
      "retained_source_identity"
    );
    expect(sql.exec("SELECT wompi_source_id AS id FROM payment_sources").toArray()).toStrictEqual([
      { id: wompiSource },
    ]);
  })
);

class Workflows {
  readonly calls: Array<unknown> = [];
  status: InstanceStatus["status"] = "queued";
  missesNextRead = false;
  private exists = false;
  create(input: unknown): Promise<void> {
    if (this.exists) return Promise.reject(new Error("instance.already_exists"));
    this.exists = true;
    this.calls.push(input);

    return Promise.resolve();
  }
  get(id: string): Promise<Pick<WorkflowInstance, "status" | "restart">> {
    const visible = this.exists && !this.missesNextRead;
    this.missesNextRead = false;

    if (!visible) return Promise.reject(new Error("instance.not_found"));

    return Promise.resolve({
      status: () => Promise.resolve({ status: this.status }),
      restart: () => {
        this.calls.push(`restart ${id}`);
        this.status = "queued";

        return Promise.resolve();
      },
    });
  }
}

it.effect("runs one Workflow per cancellation and restarts it only after it errored", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    const workflows = new Workflows();

    const USER_STORE = yield* namespaceOf((name, request) =>
      store.run(
        handleSourceCancellationWork({
          request,
          owns: (id) => id === name,
          environment: {
            WOMPI_ENVIRONMENT: "sandbox",
            WOMPI_PUBLIC_KEY: "pub_test_ownerfixture",
            WOMPI_PRIVATE_KEY: "prv_test_ownerfixture",
            WOMPI_INTEGRITY_SECRET: "test_integrity_ownerfixture",
          },
        })
      )
    );

    const deliver = receiveBillingHandoff({
      environment: { USER_STORE },
      workflow: workflows,
      body: work,
    });

    yield* deliver;
    expect(workflows.calls).toStrictEqual([]);
    yield* cancel(store, start);

    yield* Effect.forEach(["queued", "running", "waiting"] as const, (status) => {
      workflows.status = status;

      return deliver;
    });

    const id = `source-cancel-v3-${alice}-${paidAttempt}`;

    const created = {
      id,
      params: work,
      retention: { successRetention: "3 days", errorRetention: "3 days" },
    };

    workflows.missesNextRead = true;
    yield* deliver;
    expect(workflows.calls).toStrictEqual([created]);
    workflows.status = "unknown";
    expect(yield* Effect.flip(deliver)).toStrictEqual(
      new BillingCollectionFailure({ cause: Option.none() })
    );
    expect(workflows.calls).toStrictEqual([created]);
    workflows.status = "errored";
    yield* deliver;
    yield* deliver;
    expect(workflows.calls).toStrictEqual([created, `restart ${id}`]);
  })
);

const monthMs = 31 * 24 * 60 * minute;

it.effect("recovers the other families and the alarm while one family keeps failing", () =>
  Effect.gen(function* () {
    const store = yield* openPaid();
    const { sql } = store.storage;
    const queue = new OfferedWork();
    yield* cancel(store, start);
    sql.exec(
      "INSERT INTO canonical_request_receipts(user_id,retry_key_digest,operation,input_digest,accepted_at_ms,status) VALUES(?,?,'transactions.createTransaction',?,?,201)",
      alice,
      "a".repeat(64),
      "b".repeat(64),
      start - monthMs
    );
    sql.exec(
      "CREATE TRIGGER refuse_sweep BEFORE DELETE ON canonical_request_receipts BEGIN SELECT RAISE(ABORT,'refused'); END"
    );
    yield* Effect.tryPromise(() => store.storage.deleteAlarm());

    const receipts = recoverLocalReceipts(start, store.storage);
    const nothing = Effect.succeed({ attempted: 0, failed: 0 });
    const idle = { notices: nothing, hosted: nothing, timeoutMs: 5000 };

    const recovered = yield* store.run(
      recoverUserWork({
        ...idle,
        families: [
          receipts,
          dispatchCancellations({
            current: start,
            storage: store.storage,
            queue: { send: (offer) => queue.send(offer) },
          }).pipe(Effect.orDie),
        ],
      })
    );

    expect(recovered).toStrictEqual({ failedFamilies: 1, attempted: 1, failedOffers: 0 });
    expect(queue.offers).toStrictEqual([work]);
    expect(alarmOf(store)).toStrictEqual(Option.some(start + minute));

    const rounds = yield* Effect.forEach(Array.from({ length: 7 }), () =>
      store.run(recoverUserWork({ ...idle, families: [receipts] }))
    );

    expect(rounds).toStrictEqual(
      Array.from({ length: 7 }, () => ({ failedFamilies: 1, attempted: 0, failedOffers: 0 }))
    );
  })
);

type StoreServices = Layer.Success<ReturnType<typeof sqliteStoreLayer>>;

it.effect("upgrades a store with a capture receipt and never keeps a new PAT's body", () =>
  Effect.gen(function* () {
    const storage = asDurableObjectStorage(new InProcessStorage());
    yield* Effect.addFinalizer(() => Effect.sync(() => storage.database.close()));

    const context: Context.Context<StoreServices> = yield* Layer.build(
      sqliteStoreLayer({ storage, owner: "user", ceilingBytes: "10000000000" })
    );

    const { owner, steps } = userStoreHistory;
    yield* openSqliteStore({ owner, steps: steps.slice(0, 4) }, "version-four").pipe(
      Effect.provideContext(context)
    );
    storage.sql.exec(
      "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?)",
      alice,
      start
    );

    const insert = (key: string, operation: string, body: string): void => {
      storage.sql.exec(
        "INSERT INTO canonical_request_receipts(user_id,retry_key_digest,operation,input_digest,accepted_at_ms,status,body) VALUES(?,?,?,?,?,201,?)",
        alice,
        key.repeat(64),
        operation,
        "f".repeat(64),
        start,
        body
      );
    };

    insert("a", "transactions.createTransaction", '{"data":{"id":"kept"}}');
    yield* openSqliteStore(userStoreHistory, "latest").pipe(Effect.provideContext(context));
    expect(() => insert("b", "tokens.createPAT", '{"data":{"token":"secret"}}')).toThrow(
      "CHECK constraint failed"
    );
    expect(
      storage.sql
        .exec(
          "SELECT retry_key_digest AS digest,operation,status,body FROM canonical_request_receipts"
        )
        .toArray()
    ).toStrictEqual([
      {
        digest: "a".repeat(64),
        operation: "transactions.createTransaction",
        status: 201,
        body: '{"data":{"id":"kept"}}',
      },
    ]);
  })
);
