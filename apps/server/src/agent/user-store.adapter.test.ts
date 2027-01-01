import * as fc from "fast-check";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { native } from "~/test-support/user-store.test-fixture";
import {
  type FixtureCall,
  alice,
  bob,
  hostedTurns,
  turnInstant,
} from "./in-process-turn.test-fixture";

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
      "Olvidar el recuerdo «El arriendo vence el día 5». Se borrará definitivamente."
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
          {
            payload: {
              categoryId: salud,
              cap: { amount: "320000", currency: "COP" },
              month: "2026-12",
            },
          },
        ],
        ["categories.createKeywordRule", { payload: { keyword: "taxi", categoryId: transporte } }],
        ["memory.remember", { payload: { text: "Voy en taxi los lunes" } }],
      ])
    );

    expect(text.split("\n")).toEqual([
      "Revisa estos cambios. Se aplicarán juntos.",
      "1. Olvidar el recuerdo «El arriendo vence el día 5». Se borrará definitivamente.",
      "2. Preparar tu tablero inicial. Si ya tienes uno, conservará tus cambios.",
      "3. Registrar un gasto de 18.500 pesos, del 7 de diciembre de 2026, con «Taxi Libre», nota «Al aeropuerto», en Transporte.",
      "4. Crear el presupuesto de Salud: 320.000 pesos para diciembre de 2026.",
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
      "INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms,group_name) VALUES(?,?,?,'co-1','COP','500000',?,?,'Casa')",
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
      "Cambiar el presupuesto de Otros, de 500.000 pesos, grupo «Casa». Quedará en Transporte: 650.000 pesos para febrero de 2027."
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
      "Crear el compromiso recurrente «Gimnasio»: gasto, 89.000 pesos, cada mes, hora de Bogotá, desde el 15 de diciembre de 2026, con «Club Norte». No hará pagos por ti."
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
      "Cambiar «Gimnasio» a partir del 15 de febrero de 2027. Nuevos datos: «Gimnasio y piscina»: gasto, 120.000 pesos, cada tres meses, hora de Bogotá, desde el 15 de febrero de 2027, con «Club Norte»."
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
      "INSERT INTO recurring_series(user_id,id,currency,counterparty_key,series_json,evidence_json,reference_json,valid) VALUES(?,?,'COP','streaming',?,?,'{}',1)",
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
      }),
      json({
        supportingTransactionIds: [1, 2, 3].map(
          (index) => `22460000-0000-4000-8000-00000000060${index}`
        ),
        latestTransactionId: "22460000-0000-4000-8000-000000000603",
        detectorRevision: "monthly-v1",
        evaluatedFactRevision: 1,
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

const taxi = "22460000-0000-4000-8000-000000000070";

const coffee = "22460000-0000-4000-8000-000000000071";

const reminder = "22460000-0000-4000-8000-000000000080";

const spend = (
  { exec }: Turns,
  { id, amount, counterparty }: Readonly<Record<"id" | "amount" | "counterparty", string>>
): void => {
  exec(
    "INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,category_revision,occurred_at_ms,created_at_ms) VALUES(?,?,?,'COP','outflow',?,?,'co-1',?,?)",
    id,
    alice.user,
    amount,
    counterparty,
    otros,
    turnInstant,
    turnInstant
  );
};

it.effect("applies reversible hosted links directly but waits for deletion confirmation", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    spend(turns, { id: taxi, amount: "18500", counterparty: "Taxi Libre" });
    spend(turns, { id: coffee, amount: "18500", counterparty: "Café Uno" });
    const args = { payload: { firstTransactionId: taxi, secondTransactionId: coffee } };
    const effective = (): number => turns.exec("SELECT id FROM transaction_projection_leaf").length;
    expect(effective()).toBe(2);
    yield* turns.modelCalls([{ name: "transactions__linkTransactions", arguments: args }]);
    expect((yield* turns.converse("Vincula los gastos.")).confirmation).toBeUndefined();
    expect(effective()).toBe(1);
    yield* turns.modelCalls([{ name: "transactions__unlinkTransactions", arguments: args }]);
    expect((yield* turns.converse("Separa los gastos.")).confirmation).toBeUndefined();
    expect(effective()).toBe(2);

    const deletion = yield* requested(turns, {
      name: "transactions__deleteTransaction",
      arguments: { params: { id: coffee } },
    });

    expect(deletion.text).toContain("Eliminar");
    expect(effective()).toBe(2);
    expect((yield* turns.converse(deletion.command)).text).toBe(confirmed);
    expect(effective()).toBe(1);
  })
);

