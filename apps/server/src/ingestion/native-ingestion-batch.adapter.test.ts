import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { type InProcessUser, startJourney } from "./in-process-user.test-fixture";

type Answer = Readonly<{ status: number; body: unknown }>;

type Child = Readonly<{ callId: string; operation: string; input: unknown }>;

type Batch = Readonly<{ calls: ReadonlyArray<Child> }>;

const answered = (call: Effect.Effect<Response>): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    const response = yield* call;
    const body: unknown = yield* Effect.orDie(Effect.tryPromise(() => response.json()));

    return { status: response.status, body };
  });

const send = (user: InProcessUser, body: unknown): Effect.Effect<Answer> => {
  user.rows("DELETE FROM canonical_request_buckets");

  return answered(user.app("/operations/atomic-batch", { body }));
};

const payment = {
  payload: {
    money: { amount: "45000", currency: "COP" },
    direction: "outflow",
    occurredAt: "2026-01-15T05:00:00.000Z",
    counterparty: "Café Uno",
  },
};

const child = (operation: string, input: unknown): Child => ({ callId: newId(), operation, input });

const create = (): Child => child("transactions.createTransaction", payment);

const transactions = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows("SELECT amount,currency,counterparty FROM transactions");

const recorded = { amount: "45000", currency: "COP", counterparty: "Café Uno" };

const refusedChild = (index: number, operation: string, message: string): Answer => ({
  status: 400,
  body: {
    error: { code: "validation_failed", message, failedCallIndex: index, operation, fields: [] },
    next: [],
  },
});

const invalidEnvelope: Answer = {
  status: 400,
  body: {
    error: { code: "validation_failed", message: "Invalid atomic batch input.", fields: [] },
    next: [],
  },
};

const tooLarge =
  "This child's input exceeds the size an individual call of this operation accepts.";

const childLimit = 4096;

const envelopeLimit = 12 * childLimit;

type Filler = Readonly<{ text: string }>;

const sized = (bytes: number): Filler => {
  const empty = new TextEncoder().encode(JSON.stringify({ text: "ñ" })).length;

  return { text: "ñ" + "a".repeat(bytes - empty) };
};

const Address = Schema.Struct({ id: Schema.String, local_part: Schema.String });

it.live("enables email forwarding with its address in the answer and in one Notice", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    const [stored] = user.rows("SELECT id,local_part FROM forwarding_addresses");
    const { id, local_part } = yield* Schema.decodeUnknownEffect(Address)(stored);
    const address = `${local_part}@fidymail.com`;
    const enable = child("ingestion.enableEmailForwarding", {});
    const payer = create();

    const notices = (): ReadonlyArray<unknown> =>
      user.rows(
        "SELECT kind,json_extract(notice_json,'$.address') AS address FROM whatsapp_notices"
      );

    journey.directoryRows(
      "CREATE TRIGGER refuse_route BEFORE INSERT ON external_event_routes BEGIN SELECT RAISE(ABORT,'refused'); END"
    );
    expect((yield* send(user, { calls: [payer, enable] })).status).toBe(503);
    expect([notices(), transactions(user)]).toEqual([[], []]);
    journey.directoryRows("DROP TRIGGER refuse_route");

    expect(yield* send(user, { calls: [payer, enable] })).toMatchObject({
      status: 200,
      body: {
        data: {
          results: [
            { callId: payer.callId, operation: payer.operation },
            {
              callId: enable.callId,
              operation: enable.operation,
              output: { data: { id, address } },
            },
          ],
        },
      },
    });
    expect(notices()).toEqual([{ kind: "ForwardingAddress", address }]);
    expect(transactions(user)).toEqual([recorded]);
    expect(
      journey.directoryRows(
        "SELECT lookup,user_id FROM external_event_routes WHERE kind='forwarding'"
      )
    ).toEqual([{ lookup: local_part, user_id: user.user }]);
  })
);

it.live("refuses a child over its own input limit and applies none", () =>
  Effect.gen(function* () {
    const user = yield* startJourney().join();
    const operation = "transactions.createTransaction";

    expect(
      yield* send(user, { calls: [create(), child(operation, sized(childLimit + 1))] })
    ).toEqual(refusedChild(1, operation, tooLarge));
    expect(yield* send(user, { calls: [create(), child(operation, sized(childLimit))] })).toEqual(
      refusedChild(1, operation, "Invalid canonical child input.")
    );

    const group = "transactions.updateTransactions";
    expect(yield* send(user, { calls: [child(group, sized(524_288))] })).toEqual(
      refusedChild(0, group, "Invalid canonical child input.")
    );
    expect(yield* send(user, { calls: [child(group, sized(524_289))] })).toEqual(
      refusedChild(0, group, tooLarge)
    );
    expect(transactions(user)).toEqual([]);

    const alone = create();
    expect(yield* send(user, { calls: [alone] })).toMatchObject({
      status: 200,
      body: { data: { results: [{ callId: alone.callId, operation }] } },
    });
    expect(transactions(user)).toEqual([recorded]);
  })
);

it.live("refuses an envelope over the batch limit", () =>
  Effect.gen(function* () {
    const user = yield* startJourney().join();

    const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      calls: [create()],
    });

    const padded = (bytes: number): string =>
      text + " ".repeat(bytes - new TextEncoder().encode(text).length);

    const many = (length: number): Batch => ({
      calls: Array.from({ length }, create),
    });

    expect(yield* send(user, padded(envelopeLimit + 1))).toEqual(invalidEnvelope);
    expect(yield* send(user, many(13))).toEqual(invalidEnvelope);
    expect(yield* send(user, many(0))).toEqual(invalidEnvelope);
    expect(transactions(user)).toEqual([]);
    expect((yield* send(user, padded(envelopeLimit))).status).toBe(200);
    expect(transactions(user)).toHaveLength(1);
    expect((yield* send(user, many(12))).status).toBe(200);
    expect(transactions(user)).toHaveLength(13);
  })
);

it.live("never lets a browser WebSession publish a statement", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ carrier: "browser" });

    const submit = child("ingestion.submitForExtraction", {
      payload: {
        reference: { stagingId: newId(), byteLength: 10, sha256: "a".repeat(64) },
        idempotencyKey: newId(),
      },
    });

    const statuses = yield* Effect.forEach(
      ["/ingestion/statements/bytes", "/ingestion/statements"],
      (path) => Effect.map(user.browser(path, { body: submit.input }), ({ status }) => status)
    );

    expect(statuses).toEqual([403, 403]);
    expect(
      yield* answered(
        user.browser("/operations/atomic-batch", { body: { calls: [create(), submit] } })
      )
    ).toEqual(
      refusedChild(
        1,
        "ingestion.submitForExtraction",
        "Each child must identify one eligible mutation and its inputs."
      )
    );
    expect([transactions(user), user.rows("SELECT 1 FROM statement_submissions")]).toEqual([
      [],
      [],
    ]);
    expect(journey.buckets.statements.objects.size).toBe(0);
    expect(
      (yield* user.browser("/operations/atomic-batch", { body: { calls: [create()] } })).status
    ).toBe(200);
    expect(transactions(user)).toEqual([recorded]);
  })
);
