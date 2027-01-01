import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  category,
  closeSharedNativeRuntimes,
  nativeBrowserWrite,
  transaction,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { connectedJourney, tool } from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const Created = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

const batch = (id: string, keyword: string): ReturnType<typeof tool> =>
  tool(
    "operations.executeAtomicBatch",
    {
      payload: {
        calls: [
          {
            callId: "20000000-0000-4000-8000-000000000001",
            operation: "categories.createKeywordRule",
            input: { payload: { keyword, categoryId: category } },
          },
          {
            callId: "20000000-0000-4000-8000-000000000002",
            operation: "budgets.deleteBudget",
            input: { params: { id } },
          },
        ],
      },
    },
    "confirmed-batch"
  );

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("binds an MCP correction to its reviewed input across eviction", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["write"]);
      yield* native(() =>
        db.exec(
          "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES (?,?,'9000','COP','outflow',?,1,1)",
          transaction,
          db.holder.user,
          category
        )
      );

      const correction = (notes: string): ReturnType<typeof tool> =>
        tool(
          "transactions.updateTransaction",
          { params: { id: transaction }, payload: { expectedRevision: 0, changes: { notes } } },
          "reviewed-correction"
        );

      const state = native(() => db.exec("SELECT revision,notes FROM transactions"));
      const request = correction("autorizada");
      const { reference } = yield* db.ask(request);
      expect(yield* db.answer(correction("alterada"), reference)).toMatchObject({ isError: true });
      expect(yield* state).toStrictEqual([{ revision: 0, notes: null }]);
      const saved = yield* db.answer(request, reference);
      expect(saved).toMatchObject({ isError: false });
      yield* native(() =>
        db.runtime.unsafeEvictDurableObject("core", "UserStore", { name: db.holder.user })
      );
      expect(yield* db.answer(request, reference)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "user_action_required" } },
      });
      yield* native(() => db.refillRequestBurst(db.holder.user));
      expect(yield* db.call(request)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "user_action_required" } },
      });
      expect(
        yield* native(() => db.exec("SELECT operation FROM canonical_request_receipts"))
      ).toStrictEqual([{ operation: "transactions.updateTransaction" }]);
      expect(yield* state).toStrictEqual([{ revision: 1, notes: "autorizada" }]);
    })
  );

  test.effect(
    "commits a confirmed OAuth batch once across an expired confirmation and lost reply",
    () =>
      Effect.gen(function* () {
        const db = yield* connectedJourney(["write"]);

        const run = (sql: string): Effect.Effect<ReadonlyArray<unknown>> =>
          native(() => db.exec(sql));

        const created = yield* nativeBrowserWrite(db)(db.holder, {
          path: "/budgets",
          method: "POST",
          body: { categoryId: category, cap: { amount: "9", currency: "COP" }, month: "2026-12" },
        });

        const { id } = (yield* Schema.decodeUnknownEffect(Created)(
          yield* native(() => created.json())
        )).data;

        const request = batch(id, "panadería");
        const { reference } = yield* db.ask(request);

        const state = run(
          `SELECT (SELECT count(*) FROM budgets) AS budgets,(SELECT count(*) FROM keyword_rules) AS rules,(SELECT count(*) FROM canonical_request_receipts) AS receipts,(SELECT count(*) FROM oauth_operation_intents) AS intents`
        );

        const before = yield* state;
        expect(before).toEqual([{ budgets: 1, rules: 0, receipts: 0, intents: 1 }]);
        yield* run(
          "CREATE TRIGGER expire_review AFTER INSERT ON keyword_rules BEGIN UPDATE oauth_operation_intents SET expires_at_ms=0; END"
        );
        expect(yield* db.answer(request, reference)).toMatchObject({ isError: true });
        expect(yield* state).toEqual(before);
        yield* run("DROP TRIGGER expire_review");
        const lost = yield* db.answer(request, reference);
        const committed = [{ budgets: 0, rules: 1, receipts: 1, intents: 0 }];
        yield* native(() =>
          db.runtime.unsafeEvictDurableObject("core", "UserStore", { name: db.holder.user })
        );
        expect(yield* state).toEqual(committed);
        yield* native(() => db.refillRequestBurst(db.holder.user));
        const recovered = yield* db.answer(request, reference);
        expect(recovered).toMatchObject({ isError: false });
        expect(recovered).toEqual(lost);
        expect(yield* db.answer(request, id)).toMatchObject({ isError: true });
        expect(yield* db.answer(request, reference, { action: "decline" })).toMatchObject({
          isError: true,
        });
        expect(yield* db.answer(batch(id, "otro"), reference)).toMatchObject({ isError: true });
        yield* native(() => db.refillRequestBurst(db.holder.user));
        yield* run("UPDATE canonical_request_receipts SET accepted_at_ms=1");
        expect(yield* db.answer(request, reference)).toMatchObject({ isError: true });
        expect(yield* state).toEqual(committed);
      })
  );
});
