import { it } from "@effect/vitest";
import { createMemoryHistory } from "@tanstack/react-router";
import { type Cause, Effect, Option, Schema, type Scope } from "effect";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { createElement } from "react";
import { beforeAll, expect, vi } from "vitest";
import { preloadWebRouteCode } from "@/app/entry-code";
import { initialApplicationValues } from "@/app/initial-values";
import { createWebRouter } from "@/app/routes";
import { TransactionsPage } from "@/app/transactions-page";
import { type BrowserAuthentication, SessionContext } from "@/session/session-context";
import {
  consumeInitialTransactionConsent,
  transactionEntryConsent,
} from "@/session/transaction-entry";
import {
  BrowserSessionBindingSchema,
  type WebAuthClient,
  makeWebAuthClient,
} from "@/transport/client";
import { makeHostedTurnClient } from "@/transport/hosted-turn-client";
import { prepareQuery } from "@/transport/query-preparation";
import { workspaceProfileQuery } from "@/transport/workspace-query";
import { reactRendered, rendered } from "../support/transitions";
import {
  type Backend,
  type Reply,
  answer,
  clientOptions,
  freezeTime,
  holdReply,
  linksIn,
  makeBackend,
  market,
  nameOf,
  now,
  page,
  profile,
  renderRouter,
  uid,
  unavailable,
  work,
} from "./application.test-fixture";

const { control, controls, expectText, press, type } = page;

const consentRoute = "GET /web/consent";

const transactionsRoute = "GET /transactions";

const granted = { status: "Granted", decisionReference: "decision-1", withdrawal: null };

const missing = { status: "Missing", withdrawal: null };

const revoked = {
  status: "Revoked",
  withdrawal: {
    reference: uid(90),
    occurredAtMs: now - 86_400_000,
    erasesAtMs: now + 2_505_600_000,
  },
};

const consent =
  (status: typeof granted | typeof missing | typeof revoked): Reply =>
  () =>
    Response.json(status);

const profileReply =
  (timeZone: string): Reply =>
  () =>
    Response.json({ data: { ...profile, timeZone }, categories: [market], next: [] });

const bootstrap = Schema.decodeUnknownSync(BrowserSessionBindingSchema)({
  binding: uid(80),
  initial: {
    ...granted,
    profile: { data: profile, categories: [market], next: [] },
    providerCredential: "established",
    whatsapp: { status: "connected" },
  },
});

type Entry = Readonly<{
  backend: Backend;
  registry: AtomRegistry.AtomRegistry;
  router: ReturnType<typeof createWebRouter>;
  webAuthClient: WebAuthClient;
  consentStatus: () => ReturnType<ReturnType<typeof transactionEntryConsent>["read"]>;
}>;

type EntryOptions = Readonly<{
  path: string;
  binding: string;
  bootstrapAge: Option.Option<number>;
  replies: Readonly<Record<string, Reply>>;
}>;

const mounted = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>
): Effect.Effect<() => void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => registry.mount(atom)),
    (unmount) => Effect.sync(unmount)
  );

const openEntry = Effect.fnUntraced(function* (
  options: Partial<EntryOptions>
): Effect.fn.Return<Entry, never, Scope.Scope> {
  yield* freezeTime;

  const backend = makeBackend({
    [consentRoute]: consent(granted),
    [transactionsRoute]: answer([]),
    "GET /user": profileReply(profile.timeZone),
    ...options.replies,
  });

  const { apiClient } = backend;
  const webAuthClient = makeWebAuthClient(clientOptions(backend));

  const registry = yield* Effect.acquireRelease(
    Effect.sync(() =>
      AtomRegistry.make({
        initialValues: Option.match(options.bootstrapAge ?? Option.none(), {
          onNone: () => [],
          onSome: (age) =>
            initialApplicationValues({
              apiClient,
              webAuthClient,
              initial: { binding: uid(80), initial: bootstrap.initial, receivedAt: now - age },
            }),
        }),
      })
    ),
    (owned) => Effect.sync(() => owned.dispose())
  );

  const router = createWebRouter({
    registry,
    apiClient,
    webAuthClient,
    hostedTurnClient: makeHostedTurnClient(clientOptions(backend)),
    sessionBinding: options.binding ?? uid(80),
    history: Option.some(
      createMemoryHistory({ initialEntries: [options.path ?? "/app/transactions"] })
    ),
  });

  yield* mounted(registry, transactionEntryConsent(webAuthClient));

  return {
    backend,
    registry,
    router,
    webAuthClient,
    consentStatus: () => registry.get(transactionEntryConsent(webAuthClient)),
  };
});

