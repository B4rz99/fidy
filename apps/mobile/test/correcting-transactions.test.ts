import { describe, expect, it } from "@effect/vitest";
import { categoryIds } from "@fidy/server/client";
import { Effect, Fiber, Option } from "effect";
import { type AppState, Login, Logout } from "@/commands/catalog";
import { MoreTransactions, RefreshDashboard } from "@/features/dashboard/contract";
import { type DraftChanges, EditDraft } from "@/features/quick-record/contract";
import {
  AnswerQuestion,
  AskDeletion,
  ChangeFilters,
  type FilterChanges,
  LeaveCorrection,
  OpenCorrection,
  SaveCorrection,
} from "@/features/transactions/contract";
import { CorrectionModel } from "@/features/transactions/model";
import { Correccion, routeNamed } from "@/navigation/routes";
import { idOf, manyMovements, namesOf } from "./fixtures";
import type { Observed } from "./local-app";
import { goTo, openMovimientos } from "./moves";
import { appliedYetUnavailable, lostAnswer, refusedAsInvalid, unavailable } from "./network";

const list = "GET /transactions";

const reading = (index: number): string => `GET /transactions/${idOf(index)}`;

const saving = (index: number): string => `PUT /transactions/${idOf(index)}`;

const deleting = (index: number): string => `DELETE /transactions/${idOf(index)}`;

const openedCorrection = ({ corrections }: Pick<AppState, "corrections">): NonNullable<unknown> =>
  Option.getOrThrow(corrections.open);

const allSaved = ({ corrections }: Observed): boolean => corrections.sent.length === 0;

const idsOf = (
  rows: Observed["historyRows"]
): ReadonlyArray<Observed["historyRows"][number]["id"]> => rows.map(({ id }) => id);

const idsBetween = (first: number, last: number): ReturnType<typeof idsOf> =>
  Array.from({ length: last - first + 1 }, (_, index) => idOf(first + index));

const accept = AnswerQuestion.make({ accepted: true });

const refuse = AnswerQuestion.make({ accepted: false });