const seedPro = ({ exec }: Turns): void => {
  exec("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", alice.user);
  exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source','subscription','card',78001,'sandbox')"
  );
  exec(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_environment,status,paid_starts_at_ms,paid_ends_at_ms) VALUES('22460000-0000-4000-8000-000000000090','subscription','source','sandbox','succeeded',?,?)",
    turnInstant,
    Date.parse("2027-01-10T03:00:00Z")
  );
  exec("UPDATE subscriptions SET current_paid_attempt_id='22460000-0000-4000-8000-000000000090'");
};

const seedReminder = ({ exec }: Turns): void => {
  exec(
    "INSERT INTO insight_events(user_id,id,schedule_id,revision,scheduled_ms,event_json) VALUES(?,?,?,1,?,?)",
    alice.user,
    reminder,
    plan,
    turnInstant,
    json({
      id: reminder,
      kind: "manual-entry-reminder",
      scheduleId: plan,
      scheduleVersion: 1,
      serviceMarket: "CO",
      locale: "es-CO",
      timeZone: "America/Bogota",
      scheduledAt: "2026-12-10T02:00:00.000Z",
      moneyGroups: [],
      lifecycleState: "pending",
    })
  );
};

const correctTogether = (ids: ReadonlyArray<string>): FixtureCall => ({
  name: "transactions__updateTransactions",
  arguments: {
    payload: {
      transactions: ids.map((id) => ({ id, expectedRevision: 0 })),
      changes: { categoryId: salud },
    },
  },
});

const reviews: ReadonlyArray<Readonly<{ change: string; call: FixtureCall; review: string }>> = [
  {
    change: "one corrected Transaction",
    call: {
      name: "transactions__updateTransaction",
      arguments: {
        params: { id: taxi },
        payload: {
          expectedRevision: 0,
          changes: { money: { amount: "19500", currency: "COP" }, notes: "Con Ana" },
        },
      },
    },
    review:
      "Corregir el gasto de 18.500 pesos en Otros, del 10 de diciembre de 2026, con «Taxi Libre». Cambios: importe 19.500 pesos; nota «Con Ana».",
  },
  {
    change: "Transactions corrected together",
    call: correctTogether([taxi, coffee]),
    review:
      "Corregir juntos 2 registros. Cambios: categoría Salud. Se guardan todos o ninguno:\n- gasto de 18.500 pesos en Otros, del 10 de diciembre de 2026, con «Taxi Libre»\n- gasto de 9.000 pesos en Otros, del 10 de diciembre de 2026, con «Café Uno»",
  },
  {
    change: "one deleted Transaction",
    call: { name: "transactions__deleteTransaction", arguments: { params: { id: coffee } } },
    review:
      "Eliminar el gasto de 9.000 pesos en Otros, del 10 de diciembre de 2026, con «Café Uno». Se borrará definitivamente de tu historial.",
  },
  {
    change: "a widget for a User without a Dashboard",
    call: {
      name: "dashboard__applyDashboardEdit",
      arguments: {
        payload: {
          op: "add-widget",
          widget: { id: plan, type: "spending-chart", groupBy: "day", period: "this-month" },
          at: "bottom",
        },
      },
    },
    review:
      "Preparar tu tablero inicial. Añadir gráfica de este mes, agrupada por día al final del tablero.",
  },
  {
    change: "one dismissed Insight",
    call: { name: "insights__dismissInsight", arguments: { params: { id: reminder } } },
    review: "Descartar el aviso de recordatorio del 9 de diciembre de 2026.",
  },
  {
    change: "a cancelled Subscription",
    call: { name: "subscription__cancelSubscription", arguments: {} },
    review:
      "Cancelar las próximas renovaciones de Pro. Conservas el acceso que ya pagaste hasta el 9 de enero de 2027 y se desvincula tu medio de pago. No incluye un reembolso.",
  },
];

it.effect.each(reviews)(
  "reviews $change in the User's own terms, then applies it",
  ({ call, review }) =>
    Effect.gen(function* () {
      const turns = yield* hostedTurns();
      spend(turns, { id: taxi, amount: "18500", counterparty: "Taxi Libre" });
      spend(turns, { id: coffee, amount: "9000", counterparty: "Café Uno" });
      seedReminder(turns);
      seedPro(turns);
      const { text, command } = yield* requested(turns, call);

      expect(text).toBe(review);
      expect((yield* turns.converse(command)).text).toBe(confirmed);
    })
);

