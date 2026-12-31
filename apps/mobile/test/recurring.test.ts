import { describe, expect, it } from "@effect/vitest";
import { type RecurringDocument, categoryIds, projectRecurringMonth } from "@fidy/server/client";
import { Array as Arr, BigDecimal, DateTime, Effect, Option } from "effect";
import { type AppCommand, type AppState, Login, Logout, State } from "@/commands/catalog";
import {
  AnswerDetected,
  ChangeRecurringMonth,
  EditRecurring,
  HideRecurringFailure,
  MarkPayment,
  OpenRecurringForm,
  OpenRecurringWindow,
  PickRecurringDay,
  type RecurringDraftChanges,
  type RecurringEntry,
  RecurringFailed,
  type RecurringView,
  RetryRecurringEdit,
  SaveRecurring,
  StopRecurring,
  UndoRecurringEdit,
  UnmarkPayment,
} from "@/features/recurring/contract";
import type { SessionFailure } from "@/session/contract";
import type { Observed } from "./local-app";
import { idOf, movement } from "./fixtures";
import { goTo } from "./moves";
import { appliedYetUnavailable, normally, refusedAsInvalid, unavailable } from "./network";
import { type Opening, openApp } from "./open-app";
import {
  detectedSeries,
  planIdOf,
  plannedPayment,
  seriesIdOf,
  servedRecurring,
} from "./served-recurring";

const usualRecurring = servedRecurring({
  plans: [
    plannedPayment({
      index: 1,
      name: "Arriendo",
      amount: "1650000",
      firstDate: "2026-01-05",
      categoryId: categoryIds.vivienda,
    }),
    plannedPayment({
      index: 2,
      name: "Enel",
      amount: "95000",
      amountMode: "estimated",
      firstDate: "2026-01-31",
      categoryId: categoryIds.servicios,
    }),
    plannedPayment({
      index: 3,
      name: "Acme S.A.",
      amount: "4800000",
      kind: "income",
      firstDate: "2026-01-18",
    }),
  ],
  series: [
    detectedSeries({
      index: 1,
      name: "Netflix",
      amount: "44900",
      last: "2026-03-17",
      categoryId: categoryIds.entretenimiento,
    }),
  ],
});

const openRecurrentes = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({ recurring: usualRecurring, ...opening });

  yield* app.run(State.make({}));

  return { ...app, opened: yield* app.run(goTo("recurrentes")) };
});

const viewOf = ({ recurringView }: Pick<AppState, "recurringView">): RecurringView =>
  Option.getOrThrow(recurringView);

const namesIn = ({ days }: RecurringView): ReadonlyArray<string> =>
  days.flatMap(({ entries }) => entries).map(({ name }) => name);

const editing = "POST /recurring-plans/edits";

const rent = `${planIdOf(1)} 2026-03-05`;

const statusIn = (
  state: Pick<AppState, "recurringView">,
  name: string
): ReadonlyArray<RecurringEntry["status"]> =>
  viewOf(state)
    .days.flatMap(({ entries }) => entries)
    .flatMap((entry) => (entry.name === name ? [entry.status] : []));

const factsIn = ({
  recurringWindowView,
}: Pick<AppState, "recurringWindowView">): ReadonlyArray<ReadonlyArray<string>> =>
  Option.getOrThrow(recurringWindowView).facts.map(({ label, value }) => [label, value]);

const isSaved = ({ recurringEditing: { sent } }: Observed): boolean => sent.length === 0;

const hasFailed = ({ recurringEditing: { sent } }: Observed): boolean =>
  sent.some(({ status }) => status === "Failed");

const haveAllFailed = ({ recurringEditing: { sent } }: Observed): boolean =>
  sent.every(({ status }) => status === "Failed");

const confirmNetflix = AnswerDetected.make({ series: seriesIdOf(1), confirmed: true });

const rentMark: RecurringDocument["fulfillments"][number] = {
  id: idOf(70),
  planId: planIdOf(1),
  date: "2026-03-05",
  money: { amount: BigDecimal.make(1650000n, 0), currency: "COP" },
  actualDate: "2026-03-05",
  settled: true,
};

const rentPaidBy = (transactionId: string): RecurringDocument["fulfillments"][number] => ({
  ...rentMark,
  transactionId,
});

const withMark = (mark: RecurringDocument["fulfillments"][number]): Opening["recurring"] => ({
  ...usualRecurring,
  document: { ...usualRecurring.document, fulfillments: [mark] },
});

const twoRents = [
  movement({ index: 1, amount: "1650000", counterparty: "Arriendo" }),
  movement({ index: 2, amount: "1700000", counterparty: "Arriendo" }),
];

const rentPaidInPart = {
  ...usualRecurring,
  document: {
    ...usualRecurring.document,
    fulfillments: [
      {
        ...rentMark,
        money: { amount: BigDecimal.make(650000n, 0), currency: "COP" as const },
        settled: false,
      },
    ],
  },
};

const rentMatches = projectRecurringMonth({
  document: usualRecurring.document,
  month: "2026-03",
  now: DateTime.makeUnsafe("2026-03-18T15:00:00.000Z"),
})
  .filter(({ planId }) => planId === planIdOf(1))
  .map((item) => ({
    item,
    fact: {
      id: idOf(50),
      money: rentMark.money,
      date: "2026-03-05",
      direction: "outflow" as const,
      categoryId: categoryIds.vivienda,
    },
  }));

const payRent = MarkPayment.make({ key: rent, transaction: Option.none() });

