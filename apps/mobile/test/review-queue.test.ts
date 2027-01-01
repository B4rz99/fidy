import { describe, expect, it } from "@effect/vitest";
import {
  type Currency,
  type NeedsReviewItemId,
  type ReviewDraft,
  categoryIds,
} from "@fidy/server/client";
import { Effect, Option } from "effect";
import type { AppState } from "@/commands/catalog";
import { AppLockModel } from "@/features/app-lock/model";
import { RefreshDashboard } from "@/features/dashboard/contract";
import {
  ConfirmReview,
  EditReview,
  type FactChanges,
  OpenReviewFact,
  type OpenedReview,
  OriginalText,
  OriginalUnread,
  type ReviewFacts,
  SearchCurrency,
  SkipReview,
} from "@/features/needs-review/contract";
import { currenciesMatching, suggestedCurrencies } from "@/features/needs-review/currencies";
import { missingFacts, openedReview, withChanges } from "@/features/needs-review/facts";
import {
  manyReviews,
  namesOf,
  now,
  reviewIdOf,
  usualMovements,
  usualReviews,
  waitingReview,
} from "./fixtures";
import { become, goTo } from "./moves";
import { noAnswer, unavailable } from "./network";
import { openApp } from "./open-app";

const workspace = "GET /ingestion/review-workspace";

const reading = (index: number): string => `GET /ingestion/review-workspace/${reviewIdOf(index)}`;

const edits = "POST /ingestion/review-workspace/edits";

type Reviewing = Pick<AppState, "needsReview">;

const openReview = ({ needsReview }: Reviewing): OpenedReview =>
  Option.getOrThrow(needsReview.open);

const openedId = ({ needsReview }: Reviewing): Option.Option<NeedsReviewItemId> =>
  Option.map(needsReview.open, ({ id }) => id);

const shows =
  (index: number) =>
  (state: Reviewing): boolean =>
    Option.contains(openedId(state), reviewIdOf(index));

