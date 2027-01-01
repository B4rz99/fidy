import { describe, expect, it } from "@effect/vitest";
import { categoryIds } from "@fidy/server/client";
import { Array as Arr, Effect, Fiber, Option } from "effect";
import { encodeMoneyAmount } from "@fidy/server/money";
import { type AppState, Login, Logout, State } from "@/commands/catalog";
import {
  type BudgetChanges,
  type BudgetGroupChanges,
  type BudgetView,
  BudgetsFailed,
  ChangeBudgetMonth,
  DeleteBudget,
  DeleteBudgetGroup,
  EditBudget,
  EditBudgetGroup,
  HideBudgetFailure,
  NewBudget,
  OpenBudget,
  OpenBudgetGroup,
  OpenBudgetMovements,
  OpenBudgetWindow,
  RetryBudgetEdit,
  SaveBudget,
  SaveBudgetGroup,
} from "@/features/budgets/contract";
import { RefreshDashboard } from "@/features/dashboard/contract";
import { routeNamed } from "@/navigation/routes";
import { movement, usualMovements } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo } from "./moves";
import { appliedYetUnavailable, refusedAsInvalid, unavailable } from "./network";
import { type Opening, openApp } from "./open-app";
import { type ServedBudget, budgetIdOf, plannedBudget, readPlan } from "./served-budgets";

const reading = "GET /budget-status";

const usualBudgets = [
  plannedBudget({ index: 1, category: categoryIds.restaurantes, amount: "300000" }),
  plannedBudget({ index: 2, category: categoryIds.mercado, amount: "236000" }),
  plannedBudget({ index: 3, category: categoryIds.vivienda, amount: "1650000", group: "Casa" }),
];

const openPresupuestos = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({
    transactions: usualMovements,
    budgets: usualBudgets,
    ...opening,
  });

  yield* app.run(State.make({}));

  return { ...app, opened: yield* app.run(goTo("presupuestos")) };
});

const viewOf = ({ budgetView }: Pick<AppState, "budgetView">): BudgetView =>
  Option.getOrThrow(budgetView);

describe("Presupuestos", () => {
  it.effect("shows what is left of each Budget Group and of the month", () =>
    Effect.gen(function* () {
      const { opened } = yield* openPresupuestos();

      expect(viewOf(opened)).toMatchObject({
        month: "Marzo de 2026",
        totals: [
          {
            currency: "COP",
            figure: {
              left: "COP 1.809.100,00",
              spent: "COP 376.900,00 de 2.186.000,00",
              rate: 17,
              standing: "within",
            },
          },
        ],
        groups: [
          {
            name: "Alimentación",
            figure: {
              left: "COP 159.100,00",
              spent: "COP 376.900,00 de 536.000,00",
              rate: 70,
              standing: "within",
            },
            budgets: [
              { category: { label: "restaurantes" }, figure: { rate: 46, standing: "within" } },
              {
                category: { label: "mercado" },
                figure: { left: "COP 400,00", rate: 101, standing: "over" },
              },
            ],
          },
          {
            name: "Casa",
            figure: { left: "COP 1.650.000,00", rate: 0, standing: "within" },
          },
        ],
        unplanned: [],
      });
    })
  );

  it.effect("warns from 80 % on and keeps spending the exact cap within it", () =>
    Effect.gen(function* () {
      const { opened } = yield* openPresupuestos({
        transactions: [
          movement({ index: 1, amount: "79999" }),
          movement({ index: 2, amount: "80000", categoryId: categoryIds.salud }),
          movement({ index: 3, amount: "100000", categoryId: categoryIds.vivienda }),
          movement({ index: 4, amount: "100000.01", categoryId: categoryIds.compras }),
        ],
        budgets: [
          plannedBudget({ index: 1, category: categoryIds.mercado, amount: "100000", group: "A" }),
          plannedBudget({ index: 2, category: categoryIds.salud, amount: "100000", group: "B" }),
          plannedBudget({ index: 3, category: categoryIds.vivienda, amount: "100000", group: "C" }),
          plannedBudget({ index: 4, category: categoryIds.compras, amount: "100000", group: "D" }),
        ],
      });

      expect(viewOf(opened)).toMatchObject({
        groups: [
          { figure: { rate: 79, standing: "within" } },
          { figure: { rate: 80, standing: "near" } },
          { figure: { rate: 100, standing: "near", left: "COP 0,00" } },
          { figure: { rate: 101, standing: "over", left: "COP 0,01" } },
        ],
      });
    })
  );

  it.effect("never adds two Currencies, and lists the spending without a Budget", () =>
    Effect.gen(function* () {
      const { opened } = yield* openPresupuestos({
        transactions: [
          movement({ index: 1, amount: "50000" }),
          movement({ index: 2, amount: "20", currency: "USD", categoryId: categoryIds.viajes }),
          movement({ index: 3, amount: "7000", categoryId: categoryIds.viajes }),
        ],
        budgets: [
          plannedBudget({ index: 1, category: categoryIds.mercado, amount: "100000" }),
          plannedBudget({
            index: 2,
            category: categoryIds.viajes,
            amount: "80",
            currency: "USD",
            group: "Alimentación",
          }),
        ],
      });

      expect(viewOf(opened)).toMatchObject({
        totals: [
          { currency: "COP", figure: { spent: "COP 57.000,00 de 100.000,00" } },
          { currency: "USD", figure: { spent: "USD 20,00 de 80,00" } },
        ],
        groups: [
          { name: "Alimentación", currency: "COP", figure: { rate: 50 } },
          { name: "Alimentación", currency: "USD", figure: { rate: 25 } },
        ],
        unplanned: [{ category: { label: "viajes" }, currency: "COP", spent: "COP 7.000,00" }],
      });
    })
  );

  it.effect("moves between months, across the end of a year", () =>
    Effect.gen(function* () {
      const { run } = yield* openPresupuestos();
      const february = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(february)).toMatchObject({
        month: "Febrero de 2026",
        groups: [{ figure: { rate: 0 } }, { figure: { rate: 0 } }],
        unplanned: [{ category: { label: "transporte" }, spent: "COP 18.000,00" }],
      });

      yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      const december = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(december)).toMatchObject({ month: "Diciembre de 2025", unplanned: [] });
    })
  );

  it.effect("opens a group, and leaves it when the month has no such group", () =>
    Effect.gen(function* () {
      const trip = plannedBudget({
        index: 4,
        category: categoryIds.viajes,
        amount: "80000",
        group: "Viaje",
      });

      const { run } = yield* openPresupuestos({
        budgets: [...usualBudgets, { ...trip, starts: "2026-03" }],
      });

      const group = { name: "Viaje", currency: "COP" } as const;
      const opened = yield* run(OpenBudgetGroup.make({ group: Option.some(group) }));

      expect(viewOf(opened)).toMatchObject({ opened: { value: { name: "Viaje" } } });

      const february = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(february)).toMatchObject({ opened: Option.none() });
    })
  );

  it.effect("keeps the month when a refresh fails, and offers a retry when nothing loaded", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPresupuestos();

      network.answerAll(reading, unavailable);

      const stale = yield* run(RefreshDashboard.make({}));

      expect(stale.budgets).toMatchObject({ refreshFailed: true });
      expect(viewOf(stale)).toMatchObject({ month: "Marzo de 2026" });

      const failed = yield* run(ChangeBudgetMonth.make({ offset: 1 }));

      expect(failed.budgets).toStrictEqual(BudgetsFailed.make({ month: "2026-04" }));

      network.answerNormally();

      const loaded = yield* run(RefreshDashboard.make({}));

      expect(viewOf(loaded)).toMatchObject({ month: "Abril de 2026" });
    })
  );
});

const creating = "POST /budgets";

const updating = `PUT /budgets/${budgetIdOf(1)}`;

const deleting = `DELETE /budgets/${budgetIdOf(1)}`;

const restaurants = { category: categoryIds.restaurantes, currency: "COP" } as const;

const food = { name: "Alimentación", currency: "COP" } as const;

const home = { name: "Casa", currency: "COP" } as const;

