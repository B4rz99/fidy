import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouterState,
} from "@tanstack/react-router";
import { BigDecimal, Effect, Option, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { type ReactNode, type RefCallback, createElement } from "react";
import { it } from "@effect/vitest";
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { recurringWorkspaceQuery, useRecurringPlanning } from "@/features/recurring/controller";
import { type Edit, type PlanInput, planStatus } from "@/features/recurring/model";
import { type RecurringNavigation, useRecurringNavigation } from "@/features/recurring/navigation";
import { emptyTransactionFilters } from "@/features/recurring/transaction-filters";
import { useRecurringWorkspaceView } from "@/features/recurring/workspace-view";
import { RecurringPlanId, RecurringPlanInput, TransactionId } from "@/transport/client";
import { RecurringFeature } from "@/features/recurring/feature";
import { PlanLifecycle } from "@/features/recurring/lifecycle";
import { PlanForm } from "@/features/recurring/plan-form";
import { PlanningMonthContext } from "@/features/recurring/planning-month";
import { RecurringWorkspace } from "@/features/recurring/workspace";
import {
  type Wire,
  decodePlan,
  decodeSettings,
  gymId,
  internetId,
  occurrence,
  pesos,
  recurringDocument,
  settings,
  wirePlan,
  wireTransaction,
  workspace,
} from "./fixtures";
import {
  type Page,
  type Seen,
  type Server,
  type Work,
  answer,
  makeServer,
  mount,
  onCleanup,
  refused,
  settle,
  startBrowser,
  stopBrowser,
  unavailable,
  unreadable,
  within,
} from "./harness";

beforeAll(() =>
  Promise.all([
    import("@/features/recurring/dev-preview"),
    RecurringWorkspace.preloadInteractions(),
  ])
);

beforeEach(() => startBrowser("2026-10-15T15:00:00Z"));

afterEach(stopBrowser);

const reads = "GET /recurring-plans";

type Lifecycle = Readonly<{ container: HTMLElement; save: ReturnType<typeof vi.fn> }>;

const openLifecycle = (wire: Wire): Work<Lifecycle> =>
  Effect.gen(function* () {
    const plan = decodePlan(wirePlan(wire));
    const save = vi.fn();
    const { container, render } = mount();
    yield* render(
      createElement(PlanLifecycle, { plan, status: planStatus(plan), save, disabled: false })
    );

    return { container, save };
  });

const resumeToday = { kind: "lifecycle", planId: internetId, date: "2026-10-15", action: "resume" };

it.live.each<Readonly<{ title: string; plan: Wire; explanation: string; action: string }>>([
  {
    title: "resuming a stopped plan, untracked since the stop",
    plan: { stoppedOn: "2026-01-12" },
    explanation: "No generó fechas desde el 12 de enero de 2026.",
    action: "Reanudar seguimiento",
  },
  {
    title: "resuming a plan paused before it stopped, untracked since the pause",
    plan: { pauses: [{ from: "2026-01-05" }], stoppedOn: "2026-01-12" },
    explanation: "No generó fechas desde el 5 de enero de 2026.",
    action: "Reanudar seguimiento",
  },
  {
    title: "cancelling a stop that has not taken effect",
    plan: { stoppedOn: "2099-01-01" },
    explanation: "Detiene las fechas a partir del 1 de enero de 2099.",
    action: "Cancelar detención",
  },
])("offers $title", ({ plan, explanation, action }) =>
  Effect.gen(function* () {
    const { container, save } = yield* openLifecycle(plan);
    expect(container.textContent).toContain(explanation);
    expect(within(container).buttonNames()).toEqual([action]);
    yield* settle(() => within(container).button(action).click());
    expect(save.mock.calls).toEqual([[resumeToday]]);
  })
);

it.live("offers only to pause an active plan", () =>
  Effect.gen(function* () {
    const { container } = yield* openLifecycle({});
    expect(within(container).buttonNames()).toEqual(["Pausar plan"]);
  })
);

type Form = Readonly<{
  container: HTMLElement;
  submitted: ReadonlyArray<Schema.Json>;
  submit: () => Work<void>;
}>;

const encodeSettings = Schema.encodeSync(Schema.toCodecJson(RecurringPlanInput));

const twiceMonthly = decodeSettings(
  settings({ frequency: "twice-monthly", monthDays: [15, "last"] })
);

const openForm = (initial: Partial<PlanInput>, month = "2026-10"): Work<Form> =>
  Effect.gen(function* () {
    const submitted: Array<Schema.Json> = [];
    const { container, render } = mount();
    yield* render(
      createElement(
        PlanningMonthContext,
        { value: Option.some(month) },
        createElement(PlanForm, {
          initial: { ...twiceMonthly, ...initial },
          categories: [],
          disabled: false,
          onSubmit: (plan) => submitted.push(encodeSettings(plan)),
        })
      )
    );

    return {
      container,
      submitted,
      submit: () => settle(() => within(container).button("Guardar").click()),
    };
  });

const problems = (container: HTMLElement): ReadonlyArray<string> =>
  Array.from(container.querySelectorAll('[id$="-error"]'), (element) => element.textContent);

it.live("submits a grouped amount as whole pesos and the last day of the month", () =>
  Effect.gen(function* () {
    const { container, submitted, submit } = yield* openForm({});
    yield* settle(() => within(container).type("Importe", "1.000"));
    yield* submit();
    expect(submitted).toEqual([
      settings({
        frequency: "twice-monthly",
        monthDays: [15, "last"],
        cardPayment: false,
        money: { amount: "1000", currency: "COP" },
      }),
    ]);
  })
);

it.live.each([
  {
    label: "Importe",
    typed: "12.50",
    message: "Usa punto para miles y coma para decimales. Por ejemplo: 12.500,50.",
  },
  {
    label: "Primer día del mes",
    typed: "32",
    message: "Escribe un día del 1 al 31 o «último».",
  },
  {
    label: "Segundo día (o último)",
    typed: "15",
    message: "Elige un día diferente del primero.",
  },
])("keeps $typed in $label, explains it there and clears the mark on edit", (problem) =>
  Effect.gen(function* () {
    const { container, submitted, submit } = yield* openForm({});
    const field = within(container).input(problem.label);
    yield* settle(() => within(container).type(problem.label, problem.typed));
    yield* submit();
    expect(submitted).toEqual([]);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe(problem.typed);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(problems(container)).toEqual([problem.message]);
    expect(field.getAttribute("aria-describedby")).toBe(
      container.querySelector('[id$="-error"]')?.id
    );

    yield* settle(() => within(container).type(problem.label, "20"));
    expect(field.getAttribute("aria-invalid")).not.toBe("true");
    expect(problems(container)).toEqual([]);
  })
);

it.live.each([
  {
    label: "Fecha final (opcional)",
    initial: { firstDate: "2026-10-15", endDate: "2026-10-14" },
    message: "La fecha final debe ser igual o posterior a la primera fecha.",
  },
  {
    label: "Pago de tarjeta",
    initial: { cardPayment: true },
    message: "Un pago de tarjeta debe tener el tipo Transferencia.",
  },
])("moves focus to $label and explains why it blocks the plan", (problem) =>
  Effect.gen(function* () {
    const { container, submitted, submit } = yield* openForm(problem.initial);
    yield* submit();
    const field = within(container).field(problem.label);
    expect(submitted).toEqual([]);
    expect(document.activeElement).toBe(field);
    expect(problems(container)).toEqual([problem.message]);
    expect(field.getAttribute("aria-describedby")).toBe(
      container.querySelector('[id$="-error"]')?.id
    );
  })
);

it.live("notes under the first date that it precedes the month being planned", () =>
  Effect.gen(function* () {
    const { container } = yield* openForm({ firstDate: "2026-11-15" }, "2026-12");
    const field = within(container).field("Primera fecha");
    expect(container.querySelector(`output[for="${field.id}"]`)?.textContent).toBe(
      "Empieza antes de diciembre de 2026, así que también tendrá pagos en noviembre de 2026."
    );
  })
);

type Screen = Page &
  Readonly<{
    container: HTMLElement;
    href: () => string;
    click: (name: string) => Work;
  }>;

const noCapture = (): ReactNode => null;

const Recurring = (): ReactNode => {
  const month = useRouterState({ select: ({ location }) => location.search.month });

  const props = {
    month: Option.fromUndefinedOr(month),
    captureEditor: noCapture,
    children: null,
  };

  return createElement(RecurringFeature, props);
};

const openWorkspace = (server: Server): Work<Screen> =>
  Effect.gen(function* () {
    const { container, render } = mount();
    const root = createRootRoute({ component: Recurring });
    const page = createRoute({ getParentRoute: () => root, path: "/app/recurring" });

    const router = createRouter({
      routeTree: root.addChildren([page]),
      history: createMemoryHistory({ initialEntries: ["/app/recurring"] }),
      context: { apiClient: server.client, sessionBinding: "session-a" },
    });

    yield* Effect.tryPromise(() => router.load());
    yield* render(createElement(RouterProvider, { router }));
    const screen = within(document.body);

    return {
      ...screen,
      container,
      href: () => router.latestLocation.href,
      click: (name) => settle(() => screen.button(name).click()),
    };
  });

const gym = settings({ name: "Gimnasio" });

const gymPlan = wirePlan({ id: gymId, revisions: [{ from: "2026-10-01", plan: gym }] });

const october = ({ query }: Seen): Response =>
  answer(
    workspace({
      month: query.month ?? "",
      document: recurringDocument({ plans: [wirePlan(), gymPlan] }),
      occurrences: [
        occurrence(),
        occurrence({ planId: gymId, plan: gym, date: "2026-10-22", expectedDate: "2026-10-22" }),
      ].filter(({ plan }) =>
        JSON.stringify(plan)
          .toLowerCase()
          .includes(`"name":"${(query.search ?? "").toLowerCase()}`)
      ),
    })
  );

const planNames = (screen: Screen): ReadonlyArray<string> =>
  ["Internet", "Gimnasio"].filter((name) => screen.container.textContent.includes(name));

const summary = (screen: Screen): ReadonlyArray<string> =>
  Array.from(
    screen.container.querySelectorAll('section[aria-label^="Resumen mensual"]'),
    (section) =>
      `${section.getAttribute("aria-label") ?? ""}: ${section.querySelector("section p")?.textContent ?? ""}`
  );

const search = (screen: Screen, text: string): Work =>
  settle(() => screen.type("Buscar recurrentes", text)).pipe(
    Effect.andThen(screen.click("Aplicar filtros"))
  );

const calendarDays = (screen: Screen): number =>
  screen.container.querySelectorAll('section[aria-label^="2026-10-"]').length;

const filteredSummary = "Resumen mensual filtrado: Sin recurrentes que coincidan con los filtros";

const emptySummary = "Resumen mensual: Sin recurrentes este mes";

const presentations = [
  { presentation: "Calendario", filtered: [filteredSummary], cleared: [emptySummary], days: 31 },
  { presentation: "Lista", filtered: [filteredSummary], cleared: [emptySummary], days: 0 },
  { presentation: "Todos los recurrentes", filtered: [], cleared: [], days: 0 },
];

it.live("filters every presentation without leaving it, and clears the filters again", () =>
  Effect.gen(function* () {
    const screen = yield* openWorkspace(makeServer({ [reads]: october }));
    yield* Effect.forEach(presentations, ({ presentation, filtered, cleared, days }) =>
      Effect.gen(function* () {
        yield* screen.click(presentation);
        yield* screen.click("Filtros");
        yield* search(screen, "GIM");
        expect(planNames(screen), presentation).toEqual(["Gimnasio"]);
        expect(screen.isPressed(presentation), presentation).toBe(true);
        expect(summary(screen), presentation).toEqual(filtered);
        yield* search(screen, "nada");
        expect(planNames(screen), presentation).toEqual([]);
        expect(screen.container.textContent).toContain("Sin resultados para estos filtros");
        expect(screen.isPressed(presentation), presentation).toBe(true);
        expect(calendarDays(screen), presentation).toBe(days);
        yield* screen.click("Limpiar");
        expect(planNames(screen), presentation).toEqual(["Internet", "Gimnasio"]);
        expect(screen.isPressed(presentation), presentation).toBe(true);
        expect(summary(screen), presentation).toEqual(cleared);
      })
    );
  })
);

const monthChoices = (screen: Screen): ReadonlyArray<HTMLElement> =>
  screen.buttons(/^\S+ de \d{4}$/u);

const marks = (screen: Screen): ReadonlyArray<string> =>
  monthChoices(screen).flatMap((choice) => {
    const pressed = choice.getAttribute("aria-pressed") === "true" ? " pressed" : "";
    const current = choice.getAttribute("aria-current") === "date" ? " current" : "";

    return pressed + current === "" ? [] : [`${choice.textContent}${pressed}${current}`];
  });

it.live("chooses another month from the month heading", () =>
  Effect.gen(function* () {
    const screen = yield* openWorkspace(makeServer({ [reads]: october }));
    expect(screen.button("Elegir mes, Octubre de 2026").parentElement?.tagName).toBe("H2");
    yield* screen.click("Elegir mes, Octubre de 2026");
    expect(monthChoices(screen)).toHaveLength(12);
    expect(marks(screen)).toEqual(["Oct pressed current"]);
    yield* screen.click("Año anterior");
    expect(screen.button("Octubre de 2025").textContent).toBe("Oct");
    expect(marks(screen)).toEqual([]);
    yield* screen.click("Año siguiente");
    yield* screen.click("Año siguiente");
    yield* screen.click("Marzo de 2027");
    expect(screen.href()).toBe("/app/recurring?month=2027-03");
    expect(monthChoices(screen)).toEqual([]);
  })
);

it.live.each(["GET /user", reads])("explains a failed load and a failed retry of %s", (route) =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: october });
    server.answer(route, unavailable);
    const screen = yield* openWorkspace(server);
    const alert = (): string => screen.container.querySelector('[role="alert"]')?.textContent ?? "";
    expect(alert()).toBe("No pudimos cargar tus recurrentesVuelve a intentarlo.Reintentar");
    yield* screen.click("Reintentar");
    expect(alert()).toBe("El reintento no funcionóVuelve a intentarlo en unos minutos.Reintentar");
    expect(screen.button("Reintentar").hasAttribute("disabled")).toBe(false);
  })
);

