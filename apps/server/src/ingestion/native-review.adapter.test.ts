import { it } from "@effect/vitest";
import { Data, Effect, Schema } from "effect";
import { expect } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { type InProcessUser, others, startJourney } from "./in-process-user.test-fixture";

const path = "/ingestion/review-workspace";

const unclear = "fecha,valor,moneda,contraparte\n2026-01-15,incierto,COP,Tienda\n";

type Answer = Readonly<{ status: number; body: unknown }>;

const call = (user: InProcessUser, to: string, body?: Command): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    user.rows("DELETE FROM canonical_request_buckets");
    const response = yield* user.app(to, body === undefined ? {} : { body });
    const received: unknown = yield* Effect.orDie(Effect.tryPromise(() => response.json()));

    return { status: response.status, body: received };
  });

const edit = (user: InProcessUser, command: Command): Effect.Effect<Answer> =>
  call(user, `${path}/edits`, command);

type Reference = Readonly<{ id: string; revision: number }>;

type Items = Readonly<{ items: ReadonlyArray<Reference> }>;

const extraction = {
  money: { amount: "45000.5", currency: "COP" },
  direction: "outflow",
  counterparty: "Tienda",
  occurredAt: "2026-01-15T17:30:00.000Z",
};

type Capture = Readonly<{ extraction: typeof extraction; categoryId: string }>;

type Command = Data.TaggedEnum<{ Skip: Items; Restore: Items; Create: Reference & Capture }>;

const Edit = Data.taggedEnum<Command>();

const Rows = Schema.Tuple([Schema.Struct({ id: Schema.String })]);

const stale: Answer = {
  status: 400,
  body: {
    error: {
      code: "validation_failed",
      message: "Actualiza la revisión antes de continuar.",
      fields: [],
    },
    next: [],
  },
};

const Created = Schema.Struct({
  data: Schema.Tuple([Schema.Struct({ item: Schema.Struct({ transactionId: Schema.String }) })]),
});

it.live("answers an empty workspace and audits the read", () =>
  Effect.gen(function* () {
    const user = yield* startJourney().join();
    expect(yield* call(user, path)).toEqual({
      status: 200,
      body: { data: { pendingCount: 0, total: 0, items: [] }, next: [] },
    });
    expect(user.rows("SELECT record_type,session_id,operation,outcome FROM audit_entries")).toEqual(
      [
        {
          record_type: "session_call",
          session_id: user.session,
          operation: "ingestion.getReviewWorkspace",
          outcome: "success",
        },
      ]
    );
  })
);

it.live("takes an item from pending to skipped, back, and into one Transaction", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const [user, other] = [yield* journey.join(), yield* journey.join()];
    const sent = yield* user.app(`/ingestion/files/${newId()}`, { method: "PUT", body: unclear });
    expect(sent.status).toBe(202);
    yield* journey.settle;

    const [{ id }] = yield* Schema.decodeUnknownEffect(Rows)(
      user.rows("SELECT id FROM ingestion_review_items")
    );

    const item = `${path}/${id}`;

    expect(yield* call(user, item)).toMatchObject({
      status: 200,
      body: { data: { item: { id, source: "statement", status: "pending" }, revision: 0 } },
    });
    expect(yield* call(other, item)).toMatchObject({
      status: 404,
      body: { error: { code: "not_found", message: "Elemento no disponible." } },
    });

    const skip = Edit.Skip({ items: [{ id, revision: 0 }] });
    expect(yield* edit(user, skip)).toMatchObject({
      status: 200,
      body: { data: [{ item: { id, status: "skipped", revision: 1 }, revision: 1 }] },
    });
    expect(yield* edit(user, skip)).toEqual(stale);
    expect(yield* edit(user, Edit.Skip({ items: [{ id, revision: 1 }] }))).toEqual(stale);
    expect(yield* call(user, path)).toMatchObject({
      body: { data: { pendingCount: 0, total: 0, items: [] } },
    });
    expect(yield* call(user, `${path}?status=history`)).toMatchObject({
      status: 200,
      body: {
        data: {
          pendingCount: 0,
          total: 1,
          items: [{ id, status: "skipped" }],
          selectedDetail: { item: { id, status: "skipped" }, revision: 1 },
        },
      },
    });

    expect(yield* edit(user, Edit.Restore({ items: [{ id, revision: 1 }] }))).toMatchObject({
      status: 200,
      body: { data: [{ item: { id, status: "pending" }, revision: 2 }] },
    });
    expect(yield* call(user, path)).toMatchObject({
      body: { data: { pendingCount: 1, total: 1, items: [{ id, status: "pending" }] } },
    });
    expect(yield* call(user, `${path}?status=history`)).toMatchObject({
      body: { data: { pendingCount: 1, total: 0, items: [] } },
    });

    const create = Edit.Create({ id, revision: 2, extraction, categoryId: others });

    const created = yield* edit(user, create);
    expect(created).toMatchObject({
      status: 200,
      body: { data: [{ item: { id, status: "created", revision: 3 }, revision: 3 }] },
    });
    expect(
      user.rows("SELECT consumed_at_ms IS NOT NULL AS consumed FROM statement_backfill")
    ).toEqual([{ consumed: 1 }]);
    expect(yield* edit(user, create)).toEqual(stale);
    expect(yield* edit(user, Edit.Create({ ...create, revision: 3 }))).toEqual(stale);

    const [{ item: recorded }] = (yield* Schema.decodeUnknownEffect(Created)(created.body)).data;
    const { transactionId } = recorded;
    expect(yield* call(user, item)).toMatchObject({
      body: { data: { item: { status: "created", transactionId }, revision: 3 } },
    });
    expect(yield* call(user, `${path}?status=created`)).toMatchObject({
      body: { data: { pendingCount: 0, total: 1, items: [{ id, transactionId }] } },
    });

    const listed = yield* call(user, "/transactions");
    expect(listed).toMatchObject({
      status: 200,
      body: { data: [{ id: transactionId, categoryId: others, ...extraction }] },
    });
    expect(listed).toHaveProperty("body.data.length", 1);
    expect(
      user.rows(
        "SELECT kind,interpretation_revision,review_item_id,transaction_id,service_market,locale,time_zone FROM source_attestations"
      )
    ).toEqual([
      {
        kind: "manual",
        interpretation_revision: "user-reviewed-v1",
        review_item_id: id,
        transaction_id: transactionId,
        service_market: "CO",
        locale: "es-CO",
        time_zone: "America/Bogota",
      },
    ]);
  })
);