type Sent = Observed["budgetEditing"]["sent"][number];

const ended =
  (...statuses: ReadonlyArray<Sent["status"]>) =>
  ({ budgetEditing }: Observed): boolean =>
    budgetEditing.sent.map(({ status }) => status).join() === statuses.join();

const changedCurrency =
  (...statuses: ReadonlyArray<Sent["status"]>) =>
  (state: Observed): boolean =>
    ended(...statuses)(state) && Option.isNone(state.budgetEditing.window);

const notChanged = ({ budgetEditing }: Observed): boolean =>
  budgetEditing.currencyChange === "Failed";

const usualGroups = 2;

const currencyRefused = ({ budgetEditing }: Observed): boolean =>
  budgetEditing.currencyChange === "Refused";

const retry = RetryBudgetEdit.make({});

const nothingSending = ({ budgetEditing }: Observed): boolean =>
  budgetEditing.sent.every(({ status }) => status !== "Sending");

const refusedOnce = ({ budgetEditing }: Observed): boolean =>
  budgetEditing.sent.some(({ status, refused }) => status === "Failed" && refused);

const health = { category: categoryIds.salud, currency: "COP" } as const;

const planHealth = Effect.fnUntraced(function* (
  run: Effect.Success<ReturnType<typeof openPresupuestos>>["run"],
  amount: string
) {
  yield* run(NewBudget.make({ category: Option.some(health), group: Option.none() }));
  yield* run(EditBudget.make({ changes: { amount } }));

  return yield* run(SaveBudget.make({}));
});

const openEditing = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openPresupuestos(opening);

  const change = Effect.fnUntraced(function* (changes: BudgetChanges) {
    yield* app.run(OpenBudget.make({ budget: restaurants }));
    yield* app.run(EditBudget.make({ changes }));

    return yield* app.run(SaveBudget.make({}));
  });

  const saveGroup = Effect.fnUntraced(function* (changes: BudgetGroupChanges) {
    yield* app.run(OpenBudgetWindow.make({ window: Option.some("group-settings") }));
    yield* app.run(EditBudgetGroup.make({ changes }));

    return yield* app.run(SaveBudgetGroup.make({}));
  });

  const failLate = Effect.fnUntraced(function* (request: string) {
    const held = yield* app.network.hold(request, unavailable);

    app.network.answerNext(request, unavailable, unavailable, unavailable);

    return held;
  });

  return {
    ...app,
    change,
    saveGroup,
    failLate,
    saved: (): ReadonlyArray<ReadonlyArray<unknown>> =>
      readPlan({
        budgets: app.accounts.alice.budgets,
        ledger: app.accounts.alice.ledger,
        month: "2026-03",
        timeZone: app.accounts.alice.user.timeZone,
      }).budgets.map(({ cap, groupName }) => [encodeMoneyAmount(cap.amount), groupName]),
  };
});

