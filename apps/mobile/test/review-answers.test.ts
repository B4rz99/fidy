import { describe, expect, it } from "@effect/vitest";
import { Transaction, categoryIds } from "@fidy/server/client";
import { Effect, Fiber, Option, Schema } from "effect";
import { type AppState, Login, Logout } from "@/commands/catalog";
import {
  ConfirmReview,
  EditReview,
  type FactChanges,
  HideReviewFailure,
  OpenReviewFact,
  RetryReview,
  SkipReview,
  UndoSkip,
} from "@/features/needs-review/contract";
import { bob, manyReviews, reviewIdOf, usualMovements, usualReviews } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo } from "./moves";
import { appliedYetUnavailable, limited, lostAnswer, unavailable } from "./network";
import { type Opening, openApp } from "./open-app";

const edits = "POST /ingestion/review-workspace/edits";

const workspace = "GET /ingestion/review-workspace";

const reading = (index: number): string => `GET /ingestion/review-workspace/${reviewIdOf(index)}`;

const confirm = ConfirmReview.make({});

const skip = SkipReview.make({});

const retry = RetryReview.make({});

const type = (changes: FactChanges): typeof EditReview.Type => EditReview.make({ changes });

const encodeTransaction = Schema.encodeSync(Transaction);

const openPorRevisar = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({ reviews: manyReviews(1), ...opening });

  yield* app.run(goTo("por-revisar"));

  const recorded = (): ReadonlyArray<typeof Transaction.Encoded> =>
    app.accounts.alice.ledger.transactions.map((transaction) => encodeTransaction(transaction));

  const passNextWait = Effect.flatMap(app.clock.nextWait, (wait) => app.clock.pass(wait));

  return { ...app, recorded, passNextWait };
});

type Reviewing = Pick<AppState, "needsReview">;

const isOpen =
  (index: number) =>
  ({ needsReview }: Reviewing): boolean =>
    Option.exists(needsReview.open, ({ id }) => id === reviewIdOf(index));

const ended =
  (...statuses: ReadonlyArray<Observed["needsReview"]["sent"][number]["status"]>) =>
  ({ needsReview }: Reviewing): boolean =>
    needsReview.sent.map(({ status }) => status).join() === statuses.join();

const isBack = (state: Observed): boolean => ended("Failed")(state) && isOpen(1)(state);

