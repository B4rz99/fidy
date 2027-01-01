import { RegistryContext } from "@effect/atom-react";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { type Cause, DateTime, Deferred, Effect, Layer, Option, Predicate, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { preloadBudgetScreen } from "@/features/budgets/code";
import { BudgetMonth, useMonthlyBudgets } from "@/features/budgets/controller";
import type { BudgetEditing, WorkspaceProps } from "@/features/budgets/model";
import type { BudgetStatus } from "@/features/budgets/presentation";
import { BudgetScreen } from "@/features/budgets/screen";
import { User, makeFidyClient } from "@/transport/client";
import { reactRendered, signalChange } from "../../support/transitions";

type Settled = Effect.Effect<void, Cause.UnknownError>;

type Element = ReturnType<typeof createElement>;

const uuid = (index: number): string =>
  `24000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const categories = [
  { id: uuid(101), label: "Restaurantes" },
  { id: uuid(102), label: "Mercado" },
  { id: uuid(103), label: "Salud" },
];

const user = {
  id: uuid(1),
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
  createdAt: "2026-01-01T00:00:00Z",
  trialPeriod: { startedAt: "2026-01-01T00:00:00Z", endsAt: "2026-01-08T00:00:00Z" },
};

const instant = "2026-11-01T05:00:00Z";

type PlannedBudget = Readonly<{
  id: number;
  category: number;
  amount: string;
  currency: string;
  groupName: string;
}>;

type Plan = ReadonlyArray<PlannedBudget>;

const inherited: Plan = [
  { id: 201, category: 0, amount: "100000", currency: "COP", groupName: "Alimentación" },
  { id: 202, category: 1, amount: "250000", currency: "COP", groupName: "Alimentación" },
];

type Money = Readonly<{ amount: string; currency: string }>;

type BudgetJson = Readonly<{
  id: string;
  categoryId: string;
  cap: Money;
  groupName: string;
  createdAt: string;
  updatedAt: string;
}>;

const budgetOf = ({ id, category, amount, currency, groupName }: PlannedBudget): BudgetJson => ({
  id: uuid(id),
  categoryId: uuid(101 + category),
  cap: { amount, currency },
  groupName,
  createdAt: instant,
  updatedAt: instant,
});

const monthResponse = (
  month: string,
  { plan, later }: Readonly<{ plan: Plan; later: Plan }>
): Response => {
  const from = DateTime.makeUnsafe(`${month}-01T05:00:00Z`);

  const period = {
    from: DateTime.formatIso(from),
    to: from.pipe(DateTime.add({ months: 1 }), DateTime.formatIso),
    timeZone: user.timeZone,
  };

  return Response.json({
    data: {
      period,
      initialized: true,
      statuses: plan.map((planned) => ({
        type: "under",
        period,
        budget: budgetOf(planned),
        spent: { amount: "0", currency: planned.currency },
        remaining: { amount: planned.amount, currency: planned.currency },
      })),
      unbudgetedExpenses: [],
      cashFlow: { income: [], expenses: [] },
      budgets: [...later, ...plan].map(budgetOf),
    },
    next: [],
  });
};

type Answer = "saved" | "refused" | "lost";

type Server = {
  plan: Plan;
  later: Plan;
  answers: Array<Answer>;
  held: Option.Option<Deferred.Deferred<void>>;
  readonly writes: Array<WriteJson>;
  readonly client: ReturnType<typeof makeFidyClient>;
};

const WriteBody = Schema.Union([
  Schema.Struct({
    cap: Schema.Struct({ amount: Schema.String, currency: Schema.String }),
    month: Schema.String,
  }),
  Schema.Struct({
    group: Schema.Struct({ from: Schema.String, name: Schema.String }),
    month: Schema.String,
  }),
]);

const readBody = Schema.decodeUnknownEffect(Schema.fromJsonString(WriteBody), {
  onExcessProperty: "error",
});

type WriteJson = Readonly<{ request: string; body: typeof WriteBody.Type }>;

const written = (amount: string): WriteJson => ({
  request: `PUT /budgets/${uuid(201)}`,
  body: {
    cap: { amount, currency: "COP" },
    month: "2026-11",
  },
});

const planAfter = (plan: Plan, body: typeof WriteBody.Type): Plan =>
  plan.map((row) =>
    "cap" in body && row.category === 0 ? { ...row, amount: body.cap.amount } : row
  );

const makeServer = (...answers: Array<Answer>): Server => {
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (request.method === "GET") {
        return HttpClientResponse.fromWeb(
          request,
          url.pathname === "/user"
            ? Response.json({ data: user, categories, next: [] })
            : monthResponse(url.searchParams.get("month") ?? "", server)
        );
      }

      const text = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "{}";

      const body = yield* readBody(text).pipe(Effect.orDie);
      server.writes.push({ request: `${request.method} ${url.pathname}`, body });

      if (Option.isSome(server.held)) yield* Deferred.await(server.held.value);

      const answer = server.answers.shift();

      if (answer === "saved") {
        server.plan = planAfter(server.plan, body);

        return HttpClientResponse.fromWeb(
          request,
          Response.json({ data: server.plan.map(budgetOf)[0], next: [] })
        );
      }

      if (answer === "refused") {
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { error: { code: "validation_failed", message: "Refused", fields: [] }, next: [] },
            { status: 400 }
          )
        );
      }

      return yield* new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request }),
      });
    })
  );

  const server: Server = {
    plan: inherited,
    later: [],
    answers,
    held: Option.none(),
    writes: [],
    client: makeFidyClient({
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    }),
  };

  return server;
};

const release = (server: Server): Settled =>
  work(() => {
    if (Option.isSome(server.held)) Deferred.doneUnsafe(server.held.value, Effect.void);
    server.held = Option.none();
  });

const work = (run: () => void): Settled =>
  Effect.tryPromise(() => Promise.resolve(act(() => Promise.resolve(run()))));

const cleanup: Array<() => Promise<void>> = [];

beforeAll(() => Promise.all([import("@/features/budgets/dev-preview"), preloadBudgetScreen()]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-01T03:00:00Z") });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    }
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: (): void => undefined,
    removeEventListener: (): void => undefined,
  }));
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});

afterEach(() =>
  Promise.all(cleanup.splice(0).map((dispose) => dispose())).then(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  })
);

const mount = (element: Element): Settled => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const registry = AtomRegistry.make();
  cleanup.push(() =>
    Promise.resolve(act(() => Promise.resolve(root.unmount()))).then(() => {
      registry.dispose();
      container.remove();
    })
  );

  return work(() =>
    root.render(createElement(RegistryContext.Provider, { value: registry }, element))
  );
};

type Month = Readonly<{
  editing: () => BudgetEditing;
  rows: () => ReadonlyArray<BudgetStatus>;
  row: (label: string) => BudgetStatus;
  reaches: (check: (editing: BudgetEditing) => void) => Settled;
  type: (amount: string) => Settled;
  move: (navigate: () => void) => Settled;
  refresh: Settled;
}>;

const currentUser = Schema.decodeSync(Schema.toCodecJson(User))(user);

const openMonth = (server: Server): Effect.Effect<Month, Cause.UnknownError> => {
  let latest = Option.none<WorkspaceProps>();

  const Host = (): Element => {
    latest = BudgetMonth.$match(
      useMonthlyBudgets({
        apiClient: server.client,
        user: currentUser,
        month: "2026-11",
        profileCurrent: true,
      }),
      {
        Loading: () => Option.none(),
        Failure: () => Option.none(),
        Ready: ({ workspace, waiting }) => (waiting ? Option.none() : Option.some(workspace)),
      }
    );
    signalChange();

    return createElement("output");
  };

  const workspace = (): WorkspaceProps => Option.getOrThrow(latest);
  const editing = (): BudgetEditing => workspace().editing;

  const rows = (): ReadonlyArray<BudgetStatus> => workspace().report.statuses;

  const row = (label: string): BudgetStatus => {
    const category = workspace().categories.find((entry) => entry.label === label);

    const status = rows().find((entry) => entry.budget.categoryId === category?.id);

    if (status === undefined) throw new Error(`Missing ${label}`);

    return status;
  };

  const month: Month = {
    editing,
    rows,
    row,
    reaches: (check) => Effect.asVoid(reactRendered(() => check(editing()))),
    type: (amount) => work(() => editing().changeRow(row("Restaurantes"), amount)),
    move: (navigate) => work(() => editing().moveMonth(navigate)),
    refresh: work(() => editing().refresh()),
  };

  return mount(createElement(Host)).pipe(
    Effect.andThen(month.reaches((ready) => expect(ready.saveState).toBe("idle"))),
    Effect.as(month)
  );
};

it.each([
  { answer: "lost", found: ["Hogar", "Hogar"], recovery: "review" },
  { answer: "lost", found: ["Viaje", "Viaje"], recovery: "unavailable" },
  { answer: "lost", found: ["Hogar", "Alimentación"], recovery: "unavailable" },
  { answer: "refused", found: ["Hogar", "Hogar"], recovery: "unavailable" },
] as const)("after a $answer rename to Hogar, is at $recovery when it finds $found", (expected) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer(expected.answer);
      const month = yield* openMonth(server);

      yield* work(() => month.editing().configureGroup("Alimentación"));
      yield* work(() =>
        month.editing().write({
          target: Option.getOrThrow(month.editing().draft),
          amount: "",
          currency: "COP",
          groupName: "Hogar",
        })
      );
      yield* month.reaches(({ groupRecovery }) => expect(groupRecovery).toBe("required"));
      server.plan = inherited.map((budget, index) => ({
        ...budget,
        groupName: expected.found[index] ?? budget.groupName,
      }));
      yield* month.refresh;
      yield* month.reaches(({ groupRecovery }) => expect(groupRecovery).toBe(expected.recovery));
    })
  )
);

it("saves the pending amount once in its own month and opens only the last requested month", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("saved");
      server.held = Option.some(Deferred.makeUnsafe<void>());
      const month = yield* openMonth(server);
      const [first, last] = [vi.fn(), vi.fn()];
      yield* month.move(first);
      expect(first).toHaveBeenCalledOnce();
      yield* month.type("125.000,50");
      yield* month.move(first);
      yield* month.move(last);
      expect(month.editing().saveState).toBe("saving");
      expect(server.writes).toEqual([written("125000.5")]);
      expect(last).not.toHaveBeenCalled();
      yield* release(server);
      yield* month.reaches((editing) => expect(editing.saveState).toBe("saved"));
      expect([first.mock.calls.length, last.mock.calls.length]).toEqual([1, 1]);
      expect(server.writes).toHaveLength(1);
      expect(month.editing().hasInlineDraft).toBe(false);
      expect(month.editing().rowAmount(month.row("Restaurantes"))).toBe("125000,5");
    })
  ));

it.each([
  ["already has the amount", "125000", 1],
  ["still has the earlier amount", "100000", 2],
])("after a lost answer and a reread, when the plan %s", (_case, amount, writes) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("lost", "saved");
      const month = yield* openMonth(server);
      const [abandoned, requested] = [vi.fn(), vi.fn()];
      yield* month.type("125.000");
      yield* month.move(abandoned);
      yield* month.reaches((editing) => expect(editing.saveState).toBe("uncertain"));
      const locked = month.editing();
      expect(locked.rowAmount(month.row("Restaurantes"))).toBe("125.000");
      expect(locked.rowDisabled(month.row("Restaurantes"))).toBe(true);
      expect(locked.navigationDisabled).toBe(true);
      yield* month.move(abandoned);

      server.plan = inherited.map((row) => (row.category === 0 ? { ...row, amount } : row));
      yield* month.refresh;
      yield* month.reaches((editing) => {
        expect(editing.saveState).toBe("idle");
        expect(editing.rowDisabled(month.row("Restaurantes"))).toBe(false);
      });
      expect(month.row("Restaurantes").budget.cap.amount.value).toBe(BigInt(amount));
      expect(month.editing().rowAmount(month.row("Restaurantes"))).toBe("125.000");
      expect(server.writes).toHaveLength(1);

      yield* month.move(requested);
      yield* reactRendered(() => expect(requested).toHaveBeenCalledOnce());
      expect(server.writes).toEqual(Array.from({ length: writes }, () => written("125000")));
      expect(abandoned).not.toHaveBeenCalled();
    })
  )
);

it("keeps a refused amount, retries it for the next chosen month, and forgets the refused month", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("refused", "saved", "refused", "saved");
      const month = yield* openMonth(server);
      const [refused, retried] = [vi.fn(), vi.fn()];
      yield* month.type("125.000");
      yield* month.move(refused);
      yield* month.reaches((editing) => expect(editing.saveState).toBe("failed"));
      expect(month.editing().rowAmount(month.row("Restaurantes"))).toBe("125.000");
      expect(month.editing().navigationDisabled).toBe(false);
      yield* month.move(retried);
      yield* month.reaches((editing) => expect(editing.saveState).toBe("saved"));
      expect(retried).toHaveBeenCalledOnce();

      yield* month.type("90.000");
      yield* month.move(refused);
      yield* month.reaches((editing) => expect(editing.saveState).toBe("failed"));
      yield* work(() => month.editing().saveRow(month.row("Restaurantes"), "90.000"));
      yield* month.reaches((editing) => expect(editing.saveState).toBe("saved"));
      expect(server.writes).toEqual(["125000", "125000", "90000", "90000"].map(written));
      expect(refused).not.toHaveBeenCalled();
    })
  ));

it("sends no invalid amount and forgets its month before a later valid save", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("saved");
      const month = yield* openMonth(server);
      const abandoned = vi.fn();
      yield* month.type("0");
      yield* month.move(abandoned);
      expect(month.editing().saveState).toBe("failed");
      expect(server.writes).toEqual([]);
      yield* month.type("90.000");
      yield* work(() => month.editing().saveRow(month.row("Restaurantes"), "90.000"));
      yield* month.reaches((editing) => expect(editing.saveState).toBe("saved"));
      expect(server.writes).toEqual([written("90000")]);
      expect(abandoned).not.toHaveBeenCalled();
    })
  ));

it("locks the other Categories until the inline amount returns to its saved value", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const month = yield* openMonth(makeServer());

      const locks = (): ReadonlyArray<boolean> => [
        ...["Restaurantes", "Mercado"].map((label) =>
          month.editing().rowDisabled(month.row(label))
        ),
        month.editing().disabled,
      ];

      expect(locks()).toEqual([false, false, false]);
      yield* month.type("125.000");
      expect(locks()).toEqual([false, true, true]);
      yield* work(() => month.editing().changeRow(month.row("Mercado"), "1"));
      expect(month.editing().rowAmount(month.row("Mercado"))).toBe("250000");
      expect(month.editing().rowAmount(month.row("Restaurantes"))).toBe("125.000");
      yield* month.type("100.000");
      expect(locks()).toEqual([false, false, false]);
    })
  ));

it("edits each of two Budgets that share a Category", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("saved");

      server.plan = [
        ...inherited,
        { id: 211, category: 0, amount: "80", currency: "USD", groupName: "Viaje" },
      ];

      const month = yield* openMonth(server);

      yield* work(() =>
        month
          .rows()
          .slice(2)
          .forEach((row) => month.editing().changeRow(row, "90"))
      );

      const { rowAmount, rowDisabled } = month.editing();

      expect(month.rows().map(rowAmount)).toEqual(["100000", "250000", "90"]);
      expect(month.rows().map(rowDisabled)).toEqual([true, true, false]);

      yield* work(() =>
        month
          .rows()
          .slice(2)
          .forEach((row) => month.editing().saveRow(row, "90"))
      );

      expect(server.writes.map(({ request }) => request)).toEqual([`PUT /budgets/${uuid(211)}`]);
    })
  ));

it.each<[string, Plan]>([
  ["deleted", inherited.slice(1)],
  ["moved to another Budget Group", inherited.map((row) => ({ ...row, groupName: "Salidas" }))],
])("sets an amount apart when its Budget was %s, until the User discards it", (_case, plan) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("lost");
      const month = yield* openMonth(server);
      const navigate = vi.fn();
      yield* month.type("125.000");
      yield* month.move(navigate);
      yield* month.reaches((editing) => expect(editing.saveState).toBe("uncertain"));
      server.plan = plan;
      yield* month.refresh;
      yield* month.reaches((editing) =>
        expect(
          Option.map(editing.inlineRecovery, ({ amount, currency, target }) => [
            target.category.label,
            currency,
            amount,
          ])
        ).toEqual(Option.some(["Restaurantes", "COP", "125.000"]))
      );
      expect(month.editing().saveState).toBe("idle");
      expect(month.editing().rowDisabled(month.row("Mercado"))).toBe(true);
      yield* month.move(navigate);
      expect(navigate).not.toHaveBeenCalled();

      yield* work(() => month.editing().discardInline());
      expect(month.editing().inlineRecovery).toEqual(Option.none());
      expect(month.editing().saveState).toBe("idle");
      expect(month.editing().rowDisabled(month.row("Mercado"))).toBe(false);
      yield* month.move(navigate);
      expect(navigate).toHaveBeenCalledOnce();
      expect(server.writes).toHaveLength(1);
    })
  )
);

const named = <Tag extends "button" | "input">(
  tag: Tag,
  name: string
): HTMLElementTagNameMap[Tag] => {
  const found = Array.from(document.querySelectorAll(tag)).find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === name
  );

  if (found === undefined) throw new Error(`Missing ${name}`);

  return found;
};

const press = (name: string): Settled =>
  work(() => {
    named("button", name).focus();
    named("button", name).click();
  });

const cap = (label: string): HTMLInputElement => named("input", `Presupuesto de ${label} (COP)`);

const fill = (field: HTMLInputElement, value: string): void => {
  field.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

const enter = (amount: string): Settled => work(() => fill(cap("Restaurantes"), amount));

const reads = (text: string): Settled =>
  Effect.asVoid(reactRendered(() => expect(document.body.textContent).toContain(text)));

const showsMonth = (label: string): Settled =>
  Effect.asVoid(
    reactRendered(() => {
      expect(named("button", `Elegir mes, ${label}`).textContent).toBe(label);
      expect(cap("Restaurantes").disabled).toBe(false);
    })
  );

const choose = (from: string, to: string): Settled =>
  press(`Elegir mes, ${from}`).pipe(
    Effect.andThen(reactRendered(() => named("button", to))),
    Effect.andThen(press(to))
  );

const openPage = (server: Server): Effect.Effect<() => string, Cause.UnknownError> =>
  Effect.gen(function* () {
    const parent = createRootRoute({
      component: () => createElement(BudgetScreen, null, null),
    });

    const router = createRouter({
      routeTree: parent.addChildren([
        createRoute({ getParentRoute: () => parent, path: "/app/budgets" }),
      ]),
      context: { apiClient: server.client },
      history: createMemoryHistory({ initialEntries: ["/app/budgets?month=2026-11"] }),
    });

    yield* Effect.tryPromise(() => router.load());
    yield* mount(createElement(RouterProvider, { router }));
    yield* showsMonth("Noviembre de 2026");

    return () => router.latestLocation.href;
  });

it("keeps a refused amount in its field, then saves the next one on leaving it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("saved");
      const location = yield* openPage(server);
      expect(named("button", "Asignar presupuesto a Salud").textContent).toBe(
        "Asignar presupuesto"
      );

      yield* enter("0");
      yield* press("Hoy");
      yield* reads("No se pudo guardar. Tu importe se conserva.");
      expect(cap("Restaurantes").getAttribute("aria-invalid")).toBe("true");
      expect(cap("Restaurantes").value).toBe("0");
      expect(cap("Mercado").disabled).toBe(true);
      expect(location()).toBe("/app/budgets?month=2026-11");

      yield* enter("90.000");
      expect(server.writes).toEqual([]);
      yield* work(() => cap("Restaurantes").blur());
      yield* reads("Presupuesto guardado");
      yield* reactRendered(() => expect(cap("Mercado").disabled).toBe(false));
      expect(cap("Restaurantes").getAttribute("aria-invalid")).toBeNull();
      expect(server.writes).toEqual([written("90000")]);
      expect(location()).toBe("/app/budgets?month=2026-11");
    })
  ));

it("opens a chosen month once the pending save ends, and today from there", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("saved");
      const location = yield* openPage(server);
      server.held = Option.some(Deferred.makeUnsafe<void>());
      yield* enter("80.000");
      yield* choose("Noviembre de 2026", "Octubre de 2026");
      expect(location()).toBe("/app/budgets?month=2026-11");
      yield* release(server);
      yield* showsMonth("Octubre de 2026");
      expect(server.writes).toEqual([written("80000")]);

      yield* press("Hoy");
      yield* showsMonth("Diciembre de 2026");
      expect(location()).toBe("/app/budgets?month=2026-12");
    })
  ));

const nameGroup = (name: string): Settled =>
  work(() =>
    document
      .querySelectorAll<HTMLInputElement>("#budget-group")
      .forEach((field) => fill(field, name))
  );

it.each([
  { currency: "COP", message: "Ya tienes un grupo Hogar." },
  { currency: "USD", message: "Ya tienes un grupo Hogar en USD." },
])("does not rename a Budget Group to one in $currency that exists", ({ currency, message }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("saved");

      server.plan = [
        ...inherited,
        { id: 203, category: 2, amount: "80", currency, groupName: "Hogar" },
      ];
      yield* openPage(server);
      yield* press("Configurar grupo Alimentación");
      yield* reads("Configurar grupo");

      expect(document.body.textContent).not.toContain("Elegir un grupo existente");
      yield* nameGroup("Hogar");
      yield* press("Guardar presupuesto");
      yield* reads(message);
      expect(server.writes).toEqual([]);

      yield* nameGroup("Comida");
      expect(document.body.textContent).not.toContain("Ya tienes un grupo");
      yield* press("Guardar presupuesto");
      yield* reactRendered(() =>
        expect(server.writes.map(({ body }) => body)).toEqual([
          { month: "2026-11", group: { from: "Alimentación", name: "Comida" } },
        ])
      );
    })
  )
);

it("takes the Currency of a Budget Group from the month shown, not from a later Budget", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer();

      server.later = [
        { id: 205, category: 0, amount: "80", currency: "AUD", groupName: "Alimentación" },
        { id: 206, category: 0, amount: "80", currency: "USD", groupName: "Viaje" },
      ];
      yield* openPage(server);
      yield* press("Asignar presupuesto a Salud");
      yield* nameGroup("Alimentación");
      yield* reads("Moneda del grupo: COP");
      yield* press("Cerrar");

      yield* press("Configurar grupo Alimentación");
      yield* nameGroup("Viaje");
      yield* press("Guardar presupuesto");
      yield* reads("Ya tienes un grupo Viaje en USD.");
      expect(server.writes).toEqual([]);
    })
  ));

it("explains a lost answer and keeps the typed amount until the User discards it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const server = makeServer("lost");
      const location = yield* openPage(server);
      yield* enter("125.000");
      yield* press("Hoy");
      yield* reads("No pudimos confirmar el guardado. Tu importe se conserva.");
      expect(cap("Restaurantes").value).toBe("125.000");
      expect(cap("Restaurantes").disabled).toBe(true);
      expect(location()).toBe("/app/budgets?month=2026-11");

      server.plan = inherited.slice(1);
      yield* press("Actualizar");
      yield* reactRendered(() =>
        expect(named("input", "Edición pendiente de Restaurantes (COP)").value).toBe("125.000")
      );
      expect(cap("Mercado").disabled).toBe(true);
      expect(document.body.textContent).not.toContain("Presupuesto guardado");
      yield* press("Descartar edición");
      expect(document.body.textContent).not.toContain("Edición pendiente");
      expect(cap("Mercado").disabled).toBe(false);
      expect(server.writes).toHaveLength(1);
    })
  ));