describe("editing Presupuestos", () => {
  it.effect("shows a new amount at once, then saves it for the month shown", () =>
    Effect.gen(function* () {
      const { run, until, network, change, accounts } = yield* openEditing();
      const { asked, release } = yield* network.hold(updating);
      const shown = yield* change({ amount: "400000" });

      yield* asked;

      expect(shown.route).toStrictEqual(routeNamed("presupuestos"));
      expect(shown.budgetEditing.confirmed).toStrictEqual({ outcome: "BudgetSaved", count: 1 });
      expect(viewOf(shown)).toMatchObject({
        groups: [{ budgets: [{ figure: { spent: "COP 140.500,00 de 400.000,00" } }, {}] }, {}],
      });

      yield* release;
      yield* until(ended());

      expect(accounts.alice.budgets[0]?.caps.map(({ month }) => month)).toStrictEqual([
        "2000-01",
        "2026-03",
      ]);

      const february = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(february)).toMatchObject({
        groups: [{ budgets: [{ figure: { spent: "COP 0,00 de 300.000,00" } }, {}] }, {}],
      });
    })
  );

  it.effect("plans a Category without a Budget in its usual group", () =>
    Effect.gen(function* () {
      const { run, until, saved } = yield* openEditing({
        transactions: [movement({ index: 1, amount: "7000", categoryId: categoryIds.domicilios })],
      });

      const target = { category: categoryIds.domicilios, currency: "COP" } as const;

      const started = yield* run(
        NewBudget.make({ category: Option.some(target), group: Option.none() })
      );

      expect(started.budgetEditing.editor).toMatchObject({
        value: { group: { value: food }, amount: "", original: Option.none() },
      });

      yield* run(SaveBudget.make({}));
      yield* run(EditBudget.make({ changes: { amount: "120000" } }));

      const shown = yield* run(SaveBudget.make({}));

      expect(viewOf(shown)).toMatchObject({
        groups: [{ budgets: [{}, {}, { figure: { spent: "COP 7.000,00 de 120.000,00" } }] }, {}],
        unplanned: [],
      });

      yield* until(ended());

      expect(saved()[3]).toStrictEqual(["120000", "Alimentación"]);
    })
  );

  it.effect("offers only the Categories without a Budget, and the groups that fit", () =>
    Effect.gen(function* () {
      const { run } = yield* openEditing({
        budgets: [
          ...usualBudgets,
          plannedBudget({
            index: 4,
            category: categoryIds.viajes,
            amount: "80",
            currency: "USD",
            group: "Miami",
          }),
        ],
      });

      const started = yield* run(NewBudget.make({ category: Option.none(), group: Option.none() }));

      const fresh = Option.getOrThrow(started.budgetEditorView);

      expect(fresh.categories.map(({ id }) => id)).toContain(categoryIds.domicilios);
      expect(fresh.categories.map(({ id }) => id)).not.toContain(categoryIds.ingresos);
      expect(fresh.categories.map(({ id }) => id)).not.toContain(categoryIds.viajes);
      expect(fresh).toMatchObject({
        groups: [food, home, { name: "Miami", currency: "USD" }],
        spent: Option.none(),
        canSave: false,
      });

      const opened = yield* run(OpenBudget.make({ budget: restaurants }));

      expect(opened.budgetEditorView).toMatchObject({
        value: {
          month: "Marzo de 2026",
          groups: [food, home],
          spent: { value: "COP 140.500,00" },
          canSave: false,
        },
      });

      const changed = yield* run(EditBudget.make({ changes: { amount: "1" } }));

      expect(changed.budgetEditorView).toMatchObject({ value: { canSave: true } });
    })
  );

  it.effect("opens the movements of a Budget in the month shown, whatever today is", () =>
    Effect.gen(function* () {
      const { run } = yield* openEditing({
        transactions: [
          movement({ index: 1, amount: "1", occurredAt: "2026-02-01T04:59:59.000Z" }),
          movement({ index: 2, amount: "2", occurredAt: "2026-02-01T05:00:00.000Z" }),
          movement({ index: 3, amount: "3", occurredAt: "2026-03-01T04:59:59.000Z" }),
          movement({ index: 4, amount: "4", occurredAt: "2026-03-01T05:00:00.000Z" }),
          movement({
            index: 5,
            amount: "5",
            occurredAt: "2026-02-10T12:00:00.000Z",
            categoryId: categoryIds.salud,
          }),
          movement({
            index: 6,
            amount: "6",
            direction: "inflow",
            occurredAt: "2026-02-10T12:00:00.000Z",
          }),
        ],
      });

      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* run(OpenBudget.make({ budget: { category: categoryIds.mercado, currency: "COP" } }));
      yield* run(OpenBudgetMovements.make({}));

      const listed = yield* run(State.make({}));

      expect(listed.route).toStrictEqual(routeNamed("movimientos"));
      expect(listed.budgetEditing.editor).toStrictEqual(Option.none());
      expect(listed.historyRows.map(({ amount }) => amount)).toStrictEqual([
        "COP 3,00",
        "COP 2,00",
      ]);
    })
  );

  it.effect("asks for the Category of a new Budget, and keeps the group it was opened from", () =>
    Effect.gen(function* () {
      const { run, until, saved } = yield* openEditing();

      const started = yield* run(
        NewBudget.make({ category: Option.none(), group: Option.some(home) })
      );

      expect(started.budgetEditing.window).toStrictEqual(Option.some("category"));

      const chosen = yield* run(
        EditBudget.make({ changes: { category: categoryIds.transporte, amount: "250000,5" } })
      );

      expect(chosen.budgetEditing).toMatchObject({
        window: Option.none(),
        editor: { value: { group: { value: home }, amount: "250.000,5" } },
      });

      yield* run(SaveBudget.make({}));
      yield* until(ended());

      expect(saved()[3]).toStrictEqual(["250000.5", "Casa"]);
    })
  );

  it.effect("shows the saved amount again when saving fails, and saves it on retry", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saved } = yield* openEditing();

      network.answerAll(updating, unavailable);
      yield* change({ amount: "400000" });

      const failed = yield* until(ended("Failed"));

      expect(network.sent(updating)).toBe(4);
      expect(viewOf(failed)).toMatchObject({
        groups: [{ budgets: [{ figure: { spent: "COP 140.500,00 de 300.000,00" } }, {}] }, {}],
      });

      const key = failed.budgetEditing.sent[0]?.key ?? "";

      yield* run(HideBudgetFailure.make({ key }));
      yield* run(retry);

      expect(network.sent(updating)).toBe(4);

      yield* run(become("background"));
      yield* run(become("active"));
      network.answerNormally();
      yield* run(retry);
      yield* until(ended());

      expect(saved()[0]).toStrictEqual(["400000", "Alimentación"]);
    })
  );

  it.effect("does not bring back on retry an amount that a later one replaced", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saved } = yield* openEditing();

      network.answerAll(updating, unavailable);
      yield* change({ amount: "400000", group: { name: "Casa", currency: "COP" } });
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* change({ amount: "500000" });
      yield* until(ended("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(saved()[0]).toStrictEqual(["500000", "Casa"]);
    })
  );

  it.effect("keeps each amount in its own month, while it is sent and after it fails", () =>
    Effect.gen(function* () {
      const { run, until, network, change, accounts } = yield* openEditing();
      const { asked, release } = yield* network.hold(updating);

      yield* change({ amount: "400000" });
      yield* asked;

      const april = yield* run(ChangeBudgetMonth.make({ offset: 1 }));

      expect(viewOf(april)).toMatchObject({
        groups: [{ budgets: [{ figure: { spent: "COP 0,00 de 300.000,00" } }, {}] }, {}],
      });

      yield* release;
      yield* until(ended());
      network.answerAll(updating, unavailable);
      yield* change({ amount: "500000" });
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* change({ amount: "600000" });
      yield* until(ended("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(
        accounts.alice.budgets[0]?.caps.map(({ month, amount }) => [
          month,
          encodeMoneyAmount(amount),
        ])
      ).toStrictEqual([
        ["2000-01", "300000"],
        ["2026-03", "600000"],
        ["2026-04", "500000"],
      ]);
    })
  );

  it.effect("does not plan a Category again while its Budget of another month is created", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openEditing();
      const { asked, release } = yield* network.hold(creating);

      yield* planHealth(run, "90000");
      yield* asked;

      const next = yield* run(ChangeBudgetMonth.make({ offset: 1 }));

      expect(viewOf(next).groups.map(({ name }) => name)).toContain("Bienestar");

      const before = yield* run(ChangeBudgetMonth.make({ offset: -2 }));

      expect(viewOf(before).groups.map(({ name }) => name)).not.toContain("Bienestar");

      const refused = yield* planHealth(run, "200");

      expect(refused.budgetEditing.window).toStrictEqual(Option.some("category"));

      yield* release;
      yield* until(ended());

      expect(accounts.alice.budgets.slice(3).map(({ starts }) => starts)).toStrictEqual([
        "2026-03",
      ]);
    })
  );

  it.effect("renames a group whose first Budget another client deleted", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, saved, accounts } = yield* openEditing();

      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      accounts.alice.budgets = accounts.alice.budgets.slice(1);
      yield* saveGroup({ name: "Comida" });
      yield* until(ended());

      expect(network.sent(updating)).toBe(1);
      expect(saved().map(([, group]) => group)).toStrictEqual(["Comida", "Casa"]);
    })
  );

  it.effect("creates nothing again when another client deleted what a lost answer had saved", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openEditing({ budgets: [] });

      network.answerAll(creating, appliedYetUnavailable);
      yield* planHealth(run, "90000");
      yield* until(ended("Failed"));

      expect(accounts.alice.budgets).toHaveLength(1);

      accounts.alice.budgets = [];
      network.answerNormally();
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets).toStrictEqual([]);
    })
  );

  it.effect("leaves what another client planned, and stops after a second refusal", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts, saved } = yield* openEditing({ budgets: [] });

      network.answerAll(creating, unavailable);
      yield* planHealth(run, "90000");
      yield* until(ended("Failed"));
      accounts.alice.budgets = [
        plannedBudget({ index: 9, category: categoryIds.salud, amount: "5", group: "Casa" }),
      ];
      network.answerNormally();
      yield* run(retry);
      yield* until(refusedOnce);
      yield* run(retry);

      const done = yield* until(ended());

      expect(viewOf(done)).toMatchObject({
        groups: [{ name: "Casa", budgets: [{ figure: { spent: "COP 0,00 de 5,00" } }] }],
      });
      expect(saved()).toStrictEqual([["5", "Casa"]]);
    })
  );

  it.effect("plans an earlier month on retry in the Budget that was planned later", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openEditing({ budgets: [] });

      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      network.answerAll(creating, unavailable);
      yield* planHealth(run, "90000");
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: 1 }));
      yield* planHealth(run, "200");
      yield* until(ended("Failed"));
      yield* run(retry);
      yield* until(ended());

      const [budget, ...others] = accounts.alice.budgets;

      expect(others).toStrictEqual([]);
      expect(budget?.starts).toBe("2026-02");
      expect(
        budget?.caps.map(({ month, amount }) => [month, encodeMoneyAmount(amount)])
      ).toStrictEqual([
        ["2026-03", "200"],
        ["2026-02", "90000"],
      ]);
    })
  );

  it.effect("deletes for good a Budget whose creation had no answer", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openEditing({ budgets: [] });

      network.answerAll(creating, appliedYetUnavailable);
      yield* planHealth(run, "90000");

      yield* until((state) => ended("Failed")(state) && viewOf(state).groups.length === 1);
      network.answerNormally();
      yield* run(OpenBudget.make({ budget: health }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended());

      expect(accounts.alice.budgets).toStrictEqual([]);
    })
  );

  it.effect("renames a group with every Budget in it, and stays in it", () =>
    Effect.gen(function* () {
      const { run, until, network, saved, saveGroup } = yield* openEditing();
      const { asked, release } = yield* network.hold(updating);

      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));

      const renamed = yield* saveGroup({ name: "  Comida " });

      yield* asked;

      expect(viewOf(renamed)).toMatchObject({ opened: { value: { name: "Comida" } } });
      expect(renamed.budgetEditing.confirmed.outcome).toBe("GroupSaved");

      yield* release;

      const settled = yield* until(ended());

      expect(viewOf(settled)).toMatchObject({ opened: { value: { name: "Comida" } } });
      expect(saved()).toStrictEqual([
        ["300000", "Comida"],
        ["236000", "Comida"],
        ["1650000", "Casa"],
      ]);
    })
  );

  it.effect("deletes one Budget, and its spending is left without one", () =>
    Effect.gen(function* () {
      const { run, until, saved } = yield* openEditing();

      yield* run(OpenBudget.make({ budget: restaurants }));

      const deleted = yield* run(DeleteBudget.make({}));

      expect(viewOf(deleted)).toMatchObject({
        groups: [{ budgets: [{}] }, {}],
        unplanned: [{ category: { label: "restaurantes" }, spent: "COP 140.500,00" }],
      });

      yield* until(ended());

      expect(saved()).toHaveLength(2);
    })
  );

  it.effect("deletes the rest of a group on retry when only part of it was deleted", () =>
    Effect.gen(function* () {
      const { run, until, network, saved } = yield* openEditing();

      network.answerAll(`DELETE /budgets/${budgetIdOf(2)}`, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));

      const deleted = yield* run(DeleteBudgetGroup.make({}));

      expect(viewOf(deleted)).toMatchObject({ groups: [{ name: "Casa" }], opened: Option.none() });

      const failed = yield* until(ended("Failed"));

      expect(viewOf(failed)).toMatchObject({ opened: Option.none() });
      expect(saved()).toHaveLength(2);

      network.answerNormally();
      yield* run(retry);
      yield* until(ended());

      expect(saved()).toStrictEqual([["1650000", "Casa"]]);
    })
  );

  it.effect("keeps the last name of a group when an earlier rename fails late", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, saved, saveGroup } = yield* openEditing();
      const { asked, release } = yield* failLate(updating);

      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* saveGroup({ name: "Comdia" });
      yield* asked;
      yield* saveGroup({ name: "Comida" });
      yield* release;
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(retry);

      const settled = yield* until(ended());

      expect(viewOf(settled)).toMatchObject({ opened: { value: { name: "Comida" } } });
      expect(saved().map(([, group]) => group)).toStrictEqual(["Comida", "Comida", "Casa"]);
    })
  );

  it.effect("saves a failed Budget in its group's later name, not in the old one", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, saved, saveGroup } = yield* openEditing();
      const { asked, release } = yield* failLate(creating);

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* run(NewBudget.make({ category: Option.none(), group: Option.some(home) }));
      yield* run(EditBudget.make({ changes: { category: categoryIds.salud, amount: "90000" } }));
      yield* run(SaveBudget.make({}));
      yield* asked;
      yield* saveGroup({ name: "Hogar" });
      yield* release;
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(retry);
      yield* until(ended());

      expect(saved().slice(2)).toStrictEqual([
        ["1650000", "Hogar"],
        ["90000", "Hogar"],
      ]);
    })
  );

  it.effect("stops offering a retry of what a later edit already saved or deleted", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, saved, saveGroup } = yield* openEditing();
      const { asked, release } = yield* failLate(creating);

      yield* run(NewBudget.make({ category: Option.some(health), group: Option.none() }));
      yield* run(EditBudget.make({ changes: { amount: "90000" } }));
      yield* run(SaveBudget.make({}));
      yield* asked;
      yield* run(OpenBudget.make({ budget: health }));
      yield* run(EditBudget.make({ changes: { amount: "95000" } }));
      yield* run(SaveBudget.make({}));
      yield* release;
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(retry);
      yield* until(ended());

      expect(saved()[3]).toStrictEqual(["95000", "Bienestar"]);

      network.answerAll(updating, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* saveGroup({ name: "Comida" });
      yield* until(ended("Failed"));
      yield* run(DeleteBudgetGroup.make({}));
      yield* until(ended());

      expect(saved()).toHaveLength(2);
    })
  );

  it.effect("never replaces a Budget when spending in another Currency gets its own", () =>
    Effect.gen(function* () {
      const dollars = { ...restaurants, currency: "USD" } as const;

      const { run, until, saved } = yield* openEditing({
        transactions: [
          movement({
            index: 1,
            amount: "20",
            currency: "USD",
            categoryId: categoryIds.restaurantes,
          }),
        ],
      });

      yield* run(NewBudget.make({ category: Option.some(dollars), group: Option.none() }));

      const refused = yield* run(EditBudget.make({ changes: { amount: "100", group: home } }));

      expect(refused.budgetEditorView).toMatchObject({ value: { groups: [], canSave: false } });

      const naming = yield* run(OpenBudgetWindow.make({ window: Option.some("new-group") }));
      const { unavailable } = Option.getOrThrow(naming.budgetGroupDraftView);

      expect(unavailable).toContain("COP");
      expect(unavailable).not.toContain("EUR");

      yield* run(EditBudget.make({ changes: { group: { name: "Miami", currency: "USD" } } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended());

      expect(saved()).toStrictEqual([
        ["300000", "Alimentación"],
        ["236000", "Alimentación"],
        ["1650000", "Casa"],
        ["100", "Miami"],
      ]);
    })
  );

  it.effect("refuses for a new Budget the Categories that it does not offer", () =>
    Effect.gen(function* () {
      const { run } = yield* openEditing();

      const started = yield* run(
        NewBudget.make({ category: Option.some(restaurants), group: Option.some(home) })
      );

      expect(started.budgetEditing).toMatchObject({
        window: Option.some("category"),
        editor: { value: { category: Option.none() } },
      });

      const edited = yield* Effect.forEach(
        [categoryIds.ingresos, categoryIds.mercado],
        (category) => run(EditBudget.make({ changes: { category, amount: "5" } }))
      );

      expect(
        edited.map(({ budgetEditorView }) => Option.getOrThrow(budgetEditorView).canSave)
      ).toStrictEqual([false, false]);
    })
  );

  it.effect("leaves a group for good when its last Budget is deleted", () =>
    Effect.gen(function* () {
      const { run, until } = yield* openEditing();
      const housing = { category: categoryIds.vivienda, currency: "COP" } as const;

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended());
      yield* run(NewBudget.make({ category: Option.some(housing), group: Option.some(home) }));
      yield* run(EditBudget.make({ changes: { amount: "5" } }));

      const planned = yield* run(SaveBudget.make({}));

      expect(viewOf(planned)).toMatchObject({
        opened: Option.none(),
        groups: [{ name: "Alimentación" }, { name: "Casa" }],
      });
    })
  );

  it.effect("does not send an edit for the next User", () =>
    Effect.gen(function* () {
      const { run, network, clock, change, saved } = yield* openEditing({ waits: "Held" });

      network.answerNext(updating, unavailable);
      yield* change({ amount: "400000" });
      yield* clock.nextWait;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));
      yield* clock.pass("20 seconds");

      const state = yield* run(State.make({}));

      expect(network.sent(updating)).toBe(1);
      expect(state.budgetEditing.sent).toStrictEqual([]);
      expect(saved()[0]).toStrictEqual(["300000", "Alimentación"]);
    })
  );
});