describe("answering a movement that waits for review", () => {
  it.effect("records nothing until its facts are complete, then opens the next one at once", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar({
        reviews: usualReviews,
        transactions: usualMovements,
      });

      yield* run(goTo("movimientos"));
      yield* run(goTo("por-revisar"));

      const incomplete = yield* run(confirm);

      expect(isOpen(1)(incomplete)).toBe(true);
      expect(incomplete.needsReview).toMatchObject({ pendingCount: 3, done: 0, confirmations: 0 });

      yield* run(OpenReviewFact.make({ fact: Option.some("direction") }));
      yield* run(
        type({
          direction: Option.some("outflow"),
          category: Option.some(categoryIds.mercado),
          counterparty: "Laura",
        })
      );

      const { asked, release } = yield* network.hold(edits);
      const confirmed = yield* run(confirm);

      expect(isOpen(2)(confirmed)).toBe(true);
      expect(confirmed.needsReview).toMatchObject({
        pendingCount: 2,
        done: 1,
        confirmations: 1,
        latestAction: Option.some("Confirm"),
        openedFact: Option.none(),
      });

      yield* asked;
      yield* release;
      yield* until(({ historyRows }) => historyRows.length > usualMovements.length);

      const listed = yield* run(goTo("movimientos"));
      const row = listed.historyRows.find(({ amount }) => amount === "COP 320.000,00");

      expect(network.sent(edits)).toBe(1);
      expect(listed.needsReview).toMatchObject({ pendingCount: 2, done: 0, sent: [] });
      expect(listed.historyRows).toHaveLength(usualMovements.length + 1);
      expect(row).toMatchObject({
        counterparty: Option.some("Laura"),
        categoryId: categoryIds.mercado,
        direction: "outflow",
        day: "2026-03-17",
      });
      expect(recorded().at(-1)?.occurredAt).toBe("2026-03-17T05:00:00.000Z");
    })
  );

  it.effect("keeps the original time unless the User chooses another day", () =>
    Effect.gen(function* () {
      const { run, until, recorded } = yield* openPorRevisar({ reviews: manyReviews(2) });

      yield* run(confirm);
      yield* until(isOpen(2));
      yield* run(type({ day: Option.some("2026-03-10"), counterparty: "  " }));
      yield* run(confirm);
      yield* until(ended());

      expect(recorded()).toMatchObject([
        { counterparty: "Recibo 1", occurredAt: "2026-03-17T23:42:00.000Z" },
        { occurredAt: "2026-03-10T05:00:00.000Z" },
      ]);
      expect(recorded()[1]).not.toHaveProperty("counterparty");
    })
  );

  it.effect("returns to a skipped one with its typed facts when it is undone in time", () =>
    Effect.gen(function* () {
      const { run, network, clock } = yield* openPorRevisar({
        reviews: manyReviews(2),
        waits: "Held",
      });

      yield* run(type({ counterparty: "Laura" }));

      const skipped = yield* run(skip);

      expect(isOpen(2)(skipped)).toBe(true);
      expect(skipped.needsReview).toMatchObject({
        pendingCount: 1,
        done: 1,
        confirmations: 0,
        latestAction: Option.some("Skip"),
      });

      yield* clock.nextWait;
      yield* clock.pass("3999 millis");

      const undone = yield* run(UndoSkip.make({}));

      expect(isOpen(1)(undone)).toBe(true);
      expect(Option.getOrThrow(undone.needsReview.open).facts.counterparty).toBe("Laura");
      expect(undone.needsReview).toMatchObject({ pendingCount: 2, done: 0, sent: [] });

      yield* clock.pass("10 seconds");
      yield* run(goTo("inicio"));

      expect(network.sent(edits)).toBe(0);
    })
  );

  it.effect("keeps the facts typed in the next one when a skip is undone", () =>
    Effect.gen(function* () {
      const { run } = yield* openPorRevisar({ reviews: manyReviews(3), waits: "Held" });

      yield* run(skip);
      yield* run(type({ counterparty: "Laura" }));
      yield* run(UndoSkip.make({}));

      const next = yield* run(confirm);

      expect(isOpen(2)(next)).toBe(true);
      expect(Option.getOrThrow(next.needsReview.open).facts.counterparty).toBe("Laura");
    })
  );

  it.effect("keeps the facts typed in a failed one when the skip of another is undone", () =>
    Effect.gen(function* () {
      const { run, until, network, passNextWait } = yield* openPorRevisar({
        reviews: manyReviews(2),
        waits: "Held",
      });

      network.answerAll(edits, unavailable);
      yield* run(confirm);
      yield* Effect.replicateEffect(passNextWait, 3);
      yield* until(ended("Failed"));

      const failed = yield* run(skip);

      expect(isOpen(1)(failed)).toBe(true);

      yield* run(type({ counterparty: "Laura" }));
      yield* run(UndoSkip.make({}));

      const next = yield* run(confirm);

      expect(isOpen(1)(next)).toBe(true);
      expect(Option.getOrThrow(next.needsReview.open).facts.counterparty).toBe("Laura");
    })
  );

  it.effect("sends one skip of a movement with facts missing, too late to undo after 4 s", () =>
    Effect.gen(function* () {
      const { run, until, network, clock, recorded } = yield* openPorRevisar({
        reviews: usualReviews.slice(0, 2),
        waits: "Held",
      });

      const { asked, release } = yield* network.hold(edits);
      const skipped = yield* run(skip);

      expect(isOpen(2)(skipped)).toBe(true);

      yield* clock.nextWait;
      yield* clock.pass("3999 millis");
      yield* run(goTo("por-revisar"));

      expect(network.sent(edits)).toBe(0);

      yield* clock.pass("1 millis");
      yield* asked;

      const late = yield* run(UndoSkip.make({}));

      expect(isOpen(2)(late)).toBe(true);
      expect(ended("Sending")(late)).toBe(true);

      yield* release;

      const settled = yield* until(ended());

      expect(settled.needsReview.pendingCount).toBe(1);
      expect(network.sent(edits)).toBe(1);
      expect(recorded()).toStrictEqual([]);
    })
  );

  it.effect("counts as recorded, once, a confirmation whose answer was lost", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar();

      network.answerNext(edits, lostAnswer);
      yield* run(confirm);

      const settled = yield* until(ended());

      expect(settled.needsReview).toMatchObject({ pendingCount: 0, done: 1 });
      expect(recorded()).toHaveLength(1);
    })
  );

  it.effect("puts back a movement whose confirmation failed, and records it on retry", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar({ reviews: manyReviews(3) });

      network.answerAll(edits, unavailable);

      const confirmed = yield* run(confirm);

      expect(confirmed.needsReview).toMatchObject({ pendingCount: 2, done: 1 });

      const failed = yield* until(ended("Failed"));

      expect(network.sent(edits)).toBe(4);
      expect(isOpen(2)(failed)).toBe(true);
      expect(failed.needsReview).toMatchObject({ pendingCount: 3, done: 0 });
      expect(recorded()).toStrictEqual([]);

      network.answerNormally();
      yield* run(retry);

      const settled = yield* until(ended());

      expect(isOpen(2)(settled)).toBe(true);
      expect(settled.needsReview).toMatchObject({ pendingCount: 2, done: 1 });
      expect(recorded()).toMatchObject([{ counterparty: "Recibo 1" }]);
    })
  );

  it.effect("offers a hidden failure again only when Fidy returns from the background", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* openPorRevisar({ reviews: manyReviews(2) });

      network.answerAll(edits, unavailable);
      yield* run(confirm);
      yield* run(confirm);
      yield* until(ended("Failed", "Failed"));

      const first = yield* run(HideReviewFailure.make({ id: reviewIdOf(1) }));

      expect(ended("FailureHidden", "Failed")(first)).toBe(true);

      const hidden = yield* run(HideReviewFailure.make({ id: reviewIdOf(2) }));

      expect(ended("FailureHidden", "FailureHidden")(hidden)).toBe(true);
      expect(hidden.needsReview.pendingCount).toBe(2);
      expect(ended("FailureHidden", "FailureHidden")(yield* run(retry))).toBe(true);

      yield* run(become("background"));

      expect(ended("Failed", "Failed")(yield* run(become("active")))).toBe(true);
    })
  );

  it.effect("retries with the facts corrected since the failure", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar();

      network.answerAll(edits, unavailable);
      yield* run(confirm);
      yield* until(isBack);
      network.answerNormally();
      yield* run(type({ amount: "2500,5" }));
      yield* run(retry);
      yield* until(ended());

      expect(recorded()).toMatchObject([{ money: { amount: "2500.5", currency: "COP" } }]);
    })
  );

  it.effect("sends an answer once more over the revision that another client left", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts, recorded } = yield* openPorRevisar();

      accounts.alice.reviews = accounts.alice.reviews.map(({ detail, material }) => ({
        detail: { ...detail, revision: 1, item: { ...detail.item, revision: 1 } },
        material,
      }));
      yield* run(confirm);
      yield* until(ended());

      expect(network.sent(edits)).toBe(2);
      expect(recorded()).toHaveLength(1);
    })
  );
});