describe("correcting a Transaction", () => {
  it.effect("opens with every fact of the Transaction and no day headings", () =>
    Effect.gen(function* () {
      const { run, within, observed } = yield* openMovimientos();
      const opened = yield* run(OpenCorrection.make({ id: idOf(2) }));

      expect(opened.route).toStrictEqual(Correccion.make({}));
      expect(opened.dayHeadings).toStrictEqual([]);
      expect(openedCorrection(opened)).toMatchObject({
        draft: {
          direction: "outflow",
          amount: "48.500",
          day: Option.some("2026-03-18"),
          category: Option.some(categoryIds.restaurantes),
          counterparty: "El Corral",
          notes: "Almuerzo con Laura",
        },
        missingAmount: false,
        question: Option.none(),
      });

      yield* within(CorrectionModel.use((model) => model.followRoute(Correccion.make({}))));

      expect(openedCorrection(yield* observed)).toMatchObject({ transaction: { id: idOf(2) } });

      const left = yield* run(goTo("inicio"));

      expect(left.corrections.open).toStrictEqual(Option.none());
    })
  );

  it.effect("shows a correction in both lists before the server answers, then saves it", () =>
    Effect.gen(function* () {
      const { until, network, correct, saved } = yield* openMovimientos();
      const { asked, release } = yield* network.hold(saving(2));

      const changes: DraftChanges = {
        direction: "inflow",
        amount: "52000,5",
        category: Option.some(categoryIds.mercado),
        counterparty: "Laura",
        notes: "Me devolvió el almuerzo",
      };

      const corrected = yield* correct(2, changes);

      const facts = {
        id: idOf(2),
        counterparty: Option.some("Laura"),
        amount: "COP 52.000,50",
        direction: "inflow",
        categoryId: categoryIds.mercado,
        day: "2026-03-18",
      };

      expect(corrected.route).toStrictEqual(routeNamed("movimientos"));
      expect(corrected.corrections).toMatchObject({
        open: Option.none(),
        confirmed: { outcome: "Corrected", count: 1 },
      });
      expect(corrected.historyRows[1]).toMatchObject(facts);
      expect(corrected.feedRows[1]).toMatchObject(facts);
      expect(namesOf(corrected.historyRows)).not.toContain("El Corral");

      yield* asked;

      expect(saved(2)).toMatchObject([{ revision: 0 }]);

      yield* release;

      const settled = yield* until(allSaved);

      expect(saved(2)).toMatchObject([
        {
          money: { amount: "52000.5", currency: "COP" },
          direction: "inflow",
          categoryId: categoryIds.mercado,
          counterparty: "Laura",
          notes: "Me devolvió el almuerzo",
          occurredAt: "2026-03-18T13:30:00.000Z",
          revision: 1,
        },
      ]);
      expect(settled.historyRows[1]).toMatchObject(facts);
      expect(settled.feedRows[1]).toMatchObject(facts);
      expect(settled.history).toMatchObject({ transactions: { 1: { id: idOf(2), revision: 1 } } });
    })
  );

  it.effect("clears a blank Counterparty and moves another day to its midnight and place", () =>
    Effect.gen(function* () {
      const { until, correct, saved } = yield* openMovimientos();
      const moved = yield* correct(2, { counterparty: "  ", day: Option.some("2026-01-15") });
      const order = [1, 3, 4, 5, 2].map(idOf);

      expect(idsOf(moved.historyRows)).toStrictEqual(order);
      expect(moved.dayHeadings).toStrictEqual(["Hoy", "Ayer", "10 de feb.", "15 de ene."]);

      const settled = yield* until(allSaved);

      expect(idsOf(settled.historyRows)).toStrictEqual(order);
      expect(saved(2)).toMatchObject([
        {
          money: { amount: "48500", currency: "COP" },
          categoryId: categoryIds.restaurantes,
          occurredAt: "2026-01-15T05:00:00.000Z",
        },
      ]);
      expect(settled.historyRows[4]?.counterparty).toStrictEqual(Option.none());
    })
  );

  it.effect("reads no chosen day as today and no chosen Category as the current one", () =>
    Effect.gen(function* () {
      const { run, until, correct, saved } = yield* openMovimientos();

      yield* run(OpenCorrection.make({ id: idOf(3) }));
      yield* run(EditDraft.make({ changes: { category: Option.some(categoryIds.mercado) } }));

      const kept = yield* run(EditDraft.make({ changes: { category: Option.none() } }));

      expect(openedCorrection(kept)).toMatchObject({
        draft: { category: Option.some(categoryIds.mercado) },
      });

      yield* correct(3, { day: Option.none(), category: Option.none() });
      yield* until(allSaved);

      expect(saved(3)).toMatchObject([
        {
          occurredAt: "2026-03-18T05:00:00.000Z",
          categoryId: categoryIds.restaurantes,
          revision: 1,
        },
      ]);
    })
  );

  it.effect("sends nothing without changes, and asks before discarding the ones there are", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openMovimientos();

      yield* run(OpenCorrection.make({ id: idOf(2) }));

      const unchanged = yield* run(SaveCorrection.make({}));

      expect(unchanged.route).toStrictEqual(Correccion.make({}));

      const left = yield* run(LeaveCorrection.make({}));

      expect(left.route).toStrictEqual(routeNamed("movimientos"));
      expect(left.corrections.open).toStrictEqual(Option.none());

      yield* run(OpenCorrection.make({ id: idOf(2) }));
      yield* run(EditDraft.make({ changes: { notes: "Con Laura y Juan" } }));

      const doubted = yield* run(LeaveCorrection.make({}));

      expect(doubted.route).toStrictEqual(Correccion.make({}));
      expect(openedCorrection(doubted)).toMatchObject({ question: Option.some("Discard") });

      const kept = yield* run(refuse);

      expect(openedCorrection(kept)).toMatchObject({
        question: Option.none(),
        draft: { notes: "Con Laura y Juan" },
      });

      yield* run(LeaveCorrection.make({}));

      const discarded = yield* run(accept);

      expect(discarded.route).toStrictEqual(routeNamed("movimientos"));
      expect(discarded.corrections).toMatchObject({
        open: Option.none(),
        sent: [],
        confirmed: { count: 0 },
      });
      expect(network.requests().filter((request) => request.includes(idOf(2)))).toStrictEqual([]);
    })
  );

  it.effect("refuses an amount of zero and stays open", () =>
    Effect.gen(function* () {
      const { run, network, correct } = yield* openMovimientos();
      const refused = yield* correct(2, { amount: "0" });

      expect(refused.route).toStrictEqual(Correccion.make({}));
      expect(openedCorrection(refused)).toMatchObject({
        missingAmount: true,
        draft: { amount: "0" },
      });
      expect(refused.corrections.sent).toStrictEqual([]);
      expect(network.sent(reading(2))).toBe(0);

      const typed = yield* run(EditDraft.make({ changes: { amount: "7000" } }));

      expect(openedCorrection(typed)).toMatchObject({
        missingAmount: false,
        draft: { amount: "7.000" },
      });
    })
  );

  it.effect("recovers a lost answer by itself with the same request", () =>
    Effect.gen(function* () {
      const { until, network, correct, saved } = yield* openMovimientos();

      network.answerNext(saving(2), lostAnswer);
      yield* correct(2, { amount: "50000" });

      const settled = yield* until(allSaved);

      expect(saved(2)).toMatchObject([{ money: { amount: "50000" }, revision: 1 }]);
      expect(settled.historyRows[1]?.amount).toBe("COP 50.000,00");
      expect(network.sent(reading(2))).toBe(1);
      expect(network.sent(saving(2))).toBe(2);
    })
  );

  it.effect.each<Readonly<{ filter: FilterChanges; changes: DraftChanges; left: number }>>([
    {
      filter: { category: Option.some(categoryIds.restaurantes) },
      changes: { category: Option.some(categoryIds.mercado) },
      left: 3,
    },
    { filter: { direction: Option.some("inflow") }, changes: { direction: "outflow" }, left: 0 },
    {
      filter: { period: Option.some("last-month") },
      changes: { day: Option.some("2026-03-01") },
      left: 0,
    },
  ])("drops from the list at once a correction outside its filter: $filter", (example) =>
    Effect.gen(function* () {
      const { run, until, network, correct } = yield* openMovimientos();
      const filtered = yield* run(ChangeFilters.make({ changes: example.filter }));
      const [first] = idsOf(filtered.historyRows);
      const index = [1, 2, 3, 4, 5].findIndex((each) => idOf(each) === first) + 1;
      const { release } = yield* network.hold(saving(index));
      const remaining = example.left === 0 ? [] : [idOf(example.left)];
      const corrected = yield* correct(index, example.changes);

      expect(idsOf(corrected.historyRows)).toStrictEqual(remaining);

      yield* release;

      const settled = yield* until(allSaved);

      expect(idsOf(settled.historyRows)).toStrictEqual(remaining);
      expect(idsOf(settled.feedRows)).toContain(first);
    })
  );

  it.effect("reads a search again once a correction of one of its rows was saved", () =>
    Effect.gen(function* () {
      const { run, until, correct } = yield* openMovimientos();
      const found = yield* run(ChangeFilters.make({ changes: { text: "corral" } }));

      expect(namesOf(found.historyRows)).toStrictEqual(["El Corral"]);

      yield* correct(2, { counterparty: "Hamburguesas" });

      const settled = yield* until(
        (state) => allSaved(state) && namesOf(state.historyRows).length === 0
      );

      expect(settled.history).toMatchObject({ reloading: false, filters: { text: "corral" } });
      expect(namesOf(settled.feedRows)).toContain("Hamburguesas");
    })
  );

  it.effect("keeps a correction saved while the list was being read for other filters", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, observed } = yield* openMovimientos();
      const answer = yield* network.hold(saving(2));

      yield* correct(2, { counterparty: "Hamburguesas" });
      yield* answer.asked;

      const { asked, release } = yield* network.holdAnswer(list);

      const filtering = yield* Effect.forkChild(
        run(ChangeFilters.make({ changes: { direction: Option.some("outflow") } }))
      );

      yield* asked;
      yield* answer.release;
      yield* until(allSaved);
      yield* release;
      yield* Fiber.join(filtering);

      const { history, historyRows } = yield* observed;

      expect(namesOf(historyRows)).toStrictEqual([
        "Hamburguesas",
        "Crepes & Waffles",
        "Éxito",
        "Cabify",
      ]);
      expect(history).toMatchObject({ reloading: false });
    })
  );
});