describe("Recurrentes", () => {
  it.effect("lists the payments and the detected ones of the month by day", () =>
    Effect.gen(function* () {
      const { opened } = yield* openRecurrentes();

      expect(viewOf(opened)).toMatchObject({
        month: "Marzo de 2026",
        totals: [{ currency: "COP", pending: "COP 1.745.000,00", paid: "COP 0,00" }],
        days: [
          {
            label: "5 de mar.",
            entries: [{ name: "Arriendo", amount: "−COP 1.650.000,00", status: "unconfirmed" }],
          },
          { label: "Ayer", entries: [{ name: "Netflix", status: "detected" }] },
          {
            label: "Hoy",
            entries: [{ name: "Acme S.A.", amount: "+COP 4.800.000,00", status: "upcoming" }],
          },
          {
            label: "31 de mar.",
            entries: [{ name: "Enel", status: "upcoming", approximate: true }],
          },
        ],
        hasDetected: true,
      });
    })
  );

  it.effect("keeps a payment of the 31st on the last day of a shorter month", () =>
    Effect.gen(function* () {
      const { run } = yield* openRecurrentes();
      const april = viewOf(yield* run(ChangeRecurringMonth.make({ offset: 1 })));

      expect(april.month).toBe("Abril de 2026");
      expect(april.days.map(({ day }) => day)).toStrictEqual([
        "2026-04-05",
        "2026-04-17",
        "2026-04-18",
        "2026-04-30",
      ]);
    })
  );

  it.effect("does not show a detected one before its latest charge", () =>
    Effect.gen(function* () {
      const { run } = yield* openRecurrentes();
      const february = viewOf(yield* run(ChangeRecurringMonth.make({ offset: -1 })));

      expect(namesIn(february)).toStrictEqual(["Arriendo", "Acme S.A.", "Enel"]);
    })
  );

  it.effect("says that the month could not be read", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openRecurrentes();

      network.answerAll("GET /recurring-plans", unavailable);

      const failed = yield* run(ChangeRecurringMonth.make({ offset: 1 }));

      expect(failed.recurring).toStrictEqual(RecurringFailed.make({ month: "2026-04" }));
      expect(failed.recurringView).toStrictEqual(Option.none());
    })
  );

  it.effect("confirms a detected one, already paid on its latest charge", () =>
    Effect.gen(function* () {
      const { run, until, accounts, network } = yield* openRecurrentes({ waits: "Held" });
      const confirmed = yield* run(confirmNetflix);

      expect(statusIn(confirmed, "Netflix")).toStrictEqual(["completed"]);
      expect(viewOf(confirmed).hasDetected).toBe(false);
      expect(network.sent(editing)).toBe(0);
      expect(accounts.alice.recurring.document.plans).toHaveLength(3);

      yield* run(payRent);
      yield* until(({ recurringEditing: { sent } }) => sent.length === 1);

      const { plans, suggestions } = accounts.alice.recurring.document;

      expect(plans.at(-1)?.revisions[0].plan).toMatchObject({
        name: "Netflix",
        counterparty: "Netflix",
        firstDate: "2026-03-17",
        categoryId: categoryIds.entretenimiento,
      });
      expect(suggestions).toMatchObject([{ seriesId: seriesIdOf(1), disposition: "linked" }]);
    })
  );

  it.effect("sends nothing when an edit is undone within four seconds", () =>
    Effect.gen(function* () {
      const { run, clock, network } = yield* openRecurrentes({ waits: "Held" });

      yield* run(AnswerDetected.make({ series: seriesIdOf(1), confirmed: false }));
      yield* clock.pass("3 seconds");

      const undone = yield* run(UndoRecurringEdit.make({}));

      yield* clock.pass("10 seconds");

      expect(statusIn(undone, "Netflix")).toStrictEqual(["detected"]);
      expect(network.sent(editing)).toBe(0);
    })
  );

  it.effect("marks a payment and removes its mark", () =>
    Effect.gen(function* () {
      const { run, until, accounts } = yield* openRecurrentes();
      const paid = yield* run(payRent);

      expect(statusIn(paid, "Arriendo")).toStrictEqual(["completed"]);
      expect(viewOf(paid).totals).toMatchObject([
        { pending: "COP 95.000,00", paid: "COP 1.650.000,00" },
      ]);

      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
        { planId: planIdOf(1), date: "2026-03-05", actualDate: "2026-03-18", settled: true },
      ]);

      const unmarked = yield* run(UnmarkPayment.make({ key: rent }));

      expect(statusIn(unmarked, "Arriendo")).toStrictEqual(["unconfirmed"]);

      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
    })
  );

  it.effect("offers the Transactions that may have paid it, the one of that name first", () =>
    Effect.gen(function* () {
      const paidAt = "2026-03-06T15:00:00.000Z";

      const { run, until, accounts } = yield* openRecurrentes({
        transactions: [
          movement({ index: 1, amount: "20000", counterparty: "Éxito" }),
          movement({ index: 2, amount: "1700000", counterparty: "ARRIENDO", occurredAt: paidAt }),
          movement({ index: 3, amount: "10", currency: "USD", counterparty: "Arriendo" }),
          movement({ index: 4, direction: "inflow", counterparty: "Arriendo" }),
          movement({ index: 5, counterparty: "Arriendo", occurredAt: "2026-02-10T15:00:00.000Z" }),
          movement({ index: 6, counterparty: "Arriendo", occurredAt: "2026-02-20T15:00:00.000Z" }),
        ],
      });

      const asked = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
      );

      expect(asked.recurringEditing.candidates.map(({ id }) => id)).toStrictEqual([
        idOf(2),
        idOf(6),
        idOf(1),
      ]);

      const paid = yield* run(MarkPayment.make({ key: rent, transaction: Option.some(idOf(2)) }));

      expect(viewOf(paid).totals).toMatchObject([{ paid: "COP 1.700.000,00" }]);
      expect(paid.recurringEditing.opened).toStrictEqual(Option.none());

      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
        { actualDate: "2026-03-06", transactionId: idOf(2) },
      ]);
    })
  );

  it.effect("says when each one repeats, and which Transaction paid it", () =>
    Effect.gen(function* () {
      const { run, until } = yield* openRecurrentes({
        transactions: [movement({ index: 1, amount: "1700000", counterparty: "Inmobiliaria" })],
      });

      const open = (window: "detected" | "payment" | "mark", key: string): AppCommand =>
        OpenRecurringWindow.make({ opened: Option.some({ window, key }) });

      const detected = yield* run(open("detected", seriesIdOf(1)));

      expect(factsIn(detected)).toStrictEqual([
        ["Se repite", "Cada mes, el 17"],
        ["Primer cobro", "5 de dic. de 2025"],
        ["Último cobro", "Ayer"],
      ]);

      const unpaid = yield* run(open("payment", rent));

      expect(unpaid.recurringWindowView).toMatchObject(
        Option.some({ amount: "COP 1.650.000,00", canMark: true, marksWithoutTransaction: true })
      );
      expect(factsIn(unpaid)).toStrictEqual([
        ["Fecha", "5 de mar."],
        ["Se repite", "Cada mes, el 5"],
        ["Estado", "Sin confirmar"],
      ]);

      yield* run(open("mark", rent));
      yield* run(MarkPayment.make({ key: rent, transaction: Option.some(idOf(1)) }));
      yield* until(isSaved);
      yield* run(goTo("recurrentes"));

      expect(factsIn(yield* run(open("payment", rent))).slice(2)).toStrictEqual([
        ["Estado", "Completado"],
        ["Movimiento", "Inmobiliaria, Hoy"],
      ]);
    })
  );

  it.effect("stops from today on and keeps what already passed", () =>
    Effect.gen(function* () {
      const { run, until } = yield* openRecurrentes();

      yield* run(StopRecurring.make({ key: rent }));

      const stopped = yield* until(isSaved);

      expect(statusIn(stopped, "Arriendo")).toStrictEqual(["unconfirmed"]);
      expect(namesIn(viewOf(yield* run(ChangeRecurringMonth.make({ offset: 1 }))))).toStrictEqual([
        "Netflix",
        "Acme S.A.",
        "Enel",
      ]);
    })
  );

  it.effect("keeps showing an edit whose answer was lost and applies it once when retried", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openRecurrentes();

      network.answerNext(editing, appliedYetUnavailable);
      network.answerAll(editing, unavailable);
      yield* run(payRent);

      const failed = yield* until(hasFailed);

      expect(statusIn(failed, "Arriendo")).toStrictEqual(["unsaved"]);

      network.answerNormally();

      expect(statusIn(yield* run(RetryRecurringEdit.make({})), "Arriendo")).toStrictEqual([
        "completed",
      ]);

      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toHaveLength(1);
    })
  );

  it.effect("saves an edit made over a document that another client changed", () =>
    Effect.gen(function* () {
      const { run, until, accounts } = yield* openRecurrentes();
      const { document } = accounts.alice.recurring;

      accounts.alice.recurring = {
        ...accounts.alice.recurring,
        document: { ...document, revision: document.revision + 1 },
      };

      yield* run(payRent);
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toHaveLength(1);
    })
  );

  it.effect("marks once a payment whose first mark failed, even after retrying both", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openRecurrentes();

      network.answerAll(editing, unavailable);
      yield* run(payRent);
      yield* until(hasFailed);
      network.answerNormally();
      yield* run(payRent);
      yield* run(RetryRecurringEdit.make({}));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toHaveLength(1);
    })
  );

  it.effect("follows a detected one once when confirming it failed and was repeated", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openRecurrentes();

      network.answerAll(editing, unavailable);
      yield* run(confirmNetflix);
      yield* until(hasFailed);
      network.answerNormally();
      yield* run(confirmNetflix);
      yield* run(RetryRecurringEdit.make({}));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.plans).toHaveLength(4);
    })
  );

  it.effect("adds nothing to what another client already marked, followed or stopped", () =>
    Effect.gen(function* () {
      const { run, until, accounts } = yield* openRecurrentes();
      const { document } = accounts.alice.recurring;

      const netflix = plannedPayment({
        index: 9,
        name: "Netflix",
        amount: "44900",
        firstDate: "2026-03-17",
      });

      const changed: RecurringDocument = {
        ...document,
        revision: document.revision + 1,
        plans: [
          ...document.plans.map((plan) =>
            plan.id === planIdOf(3) ? { ...plan, stoppedOn: "2026-03-10" } : plan
          ),
          netflix,
        ],
        fulfillments: [rentMark],
        suggestions: [{ seriesId: seriesIdOf(1), disposition: "linked", planId: planIdOf(9) }],
      };

      accounts.alice.recurring = {
        ...accounts.alice.recurring,
        document: changed,
      };

      yield* run(payRent);
      yield* run(confirmNetflix);
      yield* run(StopRecurring.make({ key: `${planIdOf(3)} 2026-03-18` }));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document).toStrictEqual(changed);
    })
  );

  it.effect("marks again a payment whose Transaction no longer matches its mark", () =>
    Effect.gen(function* () {
      const { document } = usualRecurring;

      const { run, until, accounts } = yield* openRecurrentes({
        recurring: {
          ...usualRecurring,
          invalid: [idOf(70)],
          document: { ...document, fulfillments: [{ ...rentMark, transactionId: idOf(50) }] },
        },
      });

      yield* run(payRent);

      const saved = yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toHaveLength(1);
      expect(statusIn(saved, "Arriendo")).toStrictEqual(["completed"]);
    })
  );

  it.effect("says how much is left of a payment made in part, and marks the rest", () =>
    Effect.gen(function* () {
      const { run, until, accounts } = yield* openRecurrentes({ recurring: rentPaidInPart });

      const open = OpenRecurringWindow.make({
        opened: Option.some({ window: "payment", key: rent }),
      });

      const opened = yield* run(open);

      expect(statusIn(opened, "Arriendo")).toStrictEqual(["partial"]);
      expect(factsIn(opened)).toStrictEqual([
        ["Fecha", "5 de mar."],
        ["Se repite", "Cada mes, el 5"],
        ["Estado", "Parcial"],
        ["Falta", "COP 1.000.000,00"],
      ]);
      expect(opened.recurringWindowView).toMatchObject(
        Option.some({
          amount: "COP 1.650.000,00",
          canMark: true,
          canUnmark: true,
          takesTransaction: false,
        })
      );

      yield* run(payRent);

      const saved = yield* until(isSaved);

      expect(statusIn(saved, "Arriendo")).toStrictEqual(["completed"]);
      expect(viewOf(saved).totals).toMatchObject([{ paid: "COP 1.650.000,00" }]);
      expect(accounts.alice.recurring.document.fulfillments).toHaveLength(2);
      expect((yield* run(open)).recurringWindowView).toMatchObject(Option.some({ canMark: false }));
    })
  );

  it.effect("links a second Transaction to a payment whose first part had one", () =>
    Effect.gen(function* () {
      const { document } = rentPaidInPart;

      const { run, until } = yield* openRecurrentes({
        recurring: {
          ...rentPaidInPart,
          document: {
            ...document,
            fulfillments: document.fulfillments.map((each) => ({
              ...each,
              transactionId: idOf(1),
            })),
          },
        },
        transactions: [
          movement({ index: 1, amount: "650000", counterparty: "Arriendo" }),
          movement({ index: 2, amount: "1000000", counterparty: "Arriendo" }),
        ],
      });

      const asked = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
      );

      expect(asked.recurringWindowView).toMatchObject(Option.some({ takesTransaction: true }));
      expect(asked.recurringEditing.candidates.map(({ id }) => id)).toStrictEqual([idOf(2)]);

      yield* run(MarkPayment.make({ key: rent, transaction: Option.some(idOf(2)) }));

      expect(viewOf(yield* until(isSaved)).totals).toMatchObject([{ paid: "COP 1.650.000,00" }]);
    })
  );

  it.effect.each([true, false])("knows whether every match was found (%s)", (matchesComplete) =>
    Effect.gen(function* () {
      const { opened } = yield* openRecurrentes({
        recurring: { ...usualRecurring, matchesComplete },
      });

      expect(viewOf(opened).mayMissPayments).toBe(!matchesComplete);
    })
  );

  it.effect("does not retry the mark of a payment that Fidy matched meanwhile", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openRecurrentes();

      network.answerAll(editing, unavailable);
      yield* run(payRent);
      yield* until(hasFailed);
      network.answerNormally();

      accounts.alice.recurring = { ...accounts.alice.recurring, matches: rentMatches };

      const refreshed = yield* run(goTo("recurrentes"));

      expect(statusIn(refreshed, "Arriendo")).toStrictEqual(["completed"]);

      yield* run(RetryRecurringEdit.make({}));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
    })
  );

  it.effect.each([Option.none(), Option.some(idOf(50))])(
    "pays once a payment that Fidy matched after the month was read (%o)",
    (transaction) =>
      Effect.gen(function* () {
        const { run, until, accounts } = yield* openRecurrentes({
          transactions: [
            movement({
              index: 50,
              amount: "1650000",
              counterparty: "Arriendo",
              occurredAt: "2026-03-05T15:00:00.000Z",
            }),
          ],
        });

        yield* run(
          OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
        );
        accounts.alice.recurring = { ...accounts.alice.recurring, matches: rentMatches };
        yield* run(MarkPayment.make({ key: rent, transaction }));
        yield* until((state) => isSaved(state) || hasFailed(state));

        const read = yield* run(goTo("recurrentes"));

        expect(isSaved(read)).toBe(true);
        expect(statusIn(read, "Arriendo")).toStrictEqual(["completed"]);
        expect(viewOf(read).totals).toMatchObject([{ paid: "COP 1.650.000,00" }]);
        expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
      })
  );

  it.effect.each(["still there", "removed on the web"])(
    "offers again the Transaction of a mark that is no longer valid, %s",
    (place) =>
      Effect.gen(function* () {
        const { run, until, accounts } = yield* openRecurrentes({
          recurring: { ...withMark(rentPaidBy(idOf(2))), invalid: [rentMark.id] },
          transactions: twoRents,
        });

        const asked = yield* run(
          OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
        );

        expect(asked.recurringEditing.candidates.map(({ id }) => id)).toContain(idOf(2));

        if (place === "removed on the web") {
          accounts.alice.recurring = { ...usualRecurring, invalid: [] };
        }

        yield* run(MarkPayment.make({ key: rent, transaction: Option.some(idOf(2)) }));

        const saved = yield* until((state) => isSaved(state) || hasFailed(state));

        expect(statusIn(saved, "Arriendo")).toStrictEqual(["completed"]);
        expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
          { transactionId: idOf(2), money: { amount: BigDecimal.make(1700000n, 0) } },
        ]);
      })
  );

  it.effect("ends without failing when another client already removed the mark", () =>
    Effect.gen(function* () {
      const { run, until, accounts } = yield* openRecurrentes({
        recurring: {
          ...usualRecurring,
          document: { ...usualRecurring.document, fulfillments: [rentMark] },
        },
      });

      const { document } = accounts.alice.recurring;

      accounts.alice.recurring = {
        ...accounts.alice.recurring,
        document: { ...document, revision: document.revision + 1, fulfillments: [] },
      };

      yield* run(UnmarkPayment.make({ key: rent }));

      const settled = yield* until((state) => isSaved(state) || hasFailed(state));

      expect(isSaved(settled)).toBe(true);
    })
  );

  it.effect.each([
    "X",
    "Cooperativa Multiactiva de Transportadores y Comerciantes del Suroccidente Colombiano",
  ])("offers Transactions for a payment named %s", (name) =>
    Effect.gen(function* () {
      const { run } = yield* openRecurrentes({
        recurring: servedRecurring({
          plans: [plannedPayment({ index: 1, name, amount: "1650000", firstDate: "2026-01-05" })],
        }),
        transactions: [
          movement({ index: 1, counterparty: name, occurredAt: "2026-03-05T15:00:00.000Z" }),
        ],
      });

      const asked = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
      );

      expect(asked.recurringEditing).toMatchObject({
        readingCandidates: "Idle",
        candidates: [{ id: idOf(1) }],
      });
    })
  );

  it.effect("offers the Transactions of that name closest to an old payment", () =>
    Effect.gen(function* () {
      const days = ["01-09", "01-16", "01-23", "01-30", "02-06", "02-13", "02-20", "02-27"];

      const { run } = yield* openRecurrentes({
        recurring: servedRecurring({
          plans: [
            plannedPayment({
              index: 1,
              name: "Aseo",
              amount: "80000",
              frequency: "weekly",
              firstDate: "2026-01-02",
            }),
          ],
        }),
        transactions: days.map((day, index) =>
          movement({ index, counterparty: "Aseo", occurredAt: `2026-${day}T15:00:00.000Z` })
        ),
      });

      yield* run(ChangeRecurringMonth.make({ offset: -2 }));

      const asked = yield* run(
        OpenRecurringWindow.make({
          opened: Option.some({ window: "mark", key: `${planIdOf(1)} 2026-01-09` }),
        })
      );

      expect(asked.recurringEditing.candidates.map(({ id }) => id)).toStrictEqual(
        [5, 4, 3, 2, 1, 0].map(idOf)
      );
    })
  );

  it.effect("offers none instead of Transactions that paid the later weeks", () =>
    Effect.gen(function* () {
      const weeks = ["01-02", "01-09", "01-16", "01-23", "01-30", "02-06", "02-13", "02-20"];

      const { document } = servedRecurring({
        plans: [
          plannedPayment({
            index: 1,
            name: "Aseo",
            amount: "80000",
            frequency: "weekly",
            firstDate: "2025-12-26",
          }),
        ],
      });

      const now = DateTime.makeUnsafe("2026-03-18T15:00:00.000Z");

      const matches = ["2026-01", "2026-02"]
        .flatMap((month) => projectRecurringMonth({ document, month, now }))
        .slice(0, weeks.length)
        .map((item, index) => ({
          item,
          fact: {
            id: idOf(index),
            money: rentMark.money,
            date: item.date,
            direction: "outflow" as const,
            categoryId: categoryIds.vivienda,
          },
        }));

      const { run } = yield* openRecurrentes({
        recurring: { ...usualRecurring, document, matches, series: [] },
        transactions: weeks.map((day, index) =>
          movement({ index, counterparty: "Aseo", occurredAt: `2026-${day}T15:00:00.000Z` })
        ),
      });

      yield* run(ChangeRecurringMonth.make({ offset: -3 }));

      const asked = yield* run(
        OpenRecurringWindow.make({
          opened: Option.some({ window: "mark", key: `${planIdOf(1)} 2025-12-26` }),
        })
      );

      expect(asked.recurringEditing.candidates).toStrictEqual([]);
    })
  );

  it.effect("cannot remove the mark of a detected one that is still being confirmed", () =>
    Effect.gen(function* () {
      const { run, clock, until, network } = yield* openRecurrentes({ waits: "Held" });
      const confirmed = yield* run(confirmNetflix);

      const { key } = Option.getOrThrow(
        Arr.findFirst(
          viewOf(confirmed).days.flatMap(({ entries }) => entries),
          ({ name }) => name === "Netflix"
        )
      );

      const opened = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "payment", key }) })
      );

      expect(opened.recurringWindowView).toMatchObject(Option.some({ canUnmark: false }));

      yield* run(UnmarkPayment.make({ key }));
      yield* clock.pass("4 seconds");
      yield* until(isSaved);

      expect(network.sent(editing)).toBe(1);
    })
  );

  it.effect("offers to stop only what is still followed", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* openRecurrentes();

      const open = OpenRecurringWindow.make({
        opened: Option.some({ window: "payment", key: rent }),
      });

      expect((yield* run(open)).recurringWindowView).toMatchObject(Option.some({ canStop: true }));

      yield* run(StopRecurring.make({ key: rent }));
      yield* until(isSaved);

      expect((yield* run(open)).recurringWindowView).toMatchObject(Option.some({ canStop: false }));

      yield* run(StopRecurring.make({ key: rent }));
      yield* until(isSaved);

      expect(network.sent(editing)).toBe(1);
    })
  );

  it.effect("finds the Transaction of that name behind many newer ones", () =>
    Effect.gen(function* () {
      const newer = Array.from({ length: 55 }, (_, index) =>
        movement({ index: index + 1, amount: "1000", counterparty: "Café" })
      );

      const { run } = yield* openRecurrentes({
        transactions: [
          ...newer,
          movement({ index: 90, counterparty: "Arriendo", occurredAt: "2026-03-05T15:00:00.000Z" }),
        ],
      });

      const asked = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
      );

      expect(asked.recurringEditing.candidates[0]?.id).toBe(idOf(90));
      expect(asked.recurringEditing.candidates).toHaveLength(6);
    })
  );

  it.effect("offers for an old payment the Transactions of its days, not the newest ones", () =>
    Effect.gen(function* () {
      const newer = Array.from({ length: 55 }, (_, index) =>
        movement({ index: index + 1, amount: "1000", counterparty: "Café" })
      );

      const { run } = yield* openRecurrentes({
        transactions: [
          ...newer,
          movement({
            index: 91,
            counterparty: "Inmobiliaria",
            occurredAt: "2026-01-06T15:00:00.000Z",
          }),
        ],
      });

      yield* run(ChangeRecurringMonth.make({ offset: -2 }));

      const asked = yield* run(
        OpenRecurringWindow.make({
          opened: Option.some({ window: "mark", key: `${planIdOf(1)} 2026-01-05` }),
        })
      );

      expect(asked.recurringEditing.candidates.map(({ id }) => id)).toStrictEqual([idOf(91)]);
    })
  );

  it.effect("removes the mark of a payment that Fidy matched, also when the month changes", () =>
    Effect.gen(function* () {
      const { run, until, accounts } = yield* openRecurrentes({
        recurring: { ...usualRecurring, matches: rentMatches },
        waits: "Held",
      });

      const unmarked = yield* run(UnmarkPayment.make({ key: rent }));

      expect(statusIn(unmarked, "Arriendo")).toStrictEqual(["unconfirmed"]);

      yield* run(ChangeRecurringMonth.make({ offset: 1 }));
      yield* run(AnswerDetected.make({ series: seriesIdOf(1), confirmed: false }));
      yield* until(({ recurringEditing: { sent } }) => sent.length === 1);

      expect(accounts.alice.recurring.document.excludedTransactionIds).toStrictEqual([idOf(50)]);
    })
  );

  it.effect.each([
    { lost: "before", fails: unavailable },
    { lost: "after", fails: appliedYetUnavailable },
  ])("removes a mark whose own save failed $lost the server applied it", ({ fails }) =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openRecurrentes();
      const held = yield* network.hold(editing, fails);

      network.answerAll(editing, unavailable);
      yield* run(payRent);
      yield* held.asked;
      yield* run(UnmarkPayment.make({ key: rent }));
      yield* held.release;
      yield* until((state) => haveAllFailed(state) && hasFailed(state));
      network.answerNormally();
      yield* run(RetryRecurringEdit.make({}));

      const saved = yield* until(isSaved);

      expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
      expect(statusIn(saved, "Arriendo")).toStrictEqual(["unconfirmed"]);
    })
  );

  it.effect("stops a detected one whose confirmation failed first", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openRecurrentes();
      const held = yield* network.hold(editing, unavailable);

      network.answerAll(editing, unavailable);

      const confirmed = yield* run(confirmNetflix);

      const { key } = Option.getOrThrow(
        Arr.findFirst(
          viewOf(confirmed).days.flatMap(({ entries }) => entries),
          ({ name }) => name === "Netflix"
        )
      );

      yield* held.asked;
      yield* run(StopRecurring.make({ key }));
      yield* held.release;
      yield* until((state) => haveAllFailed(state) && hasFailed(state));
      network.answerNormally();
      yield* run(RetryRecurringEdit.make({}));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.plans.at(-1)).toMatchObject({
        stoppedOn: "2026-03-18",
      });
    })
  );

  it.effect.each(["unread", "read"] as const)(
    "pays only what is left when a part was recorded on the web (%s) meanwhile",
    (part) =>
      Effect.gen(function* () {
        const { run, clock, until, accounts } = yield* openRecurrentes({ waits: "Held" });
        const { document } = accounts.alice.recurring;

        yield* run(payRent);

        accounts.alice.recurring = {
          ...accounts.alice.recurring,
          document: {
            ...document,
            revision: document.revision + 1,
            fulfillments: rentPaidInPart.document.fulfillments,
          },
        };

        if (part === "read") yield* run(goTo("recurrentes"));

        yield* clock.pass("4 seconds");

        expect(viewOf(yield* until(isSaved)).totals).toMatchObject([{ paid: "COP 1.650.000,00" }]);
      })
  );

  it.effect("completes an approximate payment whose part already reached its amount", () =>
    Effect.gen(function* () {
      const energy = `${planIdOf(2)} 2026-03-31`;
      const money = { amount: BigDecimal.make(100000n, 0), currency: "COP" as const };

      const { run, until, accounts } = yield* openRecurrentes({
        recurring: {
          ...usualRecurring,
          document: {
            ...usualRecurring.document,
            fulfillments: [
              { ...rentMark, planId: planIdOf(2), date: "2026-03-31", money, settled: false },
            ],
          },
        },
      });

      const opened = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "payment", key: energy }) })
      );

      expect(opened.recurringWindowView).toMatchObject(
        Option.some({ canMark: true, takesTransaction: false })
      );

      yield* run(MarkPayment.make({ key: energy, transaction: Option.none() }));

      expect(statusIn(yield* until(isSaved), "Enel")).toStrictEqual(["completed"]);
      expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
        { money, settled: true },
      ]);
    })
  );

  it.effect("does not offer a Transaction that paid another month", () =>
    Effect.gen(function* () {
      const { run } = yield* openRecurrentes({
        recurring: { ...usualRecurring, matches: rentMatches },
        transactions: [
          movement({ index: 50, counterparty: "Arriendo", occurredAt: "2026-03-05T15:00:00.000Z" }),
          movement({ index: 51, counterparty: "Arriendo", occurredAt: "2026-02-07T15:00:00.000Z" }),
        ],
      });

      yield* run(ChangeRecurringMonth.make({ offset: -1 }));

      const asked = yield* run(
        OpenRecurringWindow.make({
          opened: Option.some({ window: "mark", key: `${planIdOf(1)} 2026-02-05` }),
        })
      );

      expect(asked.recurringEditing.candidates.map(({ id }) => id)).toStrictEqual([idOf(51)]);
    })
  );

  it.effect("never saves an edit of a User for the next one who logs in", () =>
    Effect.gen(function* () {
      const { run, clock, network, accounts } = yield* openRecurrentes({ waits: "Held" });

      yield* run(payRent);
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));
      yield* clock.pass("10 seconds");

      expect(network.sent(editing)).toBe(0);
      expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
      expect(accounts.bob.recurring.document.fulfillments).toStrictEqual([]);
    })
  );
});