describe("the movements waiting for review", () => {
  it.effect("are counted in Movimientos and opened one at a time in Por revisar", () =>
    Effect.gen(function* () {
      const { run } = yield* openApp({ transactions: usualMovements, reviews: usualReviews });
      const listed = yield* run(goTo("movimientos"));

      expect(listed.needsReview).toMatchObject({ pendingCount: 3, open: Option.none() });
      expect(listed.historyRows).toHaveLength(usualMovements.length);

      const opened = yield* run(goTo("por-revisar"));

      expect(opened.needsReview).toMatchObject({ loading: "Ready", opening: "Idle", done: 0 });
      expect(openReview(opened)).toMatchObject({
        id: reviewIdOf(1),
        source: "statement",
        original: OriginalText.make({ text: "TRANSF BANCOLOMBIA 320.000,00", truncated: false }),
        facts: {
          amount: "320.000",
          currency: Option.some("COP"),
          direction: Option.none(),
          day: Option.some("2026-03-17"),
          category: Option.none(),
          counterparty: "Transferencia Bancolombia",
        },
        missing: ["direction"],
      });
    })
  );

  it.effect("are counted beyond the page that is read", () =>
    Effect.gen(function* () {
      const { run } = yield* openApp({ reviews: manyReviews(55) });
      const { needsReview } = yield* run(goTo("movimientos"));

      expect(needsReview.pendingCount).toBe(55);
    })
  );

  it.effect("keep coming when the page read runs out", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* openApp({
        reviews: manyReviews(5),
        reviewsPerPage: 2,
      });

      const { release } = yield* network.hold(edits);
      const second = yield* network.hold(edits);

      yield* run(goTo("por-revisar"));
      yield* run(ConfirmReview.make({}));

      const waiting = yield* run(ConfirmReview.make({}));

      expect(waiting.needsReview).toMatchObject({ pendingCount: 3, open: Option.none() });

      yield* release;
      yield* second.release;

      const next = yield* until(shows(3));

      expect(next.needsReview).toMatchObject({ pendingCount: 3, loading: "Ready", done: 2 });
    })
  );

  it.effect("are reported as failed, not as none left, when the next page cannot be read", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* openApp({
        reviews: manyReviews(5),
        reviewsPerPage: 2,
      });

      yield* run(goTo("por-revisar"));
      network.answerAll(workspace, unavailable);
      yield* run(ConfirmReview.make({}));
      yield* run(ConfirmReview.make({}));

      const failed = yield* until(({ needsReview }) => needsReview.loading === "Failed");

      expect(failed.needsReview).toMatchObject({ pendingCount: 3, open: Option.none() });

      network.answerNormally();

      expect(shows(3)(yield* run(RefreshDashboard.make({})))).toBe(true);
    })
  );

  it.effect("say that opening failed, and open on a refresh", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openApp({ reviews: usualReviews });

      network.answerAll(reading(1), unavailable);

      const failed = yield* run(goTo("por-revisar"));

      expect(failed.needsReview).toMatchObject({ opening: "Failed", open: Option.none() });

      network.answerNormally();

      const read = network.sent(workspace);
      const refreshed = yield* run(RefreshDashboard.make({}));

      expect(network.sent(workspace)).toBe(read + 1);
      expect(refreshed.needsReview.opening).toBe("Idle");
      expect(shows(1)(refreshed)).toBe(true);
    })
  );

  it.effect("pass over one that another client answered before it opened", () =>
    Effect.gen(function* () {
      const { run, reopen } = yield* openApp({ reviews: manyReviews(2) });
      const elsewhere = yield* reopen;

      yield* run(goTo("movimientos"));
      yield* elsewhere.run(goTo("por-revisar"));
      yield* elsewhere.run(SkipReview.make({}));
      yield* elsewhere.until(({ needsReview }) => needsReview.sent.length === 0);

      const opened = yield* run(goTo("por-revisar"));

      expect(shows(2)(opened)).toBe(true);
      expect(opened.needsReview.pendingCount).toBe(1);
    })
  );

  it.effect("open from the list already read when it cannot be read again", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openApp({ reviews: manyReviews(1) });

      yield* run(goTo("movimientos"));
      network.answerAll(workspace, unavailable);

      const opened = yield* run(goTo("por-revisar"));

      expect(shows(1)(opened)).toBe(true);
      expect(opened.needsReview.loading).toBe("Ready");
    })
  );

  it.effect("open with the command that brings Fidy back, also with unlock off", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openApp({ reviews: usualReviews });

      yield* run(become("active"));
      network.disconnect();

      const failed = yield* run(goTo("por-revisar"));

      expect(failed.needsReview.open).toStrictEqual(Option.none());

      yield* run(become("background"));
      network.answerNormally();

      expect(shows(1)(yield* run(become("active")))).toBe(true);
    })
  );

  it.effect.each<"Open" | "Protected">(["Open", "Protected"])(
    "open by themselves when Fidy comes back with a connection (%s session)",
    (session) =>
      Effect.gen(function* () {
        const { run, within, until, network } = yield* openApp({
          reviews: usualReviews,
          session,
          sensor: "match",
        });

        yield* run(become("active"));
        yield* run(goTo("inicio"));
        network.disconnect();

        const failed = yield* run(goTo("por-revisar"));

        expect(failed.needsReview.open).toStrictEqual(Option.none());

        yield* run(become("background"));
        network.answerNormally();
        yield* within(AppLockModel.use((model) => model.changePresence("active")));

        const opened = yield* until(shows(1));

        expect(opened.needsReview).toMatchObject({ loading: "Ready", opening: "Idle" });
      })
  );

  it.effect("close with the facts typed in them when the User leaves Por revisar", () =>
    Effect.gen(function* () {
      const { run } = yield* openApp({ reviews: usualReviews });

      yield* run(goTo("por-revisar"));

      const typed = yield* run(EditReview.make({ changes: { counterparty: "Laura" } }));

      expect(openReview(typed).facts.counterparty).toBe("Laura");

      const left = yield* run(goTo("inicio"));

      expect(left.needsReview.open).toStrictEqual(Option.none());

      const returned = yield* run(goTo("por-revisar"));

      expect(shows(1)(returned)).toBe(true);
      expect(openReview(returned).facts.counterparty).toBe("Transferencia Bancolombia");
    })
  );

  it.effect("open and can be answered although their original could not be read", () =>
    Effect.gen(function* () {
      const { run, until, network, accounts } = yield* openApp({ reviews: manyReviews(1) });

      network.answerAll(`${reading(1)}/material`, unavailable);

      const opened = yield* run(goTo("por-revisar"));

      expect(openReview(opened).original).toStrictEqual(OriginalUnread.make({}));

      yield* run(ConfirmReview.make({}));
      yield* until(({ needsReview }) => needsReview.sent.length === 0);

      expect(namesOf(accounts.alice.ledger.transactions)).toStrictEqual(["Recibo 1"]);
    })
  );

  it.effect("read again an original that could not be read ahead", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openApp({ reviews: manyReviews(2) });

      network.answerNext(`${reading(2)}/material`, unavailable);
      yield* run(goTo("por-revisar"));

      const next = yield* run(ConfirmReview.make({}));

      expect(shows(2)(next)).toBe(true);
      expect(openReview(next).original).toMatchObject({ text: "original 2" });
    })
  );

  it.effect("show the one read ahead at once while the server does not answer", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openApp({ reviews: manyReviews(2) });

      yield* run(goTo("por-revisar"));
      [edits, workspace, reading(2)].forEach((request) => network.answerAll(request, noAnswer));

      const next = yield* run(ConfirmReview.make({}));

      expect(shows(2)(next)).toBe(true);
      expect(next.needsReview).toMatchObject({ opening: "Idle", pendingCount: 1 });
      expect(openReview(next).original).toMatchObject({ text: "original 2" });
    })
  );
});