const earlierMonths = (screen: Screen): HTMLDetailsElement =>
  Option.getOrThrow(
    Option.fromUndefinedOr(
      Array.from(screen.container.querySelectorAll("details")).find(({ textContent }) =>
        textContent.startsWith("Pendientes de meses anteriores")
      )
    )
  );

it.live("keeps the section of earlier months open once more months arrive", () =>
  Effect.gen(function* () {
    const august = occurrence({
      date: "2026-08-31",
      expectedDate: "2026-08-31",
      status: "unconfirmed",
    });

    const server = makeServer({
      [reads]: ({ query }) =>
        answer(
          workspace(
            query.previousMonth === "2026-08"
              ? { previous: [august], previousMonth: "2026-07" }
              : { previousMonth: "2026-08" }
          )
        ),
    });

    const screen = yield* openWorkspace(server);
    expect(earlierMonths(screen).open).toBe(false);
    yield* screen.click("Consultar meses anteriores");
    expect(earlierMonths(screen).open).toBe(true);
    expect(earlierMonths(screen).querySelector("tbody tr")?.getAttribute("aria-label")).toContain(
      "2026-08-31"
    );

    yield* settle(() => earlierMonths(screen).querySelector("summary")?.click());
    expect(earlierMonths(screen).open).toBe(false);
  })
);

