import { describe, expect, it } from "@effect/vitest";
import { categoryIds } from "@fidy/server/client";
import { Effect, Option } from "effect";
import { Login, Logout, State } from "@/commands/catalog";
import { RefreshDashboard } from "@/features/dashboard/contract";
import {
  HideCorrectionFailure,
  OpenCorrection,
  RetryCorrection,
} from "@/features/transactions/contract";
import { idOf, namesOf } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo, openMovimientos } from "./moves";
import { type Answer, appliedYetUnavailable, limited, unavailable } from "./network";
import { changeLedger } from "./served-ledger";

const reading = `GET /transactions/${idOf(2)}`;

const saving = `PUT /transactions/${idOf(2)}`;

const savingOther = `PUT /transactions/${idOf(3)}`;

const retry = RetryCorrection.make({});

type Sent = Observed["corrections"]["sent"][number];

const statusesOf = ({
  corrections,
}: Pick<Observed, "corrections">): ReadonlyArray<Sent["status"]> =>
  corrections.sent.map(({ status }) => status);

const ended =
  (...statuses: ReadonlyArray<Sent["status"]>) =>
  (state: Observed): boolean =>
    statusesOf(state).join() === statuses.join();

const everyAttempt = (answer: Answer): ReadonlyArray<Answer> => [answer, answer, answer, answer];

type Change = Parameters<typeof changeLedger>[0]["change"];

const moved: Change = (transactions) =>
  transactions.map((each) =>
    each.id === idOf(2) ? { ...each, categoryId: categoryIds.mercado, revision: 1 } : each
  );

const removed: Change = (transactions) => transactions.filter(({ id }) => id !== idOf(2));

const answeringAfter =
  (change: Parameters<typeof changeLedger>[0]): Answer =>
  ({ answered }) =>
    Effect.andThen(
      Effect.sync(() => changeLedger(change)),
      answered
    );