describe("the facts of a movement waiting for review", () => {
  const { detail } = waitingReview({ index: 1 });

  const factsRead = (written: Partial<typeof ReviewDraft.Encoded>): ReviewFacts =>
    openedReview({
      detail: waitingReview({ index: 1, draft: written }).detail,
      material: Option.none(),
      now,
    }).facts;

  const { facts: noFacts } = openedReview({ detail, material: Option.none(), now });

  const edited = (facts: ReviewFacts, changes: FactChanges): ReviewFacts =>
    withChanges({ review: { facts, timeZone: "America/Bogota" }, changes, now });

  const inCurrency = (currency: Currency): FactChanges => ({ currency: Option.some(currency) });

  it("read an amount typed on the web with the decimals of its Currency", () => {
    const typed = factsRead({ amount: "320000,5", currency: "USD" });

    expect(typed.amount).toBe("320.000,5");
    expect(missingFacts(typed)).toStrictEqual(["direction", "day"]);

    const ambiguous = factsRead({ amount: "12.99", currency: "USD" });

    expect(ambiguous.amount).toBe("");
    expect(missingFacts(ambiguous)).toContain("amount");
  });

  it("have a Category only when the User had chosen it", () => {
    const categoryId = categoryIds.mercado;
    const chosen = factsRead({ categoryId, userProvidedFields: ["categoryId"] });

    expect(factsRead({ categoryId }).category).toStrictEqual(Option.none());
    expect(chosen.category).toStrictEqual(Option.some(categoryId));
  });

  it("miss a day that has not arrived in the User's time zone", () => {
    expect(factsRead({ occurredAt: "2026-03-18" }).day).toStrictEqual(Option.some("2026-03-18"));

    ["2026-03-19", "2999-01-01", "2999-01-01T00:00:00.000Z"].forEach((occurredAt) => {
      const future = factsRead({ occurredAt });

      expect(future.day).toStrictEqual(Option.none());
      expect(missingFacts(future)).toContain("day");
    });

    const chosen = edited(noFacts, { day: Option.some("2999-01-01") });

    expect(missingFacts(chosen)).toContain("day");
  });

  it("keep the amount as typed when only the Currency changes", () => {
    const inDollars = edited(noFacts, { amount: "12,99", ...inCurrency("USD") });
    const inYen = edited(inDollars, inCurrency("JPY"));

    expect(inYen.amount).toBe("12,99");
    expect(missingFacts(inYen)).toContain("amount");

    const back = edited(inYen, inCurrency("USD"));

    expect(back.amount).toBe("12,99");
    expect(missingFacts(back)).not.toContain("amount");
  });

  it("miss the amount only when the chosen Currency does not allow its decimals", () => {
    const typed = edited(noFacts, { amount: "1,234" });

    expect(typed.amount).toBe("1,234");
    expect(missingFacts(typed)).not.toContain("amount");
    expect(missingFacts(edited(typed, inCurrency("KWD")))).not.toContain("amount");
    expect(missingFacts(edited(typed, inCurrency("COP")))).toContain("amount");
  });

  it("take up to four decimals while there is no Currency", () => {
    const typed = edited(noFacts, { amount: "12,34567" });

    expect(typed.amount).toBe("12,3456");
    expect(missingFacts(edited(typed, inCurrency("KWD")))).toContain("amount");
    expect(missingFacts(edited(typed, inCurrency("UYW")))).not.toContain("amount");
  });

  it.effect("start the Currency search empty each time the list opens", () =>
    Effect.gen(function* () {
      const { run } = yield* openApp({ reviews: usualReviews });
      const openCurrencies = OpenReviewFact.make({ fact: Option.some("currency") });

      yield* run(goTo("por-revisar"));
      yield* run(openCurrencies);

      const searched = yield* run(SearchCurrency.make({ text: "sol" }));

      expect(searched.needsReview.currencySearch).toBe("sol");

      yield* run(OpenReviewFact.make({ fact: Option.none() }));

      const { needsReview } = yield* run(openCurrencies);

      expect(needsReview).toMatchObject({
        openedFact: Option.some("currency"),
        currencySearch: "",
      });
    })
  );

  it("suggest the five usual Currencies, after a chosen one that is not among them", () => {
    const usual = ["COP", "USD", "EUR", "MXN", "BRL"];

    expect(suggestedCurrencies(Option.none())).toStrictEqual(usual);
    expect(suggestedCurrencies(Option.some("PEN"))).toStrictEqual(["PEN", ...usual]);
    expect(suggestedCurrencies(Option.some("EUR"))).toStrictEqual(usual);
  });

  it("find Currencies by code or name without regard to case, accents or outer spaces", () => {
    const found = (typed: string): ReadonlyArray<Currency> =>
      currenciesMatching(typed).map(({ code }) => code);

    expect(found("sol peruano")).toStrictEqual(["PEN"]);
    expect(found("COLON")).toStrictEqual(["CRC", "SVC"]);
    expect(found(" pen ")).toStrictEqual(["PEN"]);
    expect(found("xyz")).toStrictEqual([]);
  });
});