const openGym = (screen: Screen): Work => settle(() => screen.buttons(/^Gimnasio/u)[0]?.click());

const panelTitle = (): string => document.querySelector('[role="dialog"] h2')?.textContent ?? "";

const creation = (screen: Screen): ReadonlyArray<string | boolean> => [
  screen.input("Nombre").value,
  screen.input("Contraparte (opcional)").value,
  document.body.textContent.includes("Borrador sin guardar"),
];

it.live("keeps a creation draft only when it was changed and neither discarded nor cancelled", () =>
  Effect.gen(function* () {
    const screen = yield* openWorkspace(makeServer({ [reads]: october }));
    yield* screen.click("Nuevo recurrente");
    yield* openGym(screen);
    expect(panelTitle()).toBe("Gimnasio");
    yield* screen.click("Nuevo recurrente");
    expect(creation(screen)).toEqual(["", "", false]);
    yield* settle(() => screen.type("Nombre", "Arriendo"));
    yield* settle(() => screen.type("Contraparte (opcional)", "Inmobiliaria"));
    yield* openGym(screen);
    expect(panelTitle()).toBe("Gimnasio");
    yield* screen.click("Nuevo recurrente");
    expect(creation(screen)).toEqual(["Arriendo", "Inmobiliaria", true]);
    yield* screen.click("Descartar borrador");
    expect(creation(screen)).toEqual(["", "", false]);
    yield* settle(() => screen.type("Nombre", "Arriendo"));
    yield* screen.click("Cancelar");
    yield* screen.click("Nuevo recurrente");
    expect(creation(screen)).toEqual(["", "", false]);
  })
);

