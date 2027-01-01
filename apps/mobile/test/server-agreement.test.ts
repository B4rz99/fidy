import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { Transaction, categoryIds } from "@fidy/server/client";
import { Array as Arr, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type AppState, Login, Logout, SensorAnswers } from "@/commands/catalog";
import { postToFixture } from "@/commands/login-approval.fixture";
import { SetProtection } from "@/features/app-lock/contract";
import {
  AnswerChange,
  AskToForget,
  DraftMessage,
  ForgetConversation,
  OpenConversation,
  SendMessage,
  type ShownTurn,
} from "@/features/assistant/contract";
import {
  type BudgetGroupChanges,
  type BudgetGroupKey,
  type BudgetKey,
  type BudgetView,
  ChangeBudgetMonth,
  DeleteBudget,
  EditBudget,
  EditBudgetGroup,
  NewBudget,
  OpenBudget,
  OpenBudgetGroup,
  OpenBudgetWindow,
  RetryBudgetEdit,
  SaveBudget,
  SaveBudgetGroup,
} from "@/features/budgets/contract";
import { MoreTransactions, RefreshDashboard } from "@/features/dashboard/contract";
import { ConfirmReview, EditReview } from "@/features/needs-review/contract";
import { type DraftChanges, EditDraft } from "@/features/quick-record/contract";
import { type RecurringEntry, UnmarkPayment } from "@/features/recurring/contract";
import type { FeedRow } from "@/features/transactions/contract";
import {
  AnswerQuestion,
  AskDeletion,
  ChangeFilters,
  ClearFilters,
  OpenCorrection,
  RetryCorrection,
  SaveCorrection,
} from "@/features/transactions/contract";
import { routeNamed } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import { signedOut } from "@/session/contract";
import { namesOf } from "./fixtures";
import { type Observed, userStatus } from "./local-app";
import { LocalServerProcess, localServer } from "./local-server";
import { become, goTo } from "./moves";
import {
  appliedYetUnavailable,
  lostAnswer,
  normally,
  repeatingTheFirst,
  unavailable,
} from "./network";
import { openServedApp } from "./open-app";

const rereadPause = "5 seconds";

const edits = "POST /ingestion/review-workspace/edits";

const openAsAlice = Effect.fnUntraced(function* (
  contents: Partial<Readonly<{ ledger: string; reviews: string }>>
) {
  const server = yield* localServer;
  const client = yield* HttpClient.HttpClient;

  yield* postToFixture({
    client,
    url: new URL("/seed", server.fixtures),
    body: { as: "alice", ...contents },
  });

  const app = yield* openServedApp(server, rereadPause);

  app.network.answerAll("GET /user", repeatingTheFirst());
  app.network.answerAll("GET /categories", repeatingTheFirst());

  yield* app.run(become("active"));
  yield* app.run(Login.make({ as: "alice" }));

  const { bearer } = Option.getOrThrow(yield* app.memory.read);

  const asAnotherClient = app.client.pipe(
    HttpClient.mapRequest(HttpClientRequest.bearerToken(bearer)),
    HttpClient.filterStatusOk
  );

  const sendJson = (path: string, body: unknown): ReturnType<typeof asAnotherClient.execute> =>
    HttpClientRequest.post(new URL(path, server.api)).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
      asAnotherClient.execute
    );

  const post = Effect.fnUntraced(function* (path: string, body: unknown) {
    const { data } = yield* sendJson(path, body).pipe(
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Schema.toCodecJson(Transaction) }))
      )
    );

    return data;
  });

  const correct = Effect.fnUntraced(function* (id: FeedRow["id"], changes: DraftChanges) {
    yield* app.run(OpenCorrection.make({ id }));
    yield* app.run(EditDraft.make({ changes }));

    return yield* app.run(SaveCorrection.make({}));
  });

  return { ...app, server, bearer, post, sendJson, correct };
});

const rowOf = ({ historyRows }: Pick<AppState, "historyRows">, name: string): FeedRow =>
  Option.getOrThrow(
    Arr.findFirst(historyRows, ({ counterparty }) => Option.contains(counterparty, name))
  );

const idsOf = (rows: ReadonlyArray<FeedRow>): ReadonlySet<string> =>
  new Set(rows.map(({ id }) => id));