const draftedDay = ({ recurringEditing: { form } }: AppState): Option.Option<string> =>
  Option.map(form, ({ draft }) => draft.day);

const enelIn = (month: string): string => `${planIdOf(2)} ${month}`;

type Scope = "once" | "forward";

const openForm = Effect.fnUntraced(function* (key: string, opening: Partial<Opening> = {}) {
  const app = yield* openRecurrentes(opening);

  const start = (payment: string): Effect.Effect<AppState, SessionFailure> =>
    app.run(
      OpenRecurringForm.make({ payment: Option.liftPredicate(payment, (each) => each !== "") })
    );

  const change = (changes: RecurringDraftChanges): Effect.Effect<AppState, SessionFailure> =>
    app.run(EditRecurring.make({ changes }));

  const save = (scope: Option.Option<Scope>): Effect.Effect<AppState, SessionFailure> =>
    app.run(SaveRecurring.make({ scope }));

  return { ...app, start, change, save, form: yield* start(key) };
});

const entriesOf = (
  state: Pick<AppState, "recurringView">,
  name: string
): ReadonlyArray<Pick<RecurringEntry, "day" | "amount">> =>
  viewOf(state)
    .days.flatMap(({ entries }) => entries)
    .flatMap((entry) => (entry.name === name ? [{ day: entry.day, amount: entry.amount }] : []));