it.live("names plans that share a name by amount, estimate and frequency", () =>
  Effect.gen(function* () {
    const named = { name: "Internet QA", firstDate: "2026-11-05" };

    const plans = [
      wirePlan({ revisions: [{ from: "2026-11-05", plan: settings(named) }] }),
      wirePlan({
        id: gymId,
        revisions: [
          {
            from: "2026-11-05",
            plan: settings({ ...named, amountMode: "estimated", money: pesos("90000") }),
          },
        ],
      }),
    ];

    const screen = yield* openWorkspace(
      makeServer({ [reads]: () => answer(workspace({ document: recurringDocument({ plans }) })) })
    );

    yield* screen.click("Todos los recurrentes");
    const rows = screen.buttons(/^Editar /u);
    expect(rows.map((row) => row.getAttribute("aria-label")?.replaceAll(/\s/gu, " "))).toEqual([
      "Editar Internet QA, COP 100.000,00, cada mes",
      "Editar Internet QA, COP 90.000,00 · Estimado, cada mes",
    ]);
    expect(rows[0]?.textContent).toContain("desde el 5 nov 2026");
  })
);

it.live("clears the reviewed Transaction when the User applies another search", () =>
  Effect.gen(function* () {
    const server = makeServer({
      [reads]: october,
      "GET /transactions": () => answer([wireTransaction()]),
      "GET /transactions/search": () => answer([wireTransaction()]),
    });

    const screen = yield* openWorkspace(server);
    yield* openGym(screen);
    yield* screen.click("Vincular transacción existente");
    yield* settle(() => screen.buttons(/^Revisar Claro/u)[0]?.click());
    expect(screen.buttons(/^Cerrar revisión$/u)).toHaveLength(1);
    yield* settle(() => screen.type("Buscar transacción", "fibra"));
    yield* screen.click("Buscar");
    expect(screen.buttons(/^Revisar Claro/u)[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(screen.buttons(/^Cerrar revisión$/u)).toEqual([]);
    yield* screen.click("Volver a la ocurrencia");
    expect(panelTitle()).toBe("Gimnasio");
  })
);

const planId = RecurringPlanId.make(internetId);

type Planning = ReturnType<typeof useRecurringPlanning>;

type PlanningView = Readonly<{ month: string; profileStale: boolean }>;

type PlanningProbe = Readonly<{
  now: () => Planning;
  show: (view?: Partial<PlanningView>) => Work<void>;
  unmount: () => void;
}>;

const edits = "POST /recurring-plans/edits";

const monthAt =
  (revision: number, overrides: Wire = {}) =>
  ({ query }: Seen): Response =>
    answer(
      workspace({
        month: query.month ?? "",
        document: recurringDocument({ revision, ...overrides }),
      })
    );

const acknowledged = (overrides: Wire = {}): Response =>
  answer(recurringDocument({ revision: 2, ...overrides }));

const written = (server: Server): ReadonlyArray<Schema.Json> =>
  server.requests(edits).map(({ body }) => body);

const PlanningView = ({
  server,
  view,
  capture,
}: Readonly<{
  server: Server;
  view: PlanningView;
  capture: (planning: Planning) => void;
}>): ReactNode => {
  const planning = useRecurringPlanning({
    apiClient: server.client,
    query: { month: view.month, view: "compact" },
    profileStale: view.profileStale,
    profileWaiting: false,
    refreshProfile: () => undefined,
  });

  capture(planning);
  const admit: RefCallback<HTMLElement> = (node) => planning.admit(node);

  return createElement("div", { ref: planning.mounted }, createElement("div", { ref: admit }));
};

const openPlanning = (server: Server): Work<PlanningProbe> =>
  Effect.gen(function* () {
    const { render, unmount } = mount();
    let latest = Option.none<Planning>();

    const show = (view: Partial<PlanningView> = {}): Work<void> =>
      render(
        createElement(PlanningView, {
          server,
          view: { month: "2026-10", profileStale: false, ...view },
          capture: (planning) => {
            latest = Option.some(planning);
          },
        })
      );

    yield* show();

    return { now: () => Option.getOrThrow(latest), show, unmount };
  });

const pause: Edit = { kind: "lifecycle", planId, date: "2026-10-15", action: "pause" };

const receipt = (planning: PlanningProbe): Option.Option<string> =>
  Option.map(planning.now().confirmation, ({ name, action }) => `${name}: ${action}`);

it.live("confirms a save at once and completes it when its month reaches the saved revision", () =>
  Effect.gen(function* () {
    const reply = Promise.withResolvers<Response>();
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => reply.promise });
    const planning = yield* openPlanning(server);
    const completed = vi.fn();
    yield* settle(() => planning.now().save(pause, completed));
    expect(planning.now().saveState).toBe("saving");
    expect(receipt(planning)).toStrictEqual(Option.none());
    yield* settle(() => reply.resolve(acknowledged()));
    expect(planning.now().saveState).toBe("idle");
    expect(receipt(planning)).toStrictEqual(Option.some("Internet: pause"));
    expect(completed).toHaveBeenCalledTimes(0);
    server.answer(reads, monthAt(2));
    yield* settle(() => planning.now().retry());
    expect(completed).toHaveBeenCalledTimes(1);
  })
);

