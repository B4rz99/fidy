import { describe, expect, it } from "@effect/vitest";
import { categoryIds } from "@fidy/server/client";
import { Effect, Fiber, Option, Predicate } from "effect";
import { Login, Logout, State } from "@/commands/catalog";
import {
  MoreTransactions,
  OpenCategory,
  RefreshDashboard,
  SelectPeriod,
} from "@/features/dashboard/contract";
import {
  ChangeFilters,
  ClearFilters,
  type FilterChanges,
  HistoryFailed,
  OpenHistoryPanel,
  noFilters,
} from "@/features/transactions/contract";
import { CorrectionModel, TransactionsModel } from "@/features/transactions/model";
import { routeNamed } from "@/navigation/routes";
import { idOf, manyMovements, movement, namesOf, usualMovements } from "./fixtures";
import { goTo, openMovimientos } from "./moves";
import { limited, unavailable } from "./network";
import { openApp } from "./open-app";

const list = "GET /transactions";

const search = "GET /transactions/search";

const filter = (changes: FilterChanges): typeof ChangeFilters.Type =>
  ChangeFilters.make({ changes });

const everyone = ["Acme S.A.", "El Corral", "Crepes & Waffles", "Éxito", "Cabify"];

describe("finding Transactions", () => {
  it.effect("lists the history newest first under day headings", () =>
    Effect.gen(function* () {
      const { opened } = yield* openMovimientos({ transactions: usualMovements.toReversed() });

      expect(namesOf(opened.historyRows)).toStrictEqual(everyone);
      expect(opened.dayHeadings).toStrictEqual(["Hoy", "Ayer", "10 de feb."]);
      expect(opened.historyFilters).toStrictEqual(noFilters);
      expect(opened.historyRows.map(({ amount }) => amount)).toStrictEqual([
        "COP 4.800.000,00",
        "COP 48.500,00",
        "COP 92.000,00",
        "COP 236.400,00",
        "COP 18.000,00",
      ]);
    })
  );

  it.effect("searches from two characters after trimming, and shows everything with fewer", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openMovimientos();

      const tooShort = yield* run(filter({ text: " e " }));

      expect(namesOf(tooShort.historyRows)).toStrictEqual(everyone);
      expect(network.sent(search)).toBe(0);

      const found = yield* run(filter({ text: " el " }));

      expect(namesOf(found.historyRows)).toStrictEqual(["El Corral"]);
      expect(found.dayHeadings).toStrictEqual(["Hoy"]);

      const nothing = yield* run(filter({ text: "zapatos" }));

      expect(nothing.historyRows).toStrictEqual([]);
      expect(nothing.dayHeadings).toStrictEqual([]);

      const cleared = yield* run(ClearFilters.make({}));

      expect(cleared.historyFilters).toStrictEqual(noFilters);
      expect(namesOf(cleared.historyRows)).toStrictEqual(everyone);
    })
  );

  it.effect("asks for each filter, alone and together with the text", () =>
    Effect.gen(function* () {
      const { run } = yield* openMovimientos();

      const answered = Effect.fnUntraced(function* (changes: FilterChanges) {
        yield* run(ClearFilters.make({}));

        const { history, historyRows } = yield* run(filter(changes));
        const received = Predicate.isTagged(history, "Ready") ? history.transactions : [];

        expect(namesOf(received)).toStrictEqual(namesOf(historyRows));

        return namesOf(historyRows);
      });

      const restaurants = Option.some(categoryIds.restaurantes);

      expect(yield* answered({ direction: Option.some("inflow") })).toStrictEqual(["Acme S.A."]);
      expect(yield* answered({ category: restaurants })).toStrictEqual([
        "El Corral",
        "Crepes & Waffles",
      ]);
      expect(yield* answered({ period: Option.some("last-month") })).toStrictEqual(["Cabify"]);
      expect(yield* answered({ text: "ac", direction: Option.some("outflow") })).toStrictEqual([]);
      expect(
        yield* answered({
          text: "co",
          category: restaurants,
          period: Option.some("this-week"),
          direction: Option.some("outflow"),
        })
      ).toStrictEqual(["El Corral"]);
    })
  );

  it.effect("starts and ends a period at midnight in the User's time zone", () =>
    Effect.gen(function* () {
      const { run } = yield* openMovimientos({
        transactions: [
          movement({ index: 1, counterparty: "Marzo", occurredAt: "2026-03-01T05:00:00.000Z" }),
          movement({ index: 2, counterparty: "Febrero", occurredAt: "2026-03-01T04:59:59.000Z" }),
        ],
      });

      const march = yield* run(filter({ period: Option.some("this-month") }));
      const february = yield* run(filter({ period: Option.some("last-month") }));

      expect(namesOf(march.historyRows)).toStrictEqual(["Marzo"]);
      expect(namesOf(february.historyRows)).toStrictEqual(["Febrero"]);
    })
  );

  it.effect("appends the next page of a search and stops at the end", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openMovimientos({
        transactions: [
          ...manyMovements(70),
          movement({ index: 71, counterparty: "Otra", occurredAt: "2026-01-01T12:00:00.000Z" }),
        ],
      });

      const all = Array.from({ length: 70 }, (_, index) => idOf(index + 1));
      const first = yield* run(filter({ text: "comercio" }));
      const second = yield* run(MoreTransactions.make({}));
      const pagesRead = network.sent(search);
      const third = yield* run(MoreTransactions.make({}));

      expect(first.historyRows.map(({ id }) => id)).toStrictEqual(all.slice(0, 50));
      expect(second.historyRows.map(({ id }) => id)).toStrictEqual(all);
      expect(third.historyRows.map(({ id }) => id)).toStrictEqual(all);
      expect(network.sent(search)).toBe(pagesRead);
    })
  );

  it.effect("keeps the later search when the earlier one is answered after it", () =>
    Effect.gen(function* () {
      const { run, network, observed } = yield* openMovimientos();
      const { asked, release } = yield* network.hold(search);
      const earlier = yield* Effect.forkChild(run(filter({ text: "corral" })));

      yield* asked;

      const later = yield* run(filter({ text: "exito" }));

      expect(namesOf(later.historyRows)).toStrictEqual(["Éxito"]);

      yield* release;
      yield* Fiber.join(earlier);

      const { history, historyRows } = yield* observed;

      expect(namesOf(historyRows)).toStrictEqual(["Éxito"]);
      expect(history).toMatchObject({ filters: { text: "exito" }, reloading: false });
    })
  );

  it.effect("keeps the whole list when a search is cleared before it is answered", () =>
    Effect.gen(function* () {
      const { run, network, observed } = yield* openMovimientos();
      const { asked, release } = yield* network.hold(search);
      const searching = yield* Effect.forkChild(run(filter({ text: "corral" })));

      yield* asked;
      yield* run(ClearFilters.make({}));
      yield* release;
      yield* Fiber.join(searching);

      const { history, historyRows } = yield* observed;

      expect(namesOf(historyRows)).toStrictEqual(everyone);
      expect(history).toMatchObject({ filters: noFilters, reloading: false });
    })
  );

  it.effect("shows a failed search with its filters, never the rows of another one", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openMovimientos();

      yield* run(filter({ text: "corral" }));
      network.answerNext(search, unavailable);

      const failed = yield* run(filter({ text: "crepes" }));

      expect(failed.history).toStrictEqual(
        HistoryFailed.make({ filters: { ...noFilters, text: "crepes" } })
      );
      expect(failed.historyRows).toStrictEqual([]);

      const loaded = yield* run(RefreshDashboard.make({}));

      expect(namesOf(loaded.historyRows)).toStrictEqual(["Crepes & Waffles"]);
      expect(loaded.history).toMatchObject({ refreshFailed: false, reloading: false });
    })
  );

  it.effect("keeps the rows of a loaded search when its refresh fails", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openMovimientos();

      yield* run(filter({ text: "corral" }));
      network.answerNext(search, unavailable);

      const { history, historyRows } = yield* run(RefreshDashboard.make({}));

      expect(namesOf(historyRows)).toStrictEqual(["El Corral"]);
      expect(history).toMatchObject({ refreshFailed: true, reloading: false });
    })
  );

  it.effect("loads a list that had failed when the navigator returns to Movimientos", () =>
    Effect.gen(function* () {
      const { run, within, network, observed } = yield* openApp({ transactions: usualMovements });

      yield* run(State.make({}));
      network.answerNext(list, unavailable);

      const failed = yield* run(goTo("movimientos"));

      expect(failed.history).toStrictEqual(HistoryFailed.make({ filters: noFilters }));

      yield* run(goTo("asistente"));
      yield* within(CorrectionModel.use((model) => model.followRoute(routeNamed("movimientos"))));

      expect(namesOf((yield* observed).historyRows)).toStrictEqual(everyone);
    })
  );

  it.effect("opens Movimientos from a Category of Inicio with only that Category and period", () =>
    Effect.gen(function* () {
      const { run } = yield* openMovimientos();

      yield* run(filter({ text: "zapatos", direction: Option.some("inflow") }));

      const inicio = yield* run(goTo("inicio"));

      expect(inicio.historyRows).toStrictEqual([]);
      expect(inicio.dayHeadings).toStrictEqual(["Hoy", "Ayer", "10 de feb."]);

      yield* run(SelectPeriod.make({ period: "last-month" }));

      const opened = yield* run(OpenCategory.make({ category: categoryIds.transporte }));

      expect(opened.route).toStrictEqual(routeNamed("movimientos"));
      expect(opened.historyFilters).toStrictEqual({
        ...noFilters,
        category: Option.some(categoryIds.transporte),
        period: Option.some("last-month"),
      });
      expect(namesOf(opened.historyRows)).toStrictEqual(["Cabify"]);
      expect(opened.dayHeadings).toStrictEqual(["10 de feb."]);
    })
  );

  it.effect("tries a failed list again when the filters panel opens", () =>
    Effect.gen(function* () {
      const { run, within, network, observed } = yield* openApp({ transactions: usualMovements });

      yield* run(State.make({}));
      network.answerNext(list, unavailable);
      yield* run(goTo("movimientos"));
      yield* within(TransactionsModel.use((model) => model.openPanel(Option.some("filters"))));

      expect(namesOf((yield* observed).historyRows)).toStrictEqual(everyone);
      expect((yield* run(State.make({}))).historyPanel).toStrictEqual(Option.some("filters"));
    })
  );

  it.effect("closes the open panel when the User leaves Movimientos", () =>
    Effect.gen(function* () {
      const { run } = yield* openMovimientos();
      const opened = yield* run(OpenHistoryPanel.make({ panel: Option.some("search") }));

      expect(opened.historyPanel).toStrictEqual(Option.some("search"));

      yield* run(goTo("inicio"));

      const returned = yield* run(goTo("movimientos"));

      expect(returned.historyPanel).toStrictEqual(Option.none());
    })
  );

  it.effect("forgets what was asked while signed out before the next User logs in", () =>
    Effect.gen(function* () {
      const { run } = yield* openApp({ transactions: usualMovements, session: "None" });

      yield* run(filter({ text: "corral" }));
      yield* run(OpenHistoryPanel.make({ panel: Option.some("filters") }));

      const asked = yield* run(OpenCategory.make({ category: categoryIds.transporte }));

      expect(asked.route).toStrictEqual(routeNamed("inicio"));

      yield* run(Login.make({ as: "alice" }));

      const opened = yield* run(goTo("movimientos"));

      expect(opened.historyFilters).toStrictEqual(noFilters);
      expect(opened.historyPanel).toStrictEqual(Option.none());
      expect(namesOf(opened.historyRows)).toStrictEqual(everyone);
    })
  );

  it.effect("does not repeat a limited search in the WebSession of another User", () =>
    Effect.gen(function* () {
      const { run, network, clock } = yield* openMovimientos({ waits: "Held" });

      network.answerAll(search, limited);

      const searching = yield* Effect.forkChild(run(filter({ text: "corral" })));

      yield* clock.pass(yield* clock.nextWait);
      yield* clock.nextWait;
      yield* run(goTo("inicio"));
      yield* run(Logout.make({}));

      const { feed } = yield* run(Login.make({ as: "bob" }));

      yield* clock.pass("5 seconds");
      yield* Fiber.join(searching);

      expect(Predicate.isTagged(feed, "Ready")).toBe(true);
      expect(network.sent(search)).toBe(1);
    })
  );
});