const encodeTransaction = Schema.encodeSync(Transaction);

const savedAs = (
  { history }: Pick<AppState, "history">,
  id: string
): ReadonlyArray<typeof Transaction.Encoded> =>
  "transactions" in history
    ? history.transactions
        .filter((each) => each.id === id)
        .map((transaction) => encodeTransaction(transaction))
    : [];

const plannedIn = ({ groups }: BudgetView): ReadonlyArray<string> =>
  groups
    .map(({ name, currency, budgets }) =>
      [name, currency, ...budgets.map(({ category }) => category.label).toSorted()].join(" ")
    )
    .toSorted();

const planShown = ({ budgetView }: Pick<AppState, "budgetView">): ReadonlyArray<string> =>
  Option.match(budgetView, { onNone: () => [], onSome: plannedIn });

const paymentIn = ({ recurringView }: Pick<AppState, "recurringView">): RecurringEntry =>
  recurringView.pipe(
    Option.flatMap(({ days }) => Arr.head(days.flatMap(({ entries }) => entries))),
    Option.getOrThrow
  );

const changesIn = ({
  assistant,
}: Observed): ReadonlyArray<Option.Option.Value<ShownTurn["change"]>> =>
  Option.match(assistant.open, {
    onNone: () => [],
    onSome: ({ turns }) => turns.flatMap(({ change }) => Option.toArray(change)),
  });

const budgetsSettled = ({ budgetEditing }: Observed): boolean =>
  budgetEditing.sent.length === 0 && Option.isNone(budgetEditing.window);

const allSaved = ({ corrections }: Observed): boolean => corrections.sent.length === 0;

const hasFailed = ({ corrections }: Observed): boolean =>
  corrections.sent.some(({ status }) => status === "Failed");

const housing = { category: categoryIds.vivienda, currency: "COP" } as const;

const openPlans = Effect.fnUntraced(function* () {
  const app = yield* openAsAlice({ ledger: "full" });

  const plan = Effect.fnUntraced(function* (
    category: BudgetKey["category"],
    group: BudgetGroupKey
  ) {
    yield* app.run(
      NewBudget.make({
        category: Option.some({ category, currency: "COP" }),
        group: Option.none(),
      })
    );
    yield* app.run(EditBudget.make({ changes: { amount: "700", group } }));
    yield* app.run(SaveBudget.make({}));

    return yield* app.until(budgetsSettled);
  });

  const changeGroup = Effect.fnUntraced(function* (
    group: BudgetGroupKey,
    changes: BudgetGroupChanges
  ) {
    yield* app.run(OpenBudgetGroup.make({ group: Option.some(group) }));
    yield* app.run(OpenBudgetWindow.make({ window: Option.some("group-settings") }));
    yield* app.run(EditBudgetGroup.make({ changes }));
    yield* app.run(SaveBudgetGroup.make({}));
  });

  const monthAt = (offset: number): ReturnType<typeof app.run> =>
    app.run(ChangeBudgetMonth.make({ offset }));

  yield* app.run(goTo("presupuestos"));

  return { ...app, plan, changeGroup, monthAt };
});