describe("a failed edit after a later one", () => {
  const openFailed = Effect.fnUntraced(function* () {
    const app = yield* openEditing({ budgets: usualBudgets.slice(0, 1) });

    app.network.answerAll(creating, unavailable);
    yield* planHealth(app.run, "90000");
    yield* app.until(ended("Failed"));

    return app;
  });

  it.effect("is dropped when the same Budget is planned again in its month", () =>
    Effect.gen(function* () {
      const { run, until, network, saved } = yield* openFailed();

      network.answerNormally();
      yield* planHealth(run, "95000");
      yield* until(ended());

      expect(saved().slice(1)).toStrictEqual([["95000", "Bienestar"]]);
    })
  );

  it.effect("brings back no amount of a Budget that was deleted before it was created", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, accounts } = yield* openEditing({ budgets: [] });
      const { asked, release } = yield* failLate(creating);

      yield* planHealth(run, "90000");
      yield* asked;
      yield* run(OpenBudget.make({ budget: health }));
      yield* run(DeleteBudget.make({}));
      yield* release;
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: 1 }));
      yield* planHealth(run, "200");
      yield* until(nothingSending);
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets.map(({ starts }) => starts)).toStrictEqual(["2026-04"]);
    })
  );

  it.effect.each([
    ["never arrived", unavailable],
    ["had no answer", appliedYetUnavailable],
  ] as const)("is created in the later name of its group when it %s", ([, answer]) =>
    Effect.gen(function* () {
      const { run, until, network, saved, saveGroup } = yield* openEditing();

      network.answerAll(creating, answer);
      yield* run(NewBudget.make({ category: Option.some(health), group: Option.some(home) }));
      yield* run(EditBudget.make({ changes: { amount: "90000" } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ name: "Hogar" });
      yield* until(ended("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(saved().slice(2)).toStrictEqual([
        ["1650000", "Hogar"],
        ["90000", "Hogar"],
      ]);
    })
  );

  it.effect("keeps a Budget that was edited after its deletion failed", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saved } = yield* openEditing();

      network.answerAll(deleting, unavailable);
      yield* run(OpenBudget.make({ budget: restaurants }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* change({ amount: "400000" });
      yield* until(ended());

      expect(saved()[0]).toStrictEqual(["400000", "Alimentación"]);
    })
  );

  it.effect("renames the rest of a group when its first Budget moved meanwhile", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saveGroup, saved } = yield* openEditing();

      network.answerAll(updating, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* saveGroup({ name: "Comida" });
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* change({ group: home });
      yield* until(ended("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(saved().map(([, group]) => group)).toStrictEqual(["Casa", "Comida", "Casa"]);
    })
  );

  it.effect("brings back no amount that a failed move only carried", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, accounts } = yield* openEditing({ budgets: [] });
      const { asked, release } = yield* failLate(creating);

      yield* planHealth(run, "900");
      yield* asked;
      yield* run(ChangeBudgetMonth.make({ offset: 3 }));
      yield* run(OpenBudget.make({ budget: health }));
      yield* run(EditBudget.make({ changes: { group: { name: "Viaje", currency: "COP" } } }));
      yield* run(SaveBudget.make({}));
      yield* release;
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: -2 }));
      yield* planHealth(run, "50");
      yield* until(nothingSending);
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets[0]?.caps.map(({ month }) => month).toSorted()).toStrictEqual([
        "2026-03",
        "2026-04",
      ]);
    })
  );

  it.effect("is dropped when an amount replaces the one of a creation without an answer", () =>
    Effect.gen(function* () {
      const { run, until, network, saved } = yield* openEditing({ budgets: [] });

      network.answerAll(creating, appliedYetUnavailable);
      yield* planHealth(run, "90000");
      yield* until((state) => ended("Failed")(state) && viewOf(state).groups.length === 1);
      yield* run(OpenBudget.make({ budget: health }));
      yield* run(EditBudget.make({ changes: { amount: "95000" } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended());

      expect(saved()).toStrictEqual([["95000", "Bienestar"]]);
    })
  );

  it.effect("gives way to the last of several names", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, saved, saveGroup } = yield* openEditing();
      const { asked, release } = yield* failLate(updating);

      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* saveGroup({ name: "Comdia" });
      yield* asked;
      yield* saveGroup({ name: "Comidas" });
      yield* release;
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* saveGroup({ name: "Comida" });
      yield* until(ended());

      expect(saved().map(([, group]) => group)).toStrictEqual(["Comida", "Comida", "Casa"]);
    })
  );

  it.effect("is sent under another key after a refusal", () =>
    Effect.gen(function* () {
      const { run, until, accounts, saved } = yield* openEditing({ budgets: [] });

      accounts.alice.budgets = [
        plannedBudget({ index: 9, category: categoryIds.salud, amount: "5", group: "Casa" }),
      ];
      yield* planHealth(run, "90000");
      yield* until(refusedOnce);
      accounts.alice.budgets = [];
      yield* run(retry);
      yield* until(ended());

      expect(saved()).toStrictEqual([["90000", "Bienestar"]]);
    })
  );
});

