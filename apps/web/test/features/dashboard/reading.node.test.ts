import { createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { it } from "@effect/vitest";
import { BigDecimal, Deferred, Effect, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect } from "vitest";
import {
  exactChartAmount,
  formatCurrencyAmount,
  formatMoney,
  moneyDecimalText,
  moneyProgressGeometry,
  moneySeriesGeometry,
  moneyUtilizationLabel,
} from "@/features/dashboard/money-presentation";
import { type DashboardRead, dashboardQuery } from "@/features/dashboard/query";
import { makeFidyClient } from "@/transport/client";
import { retireQueryLifetime } from "@/transport/query-lifetime";
import { atomReaches, makeTally, scheduledAtomWork } from "../../support/transitions";

const cop = (amount: string): Parameters<typeof moneyDecimalText>[0] => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency: "COP",
});

it("keeps every digit of a 400 digit amount in text and a finite share in the chart", () => {
  const digits = `4${"0".repeat(398)}8`;
  const largest = BigDecimal.fromStringUnsafe(digits);
  const quarter = BigDecimal.fromStringUnsafe(`1${"0".repeat(398)}2`);

  expect(formatMoney({ money: cop(digits), locale: "es-CO" }).replaceAll(/\D/gu, "")).toBe(
    `${digits}00`
  );
  expect(moneyDecimalText(cop(digits))).toBe(digits);
  expect(moneySeriesGeometry([quarter, largest, BigDecimal.fromBigInt(0n)])).toEqual([0.25, 1, 0]);
  expect(moneySeriesGeometry([BigDecimal.fromBigInt(0n)])).toEqual([0]);
});

it.each([
  ["USD", "9007199254740993.125", "$ 9.007.199.254.740.993,13"],
  ["USD", "9007199254740992.995", "$ 9.007.199.254.740.993,00"],
  ["COP", "1234.564", "$ 1.234,56"],
])("rounds a %s decimal text of %s to its display precision", (currency, amount, expected) => {
  expect(formatCurrencyAmount({ currency, amount, locale: "es-CO" })).toBe(expected);
});

it.each([
  ["inflow", { inflowExact: "12.5", outflowExact: "7" }, Option.some("12.5")],
  ["outflow", { inflowExact: "12.5", outflowExact: "7" }, Option.some("7")],
  ["inflow", { outflowExact: "7" }, Option.none()],
  ["outflow", { inflowExact: "12.5" }, Option.none()],
  ["outflow", { outflowExact: 7 }, Option.none()],
] as const)("reads the exact %s amount of the chart row %j", (series, payload, expected) => {
  expect(exactChartAmount({ payload, series })).toEqual(expected);
});

it.each([
  { spent: "150", cap: "100", label: Option.some("150 % utilizado"), progress: 100 },
  { spent: "10.5", cap: "100", label: Option.some("11 % utilizado"), progress: 10.5 },
  { spent: "25", cap: "200", label: Option.some("13 % utilizado"), progress: 12.5 },
  { spent: "10.4", cap: "100", label: Option.some("10 % utilizado"), progress: 10.4 },
  { spent: "0", cap: "100", label: Option.some("0 % utilizado"), progress: 0 },
  { spent: "50", cap: "0", label: Option.none(), progress: 0 },
])("presents $spent spent of a cap of $cap", ({ spent, cap, label, progress }) => {
  const budget = { spent: cop(spent), cap: cop(cap) };

  expect(moneyUtilizationLabel(budget)).toEqual(label);
  expect(moneyProgressGeometry(budget)).toBeCloseTo(progress, 10);
});

const dashboard = (title: string): Response =>
  Response.json({
    data: {
      title,
      context: {
        serviceMarket: "CO",
        locale: "es-CO",
        timeZone: "America/Bogota",
        calculatedAt: "2026-11-08T12:00:00Z",
      },
      layout: {
        kind: "leaf",
        widget: {
          widget: {
            id: "24000000-0000-4000-8000-000000000301",
            type: "transaction-list",
            limit: 5,
          },
          result: { transactions: [] },
        },
      },
    },
    next: [],
  });

const refused = (): Response => Response.json({}, { status: 500 });

const settledAs =
  (title: string) =>
  (result: AsyncResult.AsyncResult<DashboardRead, unknown>): boolean =>
    !result.waiting &&
    result.pipe(
      AsyncResult.value,
      Option.exists((value) => value.data.title === title)
    );