it.live("holds completion and writes after a failed reread until a refresh succeeds", () =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => acknowledged() });
    const planning = yield* openPlanning(server);
    const completed = vi.fn();
    server.answer(reads, unavailable);
    yield* settle(() => planning.now().save(pause, completed));
    expect(completed).toHaveBeenCalledTimes(0);
    expect(planning.now().disabled).toBe(true);
    server.answer(reads, monthAt(2));
    yield* settle(() => planning.now().retry());
    yield* settle(() => planning.now().retry());
    expect(completed).toHaveBeenCalledTimes(1);
    expect(planning.now().disabled).toBe(false);
  })
);

it.live.each([
  { state: "rejected", reply: refused },
  { state: "uncertain", reply: unreadable },
])("ends a save as $state without a receipt or completion", ({ state, reply }) =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1), [edits]: reply });
    const planning = yield* openPlanning(server);
    const completed = vi.fn();
    yield* settle(() => planning.now().save(pause, completed));
    expect(planning.now().saveState).toBe(state);
    expect(receipt(planning)).toStrictEqual(Option.none());
    server.answer(reads, monthAt(2));
    yield* settle(() => planning.now().retry());
    expect(completed).toHaveBeenCalledTimes(0);
  })
);

it.live("sends the edit as it was when saved, with its exact Money and expected revision", () =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(7), [edits]: () => acknowledged() });
    const planning = yield* openPlanning(server);
    const lifecycle = { ...pause };
    yield* settle(() => {
      planning.now().save(lifecycle);
      Object.assign(lifecycle, { action: "stop" });
    });
    expect(receipt(planning)).toStrictEqual(Option.some("Internet: pause"));

    const plan = decodeSettings(settings({ money: { amount: "12345.67", currency: "COP" } }));
    const edit: Edit = { kind: "edit", planId, date: "2026-10-15", scope: "forward", plan };
    yield* settle(() => {
      planning.now().save(edit);
      Object.assign(plan, { name: "Otro" });
      Object.assign(plan.money ?? {}, { amount: BigDecimal.fromStringUnsafe("1") });
    });
    expect(written(server)).toEqual([
      {
        expectedRevision: 7,
        view: "compact",
        edit: { kind: "lifecycle", planId, date: "2026-10-15", action: "pause" },
      },
      {
        expectedRevision: 7,
        view: "compact",
        edit: {
          kind: "edit",
          planId,
          date: "2026-10-15",
          scope: "forward",
          plan: settings({ money: { amount: "12345.67", currency: "COP" } }),
        },
      },
    ]);
  })
);