describe("an edit that fails after its User logged out", () => {
  it.effect("leaves the month that the next User is reading alone", () =>
    Effect.gen(function* () {
      const { run, until, network, change } = yield* openEditing();
      const edit = yield* network.hold(updating, refusedAsInvalid);

      yield* change({ amount: "400000" });
      yield* edit.asked;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));

      const read = yield* network.hold(reading);
      const opening = yield* Effect.forkChild(run(goTo("presupuestos")));

      yield* read.asked;
      yield* edit.release;
      yield* until(ended());
      yield* Effect.yieldNow;
      yield* read.release;
      yield* Fiber.join(opening);

      const shown = yield* until(({ budgetView }) => Option.isSome(budgetView));

      expect(shown.budgets).toMatchObject({ refreshFailed: false });
      expect(shown.budgetEditing.sent).toStrictEqual([]);
    })
  );
});

const monthsOf = ({ budgetView }: Pick<AppState, "budgetView">): string =>
  Option.match(budgetView, { onNone: () => "", onSome: ({ month }) => month });

const dollarHome = { name: "Casa", currency: "USD" } as const;

const housing = { category: categoryIds.vivienda, currency: "COP" } as const;

const idOf = (budgets: ReadonlyArray<ServedBudget>, index: number): ServedBudget["id"] =>
  Option.getOrThrow(Arr.get(budgets, index)).id;

const openReplanned = Effect.fnUntraced(function* () {
  const app = yield* openEditing();

  yield* app.run(OpenBudgetGroup.make({ group: Option.some(home) }));
  yield* app.saveGroup({ currency: "USD" });
  yield* app.run(SaveBudgetGroup.make({}));
  yield* app.until(changedCurrency());
  yield* app.run(NewBudget.make({ category: Option.some(housing), group: Option.none() }));
  yield* app.run(
    EditBudget.make({ changes: { amount: "700", group: { name: "Viaje", currency: "COP" } } })
  );
  yield* app.run(SaveBudget.make({}));
  yield* app.until(ended());

  return { ...app, replannedId: idOf(app.accounts.alice.budgets, 3) };
});