const preparations = ({ router }: Entry): ReadonlyArray<Promise<void>> =>
  router.state.matches.flatMap(({ loaderData }) =>
    loaderData !== undefined && "preparation" in loaderData ? [loaderData.preparation] : []
  );

const preparationOf = (entry: Entry): Promise<void> =>
  preparations(entry)[0] ?? Promise.reject(new Error("The entry prepared no Transactions"));

const settled = (entry: Entry): Effect.Effect<void, Cause.UnknownError> =>
  Effect.tryPromise(() => entry.router.load().then(() => preparationOf(entry)));

const transactionRequests = ({ backend }: Entry): ReadonlyArray<string> =>
  backend.requests.flatMap(({ route, query }) =>
    route === transactionsRoute ? [`${query.from} ${query.to}`] : []
  );

const visit = Effect.fnUntraced(function* (
  authentication: BrowserAuthentication,
  options: Partial<EntryOptions>
) {
  const entry = yield* openEntry(options);

  const session = Option.some({
    authentication,
    completeLogin: (): void => undefined,
    completeLogout: (): void => undefined,
    expireAuthentication: (): void => undefined,
    replaceAuthenticationLifetime: (): void => undefined,
  });

  const container = yield* renderRouter({
    ...entry,
    wrap: (content) => createElement(SessionContext.Provider, { value: session }, content),
  });

  return { ...entry, container };
});

const applicationNavigation = (): Readonly<Record<string, string>> =>
  linksIn(control("nav", "Aplicación"));

beforeAll(() =>
  Promise.all(
    ["/app/transactions", "/app/dashboard"].map((pathname) =>
      preloadWebRouteCode({ pathname, applicationCode: Promise.resolve() })
    )
  )
);

it.live("answers the profile from the bootstrap until a refresh reads the canonical one", () =>
  Effect.gen(function* () {
    const { backend, registry } = yield* openEntry({
      bootstrapAge: Option.some(0),
      replies: { "GET /user": profileReply("America/Lima") },
    });

    const query = workspaceProfileQuery(backend.apiClient);
    yield* mounted(registry, query);
    expect((yield* AtomRegistry.getResult(registry, query)).data.timeZone).toBe(profile.timeZone);
    expect(backend.routes()).toEqual([]);
    registry.refresh(query);

    const canonical = yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });

    expect(canonical.data.timeZone).toBe("America/Lima");
    expect(backend.routes()).toEqual(["GET /user"]);
  })
);

it.live("lets one entry claim the bootstrap Consent and reads the current one afterwards", () =>
  Effect.gen(function* () {
    const entry = yield* openEntry({
      bootstrapAge: Option.some(0),
      replies: { [consentRoute]: consent(revoked) },
    });

    const { registry } = entry;

    const prepare = (mode: "cached" | "fresh"): ReturnType<typeof settled> =>
      Effect.tryPromise(() =>
        prepareQuery({
          registry,
          query: transactionEntryConsent(entry.webAuthClient),
          options: { mode, signal: Option.none() },
        })
      );

    expect(consumeInitialTransactionConsent(registry)).toBe(true);
    yield* prepare("cached");
    expect(entry.consentStatus()).toMatchObject({ value: { status: "Granted" } });
    expect(entry.backend.routes()).toEqual([]);
    expect(consumeInitialTransactionConsent(registry)).toBe(false);
    yield* prepare("fresh");
    expect(entry.consentStatus()).toMatchObject({ value: { status: "Revoked" }, waiting: false });
    expect(entry.backend.routes()).toEqual([consentRoute]);
  })
);