const nextMonth = ChangeRecurringMonth.make({ offset: 1 });

describe("Recurrente", () => {
  it.effect("creates one, shows its month and sends it at once", () =>
    Effect.gen(function* () {
      const { form, change, save, until, accounts } = yield* openForm("", { waits: "Held" });

      expect(form.route._tag).toBe("recurrente");
      expect(form.recurringFormView).toMatchObject(Option.some({ canSave: false }));

      const filled = yield* change({ name: " Gimnasio ", amount: "89900", day: "2026-04-10" });

      expect(filled.recurringFormView).toMatchObject(Option.some({ canSave: true }));

      const saved = yield* save(Option.none());

      expect(saved.route._tag).toBe("recurrentes");
      expect(saved.recurringEditing.confirmed).toStrictEqual({ outcome: "Created", count: 1 });
      expect(viewOf(saved).month).toBe("Abril de 2026");
      expect(entriesOf(saved, "Gimnasio")).toStrictEqual([
        { day: "2026-04-10", amount: "−COP 89.900,00" },
      ]);

      yield* until(isSaved);

      expect(accounts.alice.recurring.document.plans.at(-1)?.revisions[0].plan).toMatchObject({
        name: "Gimnasio",
        counterparty: "Gimnasio",
        kind: "expense",
        amountMode: "fixed",
        frequency: "monthly",
        firstDate: "2026-04-10",
        timeZone: "America/Bogota",
      });
    })
  );

  it.effect("starts on the chosen day only when that day has not passed", () =>
    Effect.gen(function* () {
      const { run, start } = yield* openForm("");

      const dayAfterPicking = Effect.fnUntraced(function* (day: string) {
        yield* run(goTo("recurrentes"));
        yield* run(PickRecurringDay.make({ day: Option.some(day) }));

        return draftedDay(yield* start(""));
      });

      expect(yield* dayAfterPicking("2026-03-31")).toStrictEqual(Option.some("2026-03-31"));
      expect(yield* dayAfterPicking("2026-03-05")).toStrictEqual(Option.some("2026-03-18"));
    })
  );

  it.effect(
    "needs no amount while it is to be confirmed, and typing one makes it approximate",
    () =>
      Effect.gen(function* () {
        const { change } = yield* openForm("");

        yield* change({ name: "Agua", amount: "50000" });

        const open = yield* change({ amountMode: "unknown" });

        expect(open.recurringFormView).toMatchObject(Option.some({ canSave: true }));
        expect(open.recurringEditing.form).toMatchObject(Option.some({ draft: { amount: "" } }));

        const typed = yield* change({ amount: "7" });

        expect(typed.recurringEditing.form).toMatchObject(
          Option.some({ draft: { amountMode: "estimated", amount: "7" } })
        );
      })
  );

  it.effect("repeats twice a month only with two days, the last one of the month included", () =>
    Effect.gen(function* () {
      const { change, save, run } = yield* openForm("");

      yield* change({ name: "Nómina", kind: "income", amount: "2000000" });

      const oneDay = yield* change({ monthDays: ["last"], frequency: "twice-monthly" });

      expect(oneDay.recurringEditing.form).toMatchObject(
        Option.some({ draft: { frequency: "monthly" } })
      );

      yield* change({ monthDays: ["last", 15], frequency: "twice-monthly" });

      const saved = yield* save(Option.none());

      expect(entriesOf(saved, "Nómina").map(({ day }) => day)).toStrictEqual(["2026-03-31"]);
      expect(entriesOf(yield* run(nextMonth), "Nómina").map(({ day }) => day)).toStrictEqual([
        "2026-04-15",
        "2026-04-30",
      ]);
    })
  );

  it.effect("never ends before it starts", () =>
    Effect.gen(function* () {
      const { change } = yield* openForm("");

      yield* change({ end: Option.some("2026-06-18") });
      yield* change({ end: Option.some("2026-03-01") });

      const changed = yield* change({ day: "2026-07-01" });

      expect(changed.recurringEditing.form).toMatchObject(
        Option.some({ draft: { day: "2026-03-18", end: Option.some("2026-06-18") } })
      );
    })
  );

  it.effect("asks what to change, and changes only this payment", () =>
    Effect.gen(function* () {
      const { form, change, save, run, until } = yield* openForm(rent);

      expect(form.recurringFormView).toMatchObject(Option.some({ canSave: false }));

      yield* change({ amount: "1700000", day: "2026-03-20" });

      const asked = yield* save(Option.none());

      expect(asked.route._tag).toBe("recurrente");
      expect(asked.recurringEditing.form).toMatchObject(
        Option.some({ window: Option.some("scope") })
      );

      const saved = yield* save(Option.some("once"));

      expect(saved.recurringEditing.confirmed).toStrictEqual({ outcome: "Edited", count: 1 });
      expect(entriesOf(saved, "Arriendo")).toStrictEqual([
        { day: "2026-03-20", amount: "−COP 1.700.000,00" },
      ]);

      yield* until(isSaved);

      expect(entriesOf(yield* run(nextMonth), "Arriendo")).toStrictEqual([
        { day: "2026-04-05", amount: "−COP 1.650.000,00" },
      ]);
    })
  );

  it.effect.each([
    { day: "2026-03-02", april: "2026-04-02" },
    { day: "2026-03-20", april: "2026-04-20" },
  ])("moves this payment and the next ones to $day", ({ day, april }) =>
    Effect.gen(function* () {
      const { change, save, run, until } = yield* openForm(rent);

      yield* change({ day });

      const saved = yield* save(Option.some("forward"));

      expect(entriesOf(saved, "Arriendo").map((each) => each.day)).toStrictEqual([day]);

      yield* until(isSaved);

      expect(entriesOf(yield* run(nextMonth), "Arriendo").map((each) => each.day)).toStrictEqual([
        april,
      ]);
    })
  );

  it.effect("keeps the 31st when a payment of a shorter month changes its amount", () =>
    Effect.gen(function* () {
      const { run, start, change, save, until } = yield* openForm("");

      yield* run(goTo("recurrentes"));
      yield* run(ChangeRecurringMonth.make({ offset: -1 }));
      yield* start(enelIn("2026-02-28"));
      yield* change({ amount: "99000" });
      yield* save(Option.some("forward"));
      yield* until(isSaved);

      expect(entriesOf(yield* run(nextMonth), "Enel")).toStrictEqual([
        { day: "2026-03-31", amount: "−COP 99.000,00" },
      ]);
    })
  );

  it.effect("keeps the 31st when that payment already had its own amount", () =>
    Effect.gen(function* () {
      const { run, start, change, save, until } = yield* openForm("");

      const setAmount = Effect.fnUntraced(function* (amount: string, scope: Scope) {
        yield* start(enelIn("2026-02-28"));
        yield* change({ amount });
        yield* save(Option.some(scope));
        yield* until(isSaved);
      });

      yield* run(goTo("recurrentes"));
      yield* run(ChangeRecurringMonth.make({ offset: -1 }));
      yield* setAmount("96000", "once");
      yield* setAmount("99000", "forward");

      expect(entriesOf(yield* run(nextMonth), "Enel")).toStrictEqual([
        { day: "2026-03-31", amount: "−COP 99.000,00" },
      ]);
    })
  );

  it.effect.each(["once", "forward"] as const)(
    "keeps the later amount when an older one (%s) had failed",
    (scope) =>
      Effect.gen(function* () {
        const { run, start, change, save, until, network } = yield* openForm(rent);

        network.answerAll(editing, unavailable);
        yield* change({ amount: "1700000" });
        yield* save(Option.some(scope));
        yield* until(hasFailed);
        network.answerNormally();
        yield* start(rent);
        yield* change({ amount: "1800000" });
        yield* save(Option.some("forward"));
        yield* until(isSaved);

        const retried = yield* run(RetryRecurringEdit.make({}));

        expect(entriesOf(retried, "Arriendo")).toStrictEqual([
          { day: "2026-03-05", amount: "−COP 1.800.000,00" },
        ]);
      })
  );

  it.effect("saves the newer amount when an older one of the same payment had to be retried", () =>
    Effect.gen(function* () {
      const { run, start, change, save, until, network, accounts } = yield* openForm(rent);
      const first = yield* network.hold(editing, refusedAsInvalid);

      yield* change({ amount: "1700000" });
      yield* save(Option.some("once"));
      yield* first.asked;
      yield* start(rent);
      yield* change({ amount: "1800000" });
      yield* save(Option.some("once"));
      yield* first.release;
      yield* until(hasFailed);
      yield* run(RetryRecurringEdit.make({}));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.exceptions).toMatchObject([
        { replacement: { money: { amount: BigDecimal.make(1800000n, 0) } } },
      ]);
    })
  );

  it.effect("keeps every later week when a payment had been moved past the next one", () =>
    Effect.gen(function* () {
      const { change, save, start, run, until } = yield* openForm(`${planIdOf(1)} 2026-03-20`, {
        recurring: servedRecurring({
          plans: [
            plannedPayment({
              index: 1,
              name: "Aseo",
              amount: "80000",
              frequency: "weekly",
              firstDate: "2026-03-20",
            }),
          ],
        }),
      });

      yield* change({ day: "2026-03-29" });
      yield* save(Option.some("once"));
      yield* until(isSaved);
      yield* start(`${planIdOf(1)} 2026-03-20`);
      yield* change({ amount: "90000" });
      yield* save(Option.some("forward"));

      const saved = yield* until(isSaved);

      expect(entriesOf(saved, "Aseo")).toStrictEqual([
        { day: "2026-03-27", amount: "−COP 90.000,00" },
        { day: "2026-03-29", amount: "−COP 90.000,00" },
      ]);
      expect(entriesOf(yield* run(nextMonth), "Aseo").map(({ day }) => day)).toStrictEqual([
        "2026-04-03",
        "2026-04-10",
        "2026-04-17",
        "2026-04-24",
      ]);
    })
  );

  it.effect.each(["before", "while"] as const)(
    "saves in order two changes of the next ones when the first fails %s the second is made",
    (moment) =>
      Effect.gen(function* () {
        const { run, start, change, save, until, network } = yield* openForm(rent);
        const first = yield* network.hold(editing, refusedAsInvalid);

        yield* change({ amount: "1700000" });
        yield* save(Option.some("forward"));
        yield* first.asked;

        if (moment === "before") {
          yield* first.release;
          yield* until(hasFailed);
        }

        yield* run(ChangeRecurringMonth.make({ offset: 2 }));
        yield* start(`${planIdOf(1)} 2026-05-05`);
        yield* change({ name: "Casa" });
        yield* save(Option.some("forward"));

        if (moment === "while") {
          yield* first.release;
          yield* until(haveAllFailed);
          yield* run(RetryRecurringEdit.make({}));
        }

        const may = yield* until(isSaved);

        expect(entriesOf(may, "Casa")).toHaveLength(1);

        const april = yield* run(ChangeRecurringMonth.make({ offset: -1 }));

        expect(entriesOf(april, "Arriendo")).toStrictEqual([
          { day: "2026-04-05", amount: "−COP 1.700.000,00" },
        ]);
      })
  );

  it.effect("keeps a failed plan when another of the same name and amount is created", () =>
    Effect.gen(function* () {
      const { start, change, save, until, network, accounts } = yield* openForm("");

      network.answerAll(editing, unavailable);
      yield* change({ name: "Colegio", amount: "500000", day: "2026-03-20" });
      yield* save(Option.none());
      yield* until(hasFailed);
      network.answerNormally();
      yield* start("");
      yield* change({ name: "Colegio", amount: "500000", day: "2026-03-25", frequency: "yearly" });
      yield* save(Option.none());
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.plans).toHaveLength(5);
    })
  );

  it.effect.each([
    { moved: "2026-03-03", change: { amount: "1700000" }, scope: "forward", day: "2026-03-03" },
    { moved: "2026-03-03", change: { day: "2026-03-04" }, scope: "forward", day: "2026-03-04" },
    { moved: "2026-03-03", change: { amount: "1700000" }, scope: "once", day: "2026-03-03" },
    { moved: "2026-03-07", change: { amount: "1700000" }, scope: "once", day: "2026-03-07" },
  ] as const)(
    "shows one payment when moving it to $moved failed and it was edited again ($scope, $day)",
    ({ moved, change: again, scope, day }) =>
      Effect.gen(function* () {
        const { run, start, change, save, until, network } = yield* openForm(rent);

        network.answerAll(editing, unavailable);
        yield* change({ day: moved });
        yield* save(Option.some("forward"));
        yield* until(hasFailed);
        network.answerNormally();
        yield* start(`${planIdOf(1)} ${moved}`);
        yield* change(again);
        yield* save(Option.some(scope));
        yield* until(isSaved);
        yield* run(RetryRecurringEdit.make({}));

        const saved = yield* until(isSaved);

        expect(entriesOf(saved, "Arriendo").map((each) => each.day)).toStrictEqual([day]);
      })
  );

  it.effect("keeps a failed change of the next ones when only this payment is edited again", () =>
    Effect.gen(function* () {
      const { run, start, change, save, until, network } = yield* openForm(rent);

      network.answerAll(editing, unavailable);
      yield* change({ amount: "1700000" });
      yield* save(Option.some("forward"));
      yield* until(hasFailed);
      network.answerNormally();
      yield* start(rent);
      yield* change({ amount: "1800000" });
      yield* save(Option.some("once"));
      yield* until(haveAllFailed);
      yield* run(RetryRecurringEdit.make({}));

      expect(entriesOf(yield* until(isSaved), "Arriendo")).toMatchObject([
        { amount: "−COP 1.800.000,00" },
      ]);
      expect(entriesOf(yield* run(nextMonth), "Arriendo")).toMatchObject([
        { amount: "−COP 1.700.000,00" },
      ]);
    })
  );

  it.effect("pays the amount shown when the change of that amount fails", () =>
    Effect.gen(function* () {
      const { run, change, save, until, network } = yield* openForm(rent, {
        waits: "Held",
      });

      const first = yield* network.hold(editing, refusedAsInvalid);

      yield* change({ amount: "1700000" });
      yield* save(Option.some("once"));
      yield* first.asked;
      yield* run(payRent);
      yield* first.release;
      yield* until(hasFailed);
      yield* run(RetryRecurringEdit.make({}));

      expect(viewOf(yield* until(isSaved)).totals).toMatchObject([{ paid: "COP 1.700.000,00" }]);
    })
  );

  it.effect("retries both parts of a change when the first of them fails", () =>
    Effect.gen(function* () {
      const { run, start, change, save, until, network } = yield* openForm(rent);

      yield* change({ day: "2026-03-10" });
      yield* save(Option.some("once"));
      yield* until(isSaved);
      network.answerNext(editing, refusedAsInvalid);
      yield* start(rent);
      yield* change({ amount: "1800000" });
      yield* save(Option.some("forward"));
      yield* until((state) => hasFailed(state) && haveAllFailed(state));
      yield* run(RetryRecurringEdit.make({}));

      expect(entriesOf(yield* until(isSaved), "Arriendo")).toStrictEqual([
        { day: "2026-03-10", amount: "−COP 1.800.000,00" },
      ]);
    })
  );

  it.effect("shows one payment when moving it failed and it was marked as paid", () =>
    Effect.gen(function* () {
      const { run, change, save, until, network } = yield* openForm(rent);

      network.answerAll(editing, unavailable);
      yield* change({ day: "2026-03-03" });
      yield* save(Option.some("forward"));
      yield* until(hasFailed);
      network.answerNormally();
      yield* run(
        MarkPayment.make({ key: `${planIdOf(1)} 2026-03-03`, transaction: Option.none() })
      );
      yield* until(isSaved);
      yield* run(RetryRecurringEdit.make({}));

      const saved = yield* until(isSaved);

      expect(statusIn(saved, "Arriendo")).toStrictEqual(["completed"]);
    })
  );

  it.effect("creates once a plan whose first answer was lost", () =>
    Effect.gen(function* () {
      const { run, change, save, until, network, accounts } = yield* openForm("");

      network.answerNext(editing, appliedYetUnavailable);
      network.answerAll(editing, unavailable);
      network.answerAll("GET /recurring-plans", unavailable);
      yield* change({ name: "Gimnasio", amount: "89900" });
      yield* save(Option.none());
      yield* until(hasFailed);
      network.answerNormally();
      yield* run(RetryRecurringEdit.make({}));
      yield* until(isSaved);

      expect(accounts.alice.recurring.document.plans).toHaveLength(4);
    })
  );

  it.effect("leaves a paid payment as it was and changes the next ones", () =>
    Effect.gen(function* () {
      const { run, start, change, save, until } = yield* openForm("");

      yield* run(goTo("recurrentes"));
      yield* run(payRent);

      const opened = yield* start(rent);

      expect(opened.recurringFormView).toMatchObject(Option.some({ hasMarks: true }));

      yield* change({ amount: "1800000", day: "2026-03-25" });
      yield* save(Option.some("once"));

      const saved = yield* save(Option.some("forward"));

      expect(entriesOf(saved, "Arriendo")).toStrictEqual([
        { day: "2026-03-05", amount: "−COP 1.650.000,00" },
      ]);

      yield* until(isSaved);

      expect(entriesOf(yield* run(nextMonth), "Arriendo")).toStrictEqual([
        { day: "2026-04-05", amount: "−COP 1.800.000,00" },
      ]);
    })
  );

  it.effect("changes a payment that had its own amount together with the next ones", () =>
    Effect.gen(function* () {
      const { start, change, save, run, until } = yield* openForm(rent);

      yield* change({ day: "2026-03-10" });
      yield* save(Option.some("once"));
      yield* start(rent);
      yield* change({ day: "2026-03-20", amount: "1800000" });

      const saved = yield* save(Option.some("forward"));

      expect(entriesOf(saved, "Arriendo")).toStrictEqual([
        { day: "2026-03-20", amount: "−COP 1.800.000,00" },
      ]);

      yield* until(isSaved);

      expect(entriesOf(yield* run(nextMonth), "Arriendo")).toStrictEqual([
        { day: "2026-04-20", amount: "−COP 1.800.000,00" },
      ]);
    })
  );
});