describe("the Currency of a Budget Group", () => {
  it.effect("changes from the month shown on, after a confirmation, without converting", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, saved } = yield* openEditing({
        transactions: [
          movement({ index: 1, amount: "140500", categoryId: categoryIds.restaurantes }),
          movement({
            index: 2,
            amount: "20",
            currency: "USD",
            categoryId: categoryIds.restaurantes,
          }),
        ],
      });

      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));

      const asked = yield* saveGroup({ name: "Comida", currency: "USD" });

      expect(asked.budgetEditing.window).toStrictEqual(Option.some("confirm-currency"));
      expect(asked.budgetEditing.sent).toStrictEqual([]);
      expect(Option.getOrThrow(asked.budgetGroupDraftView).change).toBe(
        "Los montos no se convierten: COP\u00a0536.000,00 pasa a ser USD\u00a0536.000,00. El cambio vale desde marzo de 2026."
      );

      const back = yield* run(OpenBudgetWindow.make({ window: Option.some("group-settings") }));

      expect(back.budgetEditing.groupDraft).toStrictEqual(
        Option.some({ name: "Comida", currency: "USD" })
      );

      yield* run(SaveBudgetGroup.make({}));

      const held = yield* network.hold(updating);
      const waiting = yield* run(SaveBudgetGroup.make({}));

      yield* held.asked;

      expect(viewOf(waiting)).toMatchObject({ opened: { value: food } });
      expect(waiting.budgetEditing).toMatchObject({ currencyChange: "Sending", sent: [] });
      expect(waiting.budgetEditing.confirmed.count).toBe(0);

      yield* run(OpenBudgetWindow.make({ window: Option.none() }));

      const still = yield* run(SaveBudgetGroup.make({}));

      expect(still.budgetEditing.window).toStrictEqual(Option.some("confirm-currency"));

      const changed = {
        opened: { value: { name: "Comida", currency: "USD" } },
        groups: [
          {
            name: "Comida",
            budgets: [
              { figure: { spent: "USD 20,00 de 300.000,00" } },
              { figure: { spent: "USD 0,00 de 236.000,00" } },
            ],
          },
          { name: "Casa", currency: "COP" },
        ],
        unplanned: [
          { category: { label: "restaurantes" }, currency: "COP", spent: "COP 140.500,00" },
        ],
      };

      yield* held.release;

      const done = yield* until(changedCurrency());

      expect(viewOf(done)).toMatchObject(changed);
      expect(done.budgetEditing.confirmed).toStrictEqual({ outcome: "GroupSaved", count: 1 });
      expect(network.sent(updating)).toBe(1);
      expect(saved().map(([, group]) => group)).toStrictEqual(["Comida", "Comida", "Casa"]);

      yield* run(OpenBudgetGroup.make({ group: Option.none() }));

      const february = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(february).groups.map(({ name, currency }) => [name, currency])).toStrictEqual([
        ["Comida", "COP"],
        ["Casa", "COP"],
      ]);
    })
  );

  it.effect("asks again when the Currency was not saved, and changes it then", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts } = yield* openEditing();

      network.answerAll(`PUT /budgets/${budgetIdOf(3)}`, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));

      const failed = yield* until(notChanged);

      expect(viewOf(failed)).toMatchObject({ opened: { value: home } });
      expect(failed.budgetEditing).toMatchObject({
        window: Option.some("confirm-currency"),
        sent: [],
        confirmed: { count: 0 },
      });

      const back = yield* run(OpenBudgetWindow.make({ window: Option.some("group-settings") }));

      expect(back.budgetEditing).toMatchObject({
        currencyChange: "Idle",
        groupDraft: Option.some(dollarHome),
      });

      network.answerNormally();
      yield* run(SaveBudgetGroup.make({}));
      yield* run(SaveBudgetGroup.make({}));

      expect(viewOf(yield* until(changedCurrency()))).toMatchObject({
        opened: { value: dollarHome },
      });
      expect(accounts.alice.budgets[2]?.currencies).toStrictEqual([
        { month: "2026-03", currency: "USD" },
      ]);
    })
  );

  it.effect("takes as done a Currency change whose answer was lost", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup } = yield* openEditing();

      network.answerAll(`PUT /budgets/${budgetIdOf(3)}`, appliedYetUnavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(notChanged);
      network.answerNormally();
      yield* run(SaveBudgetGroup.make({}));

      expect(viewOf(yield* until(changedCurrency()))).toMatchObject({
        opened: { value: dollarHome },
      });
    })
  );

  it.effect("is asked for anew after a refusal whose cause is gone", () =>
    Effect.gen(function* () {
      const { run, until, saveGroup, accounts } = yield* openEditing();
      const { vivienda } = categoryIds;

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      accounts.alice.budgets = [
        ...usualBudgets,
        plannedBudget({
          index: 9,
          category: vivienda,
          amount: "5",
          currency: "USD",
          group: "Otro",
        }),
      ];
      yield* run(SaveBudgetGroup.make({}));
      yield* until(currencyRefused);
      accounts.alice.budgets = usualBudgets;
      yield* run(SaveBudgetGroup.make({}));

      expect(viewOf(yield* until(changedCurrency()))).toMatchObject({
        opened: { value: dollarHome },
      });
    })
  );

  it.effect("reads the month again when a refused Currency change is cancelled", () =>
    Effect.gen(function* () {
      const { run, until, saveGroup, accounts } = yield* openEditing();
      const { vivienda } = categoryIds;

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      accounts.alice.budgets = [
        ...usualBudgets,
        plannedBudget({
          index: 9,
          category: vivienda,
          amount: "5",
          currency: "USD",
          group: "Otro",
        }),
      ];
      yield* run(SaveBudgetGroup.make({}));
      yield* until(currencyRefused);
      yield* run(OpenBudgetWindow.make({ window: Option.some("group-settings") }));
      yield* until((state) => viewOf(state).groups.length > usualGroups);
    })
  );

  it.effect("closes when it is confirmed again and the group already has the Currency", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup } = yield* openEditing();

      network.answerAll(`PUT /budgets/${budgetIdOf(3)}`, appliedYetUnavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(notChanged);
      yield* run(goTo("movimientos"));
      yield* run(goTo("presupuestos"));
      yield* until((state) => viewOf(state).groups[1]?.currency === "USD");

      const { budgetEditing } = yield* run(SaveBudgetGroup.make({}));

      expect(budgetEditing).toMatchObject({ window: Option.none(), currencyChange: "Idle" });
    })
  );

  it.effect("does not take as done a Currency change of a group whose rename failed", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts } = yield* openEditing();
      const group = `PUT /budgets/${budgetIdOf(3)}`;
      const { asked, release } = yield* network.hold(group, refusedAsInvalid);

      network.answerAll(group, refusedAsInvalid);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ name: "Hogar" });
      yield* asked;
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* release;

      const failed = yield* until(currencyRefused);

      expect(viewOf(failed)).toMatchObject({ opened: { value: home } });
      expect(accounts.alice.budgets[2]?.currencies).toStrictEqual([]);

      network.answerNormally();
      yield* run(SaveBudgetGroup.make({}));

      expect(viewOf(yield* until(changedCurrency()))).toMatchObject({
        opened: { value: { name: "Hogar", currency: "USD" } },
      });
    })
  );

  it.effect("deletes on retry a Budget whose group took another Currency meanwhile", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, saved } = yield* openEditing();

      network.answerAll(deleting, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* run(OpenBudget.make({ budget: restaurants }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended("Failed"));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));
      network.answerNormally();
      yield* run(retry);
      yield* until(ended());

      expect(saved().map(([amount]) => amount)).toStrictEqual(["236000", "1650000"]);
    })
  );

  it.effect("takes no other change while a Currency is saved, and says it failed on return", () =>
    Effect.gen(function* () {
      const { run, until, failLate, saveGroup, accounts } = yield* openEditing();
      const { asked, release } = yield* failLate(`PUT /budgets/${budgetIdOf(3)}`);

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* asked;
      yield* run(goTo("movimientos"));
      yield* run(goTo("presupuestos"));
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ name: "Hogar" });
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(EditBudget.make({ changes: { amount: "900" } }));

      const still = yield* run(SaveBudget.make({}));

      expect(still.budgetEditing).toMatchObject({
        currencyChange: "Sending",
        editor: Option.none(),
        sent: [],
        confirmed: { count: 0 },
      });

      yield* release;

      const failed = yield* until(notChanged);

      expect(failed.budgetEditing.window).toStrictEqual(Option.some("confirm-currency"));
      expect(viewOf(failed)).toMatchObject({ opened: { value: home } });
      expect(accounts.alice.budgets).toStrictEqual(usualBudgets);
    })
  );

  it.effect("reads the month again when a Currency change that failed is left", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup } = yield* openEditing();

      network.answerAll(`PUT /budgets/${budgetIdOf(3)}`, appliedYetUnavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(notChanged);
      yield* run(OpenBudgetWindow.make({ window: Option.none() }));

      yield* until((state) => viewOf(state).groups[1]?.currency === "USD");
    })
  );

  it.effect("never plans a Budget twice when the Currency it took is not known yet", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts } = yield* openEditing();

      network.answerAll(`PUT /budgets/${budgetIdOf(3)}`, appliedYetUnavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(notChanged);
      network.answerNormally();
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(EditBudget.make({ changes: { group: food } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended("Failed"));

      expect(accounts.alice.budgets).toHaveLength(3);
    })
  );

  it.effect("plans a Category again in the Currency that its group left", () =>
    Effect.gen(function* () {
      const { run, until, saveGroup, accounts } = yield* openEditing();

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency());
      yield* run(NewBudget.make({ category: Option.some(housing), group: Option.none() }));
      yield* run(
        EditBudget.make({ changes: { amount: "700", group: { name: "Hogar", currency: "COP" } } })
      );
      yield* run(SaveBudget.make({}));
      yield* until(ended());

      expect(accounts.alice.budgets).toHaveLength(4);

      const february = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(february).groups.map(({ name }) => name)).toStrictEqual([
        "Alimentación",
        "Casa",
      ]);

      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended());

      expect(accounts.alice.budgets.map(({ starts }) => starts).slice(2)).toStrictEqual([
        "2026-03",
      ]);
    })
  );

  it.effect("deletes on retry the Budget it was asked to, not another one of its Category", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts, replannedId } = yield* openReplanned();

      network.answerAll(`DELETE /budgets/${replannedId}`, unavailable);
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets.map(({ id }) => id)).toStrictEqual([1, 2, 3].map(budgetIdOf));
    })
  );

  it.effect("keeps a failed amount when the other Budget of its Category is deleted", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts, saved, replannedId } = yield* openReplanned();

      network.answerAll(`PUT /budgets/${replannedId}`, unavailable);
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(EditBudget.make({ changes: { amount: "900" } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(DeleteBudget.make({}));
      yield* until(ended("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets.map(({ id }) => id)).toStrictEqual([
        budgetIdOf(1),
        budgetIdOf(2),
        replannedId,
      ]);
      expect(saved()[2]).toStrictEqual(["900", "Viaje"]);
    })
  );

  it.effect("renames a whole group without taking a Budget from another one", () =>
    Effect.gen(function* () {
      const { run, until, change, saveGroup, accounts } = yield* openReplanned();
      const trip = { name: "Viaje", currency: "COP" } as const;

      yield* change({ group: trip });
      yield* until(ended());
      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(trip) }));
      yield* saveGroup({ name: "Ruta" });
      yield* until(ended());

      expect(accounts.alice.budgets.map(({ group }) => group)).toStrictEqual([
        "Ruta",
        "Alimentación",
        "Casa",
        "Ruta",
      ]);
    })
  );

  it.effect(
    "keeps a Budget that was not created when the other one of its Category is deleted",
    () =>
      Effect.gen(function* () {
        const { run, until, network, accounts, saveGroup } = yield* openEditing();

        yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
        yield* saveGroup({ currency: "USD" });
        yield* run(SaveBudgetGroup.make({}));
        yield* until(changedCurrency());
        network.answerAll(creating, unavailable);
        yield* run(NewBudget.make({ category: Option.some(housing), group: Option.none() }));
        yield* run(
          EditBudget.make({ changes: { amount: "700", group: { name: "Viaje", currency: "COP" } } })
        );
        yield* run(SaveBudget.make({}));
        yield* until(ended("Failed"));
        network.answerNormally();
        yield* run(ChangeBudgetMonth.make({ offset: -1 }));
        yield* run(OpenBudget.make({ budget: housing }));
        yield* run(DeleteBudget.make({}));
        yield* until(ended("Failed"));
        yield* run(retry);
        yield* until(ended());

        expect(accounts.alice.budgets.map(({ group }) => group)).toStrictEqual([
          "Alimentación",
          "Alimentación",
          "Viaje",
        ]);
      })
  );

  it.effect("never edits the Budget that another client planned in place of a deleted one", () =>
    Effect.gen(function* () {
      const { run, until, change, accounts, saved } = yield* openEditing();

      accounts.alice.budgets = accounts.alice.budgets.map((each, index) =>
        index === 0 ? { ...each, id: budgetIdOf(9) } : each
      );
      yield* change({ amount: "400000" });
      yield* until(refusedOnce);
      yield* run(retry);
      yield* until(ended());

      expect(saved()[0]).toStrictEqual(["300000", "Alimentación"]);
      expect(accounts.alice.budgets).toHaveLength(3);
    })
  );

  it.effect("does not give a group the name of one that starts in a later month", () =>
    Effect.gen(function* () {
      const { run, saveGroup } = yield* openReplanned();

      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));

      const { budgetGroupDraftView } = yield* saveGroup({ name: "Viaje" });

      expect(Option.getOrThrow(budgetGroupDraftView)).toMatchObject({
        usedIn: Option.some("COP"),
        canSave: false,
      });
    })
  );

  it.effect("offers no Currency that a member cannot take, nor a name used in another one", () =>
    Effect.gen(function* () {
      const { run, saveGroup } = yield* openEditing({
        budgets: [
          plannedBudget({
            index: 1,
            category: categoryIds.vivienda,
            amount: "10.5",
            group: "Casa",
          }),
          plannedBudget({
            index: 2,
            category: categoryIds.vivienda,
            amount: "80",
            currency: "USD",
            group: "Miami",
          }),
        ],
      });

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));

      yield* run(OpenBudgetWindow.make({ window: Option.some("group-settings") }));

      const refused = yield* run(EditBudgetGroup.make({ changes: { currency: "USD" } }));
      const { unavailable, currency } = Option.getOrThrow(refused.budgetGroupDraftView);

      expect(currency).toBe("COP");
      expect(unavailable).toContain("USD");
      expect(unavailable).toContain("JPY");
      expect(unavailable).not.toContain("COP");
      expect(unavailable).not.toContain("EUR");

      const named = yield* saveGroup({ name: " Miami " });

      expect(named.budgetGroupDraftView).toMatchObject({
        value: { usedIn: { value: "USD" }, canSave: false },
      });
      expect(named.budgetEditing.confirmed.count).toBe(0);
    })
  );

  it.effect("does not give a group the name of another one", () =>
    Effect.gen(function* () {
      const { run, saveGroup } = yield* openEditing({
        budgets: [
          ...usualBudgets,
          plannedBudget({
            index: 4,
            category: categoryIds.viajes,
            amount: "80",
            currency: "USD",
            group: "Miami",
          }),
        ],
      });

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));

      const { budgetGroupDraftView, budgetEditing } = yield* saveGroup({
        name: "Miami",
        currency: "USD",
      });

      expect(Option.getOrThrow(budgetGroupDraftView)).toMatchObject({
        usedIn: Option.some("USD"),
        canSave: false,
      });
      expect(budgetEditing.window).toStrictEqual(Option.some("group-settings"));

      const same = yield* saveGroup({ name: "Alimentación", currency: "COP" });

      expect(Option.getOrThrow(same.budgetGroupDraftView)).toMatchObject({
        usedIn: Option.some("COP"),
        canSave: false,
      });
      expect(same.budgetEditing.confirmed.count).toBe(0);
    })
  );

  it.effect("shows what is left of a group when only part of it was deleted", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* openEditing();

      network.answerAll(`DELETE /budgets/${budgetIdOf(2)}`, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* run(DeleteBudgetGroup.make({}));

      const left = yield* until(
        (state) => ended("Failed")(state) && viewOf(state).groups[0]?.budgets.length === 1
      );

      expect(viewOf(left).groups[0]?.budgets[0]?.category.id).toBe(categoryIds.mercado);
    })
  );

  it.effect("names a new group only when that name has no other Currency", () =>
    Effect.gen(function* () {
      const { run } = yield* openEditing();

      const naming = Effect.fnUntraced(function* (changes: BudgetGroupChanges) {
        yield* run(EditBudgetGroup.make({ changes }));

        return yield* run(SaveBudgetGroup.make({}));
      });

      yield* run(NewBudget.make({ category: Option.none(), group: Option.none() }));
      yield* run(EditBudget.make({ changes: { category: categoryIds.salud } }));
      yield* run(OpenBudgetWindow.make({ window: Option.some("new-group") }));

      const refused = yield* naming(dollarHome);

      expect(refused.budgetGroupDraftView).toMatchObject({
        value: { usedIn: { value: "COP" }, canSave: false },
      });

      const named = yield* naming({ name: "Miami" });

      expect(named.budgetEditing).toMatchObject({
        window: Option.none(),
        groupDraft: Option.none(),
        editor: { value: { currency: "USD", group: { value: { name: "Miami" } } } },
      });
    })
  );

  it.effect("saves a failed amount in the Currency its group took later", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts } = yield* openEditing();
      const group = `PUT /budgets/${budgetIdOf(3)}`;

      network.answerAll(group, unavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(EditBudget.make({ changes: { amount: "900" } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));
      yield* run(retry);

      expect(viewOf(yield* until(ended()))).toMatchObject({
        opened: { value: { budgets: [{ figure: { spent: "USD 0,00 de 900,00" } }] } },
      });
      expect(accounts.alice.budgets).toHaveLength(3);
    })
  );

  it.effect("keeps a failed amount of a month before its group's new Currency", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saveGroup, accounts } = yield* openEditing();

      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      network.answerAll(updating, unavailable);
      yield* change({ amount: "400000" });
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: 1 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));

      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets[0]?.caps.map(({ month }) => month)).toContain("2026-02");
    })
  );

  it.effect("drops a failed amount that its group's later Currency cannot hold", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saveGroup } = yield* openEditing();

      network.answerAll(updating, unavailable);
      yield* change({ amount: "900,5" });
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(OpenBudgetGroup.make({ group: Option.some(food) }));
      yield* saveGroup({ currency: "JPY" });
      yield* run(SaveBudgetGroup.make({}));

      const { budgetEditing } = yield* until(changedCurrency());

      expect(budgetEditing.sent).toStrictEqual([]);
    })
  );

  it.effect("shows a Budget being created in the Currency its group has each month", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup } = yield* openEditing();

      yield* run(ChangeBudgetMonth.make({ offset: 2 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency());
      yield* run(ChangeBudgetMonth.make({ offset: -2 }));

      const { asked, release } = yield* network.hold(creating);

      yield* run(NewBudget.make({ category: Option.some(health), group: Option.some(home) }));
      yield* run(EditBudget.make({ changes: { amount: "900" } }));
      yield* run(SaveBudget.make({}));
      yield* asked;

      const may = yield* run(ChangeBudgetMonth.make({ offset: 2 }));

      expect(
        viewOf(may)
          .groups.filter(({ name }) => name === "Casa")
          .map(({ currency, count }) => [currency, count])
      ).toStrictEqual([["USD", 2]]);

      yield* release;
      yield* until(ended());
    })
  );

  it.effect("ends a creation whose amount the month shown could not hold", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup } = yield* openEditing({
        budgets: [
          plannedBudget({
            index: 3,
            category: categoryIds.vivienda,
            amount: "900",
            currency: "JPY",
            group: "Casa",
          }),
        ],
      });

      yield* run(ChangeBudgetMonth.make({ offset: 3 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some({ name: "Casa", currency: "JPY" }) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency());

      const { asked, release } = yield* network.hold(creating);

      yield* run(NewBudget.make({ category: Option.some(health), group: Option.some(dollarHome) }));
      yield* run(EditBudget.make({ changes: { amount: "10,5" } }));
      yield* run(SaveBudget.make({}));
      yield* asked;
      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* release;
      yield* until(ended());

      const june = yield* run(ChangeBudgetMonth.make({ offset: 1 }));

      expect(viewOf(june)).toMatchObject({
        groups: [
          {
            budgets: [
              { figure: { spent: "USD 0,00 de 900,00" } },
              { figure: { spent: "USD 0,00 de 10,50" } },
            ],
          },
        ],
      });
    })
  );

  it.effect("takes as done a rename with a new Currency whose answer was lost", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup } = yield* openEditing();

      network.answerAll(`PUT /budgets/${budgetIdOf(3)}`, appliedYetUnavailable);
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ name: "Nido", currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(notChanged);
      network.answerNormally();
      yield* run(SaveBudgetGroup.make({}));

      expect(viewOf(yield* until(changedCurrency()))).toMatchObject({
        opened: { value: { name: "Nido", currency: "USD" } },
      });
    })
  );

  it.effect("creates a failed Budget in the Currency its group took later", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts } = yield* openEditing();

      network.answerAll(creating, unavailable);
      yield* run(NewBudget.make({ category: Option.some(health), group: Option.some(home) }));
      yield* run(EditBudget.make({ changes: { amount: "900" } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets[3]).toMatchObject({ currency: "USD", group: "Casa" });
    })
  );

  it.effect("leaves a failed amount in the later Currency it was written in", () =>
    Effect.gen(function* () {
      const { run, until, network, saveGroup, accounts } = yield* openEditing();
      const housed = `PUT /budgets/${budgetIdOf(3)}`;

      yield* run(ChangeBudgetMonth.make({ offset: 2 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency());
      network.answerAll(housed, unavailable);
      yield* run(OpenBudget.make({ budget: { category: categoryIds.vivienda, currency: "USD" } }));
      yield* run(EditBudget.make({ changes: { amount: "777" } }));
      yield* run(SaveBudget.make({}));
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(ChangeBudgetMonth.make({ offset: -2 }));
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "EUR" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(accounts.alice.budgets[2]?.caps.map(({ month }) => month)).toContain("2026-05");
    })
  );

  it.effect("keeps a failed name, and what was planned in it, when only the Currency changes", () =>
    Effect.gen(function* () {
      const { run, until, network, failLate, saveGroup, accounts } = yield* openEditing();
      const { asked, release } = yield* failLate(`PUT /budgets/${budgetIdOf(3)}`);

      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ name: "Hogar" });
      yield* asked;
      yield* run(
        NewBudget.make({
          category: Option.some(health),
          group: Option.some({ name: "Hogar", currency: "COP" }),
        })
      );
      yield* run(EditBudget.make({ changes: { amount: "900" } }));
      yield* run(SaveBudget.make({}));
      yield* release;
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed", "Failed"));
      yield* run(retry);

      expect(viewOf(yield* until(ended()))).toMatchObject({
        opened: { value: { name: "Hogar", currency: "USD" } },
      });
      expect(accounts.alice.budgets.slice(2).map(({ group }) => group)).toStrictEqual([
        "Hogar",
        "Hogar",
      ]);
    })
  );

  it.effect("drops a failed move to a group that later took another Currency", () =>
    Effect.gen(function* () {
      const { run, until, network, change, saveGroup, saved } = yield* openEditing();

      network.answerAll(updating, unavailable);
      yield* change({ amount: "400000", group: home });
      yield* until(ended("Failed"));
      network.answerNormally();
      yield* run(OpenBudgetGroup.make({ group: Option.some(home) }));
      yield* saveGroup({ currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(changedCurrency("Failed"));
      yield* run(retry);
      yield* until(ended());

      expect(saved()).toStrictEqual([
        ["400000", "Alimentación"],
        ["236000", "Alimentación"],
        ["1650000", "Casa"],
      ]);
    })
  );
});