describe("correcting over several pages", () => {
  const openTwoPages = Effect.gen(function* () {
    const app = yield* openMovimientos({ transactions: manyMovements(70) });
    const paged = yield* app.run(MoreTransactions.make({}));

    expect(idsOf(paged.historyRows)).toStrictEqual(idsBetween(1, 70));

    return app;
  });

  it.effect("keeps every loaded page when a Transaction of an older one is corrected", () =>
    Effect.gen(function* () {
      const { until, correct } = yield* openTwoPages;

      yield* correct(60, { counterparty: "Panadería" });

      const settled = yield* until(allSaved);

      expect(idsOf(settled.historyRows)).toStrictEqual(idsBetween(1, 70));
      expect(namesOf(settled.historyRows)[59]).toBe("Panadería");
      expect(settled.history).toMatchObject({ reloading: false });
    })
  );

  it.effect("keeps every page read before a correction when the next one is loaded", () =>
    Effect.gen(function* () {
      const { run, until, correct } = yield* openMovimientos({ transactions: manyMovements(120) });
      const paged = yield* run(MoreTransactions.make({}));

      expect(idsOf(paged.historyRows)).toStrictEqual(idsBetween(1, 100));

      yield* correct(80, { counterparty: "Panadería" });
      yield* until(allSaved);

      const { historyRows } = yield* run(MoreTransactions.make({}));

      expect(idsOf(historyRows)).toStrictEqual(idsBetween(1, 120));
      expect(namesOf(historyRows)[79]).toBe("Panadería");
    })
  );

  it.effect("keeps the other pages when a correction ends after its Transaction was deleted", () =>
    Effect.gen(function* () {
      const { run, network, correct, observed, saved } = yield* openTwoPages;
      const { asked, release } = yield* network.hold(saving(60));

      yield* correct(60, { counterparty: "Panadería" });
      yield* asked;
      yield* run(OpenCorrection.make({ id: idOf(60) }));
      yield* run(AskDeletion.make({}));
      yield* run(accept);

      expect(saved(60)).toStrictEqual([]);

      yield* release;
      yield* run(goTo("inicio"));

      const { history, historyRows, corrections } = yield* observed;

      expect(network.sent(reading(60))).toBe(2);
      expect(idsOf(historyRows)).toStrictEqual([...idsBetween(1, 59), ...idsBetween(61, 70)]);
      expect(history).toMatchObject({ reloading: false });
      expect(corrections.sent).toStrictEqual([]);
    })
  );

  it.effect("lists once in Inicio a Transaction whose day moved and whose answer was lost", () =>
    Effect.gen(function* () {
      const { run, until, network, clock, correct } = yield* openMovimientos({
        transactions: manyMovements(70),
        waits: "Held",
      });

      network.answerNext(saving(10), lostAnswer);
      yield* correct(10, { day: Option.some("2026-01-15") });

      const wait = yield* clock.nextWait;

      yield* run(goTo("inicio"));

      const moved = [...idsBetween(1, 9), ...idsBetween(11, 70), idOf(10)];
      const restarted = yield* run(MoreTransactions.make({}));

      expect(idsOf(restarted.feedRows)).toStrictEqual(moved.slice(0, 50));

      const complete = yield* run(MoreTransactions.make({}));

      expect(idsOf(complete.feedRows)).toStrictEqual(moved);

      yield* clock.pass(wait);
      yield* until(allSaved);
      yield* run(RefreshDashboard.make({}));

      const settled = yield* run(MoreTransactions.make({}));

      expect(idsOf(settled.feedRows)).toStrictEqual(moved);
    })
  );

  it.effect("keeps a saved correction in Inicio when the reloads around it fail", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, observed } = yield* openMovimientos();

      yield* run(goTo("inicio"));

      const before = yield* network.hold(list, unavailable);
      const after = yield* network.hold(list, unavailable);
      const reloading = yield* Effect.forkChild(run(RefreshDashboard.make({})));

      yield* before.asked;
      yield* correct(2, { counterparty: "Hamburguesas" });
      yield* until(allSaved);
      yield* before.release;
      yield* after.asked;
      yield* after.release;
      yield* Fiber.join(reloading);

      const { feed, feedRows } = yield* observed;

      expect(namesOf(feedRows)[1]).toBe("Hamburguesas");
      expect(feed).toMatchObject({ refreshFailed: true });
    })
  );
});