it.live.each([0, 399])(
  "enters Transactions on a bootstrap Consent %i ms old without asking for it, then asks on return",
  (age) =>
    Effect.gen(function* () {
      const entry = yield* openEntry({ bootstrapAge: Option.some(age) });
      yield* settled(entry);
      expect(entry.backend.routes()).toEqual([transactionsRoute]);
      expect(entry.consentStatus()).toMatchObject({
        value: { status: "Granted" },
        timestamp: now - age,
      });
      yield* Effect.tryPromise(() => entry.router.navigate({ to: "/settings/privacy" }));
      entry.backend.reply(consentRoute, consent(revoked));
      yield* Effect.tryPromise(() => entry.router.navigate({ to: "/app/transactions" }));
      expect(entry.router.state.location.pathname).toBe("/app/transactions");
      expect(preparations(entry)).toEqual([]);
      expect(entry.backend.routes()).toEqual([transactionsRoute, consentRoute]);
    })
);

it.live.each([400, -1])(
  "checks Consent before anything else when the bootstrap is %i ms old and stops when Revoked",
  (age) =>
    Effect.gen(function* () {
      const entry = yield* openEntry({
        bootstrapAge: Option.some(age),
        replies: { [consentRoute]: consent(revoked) },
      });

      yield* Effect.tryPromise(() => entry.router.load());
      expect(entry.consentStatus()).toMatchObject({ value: { status: "Revoked" } });
      expect(preparations(entry)).toEqual([]);
      expect(entry.backend.routes()).toEqual([consentRoute]);
    })
);

it.live("changes month by requesting only that Colombian calendar month", () =>
  Effect.gen(function* () {
    const entry = yield* openEntry({ bootstrapAge: Option.some(0) });
    yield* settled(entry);
    yield* Effect.tryPromise(() =>
      entry.router.navigate({ to: "/app/transactions", search: { month: "2026-10" } })
    );
    yield* Effect.tryPromise(() => preparationOf(entry));
    expect(entry.backend.routes()).toEqual([transactionsRoute, transactionsRoute]);
    expect(transactionRequests(entry)).toEqual([
      "2026-11-01T05:00:00.000Z 2026-12-01T05:00:00.000Z",
      "2026-10-01T05:00:00.000Z 2026-11-01T05:00:00.000Z",
    ]);
  })
);

it.live(
  "keeps the previous Granted only as stale data when the Consent check of a return fails",
  () =>
    Effect.gen(function* () {
      const entry = yield* openEntry({ bootstrapAge: Option.some(400) });
      yield* settled(entry);
      yield* Effect.tryPromise(() => entry.router.navigate({ to: "/settings/privacy" }));
      entry.backend.reply(consentRoute, unavailable);
      yield* Effect.tryPromise(() => entry.router.navigate({ to: "/app/transactions" }));
      const status = entry.consentStatus();
      expect(AsyncResult.isFailure(status)).toBe(true);
      expect(status.pipe(AsyncResult.value, Option.getOrThrow).status).toBe("Granted");
      expect(preparations(entry)).toEqual([]);
      expect(entry.backend.routes()).toEqual([consentRoute, transactionsRoute, consentRoute]);
    })
);

it.live("makes no request for a cancelled entry and leaves the bootstrap Consent to the next", () =>
  Effect.gen(function* () {
    const { backend, registry, router } = yield* openEntry({ bootstrapAge: Option.some(0) });

    const prepared = yield* Effect.tryPromise(() =>
      TransactionsPage.prepareEntry({
        context: router.options.context,
        search: {},
        preload: false,
        cause: "enter",
        signal: AbortSignal.abort(),
      })
    );

    expect(prepared).toBeUndefined();
    expect(backend.routes()).toEqual([]);
    expect(consumeInitialTransactionConsent(registry)).toBe(true);
  })
);

it.live(
  "settles the route before its Transactions answer and retires them when the User leaves",
  () =>
    Effect.gen(function* () {
      const check = holdReply(consent(granted));
      const page = holdReply(answer([]));

      const entry = yield* openEntry({
        bootstrapAge: Option.some(400),
        replies: { [consentRoute]: check.reply, [transactionsRoute]: page.reply },
      });

      const { backend, router } = entry;
      const entered = router.load();
      yield* rendered(() => expect(backend.routes()).toEqual([consentRoute]));
      check.release();
      yield* Effect.tryPromise(() => entered);
      const preparation = preparationOf(entry);
      yield* rendered(() => expect(backend.routes()).toEqual([consentRoute, transactionsRoute]));
      yield* Effect.tryPromise(() => router.navigate({ to: "/settings/privacy" }));
      yield* Effect.tryPromise(() => preparation);
      expect(router.state.location.pathname).toBe("/settings/privacy");
      page.release();
      expect(backend.routes()).toEqual([consentRoute, transactionsRoute]);
    })
);

