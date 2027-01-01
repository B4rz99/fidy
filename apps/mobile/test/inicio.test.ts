import { describe, expect, it } from "@effect/vitest";
import { type CategoryId, type Currency, type Transaction, categoryIds } from "@fidy/server/client";
import { Effect, Fiber, Option, Predicate, Redacted } from "effect";
import { type AppState, Login, Logout, State } from "@/commands/catalog";
import {
  DashboardFailed,
  DashboardSignedOut,
  type DashboardState,
  FeedFailed,
  type FeedState,
  FocusBar,
  type FocusedBars,
  type InicioSummary,
  MoreTransactions,
  OpenCategory,
  RefreshDashboard,
  SelectPeriod,
} from "@/features/dashboard/contract";
import { noFilters } from "@/features/transactions/contract";
import { routeNamed } from "@/navigation/routes";
import { type SessionFailure, signedOut } from "@/session/contract";
import { alice, bob, manyMovements, movement, namesOf, usualMovements } from "./fixtures";
import type { Observed } from "./local-app";
import { unavailable } from "./network";
import { type Opening, openApp } from "./open-app";
import { changeLedger } from "./served-ledger";

const totals = "GET /transactions/totals";

const history = "GET /transactions";

const refresh = RefreshDashboard.make({});

const more = MoreTransactions.make({});

const openInicio = Effect.fnUntraced(function* (
  transactions: ReadonlyArray<Transaction> = usualMovements,
  opening: Partial<Opening> = {}
) {
  const app = yield* openApp({ transactions, ...opening });
  const opened = yield* app.run(State.make({}));

  const changeToBob = Effect.gen(function* () {
    const logout = yield* Effect.forkChild(app.run(Logout.make({})));

    yield* app.until(({ session }) => Predicate.isTagged(session, "SignedOut"));

    const login = yield* Effect.forkChild(app.run(Login.make({ as: "bob" })));

    yield* app.until(isBob);

    return [logout, login];
  });

  return { ...app, opened, changeToBob };
});

const userOf = ({ session }: Pick<Observed, "session">): string =>
  "user" in session ? session.user.id : session._tag;

const isBob = (state: Observed): boolean => userOf(state) === bob;

type Marked = DashboardState | FeedState;

const isMarked = (state: Marked): boolean => "refreshFailed" in state && state.refreshFailed;

const marksOf = ({ dashboard, feed }: AppState): ReadonlyArray<boolean> =>
  [dashboard, feed].map(isMarked);

const summaryOf = ({ dashboard }: AppState): Option.Option<InicioSummary> =>
  "summary" in dashboard ? Option.some(dashboard.summary) : Option.none();

const cursorOf = ({ feed }: AppState): Option.Option<string> =>
  "cursor" in feed ? feed.cursor : Option.none();

describe("Inicio across WebSessions", () => {
  it.effect("does not show the next User what an ended WebSession had asked for", () =>
    Effect.gen(function* () {
      const { run, observed, network, changeToBob } = yield* openInicio(manyMovements(60));
      const summary = yield* network.holdAnswer(totals);
      const page = yield* network.holdAnswer(history);

      yield* Effect.forkChild(run(SelectPeriod.make({ period: "last-month" })));
      yield* Effect.forkChild(run(more));
      yield* summary.asked;
      yield* page.asked;
      [totals, history].forEach((request) => network.answerAll(request, unavailable));

      const commands = yield* changeToBob;

      yield* summary.release;
      yield* page.release;

      yield* Fiber.joinAll(commands);

      const state = yield* observed;

      expect(userOf(state)).toBe(bob);
      expect(state.dashboard).toStrictEqual(DashboardFailed.make({ period: "this-month" }));
      expect(state.feed).toStrictEqual(FeedFailed.make({}));

      network.answerNormally();

      const loaded = yield* run(refresh);

      expect(summaryOf(loaded)).toMatchObject({ value: { currencies: [] } });
      expect(loaded.feedRows).toStrictEqual([]);
    })
  );

  it.effect.each(["accepted", "refused"] as const)(
    "keeps the next User signed in when an ended WebSession's User read is %s late",
    (answer) =>
      Effect.gen(function* () {
        const { run, observed, network, storage, sessions, accounts } = yield* openApp();

        const { asked, release } = yield* answer === "accepted"
          ? network.holdAnswer("GET /user")
          : network.hold("GET /user");

        const reading = yield* Effect.forkChild(run(State.make({})));

        yield* asked;
        yield* run(Logout.make({}));
        yield* run(Login.make({ as: "bob" }));
        yield* release;
        yield* Fiber.join(reading);

        const { bearer } = Option.getOrThrow(yield* storage.memory.read);

        expect(sessions.get(Redacted.value(bearer))).toBe(accounts.bob);
        expect(userOf(yield* observed)).toBe(bob);
        expect(userOf(yield* run(State.make({})))).toBe(bob);
      })
  );

  it.effect("signs out when the summary is refused, even while the User read is unavailable", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, opened } = yield* openInicio();

      expect(userOf(opened)).toBe(alice);

      network.answerAll("GET /user", unavailable);
      sessions.clear();

      const ended = yield* run(SelectPeriod.make({ period: "last-month" }));

      expect(ended.session).toStrictEqual(signedOut);
      expect(ended.dashboard).toStrictEqual(DashboardSignedOut.make({}));
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );
});