describe("a movement that stopped waiting for review", () => {
  it.effect("becomes gone when it is confirmed, until its notice is hidden", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts, recorded } = yield* openPorRevisar();

      accounts.alice.reviews = [];
      yield* run(confirm);

      const gone = yield* until(ended("Gone"));

      expect(gone.needsReview.pendingCount).toBe(0);

      const sent = network.sent(edits);

      expect(ended("Gone")(yield* run(retry))).toBe(true);
      expect(network.sent(edits)).toBe(sent);

      const hidden = yield* run(HideReviewFailure.make({ id: reviewIdOf(1) }));

      expect(hidden.needsReview.sent).toStrictEqual([]);
      expect(recorded()).toStrictEqual([]);
    })
  );

  it.effect("is gone when it was recorded elsewhere, also after a limited request", () =>
    Effect.gen(function* () {
      const { run, until, network, reopen, recorded } = yield* openPorRevisar();
      const elsewhere = yield* reopen;

      yield* elsewhere.run(goTo("por-revisar"));
      yield* elsewhere.run(type({ counterparty: "Laura" }));
      yield* elsewhere.run(confirm);
      yield* elsewhere.until(ended());
      network.answerNext(edits, limited);
      yield* run(confirm);
      yield* until(ended("Gone"));

      expect(recorded()).toMatchObject([{ counterparty: "Laura" }]);
    })
  );

  it.effect("is gone when another client skipped it while its confirmation was unanswered", () =>
    Effect.gen(function* () {
      const { run, until, network, reopen, recorded } = yield* openPorRevisar();
      const elsewhere = yield* reopen;

      yield* elsewhere.run(goTo("por-revisar"));

      const { asked, release } = yield* network.hold(edits, unavailable);

      yield* run(confirm);
      yield* asked;
      yield* elsewhere.run(skip);
      yield* elsewhere.until(ended());
      yield* release;
      yield* until(ended("Gone"));

      expect(recorded()).toStrictEqual([]);
    })
  );

  it.effect("counts as recorded when the same facts are retried after an unseen success", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar();

      network.answerAll(edits, appliedYetUnavailable);
      yield* run(confirm);
      yield* until(isBack);
      network.answerNormally();
      yield* run(retry);

      const settled = yield* until(ended());

      expect(settled.needsReview).toMatchObject({ pendingCount: 0, open: Option.none() });
      expect(recorded()).toHaveLength(1);
    })
  );

  it.effect("is gone when other facts are confirmed after an unseen success", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar();

      network.answerAll(edits, appliedYetUnavailable);
      yield* run(confirm);
      yield* until(isBack);
      network.answerNormally();
      yield* run(type({ counterparty: "Laura" }));
      yield* run(confirm);
      yield* until(ended("Gone"));

      expect(recorded()).toMatchObject([{ counterparty: "Recibo 1" }]);
    })
  );

  it.effect("is gone too when it was skipped and undone before those other facts", () =>
    Effect.gen(function* () {
      const { run, until, network, clock, recorded, passNextWait } = yield* openPorRevisar({
        waits: "Held",
      });

      network.answerAll(edits, appliedYetUnavailable);
      yield* run(confirm);
      yield* Effect.replicateEffect(passNextWait, 3);
      yield* until(isBack);
      network.answerNormally();
      yield* run(skip);
      yield* clock.nextWait;
      yield* run(UndoSkip.make({}));
      yield* run(type({ counterparty: "Laura" }));
      yield* run(confirm);
      yield* passNextWait.pipe(Effect.forever, Effect.forkScoped);
      yield* until(ended("Gone"));

      expect(recorded()).toMatchObject([{ counterparty: "Recibo 1" }]);
    })
  );

  it.effect("counts as recorded after a failed skip and a confirmation with a lost answer", () =>
    Effect.gen(function* () {
      const { run, until, network, recorded } = yield* openPorRevisar();

      network.answerAll(edits, unavailable);
      yield* run(skip);
      yield* until(isBack);
      network.answerNormally();
      network.answerNext(edits, lostAnswer);
      yield* run(type({ counterparty: "Laura" }));
      yield* run(confirm);
      yield* until(ended());

      expect(recorded()).toMatchObject([{ counterparty: "Laura" }]);
    })
  );
});

