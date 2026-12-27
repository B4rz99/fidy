import { expect, it, onTestFinished, vi } from "@effect/vitest";
import { TransactionId, categoryIds } from "@fidy/server/client";
import { DateTime, Option, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { calendarMonth, dayAt, dayLabel, monthFrom, startOfDay } from "@/features/quick-record/day";
import { todayAtom } from "@/features/quick-record/model";
import { FeedRow, feedDays } from "@/features/transactions/contract";
import { SignedIn, SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import { categoryTone } from "@/ui/category-tone";

const timeZone = "America/Bogota";

it("uses the day of the User's time zone when UTC is already on the next one", () => {
  const instant = DateTime.makeUnsafe("2027-01-01T04:59:00.000Z");

  expect(dayAt({ instant, timeZone })).toBe("2026-12-31");
  expect(DateTime.formatIso(startOfDay({ day: "2026-12-31", timeZone }))).toBe(
    "2026-12-31T05:00:00.000Z"
  );
});

it.each([
  [Option.none(), "2027-01-01", "Hoy"],
  [Option.some("2027-01-01"), "2027-01-01", "Hoy"],
  [Option.some("2026-12-31"), "2027-01-01", "Ayer"],
  [Option.some("2026-12-30"), "2027-01-01", "30 de dic. de 2026"],
  [Option.some("2026-12-20"), "2026-12-26", "20 de dic."],
])("names the chosen day %o on %s as %s", (chosen, today, label) => {
  expect(dayLabel({ chosen, today })).toBe(label);
});

it("heads the days of the list with Hoy, Ayer and then dates", () => {
  const rows = ["2026-12-26", "2026-12-25", "2026-12-25", "2026-12-24", "2025-12-26"].map(
    (day, index) =>
      FeedRow.make({
        id: TransactionId.make(`00000000-0000-4000-8000-00000000000${index}`),
        counterparty: Option.none(),
        categoryId: categoryIds.restaurantes,
        categoryLabel: "Restaurantes",
        tone: categoryTone(categoryIds.restaurantes),
        amount: "COP 1.000,00",
        direction: "outflow",
        day,
      })
  );

  const headings = (today: string): ReadonlyArray<readonly [string, number]> =>
    feedDays({ rows, today }).map((group) => [group.label, group.rows.length]);

  expect(headings("2026-12-26")).toEqual([
    ["Hoy", 1],
    ["Ayer", 2],
    ["24 de dic.", 1],
    ["26 de dic. de 2025", 1],
  ]);
  expect(headings("2026-12-27").slice(0, 2)).toEqual([
    ["Ayer", 1],
    ["25 de dic.", 2],
  ]);
});

it("turns Hoy into Ayer when midnight passes in the User's time zone", () => {
  vi.useFakeTimers({
    now: DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-27T04:59:30.000Z")),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const registry = AtomRegistry.make();

  registry.set(
    sessionAtom,
    SignedIn.make({
      user: Schema.decodeSync(SignedInUser)({
        id: "00000000-0000-4000-8000-000000000001",
        serviceMarket: "CO",
        locale: "es-CO",
        timeZone,
      }),
    })
  );
  onTestFinished(registry.mount(todayAtom));

  expect(registry.get(todayAtom)).toBe("2026-12-26");
  vi.advanceTimersByTime(60_000);
  expect(registry.get(todayAtom)).toBe("2026-12-27");
});

it("lays out a leap February from its first weekday", () => {
  const february = calendarMonth("2028-02-17");

  expect(february).toMatchObject({ title: "Febrero de 2028", blanks: 2 });
  expect(february.days).toHaveLength(29);
  expect(february.days.at(-1)).toEqual({ day: "2028-02-29", number: 29 });
  expect(monthFrom({ day: "2028-03-31", months: -1 })).toBe("2028-02-01");
});