it.live("sends one write for two saves in the same moment", () =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => acknowledged() });
    const planning = yield* openPlanning(server);
    yield* settle(() => {
      planning.now().save(pause);
      planning.now().save(pause);
    });
    expect(written(server)).toHaveLength(1);
  })
);

it.live("keeps the receipt when the completion callback throws, and calls it once", () =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => acknowledged() });
    const planning = yield* openPlanning(server);
    server.answer(reads, monthAt(2));

    const completed = vi.fn(() => {
      throw new Error("completion failed");
    });

    yield* settle(() => planning.now().save(pause, completed));
    yield* settle(() => planning.now().retry());
    expect(completed).toHaveBeenCalledTimes(1);
    expect(planning.now().saveState).toBe("idle");
    expect(receipt(planning)).toStrictEqual(Option.some("Internet: pause"));
  })
);

it.live("completes an October save from October's reread after the User moved to November", () =>
  Effect.gen(function* () {
    const reply = Promise.withResolvers<Response>();
    const october = Promise.withResolvers<Response>();
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => reply.promise });
    const planning = yield* openPlanning(server);
    const completed = vi.fn();
    yield* settle(() => planning.now().save(pause, completed));
    yield* planning.show({ month: "2026-11" });

    server.answer(reads, (seen): Response | Promise<Response> =>
      seen.query.month === "2026-10" ? october.promise : monthAt(2)(seen)
    );
    yield* settle(() => reply.resolve(acknowledged()));
    expect(receipt(planning)).toStrictEqual(Option.some("Internet: pause"));
    yield* settle(() => planning.now().retry());
    expect(completed).toHaveBeenCalledTimes(0);
    yield* settle(() =>
      october.resolve(answer(workspace({ document: recurringDocument({ revision: 2 }) })))
    );
    expect(completed).toHaveBeenCalledTimes(1);
    expect(written(server)).toHaveLength(1);
  })
);

it.live("releases an uncertain save only after every read is fresh", () =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1), [edits]: unreadable });
    const planning = yield* openPlanning(server);
    yield* settle(() => planning.now().save(pause));
    expect(planning.now().disabled).toBe(true);
    server.answer("GET /categories", unavailable);
    yield* settle(() => planning.now().retry());
    expect(planning.now().saveState).toBe("uncertain");
    server.answer("GET /categories", () => answer([]));
    server.answer(reads, unavailable);
    yield* settle(() => planning.now().retry());
    expect(planning.now().saveState).toBe("uncertain");
    server.answer(reads, monthAt(2));
    yield* planning.show({ profileStale: true });
    yield* settle(() => planning.now().retry());
    expect(planning.now().saveState).toBe("idle");
    expect(planning.now().disabled).toBe(true);
    yield* planning.show();
    expect(planning.now().disabled).toBe(false);
    expect(receipt(planning)).toStrictEqual(Option.none());
    expect(written(server)).toHaveLength(1);
  })
);

it.live.each<Readonly<{ origin: string; next: Partial<PlanningView> }>>([
  { origin: "an earlier month", next: { month: "2026-11" } },
  { origin: "before the profile became stale", next: { profileStale: true } },
])("sends nothing from a save action retained from $origin", ({ next }) =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => acknowledged() });
    const planning = yield* openPlanning(server);
    const retained = planning.now().save;
    expect(planning.now().disabled).toBe(false);
    yield* planning.show(next);
    yield* settle(() => retained(pause));
    expect(written(server)).toEqual([]);
  })
);

it.live("ignores a late confirmation and a retained save action after unmounting", () =>
  Effect.gen(function* () {
    const reply = Promise.withResolvers<Response>();
    const server = makeServer({ [reads]: monthAt(1), [edits]: () => reply.promise });
    const planning = yield* openPlanning(server);
    const completed = vi.fn();
    yield* settle(() => planning.now().save(pause, completed));
    const retained = planning.now().save;
    planning.unmount();
    server.answer(reads, monthAt(2));
    yield* settle(() => reply.resolve(acknowledged()));
    yield* settle(() => retained(pause));
    expect(completed).toHaveBeenCalledTimes(0);
    expect(written(server)).toHaveLength(1);
  })
);