describe("the summary of Inicio", () => {
  it.effect("stays with its own period when another one fails to load", () =>
    Effect.gen(function* () {
      const { run, network, opened } = yield* openInicio();

      network.answerNext(totals, unavailable);

      const failed = yield* run(SelectPeriod.make({ period: "last-month" }));

      expect(userOf(failed)).toBe(alice);
      expect(summaryOf(opened)).toMatchObject({ value: { requested: "this-month" } });
      expect(failed.dashboard).toStrictEqual({
        ...opened.dashboard,
        period: "this-month",
        refreshFailed: true,
      });

      const movimientos = yield* run(OpenCategory.make({ category: categoryIds.restaurantes }));

      expect(movimientos.route).toStrictEqual(routeNamed("movimientos"));
      expect(movimientos.historyFilters).toStrictEqual({
        ...noFilters,
        category: Option.some(categoryIds.restaurantes),
        period: Option.some("this-month"),
      });
      expect(namesOf(movimientos.historyRows)).toStrictEqual(["El Corral", "Crepes & Waffles"]);
    })
  );

  it.effect("opens a Category in the period on screen while another one loads", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openInicio();
      const { asked, release } = yield* network.hold(totals);
      const loading = yield* Effect.forkChild(run(SelectPeriod.make({ period: "last-month" })));

      yield* asked;

      const opened = yield* run(OpenCategory.make({ category: categoryIds.mercado }));

      expect(opened.historyFilters.period).toStrictEqual(Option.some("this-month"));
      expect(namesOf(opened.historyRows)).toStrictEqual(["Éxito"]);

      yield* release;
      yield* Fiber.join(loading);
    })
  );

  it.effect("keeps both parts when a refresh fails, and recovers each on its own", () =>
    Effect.gen(function* () {
      const { run, network, opened, accounts } = yield* openInicio();

      [totals, history].forEach((request) => network.answerAll(request, unavailable));

      const failed = yield* run(refresh);

      expect(marksOf(failed)).toStrictEqual([true, true]);
      expect(summaryOf(failed)).toStrictEqual(summaryOf(opened));
      expect(failed.feedRows).toStrictEqual(opened.feedRows);

      changeLedger({ ledger: accounts.alice.ledger, change: (all) => all.slice(1) });
      network.answerNormally();
      network.answerNext(totals, unavailable);

      const readsHistory = yield* run(refresh);

      expect(marksOf(readsHistory)).toStrictEqual([true, false]);
      expect(summaryOf(readsHistory)).toStrictEqual(summaryOf(opened));
      expect(readsHistory.feedRows).toStrictEqual(opened.feedRows.slice(1));

      network.answerNext(history, unavailable);

      const readsTotals = yield* run(refresh);

      expect(marksOf(readsTotals)).toStrictEqual([false, true]);
      expect(summaryOf(readsTotals)).toMatchObject({
        value: { currencies: [{ inflow: "COP 0,00" }] },
      });
      expect(readsTotals.feedRows).toStrictEqual(readsHistory.feedRows);
    })
  );
});