it.live("explains the withdrawal only while the authorization is known to be granted", () =>
  Effect.gen(function* () {
    const { backend, container } = yield* visit("signed-in", { path: "/settings/privacy" });
    const explanation = "Si no vuelves a autorizar en 30 días, eliminamos tu cuenta.";
    yield* reactRendered(() => expect(container.textContent).toContain(explanation));

    backend.reply(consentRoute, unavailable);
    yield* press("button", "Verificar autorización");
    yield* reactRendered(() =>
      expect(container.textContent).toContain("No pudimos verificar tu autorización")
    );
    expect(container.textContent).not.toContain(explanation);

    backend.reply(consentRoute, consent(missing));
    yield* press("button", "Verificar autorización");
    yield* reactRendered(() =>
      expect(container.textContent).toContain("No hay una autorización registrada para retirar.")
    );
    expect(container.textContent).not.toContain(explanation);
  })
);

const websiteLink = { "Ir al sitio web de Fidy": "https://fidyapp.com/" };

const missingPageLinks = (): Readonly<Record<string, string>> =>
  linksIn(document.querySelector('main[aria-labelledby="missing-page-title"]') ?? document);

it.live("returns a signed-in User from a missing application page to the dashboard", () =>
  Effect.gen(function* () {
    const { router } = yield* visit("signed-out", { path: "/app/desconocida" });
    yield* reactRendered(() =>
      expect(missingPageLinks()).toEqual({ "Volver al tablero": "/app/dashboard" })
    );
    expect(applicationNavigation()).toMatchObject({ Tablero: "/app/dashboard" });
    yield* work(() => router.navigate({ href: "/desconocida" }));
    yield* reactRendered(() => expect(missingPageLinks()).toEqual(websiteLink));
  })
);

it.live.each<Readonly<{ authentication: BrowserAuthentication; path: string; binding: string }>>([
  { authentication: "signed-out", path: "/app/desconocida", binding: "none" },
  { authentication: "signed-out", path: "/desconocida", binding: "none" },
  { authentication: "expired", path: "/desconocida", binding: uid(80) },
])(
  "sends the $authentication visitor of missing page $path to the website",
  ({ authentication, path, binding }) =>
    Effect.gen(function* () {
      yield* visit(authentication, { path, binding });
      yield* reactRendered(() => expect(missingPageLinks()).toEqual(websiteLink));
    })
);

const withdrawnText = "Tu autorización de tratamiento está retirada";

it.live("offers an expired visitor the ways out without claiming that Consent was withdrawn", () =>
  Effect.gen(function* () {
    const { backend, registry, webAuthClient, consentStatus, container } = yield* visit("expired", {
      path: "/app/dashboard",
      replies: { [consentRoute]: unavailable },
    });

    const refused = (): void => {
      expect(linksIn(container)).toEqual({
        "Ver mis transacciones": "/app/transactions",
        "Revisar privacidad": "/settings/privacy",
        "Iniciar sesión": "/login",
      });
      expect(container.textContent).not.toContain(withdrawnText);
    };

    yield* reactRendered(() => {
      expect(AsyncResult.isFailure(consentStatus())).toBe(true);
      refused();
    });

    yield* Effect.forEach(
      [granted, missing],
      Effect.fnUntraced(function* (status) {
        const context = yield* Effect.context();
        backend.reply(consentRoute, consent(status));
        yield* work(() => {
          registry.refresh(transactionEntryConsent(webAuthClient));

          return AtomRegistry.getResult(registry, transactionEntryConsent(webAuthClient), {
            suspendOnWaiting: true,
          }).pipe(Effect.asVoid, Effect.runPromiseWith(context));
        });
        expect(consentStatus()).toMatchObject({ waiting: false, value: { status: status.status } });
        refused();
      })
    );
  })
);