describe("the reviews of a User who logged out", () => {
  it.effect("do not stop the read of the next User when their answer arrives late", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPorRevisar();
      const answer = yield* network.holdAnswer(edits);

      yield* run(confirm);
      yield* answer.asked;
      yield* run(Logout.make({}));

      const read = yield* network.hold(workspace);
      const login = yield* Effect.forkChild(run(Login.make({ as: "bob" })));

      yield* read.asked;
      yield* answer.release;
      yield* read.release;
      yield* Fiber.join(login);

      const { needsReview } = yield* run(goTo("por-revisar"));

      expect(needsReview).toMatchObject({ loading: "Ready", pendingCount: 0, sent: [] });
    })
  );

  it.effect("are not shown to the next User, nor their answers and reads repeated", () =>
    Effect.gen(function* () {
      const { run, until, network, clock } = yield* openPorRevisar({
        reviews: manyReviews(3),
        waits: "Held",
      });

      network.answerNext(edits, unavailable);
      network.answerNext(reading(3), limited);
      yield* run(type({ counterparty: "Laura" }));
      yield* run(confirm).pipe(Effect.forkChild);
      yield* clock.nextWait;
      yield* clock.nextWait;

      const logout = yield* Effect.forkChild(run(Logout.make({})));

      yield* until(({ session }) => !("user" in session));

      const login = yield* Effect.forkChild(run(Login.make({ as: "bob" })));

      yield* until(({ session }) => "user" in session && session.user.id === bob);
      yield* clock.pass("20 seconds");
      yield* Fiber.join(logout);
      yield* Fiber.join(login);

      const { needsReview } = yield* run(goTo("por-revisar"));

      expect(network.sent(edits)).toBe(1);
      expect(network.sent(reading(3))).toBe(1);
      expect(needsReview).toMatchObject({
        loading: "Ready",
        opening: "Idle",
        pendingCount: 0,
        done: 0,
        open: Option.none(),
        sent: [],
        confirmations: 0,
        latestAction: Option.none(),
      });
    })
  );
});