describe("deleting a Transaction", () => {
  const openDeletion = Effect.fnUntraced(function* (
    options: Parameters<typeof openMovimientos>[0] = {}
  ) {
    const app = yield* openMovimientos(options);

    yield* app.run(OpenCorrection.make({ id: idOf(2) }));

    const asked = yield* app.run(AskDeletion.make({}));

    return { ...app, asked };
  });

  const questionOf = (state: Pick<AppState, "corrections">): Option.Option<string> =>
    Option.flatMap(state.corrections.open, ({ question }) => question);

  it.effect("asks first, stays open while the server does not answer, and deletes on retry", () =>
    Effect.gen(function* () {
      const { run, network, asked, saved } = yield* openDeletion();

      expect(questionOf(asked)).toStrictEqual(Option.some("Delete"));

      const refused = yield* run(refuse);

      expect(refused.route).toStrictEqual(Correccion.make({}));
      expect(questionOf(refused)).toStrictEqual(Option.none());
      expect(network.sent(deleting(2))).toBe(0);

      network.answerAll(deleting(2), unavailable);
      yield* run(AskDeletion.make({}));

      const failed = yield* run(accept);

      expect(network.sent(deleting(2))).toBe(4);
      expect(failed.route).toStrictEqual(Correccion.make({}));
      expect(questionOf(failed)).toStrictEqual(Option.some("DeletionFailed"));
      expect(failed.corrections.confirmed.count).toBe(0);
      expect(namesOf(failed.historyRows)).toContain("El Corral");

      network.answerNormally();

      const totals = yield* network.hold("GET /transactions/totals");
      const deleted = yield* run(accept);

      yield* totals.asked;
      yield* totals.release;

      const left = ["Acme S.A.", "Crepes & Waffles", "Éxito", "Cabify"];

      expect(deleted.route).toStrictEqual(routeNamed("movimientos"));
      expect(deleted.corrections).toMatchObject({
        open: Option.none(),
        confirmed: { outcome: "Deleted", count: 1 },
      });
      expect(namesOf(deleted.historyRows)).toStrictEqual(left);
      expect(namesOf(deleted.feedRows)).toStrictEqual(left);
      expect(saved(2)).toStrictEqual([]);

      const refreshed = yield* run(RefreshDashboard.make({}));

      expect(namesOf(refreshed.historyRows)).toStrictEqual(left);
    })
  );

  it.effect("counts as deleted what the server had already deleted without answering", () =>
    Effect.gen(function* () {
      const { run, network, saved } = yield* openDeletion();

      network.answerAll(deleting(2), appliedYetUnavailable);

      const failed = yield* run(accept);

      expect(questionOf(failed)).toStrictEqual(Option.some("DeletionFailed"));
      expect(saved(2)).toStrictEqual([]);

      network.answerNormally();

      const deleted = yield* run(accept);

      expect(deleted.route).toStrictEqual(routeNamed("movimientos"));
      expect(deleted.corrections.confirmed).toStrictEqual({ outcome: "Deleted", count: 1 });
      expect(namesOf(deleted.historyRows)).not.toContain("El Corral");
    })
  );

  it.effect("tells a refusal from no answer and sends it once", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openDeletion();

      network.answerAll(deleting(2), refusedAsInvalid);

      const refused = yield* run(accept);

      expect(questionOf(refused)).toStrictEqual(Option.some("DeletionRefused"));
      expect(refused.route).toStrictEqual(Correccion.make({}));
      expect(network.sent(deleting(2))).toBe(1);
    })
  );

  it.effect("ignores edits and saving while it deletes", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openMovimientos();
      const { asked, release } = yield* network.hold(deleting(2));

      yield* run(OpenCorrection.make({ id: idOf(2) }));
      yield* run(EditDraft.make({ changes: { notes: "Con Laura y Juan" } }));
      yield* run(AskDeletion.make({}));

      const answered = yield* Effect.forkChild(run(accept));

      yield* asked;
      yield* run(EditDraft.make({ changes: { notes: "Con Juan" } }));

      const busy = yield* run(SaveCorrection.make({}));

      expect(questionOf(busy)).toStrictEqual(Option.some("Deleting"));
      expect(openedCorrection(busy)).toMatchObject({ draft: { notes: "Con Laura y Juan" } });
      expect(busy.corrections).toMatchObject({ sent: [], confirmed: { count: 0 } });
      expect(busy.route).toStrictEqual(Correccion.make({}));

      yield* release;

      const deleted = yield* Fiber.join(answered);

      expect(network.sent(deleting(2))).toBe(1);
      expect(network.sent(saving(2))).toBe(0);
      expect(deleted.route).toStrictEqual(routeNamed("movimientos"));
    })
  );

  it.effect("leaves open another correction when a late deletion ends", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openDeletion();
      const { asked, release } = yield* network.hold(deleting(2));
      const answered = yield* Effect.forkChild(run(accept));

      yield* asked;
      yield* run(goTo("movimientos"));
      yield* run(OpenCorrection.make({ id: idOf(3) }));
      yield* release;

      const deleted = yield* Fiber.join(answered);

      expect(deleted.route).toStrictEqual(Correccion.make({}));
      expect(openedCorrection(deleted)).toMatchObject({
        transaction: { id: idOf(3) },
        question: Option.none(),
      });
      expect(idsOf(deleted.historyRows)).toStrictEqual([1, 3, 4, 5].map(idOf));
    })
  );

  it.effect("does not send a deletion again in the WebSession that follows", () =>
    Effect.gen(function* () {
      const { run, network, clock, saved } = yield* openDeletion({ waits: "Held" });

      network.answerNext(deleting(2), unavailable);

      const answered = yield* Effect.forkChild(run(accept));

      yield* clock.nextWait;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "alice" }));
      yield* clock.pass("10 seconds");
      yield* Fiber.join(answered);

      expect(network.sent(deleting(2))).toBe(1);
      expect(saved(2)).toMatchObject([{ revision: 0 }]);
    })
  );
});