it.live.each<BrowserAuthentication>(["signed-in", "expired"])(
  "keeps a read-only application with free Transactions for a %s visitor who withdrew Consent",
  (authentication) =>
    Effect.gen(function* () {
      const { container } = yield* visit(authentication, {
        path: "/app/recurring",
        replies: {
          [consentRoute]: consent(revoked),
          "POST /web/privacy/transactions": () =>
            Response.json({
              reference: uid(91),
              scope: "transactions",
              data: [],
              presentation: { locale: profile.locale, timeZone: profile.timeZone },
              categories: [market],
              next: null,
            }),
        },
      });

      yield* reactRendered(() => expectText(container, [withdrawnText]));
      expect(control("nav", "Aplicación").textContent).toContain("Solo lectura");
      const links = applicationNavigation();
      expect(links).toMatchObject({
        Transacciones: "/app/transactions",
        Privacidad: "/settings/privacy",
      });
      expect(Object.values(links).filter((href) => href.startsWith("/app/"))).toEqual([
        "/app/transactions",
      ]);
      yield* press("main a", "Ver mis transacciones");
      yield* reactRendered(() => {
        expect(control("h1", "Transacciones")).toBeDefined();
        expectText(container, ["Esta consulta es gratuita"]);
      });
      expect(container.textContent).not.toMatch(/Nueva transacción|\+ Registrar/u);
    })
);

const period = {
  requested: "this-month",
  from: "2026-11-01T05:00:00.000Z",
  toExclusive: "2026-12-01T05:00:00.000Z",
  timeZone: profile.timeZone,
};

type Leaf<Widget, Result> = Readonly<{
  weight: number;
  node: Readonly<{ kind: "leaf"; widget: Readonly<{ widget: Widget; result: Result }> }>;
}>;

const leaf = <Widget, Result>(widget: Widget, result: Result): Leaf<Widget, Result> => ({
  weight: 1,
  node: { kind: "leaf", widget: { widget, result } },
});

const emptyDashboard = {
  title: "Mi tablero",
  context: {
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone: profile.timeZone,
    calculatedAt: period.from,
  },
  layout: {
    kind: "split",
    axis: "row",
    children: [
      leaf(
        {
          id: uid(31),
          type: "spending-chart",
          title: "Gastos del mes",
          groupBy: "category",
          period: "this-month",
        },
        { appliedPeriod: period, buckets: [] }
      ),
      leaf({ id: uid(32), type: "transaction-list", limit: 5 }, { transactions: [] }),
      leaf(
        {
          id: uid(33),
          type: "custom-metric",
          label: "Salidas",
          aggregation: "sum",
          period: "this-month",
        },
        { appliedPeriod: period, moneyGroups: [] }
      ),
      leaf(
        { id: uid(34), type: "budget-bar", categoryId: market.id, currency: "COP" },
        { availability: "missing-budget", appliedPeriod: period, category: market, currency: "COP" }
      ),
    ],
  },
};

const shownToasts = work(() => {
  vi.advanceTimersByTime(0);
}).pipe(Effect.map(() => Array.from(document.querySelectorAll("[data-sonner-toast]"))));

