import { describe, expect, it } from "@effect/vitest";
import { Transaction, categoryIds } from "@fidy/server/client";
import { Effect, Option, Schema } from "effect";
import { Headers } from "effect/http";
import { type AppState, Login, Logout, State } from "@/commands/catalog";
import {
  Confirmed,
  type DraftChanges,
  EditDraft,
  Editing,
  HideFailure,
  MissingAmount,
  OpenDetail,
  PendingRecording,
  RecordDraft,
  RetryRecording,
  emptyDraft,
} from "@/features/quick-record/contract";
import { latestFailed } from "@/features/quick-record/presentation";
import { routeNamed } from "@/navigation/routes";
import { signedOut } from "@/session/contract";
import { bob } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo } from "./moves";
import { type Answer, lostAnswer, normally, refusedAsInvalid, unavailable } from "./network";
import { type Opening, openApp } from "./open-app";

const sending = "POST /transactions";

const record = RecordDraft.make({});

const retry = RetryRecording.make({});

const encodeTransaction = Schema.encodeSync(Transaction);

const decodeEntry = Schema.decodeSync(Schema.fromJsonString(PendingRecording));

type Shown = Pick<Observed, "quickRecord">;

const amountsOf = (
  recordings: ReadonlyArray<PendingRecording>
): ReadonlyArray<readonly [string, PendingRecording["status"]]> =>
  recordings.map(({ draft, status }) => [draft.amount, status]);

const pendingIn = ({ quickRecord }: Shown): ReturnType<typeof amountsOf> =>
  amountsOf(quickRecord.pending);

const failureShown = ({ quickRecord }: Shown): Option.Option<string> =>
  Option.map(latestFailed(quickRecord), ({ draft }) => draft.amount);

const pendingAre =
  (...expected: ReturnType<typeof amountsOf>) =>
  (state: Observed): boolean =>
    pendingIn(state).join(" ") === expected.join(" ");

const openRegistrar = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp(opening);

  yield* app.run(State.make({}));

  const opened = yield* app.run(goTo("registrar"));

  const type = (changes: DraftChanges): ReturnType<typeof app.run> =>
    app.run(EditDraft.make({ changes }));

  const recordOf = (amount: string): ReturnType<typeof app.run> =>
    Effect.andThen(type({ amount }), app.run(record));

  const fail = Effect.fnUntraced(function* (...amounts: ReadonlyArray<string>) {
    app.network.answerAll(sending, unavailable);
    yield* Effect.forEach(amounts, recordOf);

    const failed = yield* app.until(
      ({ quickRecord }) =>
        quickRecord.pending.length >= amounts.length &&
        quickRecord.pending.every(({ status }) => status === "Failed")
    );

    app.network.answerNormally();

    return failed;
  });

  return {
    ...app,
    opened,
    type,
    recordOf,
    fail,
    saved: (): ReadonlyArray<typeof Transaction.Encoded> =>
      app.accounts.alice.ledger.transactions.map((each) => encodeTransaction(each)),
    stored: Effect.map(app.storage.memory.read, (session) =>
      amountsOf(Option.getOrThrow(session).outbox.map((entry) => decodeEntry(entry)))
    ),
  };
});

const hideShown = ({ quickRecord }: Shown): typeof HideFailure.Type =>
  HideFailure.make({ retryKey: Option.getOrThrow(latestFailed(quickRecord)).retryKey });

const keepingKeys =
  (keys: Array<string>, answer: Answer): Answer =>
  (exchange) => {
    keys.push(Option.getOrThrow(Headers.get(exchange.request.headers, "fidy-retry-key")));

    return answer(exchange);
  };