it.live.each([
  { status: "scheduled", firstDate: "2026-11-10", pauses: [] },
  {
    status: "paused",
    firstDate: "2026-10-01",
    pauses: [{ from: "2026-10-10", through: "2026-10-20" }],
  },
])("shows an acknowledged resume as $status when the reread fails", (scenario) =>
  Effect.gen(function* () {
    const stopped = { ...wirePlan(), stoppedOn: "2026-10-12" };

    const resumed = wirePlan({
      pauses: scenario.pauses,
      revisions: [
        { from: "2026-10-01", plan: settings({ firstDate: scenario.firstDate }) },
        { from: "2026-12-01", plan: settings({ name: "Internet fibra" }) },
      ],
    });

    const server = makeServer({
      [reads]: monthAt(1, { plans: [stopped] }),
      [edits]: () => acknowledged({ plans: [resumed] }),
    });

    const planning = yield* openPlanning(server);
    expect(planning.now().statusFor(decodePlan(stopped))).toBe("stopped");
    server.answer(reads, unavailable);
    yield* settle(() => planning.now().save({ ...pause, action: "resume" }));
    expect(planning.now().statusFor(decodePlan(stopped))).toBe(scenario.status);
    expect(receipt(planning)).toStrictEqual(Option.some("Internet: resume"));
    expect(planning.now().disabled).toBe(true);
  })
);

it.live("reuses the query of a month without reading it again and separates other months", () =>
  Effect.gen(function* () {
    const server = makeServer({ [reads]: monthAt(1) });
    const registry = AtomRegistry.make();
    onCleanup(() => registry.dispose());

    const october = (): ReturnType<typeof recurringWorkspaceQuery>["view"] =>
      recurringWorkspaceQuery({ apiClient: server.client, query: { month: "2026-10" } }).view;

    onCleanup(registry.mount(october()));
    yield* settle();
    vi.setSystemTime("2026-10-15T15:00:06Z");
    Bun.gc(true);
    onCleanup(registry.mount(october()));
    yield* settle();
    expect(server.requests(reads)).toHaveLength(1);
    expect(october()).toBe(october());
    expect(
      recurringWorkspaceQuery({ apiClient: server.client, query: { month: "2026-11" } }).view
    ).not.toBe(october());
  })
);

type History = ReturnType<typeof createMemoryHistory>;

type WorkspaceControls = Readonly<{
  view: ReturnType<typeof useRecurringWorkspaceView>;
  navigation: RecurringNavigation;
}>;

type Navigation = Readonly<{
  history: History;
  now: () => WorkspaceControls;
  step: () => string;
  scope: () => Readonly<{ filters: Wire; previous: Option.Option<string> }>;
  visit: (href: string) => Work<void>;
  reload: (session?: string) => Work<Navigation>;
}>;

const Controls = ({
  capture,
}: Readonly<{ capture: (controls: WorkspaceControls) => void }>): ReactNode => {
  const month = useRouterState({ select: ({ location }) => location.search.month ?? "2026-10" });
  const view = useRecurringWorkspaceView();
  const { filters, previous } = view;
  capture({ view, navigation: useRecurringNavigation({ month, filters, previous }) });

  return null;
};

const describeStep = ({ navigation }: WorkspaceControls): string =>
  Option.match(navigation.selection, {
    onNone: () => "workspace",
    onSome: (selection) =>
      selection.kind === "occurrence"
        ? `occurrence ${selection.date}`
        : `picker "${selection.browser.applied.text}" ${selection.browser.selectedId ?? "nothing"}`,
  });

const openNavigation = (
  history: History = createMemoryHistory({ initialEntries: ["/app/recurring"] }),
  sessionBinding = "session-a"
): Work<Navigation> =>
  Effect.gen(function* () {
    const { render, unmount } = mount();
    let latest = Option.none<WorkspaceControls>();
    const now = (): WorkspaceControls => Option.getOrThrow(latest);

    const root = createRootRoute({
      component: () =>
        createElement(Controls, {
          capture: (controls) => {
            latest = Option.some(controls);
          },
        }),
    });

    const pages = ["/app/recurring", "/app/budgets"].map((path) =>
      createRoute({ getParentRoute: () => root, path })
    );

    const router = createRouter({
      routeTree: root.addChildren(pages),
      history,
      context: { sessionBinding },
    });

    yield* Effect.tryPromise(() => router.load());
    yield* render(createElement(RouterProvider, { router }));

    return {
      history,
      now,
      step: () => describeStep(now()),
      scope: () => ({ filters: now().view.filters, previous: now().view.previous }),
      visit: (href) => settle(() => history.push(href)),
      reload: (session = sessionBinding): Work<Navigation> => {
        unmount();

        return openNavigation(history, session);
      },
    };
  });

const linkedItem = { planId, date: "2026-10-20" };

const claro = TransactionId.make("25000000-0000-4000-8000-000000000001");

const applySearch = (navigation: Navigation, text: string): Work<void> =>
  Effect.gen(function* () {
    const { state, change } = Option.getOrThrow(navigation.now().navigation.browser);
    const applied = { ...state.applied, text };
    yield* settle(() => change({ draft: applied, applied, cursors: [], selectedId: undefined }));
  });

const review = (navigation: Navigation): Work<void> =>
  settle(() => Option.getOrThrow(navigation.now().navigation.browser).select(claro));