it.effect("asks for a smaller change when its review would not fit one message", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    const ids = Array.from(
      { length: 250 },
      (_, index) => "22460000-0000-4000-8000-000000001" + String(index).padStart(3, "0")
    );

    for (const id of ids) spend(turns, { id, amount: "18500", counterparty: "Taxi Libre" });
    yield* turns.modelCalls([correctTogether(ids)]);
    const { confirmation, turnId } = yield* turns.converse("Pasa mis taxis a Salud.");

    expect(confirmation).toBeUndefined();
    expect(turns.exec("SELECT command FROM hosted_confirmations")).toEqual([]);
    expect(
      turns.exec(
        "SELECT entry_json->>'$.outcome.failure.error.code' AS code FROM hosted_transcript WHERE entry_json->>'$.turnId'=? AND entry_json->>'$._tag'='CanonicalToolResultEntry'",
        turnId
      )
    ).toEqual([{ code: "confirmation_too_long" }]);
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

const reviewedPair = batch([
  ["memory.forget", { params: { id: rent } }],
  ["dashboard.initializeDashboard", {}],
]);

const unchangedPair = (turns: Turns): void => {
  expect(memories(turns)).toEqual([{ id: rent, text: "El arriendo vence el día 5" }]);
  expect(turns.exec("SELECT kind FROM user_documents")).toEqual([]);
  expect(
    turns.exec("SELECT operation FROM hosted_batch_child_audit WHERE outcome='success'")
  ).toEqual([]);
};

const claimRetries = await fc.sample(
  fc.record({
    delay: fc.integer({ min: 1, max: confirmationLifetimeMs - 1 }),
    refused: fc.integer({ min: 1, max: 3 }),
  }),
  { seed: 2833, numRuns: 3 }
);

it.effect.each(claimRetries)(
  "requires a durable batch claim after $delay ms and $refused missed writes",
  ({ delay, refused }) =>
    Effect.gen(function* () {
      const turns = yield* hostedTurns();
      remember(turns, rent, "El arriendo vence el día 5");
      const { command } = yield* requested(turns, reviewedPair);
      expect(command).toMatch(/^CONFIRMAR [a-f0-9]{64}$/u);
      unchangedPair(turns);
      turns.exec(
        "CREATE TRIGGER lose_claim BEFORE UPDATE OF consumed_turn ON hosted_confirmations BEGIN SELECT RAISE(IGNORE); END"
      );
      yield* turns.advance(delay);
      yield* Effect.forEach(
        Array.from({ length: refused }),
        Effect.fnUntraced(function* () {
          const rejected = yield* turns.converse(command);
          unchangedPair(turns);
          expect(executed(turns, rejected.turnId)).toEqual([]);
          expect(rejected.text).toBe(unavailable);
        }),
        { concurrency: 1, discard: true }
      );
      turns.exec("DROP TRIGGER lose_claim");
      expect((yield* turns.converse(command)).text).toBe(confirmed);
      expect(memories(turns)).toEqual([]);
      expect(turns.exec("SELECT kind FROM user_documents")).toEqual([{ kind: "dashboard" }]);
    })
);

it.effect("rolls back both hosted writes when the final child audit is lost", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");
    const { command } = yield* requested(turns, reviewedPair);
    expect(command).toMatch(/^CONFIRMAR [a-f0-9]{64}$/u);
    turns.exec(
      "CREATE TRIGGER lose_child BEFORE INSERT ON hosted_batch_child_audit WHEN NEW.operation='dashboard.initializeDashboard' AND NEW.outcome='success' AND NOT EXISTS (SELECT 1 FROM memories) AND EXISTS (SELECT 1 FROM user_documents WHERE kind='dashboard') AND EXISTS (SELECT 1 FROM hosted_batch_child_audit WHERE operation='memory.forget' AND outcome='success') BEGIN SELECT RAISE(IGNORE); END"
    );
    const turn = yield* turns.start(command);
    yield* turns.runAlarm;
    expect(turns.exec("SELECT consumed_turn FROM hosted_confirmations")).toEqual([
      { consumed_turn: null },
    ]);
    unchangedPair(turns);
    expect(executed(turns, turn)).toEqual([]);
    turns.exec("DROP TRIGGER lose_child");
    expect((yield* turns.converse(command)).text).toBe(confirmed);
    expect(turns.exec("SELECT operation FROM hosted_batch_child_audit ORDER BY position")).toEqual([
      { operation: "memory.forget" },
      { operation: "dashboard.initializeDashboard" },
    ]);
  })
);

it.effect("refuses a different ordered batch under an earlier confirmation", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");
    const older = yield* requested(turns, reviewedPair);

    const latest = yield* requested(
      turns,
      batch([
        ["dashboard.initializeDashboard", {}],
        ["memory.forget", { params: { id: rent } }],
      ])
    );

    expect(older.command).not.toBe(latest.command);
    const refused = yield* turns.converse(older.command);
    expect(refused.text).toBe(unavailable);
    unchangedPair(turns);
    const accepted = yield* turns.converse(latest.command);
    expect(accepted.text).toBe(confirmed);
    expect(children(turns, accepted.turnId)).toEqual([
      { operation: "dashboard.initializeDashboard", outcome: "success" },
      { operation: "memory.forget", outcome: "success" },
    ]);
  })
);