const reading = Effect.gen(function* () {
  const reads = yield* makeTally;
  const answers = Array.from({ length: 6 }, () => Deferred.makeUnsafe<Response>());

  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const read = yield* reads.add;
      const answer = answers[read - 1];

      if (answer === undefined) return yield* Effect.die("Unexpected Dashboard read");

      return HttpClientResponse.fromWeb(request, yield* Deferred.await(answer));
    }).pipe(Effect.uninterruptible)
  );

  const query = dashboardQuery({
    apiClient: makeFidyClient({
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    }),
    router: createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory({ initialEntries: ["/app/dashboard"] }),
    }),
  });

  const open = Effect.acquireRelease(
    Effect.sync(() => {
      const registry = AtomRegistry.make();
      registry.mount(query.result);

      return registry;
    }),
    (registry) => Effect.sync(() => registry.dispose())
  );

  return {
    query,
    reads,
    open,
    answer: (read: number, response: Response): Effect.Effect<boolean> => {
      const answer = answers[read - 1];

      return answer === undefined
        ? Effect.die("Unexpected Dashboard answer")
        : Deferred.succeed(answer, response);
    },
  };
});

it.live("completes a requested refresh only when its own read succeeds with equal content", () =>
  Effect.gen(function* () {
    const { query, reads, open, answer } = yield* reading;
    const registry = yield* open;
    yield* reads.reaches(1);
    const attempt = query.refresh(registry);
    yield* reads.reaches(2);
    yield* answer(1, dashboard("Mi tablero"));
    yield* scheduledAtomWork(registry);
    expect(attempt.completed()).toBe(false);
    yield* answer(2, dashboard("Mi tablero"));
    yield* atomReaches(registry, query.result, settledAs("Mi tablero"));
    expect(attempt.completed()).toBe(true);
    const next = query.refresh(registry);
    expect([attempt.completed(), next.completed()]).toEqual([true, false]);
  }).pipe(Effect.scoped)
);

it.live("never completes a refresh whose read was replaced by a newer read", () =>
  Effect.gen(function* () {
    const { query, reads, open, answer } = yield* reading;
    const registry = yield* open;
    yield* reads.reaches(1);
    yield* answer(1, dashboard("Mi tablero"));
    yield* atomReaches(registry, query.result, settledAs("Mi tablero"));
    const replaced = query.refresh(registry);
    yield* reads.reaches(2);
    const requested = query.refresh(registry);
    yield* reads.reaches(3);
    yield* answer(2, dashboard("Casa"));
    yield* answer(3, dashboard("Casa"));
    yield* atomReaches(registry, query.result, settledAs("Casa"));
    expect([replaced.completed(), requested.completed()]).toEqual([false, true]);
    const reread = query.refresh(registry);
    yield* reads.reaches(4);
    registry.refresh(query.result);
    yield* reads.reaches(5);
    yield* answer(4, dashboard("Viaje"));
    yield* answer(5, dashboard("Viaje"));
    yield* atomReaches(registry, query.result, settledAs("Viaje"));
    expect(reread.completed()).toBe(false);
  }).pipe(Effect.scoped)
);

it.live("keeps the earlier Dashboard and an incomplete attempt after a failed refresh", () =>
  Effect.gen(function* () {
    const { query, reads, open, answer } = yield* reading;
    const registry = yield* open;
    yield* reads.reaches(1);
    yield* answer(1, dashboard("Mi tablero"));
    yield* atomReaches(registry, query.result, settledAs("Mi tablero"));
    const attempt = query.refresh(registry);
    yield* reads.reaches(2);
    yield* answer(2, refused());

    const failed = yield* atomReaches(
      registry,
      query.result,
      (result) => AsyncResult.isFailure(result) && !result.waiting
    );

    expect(attempt.completed()).toBe(false);
    expect(settledAs("Mi tablero")(failed)).toBe(true);
  }).pipe(Effect.scoped)
);

it.live(
  "ends every attempt with the authenticated lifetime and reads again in a new registry",
  () =>
    Effect.gen(function* () {
      const { query, reads, open, answer } = yield* reading;
      const retired = yield* open;
      yield* reads.reaches(1);
      const completed = query.refresh(retired);
      yield* reads.reaches(2);
      yield* answer(2, dashboard("Mi tablero"));
      yield* atomReaches(retired, query.result, settledAs("Mi tablero"));
      expect(completed.completed()).toBe(true);
      const pending = query.refresh(retired);
      yield* reads.reaches(3);
      retireQueryLifetime(retired);
      expect(completed.completed()).toBe(false);
      yield* answer(3, dashboard("Casa"));
      yield* atomReaches(retired, query.result, settledAs("Casa"));
      expect(pending.completed()).toBe(false);
      const late = query.refresh(retired);
      yield* scheduledAtomWork(retired);
      expect([late.completed(), reads.current()]).toEqual([false, 3]);

      const current = yield* open;
      yield* reads.reaches(4);
      expect(AsyncResult.value(current.get(query.result))).toEqual(Option.none());
      const attempt = query.refresh(current);
      yield* reads.reaches(5);
      yield* answer(5, dashboard("Casa"));
      yield* atomReaches(current, query.result, settledAs("Casa"));
      expect([attempt.completed(), pending.completed()]).toEqual([true, false]);
    }).pipe(Effect.scoped)
);
