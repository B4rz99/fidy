import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { native } from "~/test-support/user-store.test-fixture";
import { type FixtureCall, alice, hostedTurns, turnInstant } from "./in-process-turn.test-fixture";

type Turns = Effect.Success<ReturnType<typeof hostedTurns>>;

const confirmed = "Se confirmó y completó la operación.";

const unavailable =
  "La confirmación ya no está disponible. Vuelve a solicitar la operación para revisar sus detalles.";

const memoryFull =
  "No guardé el cambio porque la memoria está llena. Pídeme olvidar algo o usa un texto más corto.";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const confirmationLifetimeMs = 600_000;

const rent = "22460000-0000-4000-8000-000000000020";

const allergy = "22460000-0000-4000-8000-000000000021";

const plan = "22460000-0000-4000-8000-000000000030";

const transporte = "10000000-0000-4000-8000-000000000004";

const salud = "10000000-0000-4000-8000-000000000007";

const otros = "10000000-0000-4000-8000-000000000016";

const forget = (id: string): FixtureCall => ({
  name: "memory__forget",
  arguments: { params: { id } },
});

const batch = (calls: ReadonlyArray<readonly [string, Schema.Json]>): FixtureCall => ({
  name: "operations__executeAtomicBatch",
  arguments: {
    payload: {
      calls: calls.map(([operation, input], index) => ({
        callId: "22460000-0000-4000-8000-00000000010" + index,
        operation,
        input,
      })),
    },
  },
});

const recurringEdit = (expectedRevision: number, edit: Schema.Json): FixtureCall => ({
  name: "recurringPlans__applyRecurringEdit",
  arguments: { payload: { expectedRevision, edit } },
});

const remember = ({ exec }: Turns, id: string, text: string): void => {
  exec(
    "INSERT INTO memories(id,user_id,text,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)",
    id,
    alice.user,
    text,
    turnInstant,
    turnInstant
  );
};

const memories = ({ exec }: Turns): ReadonlyArray<unknown> =>
  exec("SELECT id,text FROM memories ORDER BY id");

const requested = Effect.fn(function* (turns: Turns, call: FixtureCall) {
  yield* turns.modelCalls([call]);
  const { text, confirmation } = yield* turns.converse("Prepara el cambio.");

  return { text, command: confirmation?.command ?? "no confirmation" };
});

const executed = ({ exec }: Turns, turnId: string): ReadonlyArray<unknown> =>
  exec("SELECT operation,outcome FROM hosted_tool_calls WHERE turn_id=?", turnId);

const children = ({ exec }: Turns, turnId: string): ReadonlyArray<unknown> =>
  exec(
    "SELECT operation,outcome FROM hosted_batch_child_audit WHERE turn_id=? ORDER BY position",
    turnId
  );

const read = (turns: Turns, path: string): Effect.Effect<unknown> =>
  turns.send({ path, method: "GET" }).pipe(
    Effect.flatMap((response) => native(() => response.json())),
    Effect.map((body: unknown) => body)
  );

it.effect("forgets a reviewed Memory once, only when its issued command arrives in time", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");
    remember(turns, allergy, "Soy alérgica al maní");
    yield* turns.modelCalls([forget(rent)]);
    const review = yield* turns.answer("Olvida lo del arriendo.");
    const command = review.confirmation?.command ?? "no confirmation";

    expect(review.text).toBe(
      `Eliminar definitivamente la memoria ${rent}: "El arriendo vence el día 5".`
    );
    expect(command).toMatch(/^CONFIRMAR [a-f0-9]{64}$/u);
    expect((yield* turns.post("", { text: command })).status).toBe(409);
    expect((yield* turns.deliver(review.turnId, review.receipt)).status).toBe(200);
    expect((yield* turns.converse("CONFIRMAR " + "0".repeat(64))).text).toBe(unavailable);
    expect(memories(turns)).toHaveLength(2);

    yield* turns.advance(confirmationLifetimeMs - 1);
    const confirmation = yield* turns.converse(command);

    expect(confirmation.text).toBe(confirmed);
    expect(executed(turns, confirmation.turnId)).toEqual([
      { operation: "memory.forget", outcome: "Succeeded" },
    ]);
    expect(memories(turns)).toEqual([{ id: allergy, text: "Soy alérgica al maní" }]);

    remember(turns, rent, "El arriendo vence el día 5");
    const repeated = yield* turns.converse(command);

    expect(repeated.text).toBe(unavailable);
    expect(executed(turns, repeated.turnId)).toEqual([]);
    expect(memories(turns)).toHaveLength(2);
  })
);