describe("recording a Transaction by hand", () => {
  it.effect("keeps every detail, confirms once and starts a new draft", () =>
    Effect.gen(function* () {
      const { run, until, network, opened, type, saved, stored } = yield* openRegistrar();

      expect(opened.quickRecord.categories.map(({ id }) => id)).toStrictEqual(
        Object.values(categoryIds)
      );
      expect((yield* type({ amount: "1234567,5" })).quickRecord.draft).toStrictEqual({
        ...emptyDraft,
        amount: "1.234.567,5",
      });

      yield* type({
        direction: "inflow",
        day: Option.some("2026-03-10"),
        category: Option.some(categoryIds.viajes),
        counterparty: " Tiquetes ",
        notes: "Cartagena",
      });

      const details = yield* run(OpenDetail.make({ detail: Option.some("notes") }));

      expect(details.quickRecord.opened).toStrictEqual(Option.some("notes"));

      const confirmed = yield* run(record);

      expect(confirmed.route).toStrictEqual(routeNamed("registrar"));
      expect(confirmed.quickRecord).toMatchObject({
        draft: emptyDraft,
        opened: Option.none(),
        progress: Confirmed.make({}),
        confirmations: 1,
      });

      const again = yield* run(record);

      expect(again.quickRecord).toMatchObject({
        progress: Confirmed.make({}),
        confirmations: 1,
      });

      const settled = yield* until(
        ({ quickRecord, feedRows }) => quickRecord.pending.length === 0 && feedRows.length === 1
      );

      expect(settled.feedRows).toMatchObject([{ amount: "COP 1.234.567,50" }]);
      expect(settled.quickRecord.confirmations).toBe(1);
      expect(network.sent(sending)).toBe(1);
      expect(yield* stored).toStrictEqual([]);
      expect(saved()).toMatchObject([
        {
          money: { amount: "1234567.5", currency: "COP" },
          direction: "inflow",
          occurredAt: "2026-03-10T05:00:00.000Z",
          categoryId: categoryIds.viajes,
          counterparty: "Tiquetes",
          notes: "Cartagena",
        },
      ]);

      const next = yield* type({ amount: "7" });

      expect(next.quickRecord.progress).toStrictEqual(Editing.make({}));
      expect(next.quickRecord.draft).toStrictEqual({ ...emptyDraft, amount: "7" });
    })
  );

  it.effect("records on the User's day, for the server to categorize, without a Counterparty", () =>
    Effect.gen(function* () {
      const { until, clock, type, recordOf, saved } = yield* openRegistrar();

      clock.shiftWall("839 minutes");
      yield* type({ counterparty: "  ", notes: " " });
      yield* recordOf("12000");
      yield* until(pendingAre());

      expect(saved().map(({ id: _id, ...facts }) => facts)).toStrictEqual([
        {
          money: { amount: "12000", currency: "COP" },
          direction: "outflow",
          occurredAt: "2026-03-18T05:00:00.000Z",
          categoryId: categoryIds.otros,
          createdAt: "2026-03-19T04:59:00.000Z",
          revision: 0,
        },
      ]);
    })
  );

  it.effect.each(["", "0,00"])("asks for an amount instead of recording '%s'", (amount) =>
    Effect.gen(function* () {
      const { run, network, type } = yield* openRegistrar();
      const typed = yield* type({ amount, notes: "Almuerzo" });
      const refused = yield* run(record);

      expect(refused.quickRecord).toStrictEqual({
        ...typed.quickRecord,
        progress: MissingAmount.make({}),
      });
      expect(refused.quickRecord.draft).toMatchObject({ amount, notes: "Almuerzo" });

      const edited = yield* type({ notes: "Cena" });

      expect(edited.quickRecord.progress).toStrictEqual(Editing.make({}));
      expect(network.sent(sending)).toBe(0);
    })
  );

  it.effect("closes the open detail when another tab opens", () =>
    Effect.gen(function* () {
      const { run } = yield* openRegistrar();

      yield* run(OpenDetail.make({ detail: Option.some("day") }));

      expect((yield* run(goTo("movimientos"))).quickRecord.opened).toStrictEqual(Option.none());
    })
  );
});