const weekly = servedRecurring({
  plans: [
    plannedPayment({
      index: 1,
      name: "Aseo",
      amount: "80000",
      frequency: "weekly",
      firstDate: "2026-03-05",
    }),
  ],
});

const isGivenUp = ({ recurringEditing: { sent } }: Observed): boolean =>
  sent.length > 0 && sent.every(({ status }) => status === "Refused");

const openFailing = Effect.fnUntraced(function* (key: string, opening: Partial<Opening> = {}) {
  const app = yield* openForm(key, opening);

  app.network.answerAll(editing, unavailable);

  const recover = Effect.fnUntraced(function* () {
    app.network.answerNormally();
    yield* app.run(RetryRecurringEdit.make({}));

    return yield* app.until(isSaved);
  });

  const failWith = Effect.fnUntraced(function* (changes: RecurringDraftChanges, scope: Scope) {
    yield* app.change(changes);
    yield* app.save(Option.some(scope));

    return yield* app.until(hasFailed);
  });

  const payWith = Effect.fnUntraced(function* (index: number) {
    yield* app.run(
      OpenRecurringWindow.make({ opened: Option.some({ window: "mark", key: rent }) })
    );

    return yield* app.run(MarkPayment.make({ key: rent, transaction: Option.some(idOf(index)) }));
  });

  return { ...app, recover, failWith, payWith };
});