it.layer(
  LocalServerProcess.layer.pipe(
    Layer.provideMerge(Layer.merge(BunServices.layer, nativeHttpClient))
  ),
  { excludeTestServices: true }
)("Fidy with the real local server", (it) => {
  it.effect("pages a search to the end of its results", () =>
    Effect.gen(function* () {
      const { run } = yield* openAsAlice({ ledger: "history" });

      yield* run(goTo("movimientos"));

      const first = yield* run(ChangeFilters.make({ changes: { text: "COMERCIÓ" } }));
      const second = yield* run(MoreTransactions.make({}));
      const third = yield* run(MoreTransactions.make({}));

      expect(first.historyRows).toHaveLength(50);
      expect(second.historyRows).toHaveLength(70);
      expect(idsOf(second.historyRows).size).toBe(70);
      expect(third.historyRows).toStrictEqual(second.historyRows);
    })
  );

  it.effect("applies once a correction of a searched Transaction whose answer was lost", () =>
    Effect.gen(function* () {
      const { run, until, network, correct } = yield* openAsAlice({ ledger: "full" });

      yield* run(goTo("movimientos"));

      const found = yield* run(ChangeFilters.make({ changes: { text: "EXITO" } }));

      expect(namesOf(found.historyRows)).toStrictEqual(["Éxito"]);

      const { id } = rowOf(found, "Éxito");

      yield* run(ClearFilters.make({}));

      network.answerNext(`PUT /transactions/${id}`, lostAnswer);
      yield* correct(id, {
        amount: "52000,5",
        counterparty: "",
        day: Option.some("2026-01-15"),
      });
      yield* until(allSaved);

      const refreshed = yield* run(RefreshDashboard.make({}));

      expect(savedAs(refreshed, id)).toMatchObject([
        {
          money: { amount: "52000.5", currency: "COP" },
          occurredAt: "2026-01-15T05:00:00.000Z",
          revision: 1,
        },
      ]);
      expect(refreshed.historyRows.at(-1)?.id).toBe(id);
    })
  );

  it.effect("corrects the chosen one of two Transactions that another client linked", () =>
    Effect.gen(function* () {
      const app = yield* openAsAlice({ ledger: "full" });
      const { run, until, network, post, correct } = app;
      const opened = yield* run(goTo("movimientos"));
      const first = rowOf(opened, "El Corral");
      const [original] = savedAs(opened, first.id);

      const { id } = yield* post("/transactions", {
        money: { amount: "48500", currency: "COP" },
        direction: "outflow",
        occurredAt: original?.occurredAt,
        counterparty: "Corral Calle 93",
      });

      yield* run(RefreshDashboard.make({}));

      const saving = `PUT /transactions/${id}`;

      network.answerNext(saving, appliedYetUnavailable);
      network.answerAll(saving, unavailable);
      yield* correct(id, { notes: "Almuerzo con Laura" });
      yield* until(hasFailed);
      yield* post("/transactions/link", { firstTransactionId: first.id, secondTransactionId: id });
      network.answerAll(saving, normally);
      yield* run(RetryCorrection.make({}));

      const settled = yield* until(allSaved);

      expect(idsOf(settled.historyRows).size).toBe(settled.historyRows.length);
      expect(network.sent(`PUT /transactions/${first.id}`)).toBe(0);
      expect(savedAs(settled, id)).toMatchObject([{ notes: "Almuerzo con Laura" }]);
    })
  );

  it.effect("counts as deleted what the server deleted without answering", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openAsAlice({ ledger: "full" });
      const { id } = rowOf(yield* run(goTo("movimientos")), "El Corral");
      const accept = AnswerQuestion.make({ accepted: true });

      const deleting = `DELETE /transactions/${id}`;

      network.answerNext(deleting, appliedYetUnavailable);
      network.answerAll(deleting, unavailable);
      yield* run(OpenCorrection.make({ id }));
      yield* run(AskDeletion.make({}));

      const failed = yield* run(accept);

      expect(failed.corrections.open).toMatchObject({
        value: { question: Option.some("DeletionFailed") },
      });

      network.answerAll(deleting, normally);

      const deleted = yield* run(accept);

      expect(deleted.route).toStrictEqual(routeNamed("movimientos"));
      expect(deleted.corrections.confirmed).toStrictEqual({ outcome: "Deleted", count: 1 });

      const refreshed = yield* run(RefreshDashboard.make({}));

      expect(refreshed.historyRows).toHaveLength(7);
      expect(idsOf(refreshed.historyRows).has(id)).toBe(false);
    })
  );

  it.effect(
    "counts movements beyond their page and records one once when its answer was lost",
    () =>
      Effect.gen(function* () {
        const { run, until, network } = yield* openAsAlice({ reviews: "many" });
        const opened = yield* run(goTo("por-revisar"));

        expect(opened.needsReview.pendingCount).toBe(55);

        network.answerNext(edits, lostAnswer);
        yield* run(EditReview.make({ changes: { direction: Option.some("outflow") } }));
        yield* run(ConfirmReview.make({}));

        const recorded = yield* until(
          ({ needsReview, feedRows }) => needsReview.sent.length === 0 && feedRows.length === 1
        );

        expect(recorded.needsReview.pendingCount).toBe(54);
      })
  );

  it.effect("plans, renames, moves to another Currency and deletes Budgets month by month", () =>
    Effect.gen(function* () {
      const { run, until, plan, changeGroup, monthAt } = yield* openPlans();
      const trip = { name: "Viaje", currency: "COP" } as const;

      yield* run(
        OpenBudget.make({ budget: { category: categoryIds.restaurantes, currency: "COP" } })
      );
      yield* run(DeleteBudget.make({}));
      yield* until(budgetsSettled);
      yield* plan(categoryIds.vivienda, { name: "Casa", currency: "COP" });
      yield* plan(categoryIds.mercado, trip);
      yield* monthAt(2);
      yield* plan(categoryIds.servicios, { name: "Casa", currency: "COP" });
      yield* monthAt(-1);
      yield* changeGroup({ name: "Casa", currency: "COP" }, { currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(budgetsSettled);

      const again = yield* plan(categoryIds.vivienda, trip);

      expect(planShown(again)).toStrictEqual(["Casa USD Vivienda", "Viaje COP Mercado Vivienda"]);
      expect(planShown(yield* monthAt(1))).toStrictEqual([
        "Casa USD Servicios Vivienda",
        "Viaje COP Mercado Vivienda",
      ]);

      yield* monthAt(-2);
      yield* changeGroup(trip, { name: "Ruta" });
      yield* until(budgetsSettled);
      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(DeleteBudget.make({}));

      expect(planShown(yield* until(budgetsSettled))).toStrictEqual(["Ruta COP Mercado"]);
      expect(planShown(yield* monthAt(2))).toStrictEqual([
        "Casa USD Servicios",
        "Ruta COP Mercado Vivienda",
      ]);
    })
  );

  it.effect("keeps every Budget Group apart after a Currency change, a move and a rename", () =>
    Effect.gen(function* () {
      const { run, until, plan, changeGroup, monthAt } = yield* openPlans();
      const home = { name: "Casa", currency: "COP" } as const;

      yield* plan(categoryIds.vivienda, home);
      yield* monthAt(1);
      yield* changeGroup(home, { currency: "USD" });
      yield* run(SaveBudgetGroup.make({}));
      yield* until(budgetsSettled);
      yield* plan(categoryIds.vivienda, { name: "Alimentación", currency: "COP" });
      yield* monthAt(-1);
      yield* changeGroup({ name: "Alimentación", currency: "COP" }, { name: "Comida" });
      yield* until(budgetsSettled);
      yield* monthAt(2);
      yield* run(OpenBudget.make({ budget: { ...housing, currency: "USD" } }));
      yield* run(EditBudget.make({ changes: { group: { name: "Miami", currency: "USD" } } }));
      yield* run(SaveBudget.make({}));
      yield* until(budgetsSettled);

      const october = yield* run(RefreshDashboard.make({}));

      expect(planShown(october)).toStrictEqual([
        "Comida COP Restaurantes Vivienda",
        "Miami USD Vivienda",
      ]);
      expect(planShown(yield* monthAt(-1))).toStrictEqual([
        "Comida COP Restaurantes Vivienda",
        "Miami USD Vivienda",
      ]);
      expect(planShown(yield* monthAt(-1))).toStrictEqual([
        "Comida COP Restaurantes",
        "Miami COP Vivienda",
      ]);
    })
  );

  it.effect("creates one Budget when the answer is lost, and none once it is deleted", () =>
    Effect.gen(function* () {
      const { run, until, network, plan } = yield* openPlans();
      const creating = "POST /budgets";

      const failed = ({ budgetEditing }: Observed): boolean =>
        budgetEditing.sent.some(({ status }) => status === "Failed");

      network.answerNext(creating, appliedYetUnavailable, unavailable, unavailable, unavailable);
      yield* run(NewBudget.make({ category: Option.some(housing), group: Option.none() }));
      yield* run(EditBudget.make({ changes: { amount: "700" } }));
      yield* run(SaveBudget.make({}));
      yield* until(failed);
      yield* run(RetryBudgetEdit.make({}));

      const saved = yield* until(budgetsSettled);

      expect(planShown(saved)).toStrictEqual([
        "Alimentación COP Restaurantes",
        "Hogar COP Vivienda",
      ]);

      yield* run(OpenBudget.make({ budget: housing }));
      yield* run(DeleteBudget.make({}));

      expect(planShown(yield* until(budgetsSettled))).toStrictEqual([
        "Alimentación COP Restaurantes",
      ]);
      expect(
        planShown(yield* plan(categoryIds.vivienda, { name: "Casa", currency: "COP" }))
      ).toStrictEqual(["Alimentación COP Restaurantes", "Casa COP Vivienda"]);
    })
  );

  it.effect("stops counting as paid what the server had matched, once its mark is removed", () =>
    Effect.gen(function* () {
      const { run, until, sendJson } = yield* openAsAlice({ ledger: "full" });
      const opened = yield* run(goTo("movimientos"));
      const { id, day } = rowOf(opened, "El Corral");
      const [charge] = savedAs(opened, id);

      yield* sendJson("/recurring-plans/edits", {
        expectedRevision: 0,
        edit: {
          kind: "create",
          id: "60000001-0000-4000-8000-000000000001",
          plan: {
            name: "Almuerzos",
            kind: "expense",
            currency: charge?.money.currency,
            amountMode: "fixed",
            money: charge?.money,
            frequency: "monthly",
            firstDate: day,
            timeZone: "America/Bogota",
            counterparty: "El Corral",
          },
        },
      });

      const matched = paymentIn(yield* run(goTo("recurrentes")));

      expect(matched).toMatchObject({ name: "Almuerzos", status: "completed" });

      const unmarked = yield* run(UnmarkPayment.make({ key: matched.key }));

      expect(paymentIn(unmarked).status).not.toBe("completed");

      yield* until(({ recurringEditing: { sent } }) => sent.length === 0);

      expect(paymentIn(yield* run(RefreshDashboard.make({}))).status).not.toBe("completed");
    })
  );

  it.effect("changes a Transaction from a conversation, reads it again and deletes it", () =>
    Effect.gen(function* () {
      const { run, until } = yield* openAsAlice({ ledger: "full" });

      yield* run(goTo("asistente"));
      yield* run(DraftMessage.make({ text: "El de Cabify fue 32.500 y era de Restaurantes" }));
      yield* run(SendMessage.make({}));

      const asked = yield* until((state) => changesIn(state).includes("Pending"));
      const { id } = Option.getOrThrow(asked.assistant.open);

      yield* run(AnswerChange.make({ accepted: true }));
      yield* until((state) => changesIn(state).includes("Confirmed"));

      yield* run(goTo("movimientos"));

      const listed = yield* until(({ historyRows }) => historyRows.length > 0);

      expect(rowOf(listed, "Cabify")).toMatchObject({
        categoryId: categoryIds.restaurantes,
        amount: "COP 32.500,00",
      });

      yield* run(goTo("asistente"));
      yield* run(OpenConversation.make({ id: Option.none() }));

      const reopened = yield* run(OpenConversation.make({ id: Option.some(id) }));

      expect(changesIn(reopened)).toEqual(["Confirmed"]);

      yield* run(AskToForget.make({ id: Option.some(id) }));
      yield* run(ForgetConversation.make({}));

      const { assistant } = yield* run(goTo("asistente"));

      expect(assistant.conversations).toEqual([]);
    })
  );

  it.effect("revokes the WebSession when the User logs out from the lock", () =>
    Effect.gen(function* () {
      const { run, clock, server, bearer } = yield* openAsAlice({ ledger: "full" });

      yield* run(SetProtection.make({ enabled: true }));
      yield* run(SensorAnswers.make({ answer: "cancel" }));
      yield* run(become("background"));
      yield* clock.pass("5 minutes");

      const locked = yield* run(become("active"));

      expect(locked.lock).toMatchObject({ screen: "Lock", protection: "On" });

      const loggedOut = yield* run(Logout.make({}));

      expect(loggedOut.session).toStrictEqual(signedOut);
      expect(yield* userStatus(server, Redacted.value(bearer))).toBe(401);

      const loggedIn = yield* run(Login.make({ as: "alice" }));

      expect(loggedIn.lock).toMatchObject({ screen: "Offer", protection: "Off" });
    })
  );
});