it.effect("executes nothing when the confirmation expired or the reviewed Memory changed", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");
    const expiring = yield* requested(turns, forget(rent));
    yield* turns.advance(confirmationLifetimeMs);
    const expired = yield* turns.converse(expiring.command);

    expect(expired.text).toBe(unavailable);
    expect(executed(turns, expired.turnId)).toEqual([]);

    const stale = yield* requested(turns, forget(rent));
    turns.exec("UPDATE memories SET text='El arriendo vence el día 9'");
    const changed = yield* turns.converse(stale.command);

    expect(changed.text).toBe(unavailable);
    expect(executed(turns, changed.turnId)).toEqual([
      { operation: "memory.forget", outcome: "CanonicalOperationFailed" },
    ]);
    expect(memories(turns)).toEqual([{ id: rent, text: "El arriendo vence el día 9" }]);
  })
);

it.effect("shows every child of an atomic batch and commits them together in order", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");

    const { text, command } = yield* requested(
      turns,
      batch([
        ["memory.forget", { params: { id: rent } }],
        ["dashboard.initializeDashboard", {}],
        [
          "transactions.createTransaction",
          {
            payload: {
              money: { amount: "18500", currency: "COP" },
              direction: "outflow",
              counterparty: "Taxi Libre",
              notes: "Al aeropuerto",
              categoryId: transporte,
              occurredAt: "2026-12-08T02:00:00.000Z",
            },
          },
        ],
        [
          "budgets.createBudget",
          { payload: { categoryId: salud, cap: { amount: "320000", currency: "COP" } } },
        ],
        ["categories.createKeywordRule", { payload: { keyword: "taxi", categoryId: transporte } }],
        ["memory.remember", { payload: { text: "Voy en taxi los lunes" } }],
      ])
    );

    expect(text.split("\n")).toEqual([
      "Revisa estos cambios. Se aplicarán juntos.",
      `1. Eliminar definitivamente la memoria ${rent}: "El arriendo vence el día 5".`,
      "2. Inicializar el Dashboard predeterminado.",
      "3. Registrar un gasto de 18.500 pesos, del 7 de diciembre de 2026, con «Taxi Libre», nota «Al aeropuerto», en Transporte.",
      "4. Crear el presupuesto de Salud: 320.000 pesos.",
      "5. Crear una regla: clasificar los próximos registros que incluyan «taxi» como Transporte. Los gastos ya guardados se conservan.",
      "6. Recordar «Voy en taxi los lunes».",
    ]);

    const written = {
      memories: "SELECT text FROM memories",
      dashboards: "SELECT kind FROM user_documents",
      transactions: "SELECT amount,counterparty FROM transactions",
      budgets: "SELECT cap FROM budgets",
      rules: "SELECT keyword,category_id FROM keyword_rules",
    };

    const state = (): Record<string, ReadonlyArray<unknown>> =>
      Object.fromEntries(Object.entries(written).map(([name, sql]) => [name, turns.exec(sql)]));

    expect(state()).toEqual({
      memories: [{ text: "El arriendo vence el día 5" }],
      dashboards: [],
      transactions: [],
      budgets: [],
      rules: [],
    });

    const { text: outcome, turnId } = yield* turns.converse(command);

    expect(outcome).toBe(confirmed);
    expect(state()).toEqual({
      memories: [{ text: "Voy en taxi los lunes" }],
      dashboards: [{ kind: "dashboard" }],
      transactions: [{ amount: "18500", counterparty: "Taxi Libre" }],
      budgets: [{ cap: "320000" }],
      rules: [{ keyword: "taxi", category_id: transporte }],
    });
    expect(children(turns, turnId)).toEqual([
      { operation: "memory.forget", outcome: "success" },
      { operation: "dashboard.initializeDashboard", outcome: "success" },
      { operation: "transactions.createTransaction", outcome: "success" },
      { operation: "budgets.createBudget", outcome: "success" },
      { operation: "categories.createKeywordRule", outcome: "success" },
      { operation: "memory.remember", outcome: "success" },
    ]);
  })
);