describe("a recording being sent", () => {
  it.effect("waits stored and visible while another one is saved", () =>
    Effect.gen(function* () {
      const { run, until, network, recordOf, stored } = yield* openRegistrar();
      const { asked, release } = yield* network.hold(sending);
      const first = yield* recordOf("1000");

      expect(first.quickRecord.confirmations).toBe(1);
      expect(pendingIn(first)).toStrictEqual([["1.000", "Sending"]]);
      expect(yield* stored).toStrictEqual([["1.000", "Sending"]]);

      yield* asked;

      const second = yield* recordOf("2000");

      expect(second.quickRecord.confirmations).toBe(2);

      const left = yield* until(pendingAre(["1.000", "Sending"]));

      expect(yield* stored).toStrictEqual([["1.000", "Sending"]]);

      const hidden = yield* run(
        HideFailure.make({ retryKey: left.quickRecord.pending[0]?.retryKey ?? "" })
      );

      expect(hidden.quickRecord.hiddenFailures).toStrictEqual([]);

      yield* release;
      yield* until(pendingAre());

      expect(yield* stored).toStrictEqual([]);
    })
  );

  it.effect("is sent again when its answer was lost, apart from an equal one made on purpose", () =>
    Effect.gen(function* () {
      const { until, network, secondsOf, recordOf, saved } = yield* openRegistrar();

      network.answerNext(sending, lostAnswer);
      yield* recordOf("5000");
      yield* until(pendingAre());

      expect(secondsOf(sending)).toStrictEqual([0, 1]);
      expect(saved()).toHaveLength(1);

      yield* recordOf("5000");
      yield* until(pendingAre());

      expect(saved().map(({ money }) => money.amount)).toStrictEqual(["5000", "5000"]);
    })
  );

  it.effect("is sent when Fidy opens again after it closed", () =>
    Effect.gen(function* () {
      const { network, recordOf, reopen, saved, stored } = yield* openRegistrar();
      const { asked } = yield* network.hold(sending);

      yield* recordOf("3000");
      yield* asked;

      const reopened = yield* reopen;

      yield* reopened.run(State.make({}));
      yield* reopened.until(
        ({ quickRecord, feedRows }) => quickRecord.pending.length === 0 && feedRows.length === 1
      );

      expect(network.sent(sending)).toBe(2);
      expect(saved()).toMatchObject([{ money: { amount: "3000" } }]);
      expect(yield* stored).toStrictEqual([]);
    })
  );

  it.effect("ends with its WebSession when the User logs out", () =>
    Effect.gen(function* () {
      const { run, until, network, clock, storage, accounts, type, recordOf } =
        yield* openRegistrar({ waits: "Held" });

      network.answerAll(sending, unavailable);
      yield* recordOf("4000");
      yield* clock.nextWait;
      yield* type({ amount: "99" });
      yield* run(Logout.make({}));

      expect(yield* storage.memory.read).toStrictEqual(Option.none());

      network.answerNormally();

      const next = yield* run(Login.make({ as: "bob" }));

      yield* clock.pass("1 minute");

      const { quickRecord, session } = yield* until(() => true);

      expect(session).toMatchObject({ user: { id: bob } });
      expect(next.quickRecord.draft).toStrictEqual(emptyDraft);
      expect(quickRecord.pending).toStrictEqual([]);
      expect(network.sent(sending)).toBe(1);
      expect(accounts.bob.ledger.transactions).toStrictEqual([]);
      expect(Option.getOrThrow(yield* storage.memory.read).outbox).toStrictEqual([]);
    })
  );

  it.effect("signs the User out when the server refuses the WebSession", () =>
    Effect.gen(function* () {
      const { until, network, sessions, storage, type, recordOf } = yield* openRegistrar();
      const { asked, release } = yield* network.hold(sending);

      yield* recordOf("6000");
      yield* asked;
      yield* type({ amount: "99" });
      sessions.clear();
      yield* release;

      const ended = yield* until(({ session }) => session === signedOut);

      expect(ended.quickRecord.draft).toStrictEqual(emptyDraft);
      expect(ended.quickRecord.pending).toStrictEqual([]);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());

      const late: AppState = yield* type({ amount: "8000" });

      expect(late.quickRecord).toStrictEqual(ended.quickRecord);
    })
  );
});