it.live("registers a first Transaction from an empty dashboard and confirms it exactly once", () =>
  Effect.gen(function* () {
    const created = {
      id: uid(40),
      categoryId: market.id,
      money: { amount: "25000", currency: "COP" },
      counterparty: "Tienda",
      direction: "outflow",
      occurredAt: "2026-11-15T05:00:00.000Z",
      createdAt: "2026-11-15T15:00:00.000Z",
      revision: 0,
    };

    const { backend, container, router } = yield* visit("signed-in", {
      path: "/app/dashboard",
      bootstrapAge: Option.some(0),
      replies: {
        "GET /dashboard/view": answer(emptyDashboard),
        "POST /transactions": () => {
          backend.reply(transactionsRoute, answer([created]));

          return Response.json({ data: created, next: [] }, { status: 201 });
        },
      },
    });

    yield* reactRendered(() => expectText(container, ["No hay presupuesto para este mes"]));

    const registerLinks = Array.from(container.querySelectorAll("a"))
      .filter((link) => link.textContent === "Registrar una transacción")
      .map(nameOf);

    expect(registerLinks).toEqual([
      "Registrar una transacción para Gastos del mes",
      "Registrar una transacción para Transacciones recientes",
      "Registrar una transacción para Salidas",
    ]);
    expect(container.textContent).not.toMatch(/Mercado|COP|Ir a Presupuestos/u);
    yield* press("a", "Registrar una transacción para Salidas");
    yield* reactRendered(() => control("dialog[open]", "Registrar transacción"));
    expect(router.state.location.pathname).toBe("/app/transactions");
    yield* type("Monto", "25000");
    yield* press('form button[type="submit"]', "Registrar");
    yield* reactRendered(() => control("button", "Gasto; Ver transacción Tienda"));
    const [confirmation, ...others] = yield* shownToasts;
    expect(confirmation?.textContent).toContain("Transacción registrada");
    expect(others).toEqual([]);
    yield* press("nav a", "Tablero");
    yield* reactRendered(() => expectText(container, ["No hay presupuesto para este mes"]));
    yield* press("nav a", "Transacciones");
    yield* reactRendered(() => control("button", "Gasto; Ver transacción Tienda"));
    const remaining = yield* shownToasts;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toBe(confirmation);
    expect(controls("dialog[open]", "Registrar transacción")).toEqual([]);
  })
);

type WireTransaction = Readonly<{
  id: string;
  categoryId: string;
  money: Readonly<{ amount: string; currency: string }>;
  counterparty: string;
  direction: string;
  occurredAt: string;
  createdAt: string;
  revision: number;
}>;

const record = ({
  index,
  day,
  ...fields
}: Readonly<{ index: number; day: string; counterparty: string }> &
  Partial<WireTransaction>): WireTransaction => ({
  id: uid(index),
  categoryId: market.id,
  money: { amount: "1000", currency: "COP" },
  direction: "outflow",
  occurredAt: `2026-11-${day}T15:00:00.000Z`,
  createdAt: `2026-11-${day}T15:00:00.000Z`,
  revision: 0,
  ...fields,
});

const openLedger = (records: ReadonlyArray<WireTransaction>): ReturnType<typeof visit> =>
  visit("signed-in", {
    bootstrapAge: Option.some(0),
    replies: { [transactionsRoute]: answer(records) },
  }).pipe(Effect.tap(() => reactRendered(() => control("table", "Tabla de transacciones"))));

const ledgerLines = (): ReadonlyArray<string> =>
  Array.from(
    document.querySelectorAll("tr[data-date-group], tr[data-transaction-id] td:first-child button"),
    (line) =>
      line.textContent
        .replaceAll(/\s+/gu, " ")
        .replace(/^Ver transacción (.*?)Mercado$/u, "$1")
        .trim()
  );

const chosenTransactions = (): ReadonlyArray<string> =>
  Array.from(document.querySelectorAll('tbody [role="checkbox"][aria-checked="true"]'), nameOf);