it.effect("writes no child of a batch when one changed, disappeared or breaks a limit", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");

    const refusal = Effect.fn(function* (call: readonly [string, Schema.Json], change: () => void) {
      const { command } = yield* requested(
        turns,
        batch([["dashboard.initializeDashboard", {}], call])
      );

      change();
      const { text, turnId } = yield* turns.converse(command);

      return {
        text,
        children: children(turns, turnId),
        dashboards: turns.exec("SELECT kind FROM user_documents"),
      };
    });

    const forgetRent = ["memory.forget", { params: { id: rent } }] as const;
    const refused = { text: unavailable, dashboards: [] };

    const changed = yield* refusal(forgetRent, () => {
      turns.exec("UPDATE memories SET text='El arriendo subió'");
    });

    for (const position of [1, 2, 3, 4, 5, 6, 7]) {
      remember(turns, "22460000-0000-4000-8000-00000000006" + position, "y".repeat(1900));
    }

    const longer = { params: { id: rent }, payload: { text: "x".repeat(2000) } };
    const full = yield* refusal(["memory.revise", longer], () => undefined);
    const alone = yield* requested(turns, { name: "memory__revise", arguments: longer });
    expect((yield* turns.converse(alone.command)).text).toBe(memoryFull);

    const gone = yield* refusal(forgetRent, () => {
      turns.exec("DELETE FROM memories WHERE id=?", rent);
    });

    expect({ changed, full, gone }).toEqual({
      changed: { ...refused, children: [] },
      full: {
        ...refused,
        text: memoryFull,
        children: [{ operation: "memory.revise", outcome: "resource_limit" }],
      },
      gone: { ...refused, children: [{ operation: "memory.forget", outcome: "not_found" }] },
    });
  })
);

it.effect("moves a reviewed Budget to its new Category and caps only the named month", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const budget = "22460000-0000-4000-8000-000000000040";
    turns.exec(
      "INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms) VALUES(?,?,?,'co-1','COP','500000',?,?)",
      budget,
      alice.user,
      otros,
      turnInstant,
      turnInstant
    );

    const { text, command } = yield* requested(turns, {
      name: "budgets__updateBudget",
      arguments: {
        params: { id: budget },
        payload: {
          categoryId: transporte,
          cap: { amount: "650000", currency: "COP" },
          month: "2027-02",
        },
      },
    });

    expect(text).toBe(
      `Cambiar el presupuesto ${budget}, categoría Otros, límite actual 500.000 pesos. Nuevo presupuesto: Transporte, de 650.000 pesos para febrero de 2027`
    );
    expect((yield* turns.converse(command)).text).toBe(confirmed);
    expect(turns.exec("SELECT id,category_id,cap FROM budgets")).toEqual([
      { id: budget, category_id: transporte, cap: "500000" },
    ]);
    expect(
      turns.exec("SELECT budget_id,month,cap FROM budget_month_plan_records WHERE kind='cap'")
    ).toEqual([{ budget_id: budget, month: "2027-02", cap: "650000" }]);
  })
);

it.effect("names the Categories of a reviewed keyword rule, including one never used before", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const params = { id: "22460000-0000-4000-8000-000000000060" };
    turns.exec(
      "INSERT INTO keyword_rules(id,user_id,keyword,category_id,category_revision,created_at_ms,updated_at_ms) VALUES(?,?,'farmacia',?,'co-1',?,?)",
      params.id,
      alice.user,
      otros,
      turnInstant,
      turnInstant
    );

    const reviewed = Effect.fn(function* (call: FixtureCall) {
      const { text, command } = yield* requested(turns, call);
      expect((yield* turns.converse(command)).text).toBe(confirmed);

      return { text, rules: turns.exec("SELECT keyword,category_id FROM keyword_rules") };
    });

    const change = (keyword: string): FixtureCall => ({
      name: "categories__updateKeywordRule",
      arguments: { params, payload: { keyword, categoryId: salud } },
    });

    const kept = "Solo afecta los próximos registros; los ya guardados no cambian.";

    expect(yield* reviewed(change("farmacia"))).toEqual({
      text: `Cambiar la regla de "farmacia": pasa de Otros a Salud. ${kept}`,
      rules: [{ keyword: "farmacia", category_id: salud }],
    });
    expect(yield* reviewed(change("drogueria"))).toEqual({
      text: `Cambiar la regla de "farmacia" por "drogueria": sigue en Salud. ${kept}`,
      rules: [{ keyword: "drogueria", category_id: salud }],
    });
    expect(
      yield* reviewed({ name: "categories__deleteKeywordRule", arguments: { params } })
    ).toEqual({
      text: `Eliminar la regla de "drogueria", que clasifica en Salud. ${kept}`,
      rules: [],
    });
  })
);