describe("a recording that failed", () => {
  it.effect("waits for the User, also after Fidy opens again, and is then recorded once", () =>
    Effect.gen(function* () {
      const app = yield* openRegistrar();
      const { until, network, secondsOf, type, recordOf, reopen, saved, stored } = app;

      network.answerNext(sending, lostAnswer, unavailable, unavailable, unavailable);
      yield* recordOf("7000");
      yield* type({ amount: "99" });

      const failed = yield* until(pendingAre(["7.000", "Failed"]));

      expect(secondsOf(sending)).toStrictEqual([0, 1, 3, 7]);
      expect(failed.quickRecord.draft.amount).toBe("99");
      expect(yield* stored).toStrictEqual([["7.000", "Failed"]]);

      const reopened = yield* reopen;

      yield* reopened.run(State.make({}));
      yield* reopened.until(pendingAre(["7.000", "Failed"]));
      yield* reopened.run(become("active"));

      expect(network.sent(sending)).toBe(4);

      yield* reopened.run(retry);
      yield* reopened.until(pendingAre());

      expect(network.sent(sending)).toBe(5);
      expect(saved()).toMatchObject([{ money: { amount: "7000" } }]);
      expect(yield* stored).toStrictEqual([]);
    })
  );

  it.effect("is retried alone, the latest first", () =>
    Effect.gen(function* () {
      const { run, until, fail, saved } = yield* openRegistrar();

      yield* fail("1000", "2000");
      yield* run(retry);
      yield* until(pendingAre(["1.000", "Failed"]));

      expect(saved()).toMatchObject([{ money: { amount: "2000" } }]);
    })
  );

  it.effect("is sent under a new retry key only when the server found it invalid", () =>
    Effect.gen(function* () {
      const { run, until, network, recordOf } = yield* openRegistrar();
      const keys: Array<string> = [];

      network.answerAll(sending, keepingKeys(keys, unavailable));
      yield* recordOf("1000");
      yield* until(pendingAre(["1.000", "Failed"]));
      network.answerAll(sending, keepingKeys(keys, refusedAsInvalid));
      yield* run(retry);
      yield* until(() => keys.length === 5);
      yield* until(pendingAre(["1.000", "Failed"]));
      network.answerAll(sending, keepingKeys(keys, normally));
      yield* run(retry);
      yield* until(pendingAre());

      const [first, , , , refused, renewed] = keys;

      expect(keys).toStrictEqual([first, first, first, first, first, renewed]);
      expect(renewed).not.toBe(refused);
    })
  );

  it.effect("leaves the screen when it is hidden, until Fidy returns from the background", () =>
    Effect.gen(function* () {
      const { run, network, fail, reopen, stored } = yield* openRegistrar();
      const both = yield* fail("1000", "2000");

      expect(failureShown(both)).toStrictEqual(Option.some("2.000"));

      const one = yield* run(hideShown(both));

      expect(failureShown(one)).toStrictEqual(Option.some("1.000"));

      const none = yield* run(hideShown(one));
      const sent = network.sent(sending);

      expect(failureShown(none)).toStrictEqual(Option.none());
      expect(pendingIn(yield* run(retry))).toStrictEqual([
        ["1.000", "Failed"],
        ["2.000", "Failed"],
      ]);
      expect(network.sent(sending)).toBe(sent);
      expect(yield* stored).toHaveLength(2);

      const later = yield* fail("3000");

      expect(failureShown(later)).toStrictEqual(Option.some("3.000"));

      yield* run(hideShown(later));
      yield* run(become("inactive"));

      expect(failureShown(yield* run(become("active")))).toStrictEqual(Option.none());

      const reopened = yield* reopen;

      yield* reopened.run(State.make({}));

      const opened = yield* reopened.until(({ quickRecord }) => quickRecord.pending.length === 3);

      expect(failureShown(opened)).toStrictEqual(Option.some("3.000"));

      yield* run(become("background"));

      expect(failureShown(yield* run(become("active")))).toStrictEqual(Option.some("3.000"));
    })
  );
});