it.live("sorts Transactions inside each day and keeps every choice while editing several", () =>
  Effect.gen(function* () {
    const { container } = yield* openLedger([
      record({ index: 41, counterparty: "Bodega", day: "14" }),
      record({
        index: 42,
        counterparty: "Yogures",
        day: "14",
        money: { amount: "5000", currency: "COP" },
        direction: "inflow",
      }),
      record({
        index: 43,
        counterparty: "Droguería",
        day: "14",
        money: { amount: "20", currency: "USD" },
      }),
      record({ index: 44, counterparty: "Aerolínea", day: "13" }),
      record({
        index: 45,
        counterparty: "Zapatería",
        day: "13",
        money: { amount: "2500", currency: "COP" },
      }),
    ]);

    const laterDay = "14 de noviembre de 2026COP 4.000,00USD -20,00";
    const earlierDay = "13 de noviembre de 2026COP -3.500,00";
    expect(ledgerLines()).toEqual([
      laterDay,
      "Bodega",
      "Yogures",
      "Droguería",
      earlierDay,
      "Aerolínea",
      "Zapatería",
    ]);
    yield* press("button", "Ordenar transacciones: Más recientes");
    yield* reactRendered(() =>
      expect(Array.from(document.querySelectorAll('[role="menuitemradio"]'), nameOf)).toEqual([
        "Más recientes",
        "Contraparte A–Z en cada día",
        "Contraparte Z–A en cada día",
        "Categoría A–Z en cada día",
      ])
    );
    yield* press('[role="menuitemradio"]', "Contraparte Z–A en cada día");
    yield* reactRendered(() =>
      control("button", "Ordenar transacciones: Contraparte Z–A en cada día")
    );
    expect(ledgerLines()).toEqual([
      laterDay,
      "Yogures",
      "Droguería",
      "Bodega",
      earlierDay,
      "Zapatería",
      "Aerolínea",
    ]);

    yield* press("button", "Editar varias");
    yield* press('[role="checkbox"]', "Seleccionar Bodega");
    yield* press('[role="checkbox"]', "Seleccionar Zapatería");
    expect(chosenTransactions()).toEqual(["Seleccionar Bodega", "Seleccionar Zapatería"]);
    expectText(container, ["2 seleccionadas"]);
    yield* press('[role="checkbox"]', "Seleccionar Bodega");
    expect(chosenTransactions()).toEqual(["Seleccionar Zapatería"]);
    expectText(container, ["1 seleccionadas"]);
  })
);

const rowPixels = 72;

const linePixels = (line: Element): number =>
  Number.parseFloat(
    line.getAttribute("style")?.match(/height:\s*([\d.]+)px/u)?.[1] ?? `${rowPixels}`
  );

const linesAbove = (line: Element): number => {
  let pixels = 0;

  for (
    let above = line.previousElementSibling;
    above !== null;
    above = above.previousElementSibling
  ) {
    pixels += linePixels(above);
  }

  return pixels;
};

const layOutLedger = Effect.sync(() => {
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() =>
    Object.assign([new DOMRect()], { item: () => new DOMRect() })
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches("tbody tr")
      ? new DOMRect(0, linesAbove(this) - window.scrollY, 900, linePixels(this))
      : new DOMRect();
  });
});

const scrollToRow = (row: number): ReturnType<typeof work> =>
  work(() => {
    vi.stubGlobal("scrollY", row * rowPixels);
    window.dispatchEvent(new Event("scroll"));
  });

const shopName = (index: number): string => `Comercio ${String(index).padStart(3, "0")}`;

const shops = (first: number, last: number): ReadonlyArray<string> =>
  Array.from({ length: last - first + 1 }, (_, offset) => shopName(first + offset));

const openLongLedger = layOutLedger.pipe(
  Effect.andThen(
    openLedger(
      shops(1, 400).map((counterparty, index) =>
        record({ index: 1000 + index, counterparty, day: String(14 - Math.floor(index / 100)) })
      )
    )
  )
);

const shownShops = (): ReadonlyArray<string> =>
  ledgerLines().filter((line) => line.startsWith("Comercio"));

it.live("shows only the Transactions near the reading position", () =>
  Effect.gen(function* () {
    yield* openLongLedger;
    yield* scrollToRow(0);
    const beginning = shownShops();
    expect(beginning.slice(0, 20)).toEqual(shops(1, 20));
    expect(beginning.length).toBeLessThan(60);
    yield* scrollToRow(200);
    expect(shownShops()).toEqual(expect.arrayContaining([...shops(200, 210)]));
    expect(shownShops()).not.toContain(shopName(5));
    expect(shownShops().length).toBeLessThan(60);
    yield* scrollToRow(0);
    expect(shownShops()).toEqual(beginning);
  })
);

it.live("keeps the focused Transaction while others scroll out of view", () =>
  Effect.gen(function* () {
    yield* openLongLedger;
    yield* scrollToRow(0);
    const focused = control("button", `Ver transacción ${shopName(5)}Mercado`);
    yield* work(() => focused.focus());
    yield* scrollToRow(300);
    expect(shownShops()).toContain(shopName(305));
    expect(shownShops()).not.toContain(shopName(10));
    expect(focused.isConnected).toBe(true);
    expect(document.activeElement).toBe(focused);
  })
);