const closeReview = (navigation: Navigation): Work<void> =>
  settle(() => Option.getOrThrow(navigation.now().navigation.browser).clear());

const back = (navigation: Navigation): Work<void> => settle(() => navigation.history.back());

const forward = (navigation: Navigation): Work<void> => settle(() => navigation.history.forward());

const openPicker = (navigation: Navigation, item = linkedItem): Work<void> =>
  Effect.gen(function* () {
    yield* settle(() => navigation.now().navigation.open(item));
    yield* settle(() => navigation.now().navigation.link(item, emptyTransactionFilters));
  });

it.live("returns from the picker to its occurrence and forward to the picker", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* openPicker(navigation);
    expect(navigation.step()).toBe('picker "" nothing');
    yield* back(navigation);
    expect(navigation.step()).toBe("occurrence 2026-10-20");
    expect(navigation.history.location.pathname).toBe("/app/recurring");
    yield* forward(navigation);
    expect(navigation.step()).toBe('picker "" nothing');
    yield* settle(() => navigation.now().navigation.returnToOccurrence());
    expect(navigation.step()).toBe("occurrence 2026-10-20");
    yield* forward(navigation);
    expect(navigation.step()).toBe('picker "" nothing');
  })
);

it.live("keeps the search with nothing selected after leaving a review", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* openPicker(navigation);
    yield* applySearch(navigation, "claro");
    yield* review(navigation);
    expect(navigation.step()).toBe(`picker "claro" ${claro}`);
    yield* back(navigation);
    expect(navigation.step()).toBe('picker "claro" nothing');
    yield* forward(navigation);
    expect(navigation.step()).toBe(`picker "claro" ${claro}`);
    yield* closeReview(navigation);
    expect(navigation.step()).toBe('picker "claro" nothing');
    yield* forward(navigation);
    expect(navigation.step()).toBe(`picker "claro" ${claro}`);
    yield* settle(() => navigation.now().navigation.returnToOccurrence());
    yield* openPicker(navigation);
    expect(navigation.step()).toBe('picker "claro" nothing');
    yield* openPicker(navigation, { ...linkedItem, date: "2026-10-27" });
    expect(navigation.step()).toBe('picker "" nothing');
  })
);

it.live("stays on a search applied during a review until the occurrence is reached", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* openPicker(navigation);
    yield* applySearch(navigation, "claro");
    yield* review(navigation);
    yield* applySearch(navigation, "fibra");
    expect(navigation.step()).toBe('picker "fibra" nothing');
    yield* review(navigation);
    yield* closeReview(navigation);
    expect(navigation.step()).toBe('picker "fibra" nothing');
    yield* back(navigation);
    expect(navigation.step()).toBe("occurrence 2026-10-20");
  })
);

const narrow = (navigation: Navigation): Work<void> =>
  Effect.gen(function* () {
    yield* settle(() => navigation.now().view.applyFilters({ kind: "expense" }));
    yield* settle(() => navigation.now().view.earlier("2026-08"));
  });

const narrowed = { filters: { kind: "expense" }, previous: Option.some("2026-08") };

it.live("restores the scope and the review on reload, but not in another session", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* narrow(navigation);
    yield* openPicker(navigation);
    yield* applySearch(navigation, "claro");
    yield* review(navigation);
    const reloaded = yield* navigation.reload();
    expect(reloaded.scope()).toStrictEqual(narrowed);
    expect(reloaded.step()).toBe(`picker "claro" ${claro}`);
    const other = yield* reloaded.reload("session-b");
    expect(other.scope()).toStrictEqual({ filters: {}, previous: Option.none() });
  })
);

it.live("discards the occurrence and its search in another session", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* openPicker(navigation);
    yield* applySearch(navigation, "claro");
    const other = yield* navigation.reload("session-b");
    expect(other.step()).toBe("workspace");
    yield* back(other);
    expect(other.step()).toBe("workspace");
  })
);

it.live("moves to another month with the same scope and without the picker", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* narrow(navigation);
    yield* openPicker(navigation);
    yield* settle(() => navigation.now().view.selectMonth("2026-12"));
    expect(navigation.history.location.href).toBe("/app/recurring?month=2026-12");
    expect(navigation.scope()).toStrictEqual(narrowed);
    expect(navigation.step()).toBe("workspace");
    yield* settle(() => navigation.now().view.selectMonth("2026-10"));
    expect(navigation.step()).toBe("workspace");
  })
);

it.live("keeps the scope across another page, and cleared filters stay cleared", () =>
  Effect.gen(function* () {
    const navigation = yield* openNavigation();
    yield* narrow(navigation);
    yield* navigation.visit("/app/budgets");
    yield* navigation.visit("/app/recurring");
    expect(navigation.scope()).toStrictEqual(narrowed);
    yield* settle(() => navigation.now().view.applyFilters({}));
    yield* navigation.visit("/app/budgets");
    yield* navigation.visit("/app/recurring");
    expect(navigation.scope()).toStrictEqual({ filters: {}, previous: Option.some("2026-08") });
  })
);