describe("Recurrentes without saving", () => {
  it.effect("keeps a failed change on screen as unsaved, also after undoing a later mark", () =>
    Effect.gen(function* () {
      const { run, failWith, recover, accounts } = yield* openFailing(rent);
      const failed = yield* failWith({ amount: "1700000" }, "once");

      expect(statusIn(failed, "Arriendo")).toStrictEqual(["unsaved"]);
      expect(statusIn(failed, "Enel")).toStrictEqual(["upcoming"]);
      expect(viewOf(failed).totals).toMatchObject([{ pending: "COP 1.795.000,00" }]);

      yield* run(payRent);

      const undone = yield* run(UndoRecurringEdit.make({}));

      expect(entriesOf(undone, "Arriendo")).toMatchObject([{ amount: "−COP 1.700.000,00" }]);
      expect(undone.recurringEditing.sent).toHaveLength(1);
      expect(statusIn(yield* recover(), "Arriendo")).toStrictEqual(["unconfirmed"]);
      expect(accounts.alice.recurring.document.exceptions).toMatchObject([
        { replacement: { money: { amount: BigDecimal.make(1700000n, 0) } } },
      ]);
    })
  );

  it.effect("says in the window of an unsaved payment that it is not saved", () =>
    Effect.gen(function* () {
      const { run, failWith } = yield* openFailing(rent);

      yield* failWith({ amount: "1700000" }, "once");

      const opened = yield* run(
        OpenRecurringWindow.make({ opened: Option.some({ window: "payment", key: rent }) })
      );

      expect(factsIn(opened)).toContainEqual(["Estado", "Sin guardar"]);
    })
  );

  it.effect("saves a failed change of the next ones and the mark made on it", () =>
    Effect.gen(function* () {
      const { run, failWith, recover } = yield* openFailing(rent);

      yield* failWith({ amount: "1700000", day: "2026-03-10" }, "forward");
      yield* run(
        MarkPayment.make({ key: `${planIdOf(1)} 2026-03-10`, transaction: Option.none() })
      );

      const saved = yield* recover();

      expect(viewOf(saved).totals).toMatchObject([{ paid: "COP 1.700.000,00" }]);
      expect(entriesOf(yield* run(nextMonth), "Arriendo")).toStrictEqual([
        { day: "2026-04-10", amount: "−COP 1.700.000,00" },
      ]);
    })
  );

  it.effect("adds no payment when a week is marked after moving the plan failed", () =>
    Effect.gen(function* () {
      const { run, failWith, recover } = yield* openFailing(`${planIdOf(1)} 2026-03-05`, {
        recurring: weekly,
      });

      yield* failWith({ day: "2026-03-03" }, "forward");
      yield* run(
        MarkPayment.make({ key: `${planIdOf(1)} 2026-03-10`, transaction: Option.none() })
      );

      const saved = yield* recover();

      expect(entriesOf(saved, "Aseo").map(({ day }) => day)).toStrictEqual([
        "2026-03-03",
        "2026-03-10",
        "2026-03-17",
        "2026-03-24",
        "2026-03-31",
      ]);
      expect(statusIn(saved, "Aseo")[1]).toBe("completed");
    })
  );

  it.effect("records the corrected amount after a failed mark is removed and made again", () =>
    Effect.gen(function* () {
      const { run, start, failWith, recover, until, accounts } = yield* openFailing("");

      yield* run(goTo("recurrentes"));
      yield* run(payRent);
      yield* until(hasFailed);
      yield* run(UnmarkPayment.make({ key: rent }));
      yield* start(rent);
      yield* failWith({ amount: "1700000" }, "once");
      yield* run(payRent);
      yield* recover();

      expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
        { money: { amount: BigDecimal.make(1700000n, 0) } },
      ]);
    })
  );

  it.effect("keeps the new Transaction when removing the previous one failed", () =>
    Effect.gen(function* () {
      const { run, network, until, payWith, recover, accounts } = yield* openFailing(rent, {
        recurring: withMark(rentPaidBy(idOf(1))),
        transactions: twoRents,
      });

      const removal = yield* network.hold(editing, unavailable);

      yield* run(UnmarkPayment.make({ key: rent }));
      yield* removal.asked;
      yield* payWith(2);
      yield* removal.release;
      yield* until(hasFailed);
      yield* recover();

      expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
        { transactionId: idOf(2) },
      ]);
    })
  );

  it.effect("keeps the last Transaction chosen when the answer to the first was lost", () =>
    Effect.gen(function* () {
      const { run, network, until, payWith, recover, accounts } = yield* openFailing(rent, {
        transactions: twoRents,
      });

      const first = yield* network.hold(editing, appliedYetUnavailable);

      yield* payWith(1);
      yield* first.asked;
      yield* run(UnmarkPayment.make({ key: rent }));
      yield* payWith(2);
      yield* first.release;
      yield* until(hasFailed);
      yield* recover();

      expect(accounts.alice.recurring.document.fulfillments).toMatchObject([
        { transactionId: idOf(2) },
      ]);
    })
  );

  it.effect("says so once when an edit is refused again, and saves the ones after it", () =>
    Effect.gen(function* () {
      const { run, network, failWith, until, accounts } = yield* openFailing(rent);

      network.answerNormally();
      network.answerNext(editing, refusedAsInvalid, refusedAsInvalid);
      yield* failWith({ amount: "1700000" }, "once");
      yield* run(RetryRecurringEdit.make({}));

      const refused = yield* until(isGivenUp);

      expect(statusIn(refused, "Arriendo")).toStrictEqual(["unconfirmed"]);
      expect(entriesOf(refused, "Arriendo")).toMatchObject([{ amount: "−COP 1.650.000,00" }]);

      yield* run(payRent);
      yield* until(() => accounts.alice.recurring.document.fulfillments.length === 1);

      const hidden = yield* run(HideRecurringFailure.make({}));

      expect(hidden.recurringEditing.sent.map(({ status }) => status)).not.toContain("Refused");
    })
  );

  it.effect("does not write a change saved without an answer over what the web did next", () =>
    Effect.gen(function* () {
      const { run, network, failWith, until, accounts } = yield* openFailing(rent);

      network.answerNext(editing, appliedYetUnavailable);
      yield* failWith({ amount: "1700000" }, "once");

      const { recurring } = accounts.alice;

      expect(recurring.document.exceptions).toHaveLength(1);

      accounts.alice.recurring = {
        ...recurring,
        document: {
          ...recurring.document,
          revision: recurring.document.revision + 1,
          exceptions: [],
        },
      };

      yield* run(goTo("recurrentes"));
      network.answerNormally();
      network.answerAll("GET /recurring-plans", unavailable);
      yield* run(RetryRecurringEdit.make({}));

      const saved = yield* until(isSaved);

      expect(entriesOf(saved, "Arriendo")).toMatchObject([{ amount: "−COP 1.650.000,00" }]);
      expect(accounts.alice.recurring.document.exceptions).toStrictEqual([]);
    })
  );

  it.effect("saves the ones behind an edit that is given up", () =>
    Effect.gen(function* () {
      const { run, network, change, save, until, accounts } = yield* openFailing(rent);
      const held = yield* network.hold(editing, refusedAsInvalid);

      network.answerNext(editing, refusedAsInvalid);
      yield* change({ amount: "1700000" });
      yield* save(Option.some("once"));
      yield* held.asked;
      yield* run(payRent);
      yield* held.release;
      yield* until((state) => hasFailed(state) && haveAllFailed(state));

      network.answerNormally();
      network.answerNext(editing, refusedAsInvalid);
      yield* run(RetryRecurringEdit.make({}));

      const settled = yield* until((state) => isGivenUp(state) || hasFailed(state));

      expect(settled.recurringEditing.sent).toHaveLength(1);
      expect(accounts.alice.recurring.document.fulfillments).toHaveLength(1);
    })
  );

  it.effect("tells about the edit given up after hiding the one that can be retried", () =>
    Effect.gen(function* () {
      const { run, network, failWith, until } = yield* openFailing(rent);

      network.answerNext(editing, refusedAsInvalid, refusedAsInvalid);
      yield* failWith({ amount: "1700000" }, "once");
      yield* run(RetryRecurringEdit.make({}));
      yield* until(isGivenUp);
      yield* run(payRent);
      yield* until(hasFailed);

      const statuses = ({ recurringEditing: { sent } }: Observed): ReadonlyArray<string> =>
        sent.map(({ status }) => status);

      const hidden = yield* run(HideRecurringFailure.make({}));

      expect(statuses(hidden)).toStrictEqual(["Refused", "FailureHidden"]);
      expect(statusIn(hidden, "Arriendo")).toStrictEqual(["unsaved"]);
      expect(statuses(yield* run(HideRecurringFailure.make({})))).toStrictEqual(["FailureHidden"]);
    })
  );

  it.effect("applies once an edit refused first and then saved without an answer", () =>
    Effect.gen(function* () {
      const { run, network, failWith, until, accounts } = yield* openFailing(rent);

      network.answerNext(editing, refusedAsInvalid, appliedYetUnavailable);
      yield* failWith({ amount: "1700000" }, "once");
      yield* run(RetryRecurringEdit.make({}));
      yield* until(
        (state) => hasFailed(state) && accounts.alice.recurring.document.exceptions.length === 1
      );

      const { recurring } = accounts.alice;

      accounts.alice.recurring = {
        ...recurring,
        document: {
          ...recurring.document,
          revision: recurring.document.revision + 1,
          exceptions: [],
        },
      };
      network.answerNormally();
      yield* run(payRent);
      yield* until(isSaved);

      expect(accounts.alice.recurring.document).toMatchObject({
        exceptions: [],
        fulfillments: [{ planId: planIdOf(1) }],
      });
    })
  );

  it.effect("saves when retried an edit that the server refused before", () =>
    Effect.gen(function* () {
      const { network, failWith, recover, accounts } = yield* openFailing(rent);
      const { recurring } = accounts.alice;

      network.answerNormally();
      accounts.alice.recurring = {
        ...recurring,
        document: { ...recurring.document, fulfillments: [rentMark] },
      };
      yield* failWith({ amount: "1700000" }, "once");
      accounts.alice.recurring = recurring;
      yield* recover();

      expect(accounts.alice.recurring.document.exceptions).toHaveLength(1);
    })
  );

  it.effect("sends the edits behind one whose lost answer is older than the month", () =>
    Effect.gen(function* () {
      const { run, network, failWith, recover, until, accounts } = yield* openFailing(rent);
      const salary = `${planIdOf(3)} 2026-03-18`;

      network.answerNext(editing, appliedYetUnavailable);
      yield* failWith({ amount: "1700000" }, "once");

      const { recurring } = accounts.alice;

      accounts.alice.recurring = {
        ...recurring,
        document: {
          ...recurring.document,
          revision: recurring.document.revision + 1,
          fulfillments: [{ ...rentMark, planId: planIdOf(3), date: "2026-03-18" }],
        },
      };
      yield* run(goTo("recurrentes"));
      yield* run(UnmarkPayment.make({ key: salary }));
      yield* until((state) => state.recurringEditing.sent.length === 2 && haveAllFailed(state));
      yield* recover();

      expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
    })
  );

  it.effect("keeps a paid payment as paid when the change of the next ones fails", () =>
    Effect.gen(function* () {
      const { run, failWith } = yield* openFailing(rent, { recurring: withMark(rentMark) });
      const failed = yield* failWith({ amount: "1800000" }, "forward");

      expect(statusIn(failed, "Arriendo")).toStrictEqual(["completed"]);
      expect(statusIn(yield* run(nextMonth), "Arriendo")).toStrictEqual(["unsaved"]);
    })
  );

  it.effect("changes only the next ones when the mark stopped being valid meanwhile", () =>
    Effect.gen(function* () {
      const paid = {
        ...rentPaidBy(idOf(1)),
        money: { amount: BigDecimal.make(80000n, 0), currency: "COP" as const },
      };

      const { change, save, until, accounts } = yield* openForm(rent, {
        recurring: { ...weekly, document: { ...weekly.document, fulfillments: [paid] } },
      });

      accounts.alice.recurring = { ...accounts.alice.recurring, invalid: [paid.id] };
      yield* change({ amount: "95000" });
      yield* save(Option.some("forward"));
      yield* until(isSaved);

      const read = yield* until(
        ({ recurring }) => "invalid" in recurring && recurring.invalid.length === 1
      );

      expect(entriesOf(read, "Aseo").map(({ amount }) => amount)).toStrictEqual([
        "−COP 80.000,00",
        "−COP 95.000,00",
        "−COP 95.000,00",
        "−COP 95.000,00",
      ]);
    })
  );

  it.effect("changes also a later payment whose mark is no longer valid", () =>
    Effect.gen(function* () {
      const stale = { ...rentPaidBy(idOf(1)), date: "2026-03-12" };

      const { change, save, until } = yield* openForm(rent, {
        recurring: {
          ...weekly,
          invalid: [stale.id],
          document: { ...weekly.document, fulfillments: [stale] },
        },
      });

      yield* change({ amount: "95000" });
      yield* save(Option.some("forward"));

      const saved = yield* until((state) => isSaved(state) || hasFailed(state));

      expect(entriesOf(saved, "Aseo").map(({ amount }) => amount)).toStrictEqual(
        Array.from({ length: 4 }, () => "−COP 95.000,00")
      );
    })
  );

  it.effect("gives an edit up only after the User retried it", () =>
    Effect.gen(function* () {
      const { run, network, failWith, until } = yield* openFailing(rent);

      network.answerAll(editing, refusedAsInvalid);
      yield* failWith({ amount: "1700000" }, "once");
      yield* run(payRent);

      const failed = yield* until((state) => hasFailed(state) && haveAllFailed(state));

      expect(failed.recurringEditing.sent).toHaveLength(2);
    })
  );

  it.effect("changes a payment whose Transaction no longer matches its mark", () =>
    Effect.gen(function* () {
      const { change, save, until, accounts } = yield* openForm(rent, {
        recurring: { ...withMark(rentPaidBy(idOf(1))), invalid: [rentMark.id] },
      });

      yield* change({ amount: "1700000" });
      yield* save(Option.some("once"));

      const saved = yield* until((state) => isSaved(state) || hasFailed(state));

      expect(isSaved(saved)).toBe(true);
      expect(entriesOf(saved, "Arriendo")).toMatchObject([{ amount: "−COP 1.700.000,00" }]);
      expect(accounts.alice.recurring.document.fulfillments).toStrictEqual([]);
    })
  );

  it.effect("looks for the new name of a plan made by hand, not of a detected one", () =>
    Effect.gen(function* () {
      const renamed = Effect.fnUntraced(function* (
        counterparty: string,
        suggestions: RecurringDocument["suggestions"]
      ) {
        const { document } = servedRecurring({
          plans: [
            plannedPayment({
              index: 1,
              name: "Gimnasio",
              counterparty,
              amount: "89900",
              firstDate: "2026-03-05",
            }),
          ],
        });

        const { change, save, until, accounts } = yield* openForm(rent, {
          recurring: { ...usualRecurring, document: { ...document, suggestions } },
        });

        yield* change({ name: "Smart Fit" });
        yield* save(Option.some("forward"));
        yield* until(isSaved);

        return accounts.alice.recurring.document.plans[0]?.revisions.at(-1)?.plan.counterparty;
      });

      const detected = [
        { seriesId: seriesIdOf(1), disposition: "linked" as const, planId: planIdOf(1) },
      ];

      expect(yield* renamed("Gimnasio", [])).toBe("Smart Fit");
      expect(yield* renamed("Gimnasio", detected)).toBe("Gimnasio");
      expect(yield* renamed("SMARTFIT SAS", [])).toBe("SMARTFIT SAS");
    })
  );
});