describe("a correction that was not saved", () => {
  it.effect("shows the last saved facts, and saves on retry unless its failure is hidden", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerAll(saving, unavailable);
      yield* correct(2, { amount: "50000" });

      const failed = yield* until(ended("Failed"));

      expect(network.sent(saving)).toBe(4);
      expect(failed.historyRows[1]?.amount).toBe("COP 48.500,00");
      expect(failed.feedRows[1]?.amount).toBe("COP 48.500,00");

      const hide = HideCorrectionFailure.make({ key: failed.corrections.sent[0]?.key ?? "" });
      const hidden = yield* run(hide);

      expect(statusesOf(hidden)).toStrictEqual(["FailureHidden"]);
      expect(statusesOf(yield* run(retry))).toStrictEqual(["FailureHidden"]);
      expect(network.sent(saving)).toBe(4);

      yield* run(become("background"));

      const returned = yield* run(become("active"));

      expect(statusesOf(returned)).toStrictEqual(["Failed"]);

      network.answerNormally();
      yield* run(retry);

      const settled = yield* until(ended());

      expect(saved(2)).toMatchObject([{ money: { amount: "50000" }, revision: 1 }]);
      expect(settled.historyRows[1]?.amount).toBe("COP 50.000,00");
    })
  );

  it.effect("keeps two of different facts apart and retries the oldest first", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerAll(saving, unavailable);
      yield* correct(2, { counterparty: "Hamburguesas" });

      const reopened = yield* run(OpenCorrection.make({ id: idOf(2) }));

      expect(reopened.corrections.open).toMatchObject({
        value: { draft: { counterparty: "Hamburguesas" } },
      });

      yield* correct(2, { category: Option.some(categoryIds.mercado) });

      const failed = yield* until(ended("Failed", "Failed"));

      const hidden = yield* run(
        HideCorrectionFailure.make({ key: failed.corrections.sent[0]?.key ?? "" })
      );

      expect(statusesOf(hidden)).toStrictEqual(["FailureHidden", "Failed"]);

      yield* run(become("background"));
      yield* run(become("active"));
      network.answerNormally();

      const { asked, release } = yield* network.hold(saving);
      const retried = yield* run(retry);

      expect(statusesOf(retried)).toStrictEqual(["Sending", "Failed"]);

      yield* asked;
      yield* release;
      yield* until(ended("Failed"));

      expect(saved(2)).toMatchObject([
        {
          counterparty: "Hamburguesas",
          categoryId: categoryIds.restaurantes,
          revision: 1,
        },
      ]);

      yield* run(retry);
      yield* until(ended());

      expect(saved(2)).toMatchObject([
        {
          counterparty: "Hamburguesas",
          categoryId: categoryIds.mercado,
          revision: 2,
        },
      ]);
    })
  );

  it.effect("keeps the same fact of different Transactions apart", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      [saving, savingOther].forEach((request) => network.answerAll(request, unavailable));
      yield* correct(2, { amount: "50000" });
      yield* correct(3, { amount: "60000" });
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(retry);
      yield* until(ended("Failed"));

      expect(saved(2)).toMatchObject([{ money: { amount: "50000" }, revision: 1 }]);
      expect(saved(3)).toMatchObject([{ money: { amount: "92000" }, revision: 0 }]);

      yield* run(retry);
      yield* until(ended());

      expect(saved(3)).toMatchObject([{ money: { amount: "60000" }, revision: 1 }]);
    })
  );

  it.effect("is not offered again once a later one of the same fact was saved", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerNext(saving, ...everyAttempt(appliedYetUnavailable));
      yield* correct(2, { amount: "50000" });
      yield* correct(2, { amount: "60000" });
      yield* until(ended());

      expect(saved(2)).toMatchObject([{ money: { amount: "60000" }, revision: 2 }]);

      const sent = network.sent(saving);
      const retried = yield* run(retry);

      expect(retried.corrections.sent).toStrictEqual([]);
      expect(network.sent(saving)).toBe(sent);
    })
  );

  it.effect("gives way to a later one of the same fact when both end unanswered", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerAll(saving, appliedYetUnavailable);
      yield* correct(2, { amount: "50000" });

      const later = yield* correct(2, { amount: "60000" });
      const failed = yield* until(ended("Failed"));

      expect(failed.corrections.sent[0]?.key).toBe(later.corrections.sent[1]?.key);

      network.answerNormally();
      yield* run(retry);

      const settled = yield* until(ended());

      expect(saved(2)).toMatchObject([{ money: { amount: "60000" }, revision: 2 }]);
      expect(settled.historyRows[1]?.amount).toBe("COP 60.000,00");
    })
  );

  it.effect("sends on retry only the facts that a later one did not change", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerAll(saving, unavailable);
      yield* correct(2, { amount: "50000", counterparty: "Hamburguesas" });
      yield* correct(2, { amount: "60000" });
      yield* until(ended("Failed", "Failed"));
      network.answerNormally();
      yield* run(retry);
      yield* until(ended("Failed"));

      expect(saved(2)).toMatchObject([
        {
          money: { amount: "48500" },
          counterparty: "Hamburguesas",
          revision: 1,
        },
      ]);

      yield* run(retry);
      yield* until(ended());

      expect(saved(2)).toMatchObject([
        {
          money: { amount: "60000" },
          counterparty: "Hamburguesas",
          revision: 2,
        },
      ]);
    })
  );

  it.effect("does not lose the one saved while it is being retried", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerNext(saving, ...everyAttempt(unavailable));
      yield* correct(2, { amount: "50000", notes: "Con Laura y Juan" });
      yield* until(ended("Failed"));

      const { asked, release } = yield* network.hold(saving);

      yield* run(retry);
      yield* asked;

      const readsBefore = network.sent(reading);
      const both = yield* correct(2, { amount: "60000" });

      expect(both.historyRows[1]?.amount).toBe("COP 60.000,00");
      expect(statusesOf(both)).toStrictEqual(["Sending", "Sending"]);
      expect(network.sent(reading)).toBe(readsBefore);

      yield* release;
      yield* until(ended());

      expect(saved(2)).toMatchObject([
        {
          money: { amount: "60000" },
          notes: "Con Laura y Juan",
          revision: 2,
        },
      ]);
    })
  );

  it.effect("is replaced by the next one of the same fact, saved over the current revision", () =>
    Effect.gen(function* () {
      const { until, network, correct, saved } = yield* openMovimientos();

      network.answerNext(saving, ...everyAttempt(appliedYetUnavailable));
      yield* correct(2, { amount: "50000" });
      yield* until(ended("Failed"));

      const next = yield* correct(2, { amount: "60000" });

      expect(statusesOf(next)).toStrictEqual(["Sending"]);

      yield* until(ended());

      expect(saved(2)).toMatchObject([{ money: { amount: "60000" }, revision: 2 }]);
    })
  );

  it.effect("keeps only the fact that a later saved one did not change", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved } = yield* openMovimientos();

      network.answerNext(saving, ...everyAttempt(unavailable));
      yield* correct(2, { amount: "50000", counterparty: "Hamburguesas" });
      yield* until(ended("Failed"));
      yield* correct(2, { amount: "60000" });
      yield* until(ended("Failed"));

      expect(saved(2)).toMatchObject([
        {
          money: { amount: "60000" },
          counterparty: "El Corral",
          revision: 1,
        },
      ]);

      yield* run(retry);
      yield* until(ended());

      expect(saved(2)).toMatchObject([
        {
          money: { amount: "60000" },
          counterparty: "Hamburguesas",
          revision: 2,
        },
      ]);
    })
  );

  it.effect("tries once more by itself over what another client changed in between", () =>
    Effect.gen(function* () {
      const { until, network, correct, saved, accounts } = yield* openMovimientos();

      network.answerNext(saving, answeringAfter({ ledger: accounts.alice.ledger, change: moved }));
      yield* correct(2, { amount: "50000" });
      yield* until(ended());

      expect(network.sent(reading)).toBe(2);
      expect(saved(2)).toMatchObject([
        {
          money: { amount: "50000" },
          categoryId: categoryIds.mercado,
          revision: 2,
        },
      ]);
    })
  );

  it.effect("is gone, with its row, when the server no longer has the Transaction", () =>
    Effect.gen(function* () {
      const { run, until, network, correct, saved, accounts } = yield* openMovimientos();
      const { ledger } = accounts.alice;
      const { transactions: before } = ledger;

      network.answerNext(
        saving,
        ...everyAttempt(unavailable),
        answeringAfter({ ledger, change: removed })
      );
      yield* correct(2, { counterparty: "Hamburguesas" });
      yield* until(ended("Failed"));
      yield* correct(2, { amount: "50000" });

      const gone = yield* until(ended("Gone"));

      expect(saved(2)).toStrictEqual([]);

      const left = ["Acme S.A.", "Crepes & Waffles", "Éxito", "Cabify"];

      expect(network.sent(reading)).toBe(3);
      expect(namesOf(gone.historyRows)).toStrictEqual(left);
      expect(namesOf(gone.feedRows)).toStrictEqual(left);

      yield* run(goTo("inicio"));
      changeLedger({ ledger, change: () => before });

      const stale = yield* run(RefreshDashboard.make({}));

      expect(namesOf(stale.feedRows)).toStrictEqual(left);

      network.answerAll(savingOther, unavailable);
      yield* correct(3, { amount: "60000" });
      yield* until(ended("Gone", "Failed"));

      const retried = yield* run(retry);

      expect(statusesOf(retried)).toStrictEqual(["Gone", "Failed"]);
      expect(network.sent(reading)).toBe(3);
      expect(network.sent(savingOther)).toBe(4);

      const hidden = yield* run(
        HideCorrectionFailure.make({ key: gone.corrections.sent[0]?.key ?? "" })
      );

      expect(statusesOf(hidden)).toStrictEqual(["Failed"]);
      expect(namesOf(hidden.feedRows)).toStrictEqual(left);
    })
  );
});

describe("a correction in flight when the WebSession changes", () => {
  it.effect.each([
    { title: "the save", request: saving, answer: unavailable },
    { title: "the limited read before it", request: reading, answer: limited },
  ])("does not send $title again, also for the same User", ({ request, answer }) =>
    Effect.gen(function* () {
      const { run, network, clock, correct, saved } = yield* openMovimientos({ waits: "Held" });

      network.answerNext(request, answer);
      yield* correct(2, { amount: "50000" });
      yield* clock.nextWait;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "alice" }));

      const before = network.requests().filter((each) => each.includes(idOf(2)));

      yield* clock.pass("20 seconds");

      const { corrections } = yield* run(State.make({}));

      expect(network.sent(request)).toBe(1);
      expect(network.requests().filter((each) => each.includes(idOf(2)))).toStrictEqual(before);
      expect(saved(2)).toMatchObject([{ money: { amount: "48500" }, revision: 0 }]);
      expect(corrections.sent).toStrictEqual([]);
    })
  );
});