const spent = [
  categoryIds.vivienda,
  categoryIds.mercado,
  categoryIds.servicios,
  categoryIds.transporte,
  categoryIds.salud,
  categoryIds.viajes,
  categoryIds.otros,
];

const inTwoCurrencies: ReadonlyArray<Transaction> = [
  ...spent.map((categoryId, index) =>
    movement({ index: index + 1, categoryId, amount: String(9000 - index * 1000) })
  ),
  movement({ index: 8, categoryId: categoryIds.viajes, amount: "20", currency: "USD" }),
  movement({
    index: 9,
    direction: "inflow",
    categoryId: categoryIds.ingresos,
    occurredAt: "2026-03-11T12:00:00.000Z",
  }),
];

const focus = (currency: Currency, category: CategoryId): typeof FocusBar.Type =>
  FocusBar.make({ bar: { currency, category } });

describe("the bars of Inicio", () => {
  it.effect("focuses one drawn bar of a card at a time", () =>
    Effect.gen(function* () {
      const { run } = yield* openInicio(usualMovements, { session: "None" });
      const { mercado, restaurantes, salud } = categoryIds;

      const focused = (bar: typeof FocusBar.Type): Effect.Effect<FocusedBars, SessionFailure> =>
        Effect.map(run(bar), ({ focusedBars }) => focusedBars);

      expect(yield* focused(focus("COP", mercado))).toStrictEqual({});

      const loggedIn = yield* run(Login.make({ as: "alice" }));

      expect(loggedIn.focusedBars).toStrictEqual({});
      expect(yield* focused(focus("COP", salud))).toStrictEqual({});
      expect(yield* focused(focus("USD", mercado))).toStrictEqual({});
      expect(yield* focused(focus("COP", mercado))).toStrictEqual({ COP: mercado });
      expect(yield* focused(focus("COP", salud))).toStrictEqual({ COP: mercado });
      expect(yield* focused(focus("USD", mercado))).toStrictEqual({ COP: mercado });
      expect(yield* focused(focus("COP", restaurantes))).toStrictEqual({ COP: restaurantes });
      expect(yield* focused(focus("COP", restaurantes))).toStrictEqual({});
    })
  );

  it.effect("keeps a focused bar per Currency until its card has none", () =>
    Effect.gen(function* () {
      const { run } = yield* openInicio(inTwoCurrencies);
      const { otros, viajes } = categoryIds;

      yield* run(focus("COP", viajes));
      yield* run(focus("COP", otros));

      const both = yield* run(focus("USD", viajes));

      expect(both.focusedBars).toStrictEqual({ COP: viajes, USD: viajes });
      expect((yield* run(refresh)).focusedBars).toStrictEqual({ COP: viajes, USD: viajes });

      const empty = yield* run(SelectPeriod.make({ period: "last-week" }));

      expect(summaryOf(empty)).toMatchObject({
        value: { currencies: [{ currency: "COP", bars: [] }] },
      });

      const back = yield* run(SelectPeriod.make({ period: "this-month" }));

      expect(back.focusedBars).toStrictEqual({});
    })
  );
});

describe("the history of Inicio", () => {
  it.effect("asks again for an older page that failed, and for nothing after the last one", () =>
    Effect.gen(function* () {
      const { run, network, opened } = yield* openInicio(manyMovements(60));
      const names = namesOf(manyMovements(60));

      expect(namesOf(opened.feedRows)).toStrictEqual(names.slice(0, 50));

      network.answerNext(history, unavailable);

      expect((yield* run(more)).feed).toStrictEqual(opened.feed);

      const loaded = yield* run(more);

      expect(namesOf(loaded.feedRows)).toStrictEqual(names);
      expect(cursorOf(loaded)).toStrictEqual(Option.none());
      expect((yield* run(more)).feed).toStrictEqual(loaded.feed);
      expect(network.sent(history)).toBe(3);
    })
  );

  it.effect("drops the loaded rows when the server restarts an empty history", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openInicio(manyMovements(60));

      changeLedger({ ledger: accounts.alice.ledger, change: () => [] });

      const restarted = yield* run(more);

      expect(restarted.feed._tag).toBe("Ready");
      expect(restarted.feedRows).toStrictEqual([]);
      expect(cursorOf(restarted)).toStrictEqual(Option.none());
    })
  );
});