describe("the month of Presupuestos", () => {
  it.effect("follows the calendar, unless the User chose another month", () =>
    Effect.gen(function* () {
      const { run, clock } = yield* openEditing();
      const away = Effect.andThen(run(become("background")), run(become("active")));

      yield* clock.pass("20 days");

      expect(monthsOf(yield* away)).toBe("Abril de 2026");

      yield* run(ChangeBudgetMonth.make({ offset: -1 }));
      yield* clock.pass("30 days");

      expect(monthsOf(yield* away)).toBe("Marzo de 2026");

      yield* run(ChangeBudgetMonth.make({ offset: 1 }));

      expect(monthsOf(yield* run(ChangeBudgetMonth.make({ offset: 1 })))).toBe("Mayo de 2026");

      yield* clock.pass("30 days");

      expect(monthsOf(yield* away)).toBe("Junio de 2026");
    })
  );

  it.effect("says when Budgets start in a later month", () =>
    Effect.gen(function* () {
      const later = usualBudgets.map((budget) => ({ ...budget, starts: "2026-03" }));
      const { run, opened } = yield* openPresupuestos({ budgets: later });

      expect(viewOf(opened).hasLater).toBe(false);

      const february = yield* run(ChangeBudgetMonth.make({ offset: -1 }));

      expect(viewOf(february)).toMatchObject({ groups: [], hasLater: true });
    })
  );

  it.effect("reads the month again when it retries an edit after a failed refresh", () =>
    Effect.gen(function* () {
      const { run, until, network, change } = yield* openEditing();

      network.answerAll(updating, unavailable);
      yield* change({ amount: "400000" });
      yield* until(ended("Failed"));
      network.answerAll(reading, unavailable);

      const stale = yield* run(RefreshDashboard.make({}));

      expect(stale.budgets).toMatchObject({ refreshFailed: true });

      network.answerNormally();
      network.answerAll(updating, unavailable);

      const first = yield* network.hold(reading);
      const second = yield* network.hold(reading);

      yield* run(retry);
      yield* Effect.all([first.asked, second.asked]);

      expect((yield* run(State.make({}))).budgets).toMatchObject({ refreshFailed: false });

      yield* Effect.all([first.release, second.release]);

      const read = yield* until(
        (state) =>
          ended("Failed")(state) && "refreshFailed" in state.budgets && !state.budgets.refreshFailed
      );

      expect(monthsOf(read)).toBe("Marzo de 2026");
    })
  );
});
