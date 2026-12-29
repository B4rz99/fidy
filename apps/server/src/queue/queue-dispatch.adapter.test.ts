import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Cause, DateTime, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import { StatementDeliveryUnavailable } from "~/ingestion/ingestion-contract";
import { UserId } from "~/identity/model.pure";
import type { TelemetryWorkRecord } from "~/observability/declarations";
import { makeWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import type { WorkerTelemetryEvent } from "~/runtime/telemetry/telemetry-contract";
import {
  type InProcessPlatform,
  inProcessPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import { type Recording, recording } from "~/test-support/recording.test-fixture";
import { BillingAttemptId, RefundAttemptId } from "~/subscription/model.pure";
import { LocalBillingCollection, LocalRefundWork } from "~/subscription/subscription-contract";
import type { CoreQueueEnvironment } from "./queue-contract";
import { coreQueue } from "./queue-runtime";

const user = "10000000-0000-4000-8000-000000000051";

const otherUser = "10000000-0000-4000-8000-000000000052";

const uuid = (index: number): string =>
  `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const unavailable = (): Promise<never> => Promise.reject(new Error("Unavailable Workflow"));

const running = (id: string): WorkflowInstance => ({
  id,
  pause: unavailable,
  resume: unavailable,
  terminate: unavailable,
  restart: unavailable,
  delete: unavailable,
  sendEvent: unavailable,
  subscribe: unavailable,
  status: () => Promise.resolve({ status: "running" }),
});

type Provider = Readonly<{
  attempts: Recording<string>;
  lookups: Array<string>;
  created: Map<string, unknown>;
  workflow: Workflow;
}>;

const accepted = (_id: string): Promise<void> => Promise.resolve();

const absent = (id: string): Promise<void> => Promise.reject(new Error(`absent ${id}`));

const provider = ({ create = accepted, get = absent } = {}): Provider => {
  const attempts = recording<string>();
  const lookups: Array<string> = [];
  const created = new Map<string, unknown>();

  return {
    attempts,
    lookups,
    created,
    workflow: {
      create: (options): Promise<WorkflowInstance> => {
        const id = options?.id ?? "missing";
        attempts.push(id);

        return create(id).then(() => {
          created.set(id, options?.params);

          return running(id);
        });
      },
      get: (id): Promise<WorkflowInstance> => {
        lookups.push(id);

        return get(id).then(() => running(id));
      },
      createBatch: unavailable,
      deleteBatch: unavailable,
    },
  };
};

type Work = Readonly<{ body: object; ack: () => void }>;

const work = <Body extends object>(body: Body): Work => ({ body, ack: () => undefined });

const sorted = <Value extends string | number>(values: Iterable<Value>): ReadonlyArray<Value> =>
  [...values].toSorted((left, right) => (left < right ? -1 : 1));

type Dispatcher = Readonly<{
  acknowledged: Array<number>;
  records: Array<TelemetryWorkRecord>;
  events: Array<WorkerTelemetryEvent>;
  deliver: (
    works: ReadonlyArray<Work>,
    options?: Readonly<{ only: ReadonlyArray<number>; attempt: number }>
  ) => Effect.Effect<Exit.Exit<void>>;
}>;

const dispatcher = (
  bindings: Partial<CoreQueueEnvironment>,
  queue: string = "work"
): Dispatcher => {
  const acknowledged: Array<number> = [];
  const records: Array<TelemetryWorkRecord> = [];
  const events: Array<WorkerTelemetryEvent> = [];

  const consume = coreQueue(
    makeWorkerTelemetry({
      exportWork: (record) => records.push(record),
      exportEvent: (event) => events.push(event),
    })
  );

  const messageOf = (work: Work, index: number, attempts: number): Message<unknown> => ({
    id: String(index),
    timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
    body: work.body,
    attempts,
    ack: (): void => {
      work.ack();
      acknowledged.push(index);
    },
    retry: () => undefined,
  });

  return {
    acknowledged,
    records,
    events,
    deliver: (works, { only, attempt } = { only: works.map((_, index) => index), attempt: 1 }) =>
      consume(
        {
          queue,
          metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          messages: works.flatMap((work, index) =>
            only.includes(index) ? [messageOf(work, index, attempt)] : []
          ),
          ackAll: () => undefined,
          retryAll: () => undefined,
        },
        { RELEASE_GIT_SHA: "0123456789abcdef0123456789abcdef01234567", ...bindings }
      ).pipe(Effect.exit),
  };
};

type Owners = Readonly<{
  asked: Array<string>;
  store: NonNullable<CoreQueueEnvironment["USER_STORE"]>;
}>;

const pendingOwners = (): Owners => {
  const asked: Array<string> = [];

  return {
    asked,
    store: {
      getByName: (name) => ({
        fetch: (): Promise<Response> => {
          asked.push(name);

          return Promise.resolve(new Response(null, { status: 200 }));
        },
      }),
    },
  };
};

const statement = (index: number): Work =>
  work({ version: 1, userId: user, submissionId: uuid(index) });

const collection = (index: number): Work =>
  work(
    LocalBillingCollection.make({
      userId: UserId.make(user),
      attemptId: BillingAttemptId.make(uuid(index)),
    })
  );

const loginEmail = (index: number): Work =>
  work({ kind: "browser-pairing-email", version: 2, id: uuid(index), userId: user });

const statementId = (index: number): string => `${user}_${uuid(index)}`;

const families = {
  statement: {
    message: statement,
    id: statementId,
    binding: "STATEMENT_EXTRACTION_WORKFLOW",
    asksOwner: true,
    bound: 8,
  },
  billing: {
    message: collection,
    id: (index: number): string => `collect-${user}-${uuid(index)}`,
    binding: "BILLING_COLLECTION_WORKFLOW",
    asksOwner: false,
    bound: 1,
  },
  login: {
    message: loginEmail,
    id: uuid,
    binding: "BROWSER_PAIRING_EMAIL_WORKFLOW",
    asksOwner: false,
    bound: 4,
  },
} as const;

const ten = Array.from({ length: 10 }, (_, index) => index);

it.effect.each(
  (["statement", "billing", "login"] as const).flatMap((family) =>
    [0, 5, 9].map((blocked) => [family, blocked] as const)
  )
)("isolates one unavailable %s Workflow at position %i of a batch", ([family, blocked]) =>
  Effect.gen(function* () {
    const { message, id, binding, asksOwner } = families[family];
    const healthy = ten.filter((index) => index !== blocked);
    const owners = pendingOwners();

    const { attempts, lookups, created, workflow } = provider({
      create: (candidate) => (candidate === id(blocked) ? unavailable() : Promise.resolve()),
    });

    const { acknowledged, deliver } = dispatcher({
      USER_STORE: owners.store,
      [binding]: workflow,
    });

    const works = ten.map(message);
    expect(Exit.isFailure(yield* deliver(works))).toBe(true);
    expect(sorted(acknowledged)).toEqual(healthy);
    yield* Effect.forEach([2, 3, 4], (attempt) =>
      Effect.gen(function* () {
        const exit = yield* deliver(works, { only: [blocked], attempt });
        expect(Exit.isFailure(exit)).toBe(true);
      })
    );
    expect(acknowledged).toHaveLength(9);
    expect(sorted(created.keys())).toEqual(healthy.map(id));
    expect(attempts.items).toHaveLength(13);
    expect(lookups).toEqual(Array.from({ length: 4 }, () => id(blocked)));
    expect(owners.asked).toEqual(asksOwner ? Array.from({ length: 13 }, () => user) : []);
  })
);

it.effect("hands off valid billing work beside a malformed message that stays unacknowledged", () =>
  Effect.gen(function* () {
    const collections = provider();
    const refunds = provider();

    const { acknowledged, deliver } = dispatcher({
      BILLING_COLLECTION_WORKFLOW: collections.workflow,
      BILLING_REFUND_WORKFLOW: refunds.workflow,
    });

    const refund = LocalRefundWork.make({
      userId: UserId.make(user),
      refundAttemptId: RefundAttemptId.make(uuid(2)),
      verification: 3,
    });

    const malformed = work({ ...collection(1).body, attemptId: "malformed" });
    const exit = yield* deliver([malformed, collection(1), work(refund)]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(acknowledged).toEqual([1, 2]);
    expect([...collections.created]).toEqual([[`collect-${user}-${uuid(1)}`, collection(1).body]]);
    expect([...refunds.created]).toEqual([[`refund-${user}-${uuid(2)}-3`, refund]]);
  })
);

it.effect("contains a throwing acknowledgement and a failed handoff without exporting them", () =>
  Effect.gen(function* () {
    const { created, workflow } = provider({
      create: (id) =>
        id === statementId(1) ? Promise.reject(new Error("private-create")) : Promise.resolve(),
      get: () => Promise.reject(new Error("private-lookup")),
    });

    const { acknowledged, records, events, deliver } = dispatcher({
      USER_STORE: pendingOwners().store,
      STATEMENT_EXTRACTION_WORKFLOW: workflow,
    });

    const refuse = (): never => {
      throw new Error("private-acknowledgement");
    };

    const exit = yield* deliver([{ ...statement(0), ack: refuse }, statement(1), statement(2)]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(acknowledged).toEqual([2]);
    expect(created.has(statementId(2))).toBe(true);
    expect(records).toMatchObject([{ operation: "worker.core.queue", outcome: "failed" }]);
    expect(Bun.inspect([records, events], { depth: 9 })).not.toContain("private-");
  })
);

it.effect("creates and acknowledges no statement without a User store", () =>
  Effect.gen(function* () {
    const { attempts, workflow } = provider();
    const { acknowledged, deliver } = dispatcher({ STATEMENT_EXTRACTION_WORKFLOW: workflow });
    expect(Exit.isFailure(yield* deliver(ten.map(statement)))).toBe(true);
    expect(attempts.items).toEqual([]);
    expect(acknowledged).toEqual([]);
  })
);

const settledTurns = Effect.repeat(Effect.yieldNow, { times: 5 });

const traced = ({ body }: Work, index: number): Work =>
  work({
    ...body,
    traceContext: {
      version: 1,
      traceId: String(index + 1).padStart(32, "a"),
      parentSpanId: String(index + 1).padStart(16, "b"),
      sampled: true,
      capturedAtUnixMilliseconds: 0,
    },
  });

it.effect.each(["statement", "login"] as const)(
  "overlaps independent %s handoffs up to their bound inside each message's trace",
  (family) =>
    Effect.gen(function* () {
      const { message, id, binding, bound } = families[family];
      const release = Promise.withResolvers<void>();
      const { attempts, created, workflow } = provider({ create: () => release.promise });

      const { acknowledged, events, deliver } = dispatcher({
        USER_STORE: pendingOwners().store,
        [binding]: workflow,
      });

      const batch = yield* deliver(ten.map((index) => traced(message(index), index))).pipe(
        Effect.forkChild
      );

      yield* Effect.tryPromise(() => attempts.atLeast(bound));
      yield* settledTurns;
      expect(attempts.items).toHaveLength(bound);
      release.resolve();
      expect(yield* Fiber.join(batch)).toStrictEqual(Exit.void);
      expect(sorted(created.keys())).toEqual(ten.map(id));
      expect(sorted(acknowledged)).toEqual(ten);

      const spans = events.flatMap((event) =>
        event.event === "span" && event.data["fidy.work_kind"] === "queue_attempt"
          ? [[event.traceId, event.parentSpanId, event.data["fidy.outcome"]]]
          : []
      );

      expect(spans).toHaveLength(10);
      expect(spans).toEqual(
        expect.arrayContaining(
          ten.map((index) => [
            String(index + 1).padStart(32, "a"),
            String(index + 1).padStart(16, "b"),
            "succeeded",
          ])
        )
      );
    })
);

it.effect("rejects with the failure of the first message when a later one fails sooner", () =>
  Effect.gen(function* () {
    const laterFailed = Promise.withResolvers<void>();

    const { lookups, workflow } = provider({
      create: (id) => {
        if (id === statementId(6)) return unavailable();

        return id === statementId(2) ? laterFailed.promise.then(unavailable) : Promise.resolve();
      },
      get: (id) => {
        laterFailed.resolve();

        return absent(id);
      },
    });

    const { acknowledged, deliver } = dispatcher({
      USER_STORE: pendingOwners().store,
      STATEMENT_EXTRACTION_WORKFLOW: workflow,
    });

    const exit = yield* deliver(ten.map(statement));
    expect(lookups).toEqual([statementId(6), statementId(2)]);
    expect(exit).toStrictEqual(
      Exit.die(new StatementDeliveryUnavailable({ cause: new Error(`absent ${statementId(2)}`) }))
    );
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toHaveProperty(
      "cause.message",
      `absent ${statementId(2)}`
    );
    expect(sorted(acknowledged)).toEqual(ten.filter((index) => index !== 2 && index !== 6));
  })
);

it.effect("starts nothing beyond the bound and acknowledges nothing once interrupted", () =>
  Effect.gen(function* () {
    const release = Promise.withResolvers<void>();
    const { attempts, workflow } = provider({ create: () => release.promise });

    const { acknowledged, records, deliver } = dispatcher({
      USER_STORE: pendingOwners().store,
      STATEMENT_EXTRACTION_WORKFLOW: workflow,
    });

    const batch = yield* deliver(ten.map(statement)).pipe(Effect.forkChild);
    yield* Effect.tryPromise(() => attempts.atLeast(8));
    yield* Fiber.interrupt(batch);
    release.resolve();
    yield* settledTurns;
    expect(attempts.items).toHaveLength(8);
    expect(acknowledged).toEqual([]);
    expect(records).toMatchObject([{ operation: "worker.core.queue", outcome: "interrupted" }]);
  })
);

it.effect("hands an operational canary off by the Clock of the Queue owner", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(100_000);
    const { created, workflow } = provider();

    const { deliver } = dispatcher(
      { OPERATIONAL_CANARY_QUEUE_NAME: "canary", OPERATIONAL_CANARY_WORKFLOW: workflow },
      "canary"
    );

    const payload = { version: 1, sentAtMs: 100_000 };
    expect(yield* deliver([work(payload)])).toStrictEqual(Exit.void);
    expect([...created]).toEqual([["operational-canary-0", payload]]);
  })
);

const now = 1_800_000_000_000;

type Retained = readonly [index: number, status: "queued" | "completed", expires: number];

const retain = Effect.fnUntraced(function* (
  { objects }: Pick<InProcessPlatform, "objects">,
  owner: string,
  statements: ReadonlyArray<Retained>
) {
  const store = objects.UserStore.getByName(owner);
  yield* Effect.tryPromise(() => store.fetch("https://user.invalid/unknown"));
  const { sql } = store.storage;
  sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES (?,'CO','es-CO','America/Bogota',?)",
    owner,
    now
  );
  sql.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',?)",
    owner,
    now
  );

  yield* Effect.forEach(statements, ([index, status, expires]) =>
    Effect.sync(() => {
      const id = uuid(index);
      sql.exec(
        "INSERT INTO statement_staging_objects(id,user_id,object_key,byte_length,sha256,status,created_at_ms,expires_at_ms,published_submission_id,source_format) VALUES(?,?,?,8,?,'published',?,?,?,'csv')",
        id,
        owner,
        id,
        "0".repeat(64),
        now - 1000,
        expires,
        id
      );
      sql.exec(
        "INSERT INTO statement_submissions(id,user_id,idempotency_key,staging_id,submitted_at_ms,status,retention_expires_at_ms,source_format,parser_revision,service_market,locale,time_zone) VALUES(?,?,?,?,?,?,?,'csv','1','CO','es-CO','America/Bogota')",
        id,
        owner,
        id,
        id,
        now - 1000,
        status,
        expires
      );
    })
  );

  return sql;
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((it) => {
  it.effect("creates no Workflow for another User's, expired, completed or known statements", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ now, toFake: ["Date"] });
      const platform = yield* inProcessPlatform;
      yield* retain(platform, otherUser, [[5, "queued", now + 1]]);

      const sql = yield* retain(platform, user, [
        [1, "queued", now + 1],
        [2, "queued", now],
        [3, "completed", now + 1],
        [4, "queued", now + 1],
      ]);

      const { attempts, created, workflow } = provider({
        create: (id) => (id === statementId(4) ? unavailable() : Promise.resolve()),
        get: (id) => (id === statementId(4) ? Promise.resolve() : absent(id)),
      });

      const { acknowledged, deliver } = dispatcher({
        USER_STORE: platform.objects.UserStore,
        STATEMENT_EXTRACTION_WORKFLOW: workflow,
      });

      const foreign = work({ version: 1, userId: otherUser, submissionId: uuid(1) });
      const works = [foreign, statement(2), statement(3), statement(4), statement(4), statement(1)];
      expect(yield* deliver(works)).toStrictEqual(Exit.void);
      expect(sorted(acknowledged)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(sorted(attempts.items)).toEqual([statementId(1), statementId(4), statementId(4)]);
      expect([...created.keys()]).toEqual([statementId(1)]);
      expect(
        sql.exec("SELECT status FROM statement_submissions WHERE id=?", uuid(4)).toArray()
      ).toEqual([{ status: "queued" }]);
    })
  );
});