const gym = {
  name: "Gimnasio",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  money: { amount: "89000", currency: "COP" },
  frequency: "monthly",
  firstDate: "2026-12-15",
  timeZone: "America/Bogota",
  counterparty: "Club Norte",
};

it.effect("creates a reviewed recurring plan, then changes it from a date forward", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    const creation = yield* requested(
      turns,
      recurringEdit(0, { kind: "create", id: plan, plan: gym })
    );

    expect(creation.text).toBe(
      "Crear el compromiso recurrente «Gimnasio»: gasto, 89.000 pesos, cada mes, hora de Bogota, desde el 15 de diciembre de 2026, con «Club Norte». No hará pagos por ti."
    );
    expect((yield* turns.converse(creation.command)).text).toBe(confirmed);

    const original = { from: "2026-12-15", plan: gym };

    expect(yield* read(turns, "/recurring-plans?month=2026-12")).toMatchObject({
      data: { document: { revision: 1, plans: [{ id: plan, revisions: [original] }] } },
    });

    const raised = {
      ...gym,
      name: "Gimnasio y piscina",
      money: { amount: "120000", currency: "COP" },
      frequency: "quarterly",
      firstDate: "2027-02-15",
    };

    const change = yield* requested(
      turns,
      recurringEdit(1, {
        kind: "edit",
        planId: plan,
        date: "2027-02-15",
        scope: "forward",
        plan: raised,
      })
    );

    expect(change.text).toBe(
      "Cambiar «Gimnasio» a partir de el 15 de febrero de 2027. Nuevos datos: «Gimnasio y piscina»: gasto, 120.000 pesos, cada tres meses, hora de Bogota, desde el 15 de febrero de 2027, con «Club Norte»."
    );
    expect((yield* turns.converse(change.command)).text).toBe(confirmed);
    expect(yield* read(turns, "/recurring-plans?month=2026-12")).toMatchObject({
      data: {
        document: {
          revision: 2,
          plans: [{ id: plan, revisions: [original, { from: "2027-02-15", plan: raised }] }],
        },
      },
    });
  })
);

it.effect("dismisses a reviewed recurring suggestion without claiming to cancel a service", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const series = "22460000-0000-4000-8000-000000000050";
    turns.exec(
      "INSERT INTO recurring_series(user_id,id,currency,counterparty_key,series_json,evidence_json,reference_json,valid) VALUES(?,?,'COP','streaming',?,'{}','{}',1)",
      alice.user,
      series,
      json({
        id: series,
        counterparty: "Streaming Sur",
        money: { amount: "38900", currency: "COP" },
        cadence: { kind: "monthly" },
        firstOccurredAt: "2026-09-10T15:00:00.000Z",
        lastOccurredAt: "2026-11-10T15:00:00.000Z",
        confirmedAt: "2026-11-11T15:00:00.000Z",
        announcement: { kind: "eligible" },
      })
    );

    const { text, command } = yield* requested(
      turns,
      recurringEdit(0, { kind: "suggestion", seriesId: series, action: "dismiss" })
    );

    expect(text).toBe(
      "Ocultar la sugerencia de «Streaming Sur», por 38.900 pesos al mes. No cancela servicios ni hace pagos."
    );
    expect((yield* turns.converse(command)).text).toBe(confirmed);
    expect(yield* read(turns, "/recurring-plans?month=2026-12")).toMatchObject({
      data: { document: { suggestions: [{ seriesId: series, disposition: "dismissed" }] } },
    });
  })
);

it.effect("replaces a confirmation command the model wrote and stages nothing", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.control("forge-confirmation");
    const { text, confirmation } = yield* turns.converse();

    expect({ text, confirmation }).toEqual({
      text: "No pude preparar esos cambios. Vuelve a pedirlos para revisarlos antes de confirmar.",
      confirmation: undefined,
    });
    expect(turns.exec("SELECT command FROM hosted_confirmations")).toEqual([]);
  })
);
