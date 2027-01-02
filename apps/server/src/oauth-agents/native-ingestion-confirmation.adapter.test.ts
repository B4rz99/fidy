import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Data, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import type { ReviewCommand } from "~/ingestion/model.pure";
import {
  category,
  closeSharedNativeRuntimes,
  nativeBrowserWrite,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { type JsonFields, connectedJourney, tool } from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const ReviewWire = Data.taggedEnum<typeof ReviewCommand.Encoded>();

const Created = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

const refused = { isError: true };

const bodyOf = (response: Response): ReturnType<typeof native<unknown>> =>
  native(() => response.json());

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("deletes a Budget only on a current, unused confirmation and charges the ask", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["write"]);
      const { answer, ask } = db;

      const cap = (amount: string, categoryId = category): JsonFields => ({
        categoryId,
        cap: { amount, currency: "COP" },
        month: "2023-11",
      });

      const budget = (method: string, path: string, body: Schema.Json): Effect.Effect<Response> =>
        nativeBrowserWrite(db)(db.holder, { path, method, body });

      const create = Effect.fn(function* (body: JsonFields) {
        const created = yield* budget("POST", "/budgets", body);

        return (yield* Schema.decodeUnknownEffect(Created)(yield* bodyOf(created))).data.id;
      });

      const id = yield* create(cap("9"));
      const other = yield* create(cap("9", "10000000-0000-4000-8000-000000000001"));
      const remove = tool("budgets.deleteBudget", { params: { id } });

      const run = (sql: string): Effect.Effect<ReadonlyArray<unknown>> =>
        native(() => db.exec(sql));

      const refillBurst = native(() => db.refillRequestBurst(db.holder.user));

      const stale = yield* ask(remove);
      expect(stale.message).toContain("límite actual 9 pesos");
      expect((yield* budget("PUT", "/budgets/" + id, cap("12"))).status).toBe(200);
      expect(yield* answer(remove, stale.reference)).toMatchObject(refused);

      const declined = yield* ask(remove);
      expect(yield* answer(remove, declined.reference, { action: "decline" })).toMatchObject(
        refused
      );
      expect(yield* answer(remove, declined.reference)).toMatchObject(refused);

      yield* refillBurst;
      const current = yield* ask(remove);
      expect(current.message).toContain("límite actual 12 pesos");

      const removeOther = tool("budgets.deleteBudget", { params: { id: other } });

      expect(yield* answer(removeOther, current.reference)).toMatchObject(refused);
      yield* run(`CREATE TABLE kept AS SELECT * FROM budgets WHERE id='${id}'`);
      yield* run("CREATE TABLE kept_plans AS SELECT * FROM budget_month_plan_records");
      expect(yield* answer(remove, current.reference)).toMatchObject({ isError: false });
      expect(yield* run("SELECT id FROM budgets")).toEqual([{ id: other }]);
      yield* refillBurst;
      yield* run("INSERT INTO budgets SELECT * FROM kept");
      yield* run("DELETE FROM budget_month_plan_records");
      yield* run("INSERT INTO budget_month_plan_records SELECT * FROM kept_plans");
      expect(yield* answer(remove, current.reference)).toMatchObject(refused);
      expect(yield* run(`SELECT id FROM budgets WHERE id='${id}'`)).toEqual([{ id }]);
      expect(yield* run("SELECT count(*) AS calls FROM commercial_allowance_consumptions")).toEqual(
        [{ calls: 3 }]
      );
      expect((yield* ask(remove)).message).toBe(current.message);

      const teach = tool("categories.createKeywordRule", {
        payload: { keyword: "panadería", categoryId: category },
      });

      expect(yield* answer(teach, current.reference)).toMatchObject({ isError: false });
    })
  );

  test.effect("skips a Review item without asking, only at its current revision", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["write"]);
      const { user } = db.holder;
      const id = "20000000-0000-4000-8000-000000000001";
      const expiry = (yield* Clock.currentTimeMillis) + 60000;
      yield* native(() =>
        db.exec(
          "INSERT INTO forwarded_email_receipts(id,user_id,received_at_ms,expires_at_ms) VALUES (?,?,1,?)",
          id,
          user,
          expiry
        )
      );
      yield* native(() =>
        db.exec(
          "INSERT INTO ingestion_review_items(id,user_id,source_kind,email_receipt_id,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone) VALUES (?1,?2,'email',?1,'unknown-format',1,?3,'CO','es-CO','America/Bogota')",
          id,
          user,
          expiry
        )
      );

      const skip = (revision: number): ReturnType<typeof tool> =>
        tool("ingestion.applyReviewEdit", {
          payload: ReviewWire.Skip({ items: [{ id, revision }] }),
        });

      const draft = {
        amount: "42",
        currency: "USD",
        direction: "outflow",
        counterparty: "Panadería",
        occurredAt: "",
        userProvidedFields: [],
      } as const;

      const saved = yield* nativeBrowserWrite(db)(db.holder, {
        path: "/ingestion/review-workspace/edits",
        method: "POST",
        body: ReviewWire.SaveDraft({ id, revision: 0, draft }),
      });

      expect(saved.status).toBe(200);
      expect(yield* db.call(skip(0))).toMatchObject(refused);
      expect(yield* db.call(skip(1))).toMatchObject({
        isError: false,
        structuredContent: { data: [{ item: { id, status: "skipped" }, revision: 2 }] },
      });
    })
  );
});