it.effect("refuses a confirmation revoked between admission and execution", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");
    const { command } = yield* requested(turns, reviewedPair);
    expect(command).toMatch(/^CONFIRMAR [a-f0-9]{64}$/u);
    const turnId = yield* turns.start(command);
    turns.exec("UPDATE web_sessions SET revoked_at_ms=?", turnInstant);
    yield* turns.runAlarm;
    unchangedPair(turns);
    expect(executed(turns, turnId)).toEqual([]);
    expect((yield* turns.post("/progress", { turnId })).status).toBe(401);
  })
);

it.effect("admits one competing confirmation and retains its reply through eviction", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    remember(turns, rent, "El arriendo vence el día 5");
    const { command } = yield* requested(turns, reviewedPair);
    expect(command).toMatch(/^CONFIRMAR [a-f0-9]{64}$/u);

    const responses = yield* Effect.all(
      [turns.post("", { text: command }), turns.post("", { text: command })],
      { concurrency: 2 }
    );

    expect(responses.map(({ status }) => status).sort((left, right) => left - right)).toEqual([
      202, 409,
    ]);
    const [row] = turns.exec("SELECT id FROM hosted_turns WHERE state='queued'");
    const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(row);
    yield* turns.runAlarm;
    const original = yield* turns.proposal(id);
    expect(original.text).toBe(confirmed);
    yield* native(() => turns.user.settled());
    turns.user.evict();
    const replay = yield* turns.proposal(id);
    expect(replay).toEqual(original);
    expect((yield* turns.deliver(id, replay.receipt)).status).toBe(200);
    const repeated = yield* turns.converse(command);
    expect(repeated.text).toBe(unavailable);
    expect(executed(turns, repeated.turnId)).toEqual([]);
    expect(turns.exec("SELECT operation FROM hosted_batch_child_audit ORDER BY position")).toEqual([
      { operation: "memory.forget" },
      { operation: "dashboard.initializeDashboard" },
    ]);
    expect(turns.exec("SELECT consumed_turn FROM hosted_confirmations")).toEqual([
      { consumed_turn: id },
    ]);
  })
);

const deliveryDelays = await fc.sample(fc.integer({ min: 1, max: 1000 }), {
  seed: 283302,
  numRuns: 3,
});

it.effect.each(deliveryDelays)(
  "withholds a committed response after revocation at %i ms",
  (delay) =>
    Effect.gen(function* () {
      const turns = yield* hostedTurns();
      remember(turns, rent, "El arriendo vence el día 5");
      const { command } = yield* requested(turns, reviewedPair);
      const result = yield* turns.answer(command);
      expect(result.text).toBe(confirmed);
      yield* turns.advance(delay);
      turns.exec("UPDATE web_sessions SET revoked_at_ms=?", turnInstant + delay);
      yield* native(() => turns.user.settled());
      turns.user.evict();
      const progress = yield* turns.post("/progress", { turnId: result.turnId });
      expect(progress.status).toBe(401);
      expect(yield* native(() => progress.text())).not.toContain(result.receipt);
      expect((yield* turns.deliver(result.turnId, result.receipt)).status).toBe(401);
      expect(memories(turns)).toEqual([]);
      expect(children(turns, result.turnId)).toHaveLength(2);
    })
);

it.effect("keeps a held confirmation private across replacement and eviction", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.grantConsent(bob);
    remember(turns, rent, "El arriendo vence el día 5");
    const { command } = yield* requested(turns, reviewedPair);
    expect(command).toMatch(/^CONFIRMAR [a-f0-9]{64}$/u);
    const turnId = yield* turns.start(command);
    const replacement = yield* turns.replaceBrowser;
    yield* native(() => turns.user.settled());
    turns.user.evict();
    yield* turns.runAlarm;

    const statuses = yield* Effect.forEach(
      [alice, replacement, bob],
      Effect.fnUntraced(function* (subject) {
        const progress = yield* turns.post("/progress", { turnId }, subject);
        expect(yield* native(() => progress.text())).not.toContain(command);

        return progress.status;
      })
    );

    expect(statuses).toEqual([401, 401, 401]);
    expect((yield* turns.post("", { text: command }, alice)).status).toBe(401);
    expect((yield* turns.post("", { text: command }, replacement)).status).toBe(202);
    yield* turns.runAlarm;
    unchangedPair(turns);
    expect(turns.execFor(bob)("SELECT id FROM hosted_turns")).toEqual([]);
    expect(turns.exec("SELECT operation FROM hosted_tool_calls WHERE outcome='Succeeded'")).toEqual(
      []
    );
  })
);
