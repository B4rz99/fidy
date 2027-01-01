import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Exit, Option, Schema } from "effect";
import { IanaTimeZone } from "~/kernel/context.pure";
import type { ReadonlyMoney } from "~/kernel/money.pure";
import {
  applyRecurringEdit,
  automaticFulfillments,
  emptyRecurringDocument,
  expectedPayments,
  filterRecurring,
  observeRecurringPlan,
  projectDates,
  projectRecurringMonth,
  proposeRecurringMatches,
  readRecurringOccurrence,
  recurringEditOver,
  summarizeRecurring,
  uniqueRecurringMatches,
  validAssociation,
  validRecurringFulfillment,
  withoutStaleMarks,
} from "./decisions.pure";
import {
  InvalidRecurringEdit,
  type RecurringDocument,
  type RecurringEdit,
  type RecurringFilters,
  type RecurringFulfillment,
  type RecurringMatchFact,
  type RecurringOccurrence,
  type RecurringPlan,
  RecurringPlanId,
  type RecurringPlanInput,
} from "./model.pure";

type Overrides = Partial<RecurringPlanInput>;

const uuid = (number: number): string =>
  `f1d1a000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const rent = RecurringPlanId.make(uuid(1));

const gym = RecurringPlanId.make(uuid(2));

const nobody = RecurringPlanId.make(uuid(3));

const money = (amount: string, currency: ReadonlyMoney["currency"] = "COP"): ReadonlyMoney => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency,
});

const defaults: RecurringPlanInput = {
  name: "Arriendo",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  frequency: "weekly",
  firstDate: "2026-03-04",
  timeZone: IanaTimeZone.make("America/Bogota"),
};

const plan = (overrides: Overrides = {}): RecurringPlanInput =>
  overrides.amountMode === "unknown"
    ? { ...defaults, ...overrides }
    : { ...defaults, money: money("1000"), ...overrides };

const create = (overrides: Overrides = {}, id = rent): RecurringEdit => ({
  kind: "create",
  id,
  plan: plan(overrides),
});

const once = (date: string, overrides: Overrides, planId = rent): RecurringEdit => ({
  kind: "edit",
  scope: "once",
  planId,
  date,
  plan: plan(overrides),
});

const forward = (date: string, overrides: Overrides = {}, planId = rent): RecurringEdit => ({
  kind: "edit",
  scope: "forward",
  planId,
  date,
  plan: plan({ firstDate: date, ...overrides }),
});

const turn = (action: "pause" | "resume" | "stop", date: string, planId = rent): RecurringEdit => ({
  kind: "lifecycle",
  planId,
  date,
  action,
});

const skip = (date: string, skipped = true, planId = rent): RecurringEdit => ({
  kind: "skip",
  planId,
  date,
  skipped,
});

const mark = (
  number: number,
  date: string,
  overrides: Partial<RecurringFulfillment> = {}
): RecurringFulfillment => ({
  id: uuid(number),
  planId: rent,
  date,
  money: money("400"),
  actualDate: date,
  settled: false,
  ...overrides,
});

const pay = (
  number: number,
  date: string,
  overrides: Partial<RecurringFulfillment> = {}
): RecurringEdit => ({ kind: "fulfill", fulfillment: mark(number, date, overrides) });

const replace = (replaced: number, fulfillment: RecurringFulfillment): RecurringEdit => ({
  kind: "fulfill",
  fulfillment,
  replaces: uuid(replaced),
});

const link = (series: number, planId: RecurringPlanId): RecurringEdit => ({
  kind: "suggestion",
  seriesId: uuid(series),
  action: "link",
  planId,
});

const reverse = (number: number): RecurringEdit => ({
  kind: "reverse",
  fulfillmentId: uuid(number),
});

const decide = (
  document: RecurringDocument,
  edit: RecurringEdit,
  expectedRevision = document.revision
): Exit.Exit<RecurringDocument, InvalidRecurringEdit> =>
  Effect.runSyncExit(applyRecurringEdit({ document, command: { expectedRevision, edit } }));

const apply = (
  document: RecurringDocument,
  ...edits: ReadonlyArray<RecurringEdit>
): RecurringDocument =>
  edits.reduce(
    (current, edit) =>
      Effect.runSync(
        applyRecurringEdit({
          document: current,
          command: { expectedRevision: current.revision, edit },
        })
      ),
    document
  );

const build = (...edits: ReadonlyArray<RecurringEdit>): RecurringDocument =>
  apply(emptyRecurringDocument(), ...edits);

const refused = Exit.fail(
  InvalidRecurringEdit.make({
    message: "Actualiza los recurrentes y revisa los datos antes de guardar.",
  })
);

const midMarch = "2026-03-15T12:00:00Z";

const project = (
  document: RecurringDocument,
  month = "2026-03",
  now = midMarch
): ReadonlyArray<RecurringOccurrence> =>
  projectRecurringMonth({ document, month, now: DateTime.makeUnsafe(now) });

type Row = readonly [string, string, string, RecurringOccurrence["status"]];

const month = (
  document: RecurringDocument,
  value = "2026-03",
  now = midMarch
): ReadonlyArray<Row> =>
  project(document, value, now).map((item) => [
    item.planId,
    item.date,
    item.expectedDate,
    item.status,
  ]);

const planOf = (document: RecurringDocument, id = rent): RecurringPlan =>
  Option.getOrThrow(Option.fromUndefinedOr(document.plans.find((entry) => entry.id === id)));

const revisions = (document: RecurringDocument, id = rent): string =>
  planOf(document, id)
    .revisions.map((entry) => `${entry.from} ${entry.plan.name}`)
    .join(", ");

const pauses = (document: RecurringDocument, id = rent): string =>
  planOf(document, id)
    .pauses.map((entry) => `${entry.from}/${entry.through ?? "open"}`)
    .join(" ");

const amount = (value: ReadonlyMoney): string =>
  `${BigDecimal.format(value.amount)} ${value.currency}`;

it("keeps the alignment of every frequency inside the plan's own dates and the window", () => {
  const cases: ReadonlyArray<readonly [Overrides, string, string, string]> = [
    [
      { frequency: "monthly", firstDate: "2026-01-31" },
      "2026-01-01",
      "2026-05-31",
      "2026-01-31 2026-02-28 2026-03-31 2026-04-30 2026-05-31",
    ],
    [
      { frequency: "monthly", firstDate: "2025-11-10" },
      "2026-02-10",
      "2026-04-10",
      "2026-02-10 2026-03-10 2026-04-10",
    ],
    [{ frequency: "monthly", firstDate: "2025-11-10" }, "2026-02-11", "2026-04-09", "2026-03-10"],
    [
      { firstDate: "2026-01-07" },
      "2027-03-03",
      "2027-03-24",
      "2027-03-03 2027-03-10 2027-03-17 2027-03-24",
    ],
    [
      { firstDate: "2026-01-07", endDate: "2026-01-21" },
      "2025-12-01",
      "2026-02-28",
      "2026-01-07 2026-01-14 2026-01-21",
    ],
    [
      { frequency: "fortnightly", firstDate: "2026-01-07" },
      "2027-03-04",
      "2027-04-01",
      "2027-03-17 2027-03-31",
    ],
    [
      { frequency: "twice-monthly", monthDays: ["last", 5], firstDate: "2026-01-20" },
      "2026-01-01",
      "2026-02-28",
      "2026-01-31 2026-02-05 2026-02-28",
    ],
    [
      { frequency: "twice-monthly", monthDays: [30, "last"], firstDate: "2026-01-30" },
      "2026-02-01",
      "2026-03-31",
      "2026-02-28 2026-03-30 2026-03-31",
    ],
    [
      { frequency: "twice-monthly", firstDate: "2026-01-12" },
      "2026-02-01",
      "2026-02-28",
      "2026-02-12 2026-02-28",
    ],
    [
      { frequency: "quarterly", firstDate: "2024-11-30" },
      "2026-01-01",
      "2026-12-31",
      "2026-02-28 2026-05-30 2026-08-30 2026-11-30",
    ],
    [
      { frequency: "quarterly", firstDate: "2020-02-15", endDate: "2026-11-15" },
      "2026-04-01",
      "2027-12-31",
      "2026-05-15 2026-08-15 2026-11-15",
    ],
    [
      { frequency: "half-yearly", firstDate: "2025-08-31", endDate: "2030-01-01" },
      "2025-01-01",
      "2026-08-31",
      "2025-08-31 2026-02-28 2026-08-31",
    ],
    [
      { frequency: "yearly", firstDate: "2024-02-29" },
      "2025-01-01",
      "2028-12-31",
      "2025-02-28 2026-02-28 2027-02-28 2028-02-29",
    ],
    [
      { frequency: "monthly", firstDate: "2026-01-10" },
      "2025-12-01",
      "2026-02-28",
      "2026-01-10 2026-02-10",
    ],
    [{ frequency: "monthly", firstDate: "2026-06-10" }, "2026-01-01", "2026-06-09", ""],
    [{ firstDate: "2026-01-07", endDate: "2026-01-20" }, "2026-01-21", "2026-03-31", ""],
  ];

  for (const [overrides, from, through, expected] of cases) {
    expect(
      projectDates({ plan: plan(overrides), from, through }).join(" "),
      JSON.stringify(overrides)
    ).toBe(expected);
  }
});

it("takes each date of a month from the revision in effect that day", () => {
  const dates = (document: RecurringDocument, value: string): ReadonlyArray<string> =>
    project(document, value).map((item) => `${item.date} ${item.plan.name}`);

  const document = build(
    create({ name: "A", firstDate: "2026-02-04" }),
    forward("2026-02-18", { name: "B", firstDate: "2026-01-08" }),
    forward("2026-03-19", { name: "C", frequency: "monthly", firstDate: "2026-03-31" })
  );

  expect(dates(document, "2026-02")).toStrictEqual([
    "2026-02-04 A",
    "2026-02-11 A",
    "2026-02-19 B",
    "2026-02-26 B",
  ]);

  expect(dates(document, "2026-03")).toStrictEqual([
    "2026-03-05 B",
    "2026-03-12 B",
    "2026-03-31 C",
  ]);

  const preceding = apply(document, forward("2026-01-20", { name: "D", firstDate: "2026-01-05" }));

  expect(dates(preceding, "2026-01")).toStrictEqual(["2026-01-26 D"]);
  expect(dates(preceding, "2025-12")).toStrictEqual([]);
});

it("reads only the revisions that touch the projected month", () => {
  const reads: string[] = [];

  const revision = (index: number): RecurringPlan["revisions"][number] => {
    const year = 2020 + Math.floor(index / 12);
    const from = `${year}-${String((index % 12) + 1).padStart(2, "0")}-01`;

    return {
      from,
      get plan(): RecurringPlanInput {
        reads.push(from);

        return plan({ frequency: "monthly", firstDate: from });
      },
    };
  };

  const document: RecurringDocument = {
    ...emptyRecurringDocument(),
    plans: [
      {
        id: rent,
        revisions: [revision(0), ...Array.from({ length: 99 }, (_, index) => revision(index + 1))],
        pauses: [],
      },
    ],
  };

  expect(month(document, "2024-06")).toStrictEqual([
    [rent, "2024-06-01", "2024-06-01", "unconfirmed"],
  ]);

  expect(reads.length).toBeLessThan(5);
  expect(new Set(reads)).toStrictEqual(new Set(["2024-06-01"]));
});

it("leaves an occurrence upcoming until its expected date passes in the plan's time zone", () => {
  const date = "2026-03-11";
  const tokyo = { timeZone: IanaTimeZone.make("Asia/Tokyo"), firstDate: date } as const;

  const cases: ReadonlyArray<readonly [string, ReadonlyArray<RecurringEdit>, string, string]> = [
    ["Bogota", [], "2026-03-12T04:59:59Z", "2026-03-12T05:00:00Z"],
    ["Tokyo once", [once(date, tokyo)], "2026-03-11T14:59:59Z", "2026-03-11T15:00:00Z"],
    ["Tokyo forward", [forward(date, tokyo)], "2026-03-11T14:59:59Z", "2026-03-11T15:00:00Z"],
  ];

  for (const [label, edits, before, after] of cases) {
    const document = build(
      create({ firstDate: date }),
      create({ firstDate: date, timeZone: IanaTimeZone.make("Pacific/Honolulu") }, gym),
      ...edits
    );

    const statuses = (now: string): ReadonlyArray<string> =>
      month(document, "2026-03", now)
        .filter((row) => row[1] === date)
        .map((row) => row[3]);

    expect(statuses(before), label).toStrictEqual(["upcoming", "upcoming"]);
    expect(statuses(after), label).toStrictEqual(["unconfirmed", "upcoming"]);
  }
});

it("derives status and remaining Money from the recorded fulfillments", () => {
  const cases: ReadonlyArray<
    readonly [RecurringPlanInput["amountMode"], ReadonlyArray<string>, boolean, string]
  > = [
    ["fixed", [], false, "unconfirmed 0 COP, remaining 1000 COP"],
    ["fixed", ["400.25"], false, "partial 400.25 COP, remaining 599.75 COP"],
    ["fixed", ["400", "600"], false, "completed 1000 COP, remaining 0 COP"],
    ["fixed", ["1200"], false, "completed 1200 COP, remaining 0 COP"],
    ["fixed", ["400", "100"], true, "completed 500 COP, remaining 0 COP"],
    ["estimated", ["300"], false, "partial 300 COP, remaining 700 COP"],
    ["estimated", ["1200"], false, "partial 1200 COP, remaining 0 COP"],
    ["estimated", ["300"], true, "completed 300 COP, remaining 0 COP"],
    ["unknown", ["300"], false, "partial 300 COP, remaining unknown"],
    ["unknown", ["300"], true, "completed 300 COP, remaining unknown"],
  ];

  for (const [amountMode, marks, lastSettles, expected] of cases) {
    const document = build(
      create({ amountMode }),
      ...marks.map((paid, index) =>
        pay(10 + index, "2026-03-04", {
          money: money(paid),
          settled: lastSettles && index === marks.length - 1,
        })
      )
    );

    const described = project(document).map(
      ({ status, completed, remaining }) =>
        `${status} ${amount(completed)}, remaining ${remaining === undefined ? "unknown" : amount(remaining)}`
    );

    expect(described[0], `${amountMode} ${marks.join(" ")}`).toBe(expected);
  }
});

it("moves, skips and restores one occurrence without losing its identity or its neighbours", () => {
  const monthly = { frequency: "monthly", firstDate: "2026-03-20" } as const;

  const moved = build(
    create(monthly),
    create(monthly, gym),
    once("2026-03-20", { firstDate: "2026-05-02" }),
    once("2026-04-20", { firstDate: "2026-04-01" }),
    once("2026-03-20", { firstDate: "2026-04-30" })
  );

  const april: ReadonlyArray<Row> = [
    [rent, "2026-04-20", "2026-04-01", "upcoming"],
    [gym, "2026-04-20", "2026-04-20", "upcoming"],
    [rent, "2026-03-20", "2026-04-30", "upcoming"],
  ];

  expect(month(moved, "2026-03")).toStrictEqual([[gym, "2026-03-20", "2026-03-20", "upcoming"]]);
  expect(month(moved, "2026-04")).toStrictEqual(april);

  expect(month(moved, "2026-05")).toStrictEqual([
    [rent, "2026-05-20", "2026-05-20", "upcoming"],
    [gym, "2026-05-20", "2026-05-20", "upcoming"],
  ]);

  const skipped = apply(moved, skip("2026-03-20"));

  expect(month(skipped, "2026-04")).toStrictEqual([
    ...april.slice(0, 2),
    [rent, "2026-03-20", "2026-04-30", "skipped"],
  ]);

  expect(
    summarizeRecurring(project(skipped, "2026-04")).map((group) => amount(group.remaining))
  ).toStrictEqual(["2000 COP"]);

  expect(month(apply(skipped, skip("2026-03-20", false)), "2026-04")).toStrictEqual(april);
});

it("hides expected occurrences while a plan is paused or stopped, and keeps the paid ones", () => {
  const document = build(
    create(),
    once("2026-03-04", { firstDate: "2026-03-12" }),
    once("2026-03-18", { firstDate: "2026-03-10" }),
    skip("2026-03-11"),
    skip("2026-03-11", false),
    pay(10, "2026-03-25")
  );

  const early: Row = [rent, "2026-03-18", "2026-03-10", "unconfirmed"];
  const restored: Row = [rent, "2026-03-11", "2026-03-11", "unconfirmed"];
  const late: Row = [rent, "2026-03-04", "2026-03-12", "unconfirmed"];
  const paid: Row = [rent, "2026-03-25", "2026-03-25", "partial"];
  const paused = apply(document, turn("pause", "2026-03-11"));
  const stopped = apply(document, turn("stop", "2026-03-11"));

  expect(month(document)).toStrictEqual([early, restored, late, paid]);
  expect(month(paused)).toStrictEqual([early, paid]);
  expect(month(stopped)).toStrictEqual([early, paid]);
  expect(month(paused, "2026-04")).toStrictEqual([]);
  expect(month(stopped, "2026-04")).toStrictEqual([]);

  expect(month(apply(paused, turn("resume", "2026-03-12")))).toStrictEqual([early, late, paid]);
});

it("keeps the edits, marks and skips of one plan away from another on the same dates", () => {
  const document = build(
    create({}, gym),
    create(),
    once("2026-03-04", { firstDate: "2026-03-05", name: "Movido" }),
    pay(10, "2026-03-11"),
    skip("2026-03-18")
  );

  expect(month(document)).toStrictEqual([
    [gym, "2026-03-04", "2026-03-04", "unconfirmed"],
    [rent, "2026-03-04", "2026-03-05", "unconfirmed"],
    [rent, "2026-03-11", "2026-03-11", "partial"],
    [gym, "2026-03-11", "2026-03-11", "unconfirmed"],
    [rent, "2026-03-18", "2026-03-18", "skipped"],
    [gym, "2026-03-18", "2026-03-18", "upcoming"],
    [rent, "2026-03-25", "2026-03-25", "upcoming"],
    [gym, "2026-03-25", "2026-03-25", "upcoming"],
  ]);

  const read = (
    source: RecurringDocument,
    date: string,
    planId = rent
  ): ReadonlyArray<ReadonlyArray<unknown>> =>
    Option.toArray(readRecurringOccurrence({ document: source, planId, date })).map((item) => [
      item.plan.name,
      item.expectedDate,
      item.status,
      ...item.fulfillments.map((entry) => entry.id),
    ]);

  const both = apply(
    document,
    pay(11, "2026-03-04", { planId: gym }),
    pay(12, "2026-03-11", { planId: gym }),
    pay(13, "2026-03-25", { planId: gym })
  );

  const advanced = apply(both, once("2026-03-25", { firstDate: "2026-03-24" }));
  const replaced = apply(both, forward("2026-03-02", { name: "Nuevo", frequency: "monthly" }));

  expect(read(both, "2026-03-04")).toStrictEqual([["Movido", "2026-03-05", "upcoming"]]);

  expect(read(both, "2026-03-04", gym)).toStrictEqual([
    ["Arriendo", "2026-03-04", "partial", uuid(11)],
  ]);

  expect(read(both, "2026-03-25")).toStrictEqual([["Arriendo", "2026-03-25", "upcoming"]]);
  expect(read(advanced, "2026-03-25")).toStrictEqual([["Arriendo", "2026-03-24", "unconfirmed"]]);
  expect(read(both, "2026-03-26")).toStrictEqual([]);
  expect(read(both, "2026-03-25", nobody)).toStrictEqual([]);

  expect(read(replaced, "2026-03-11")).toStrictEqual([
    ["Arriendo", "2026-03-11", "partial", uuid(10)],
  ]);

  expect(read(replaced, "2026-03-25")).toStrictEqual([]);
});

it("reports the standing and settings of a plan on a date", () => {
  const document = build(
    create({ name: "Otro", firstDate: "2026-01-01" }, gym),
    create({ name: "A", firstDate: "2026-03-10" }),
    forward("2026-05-01", { name: "B" }),
    turn("pause", "2026-04-01"),
    turn("resume", "2026-04-10"),
    turn("pause", "2026-05-20"),
    turn("stop", "2026-06-01"),
    forward("2026-07-01", { name: "C", firstDate: "2026-07-05" })
  );

  const observe = (
    date: string,
    planId = rent
  ): Exit.Exit<ReadonlyArray<string>, InvalidRecurringEdit> =>
    Effect.runSyncExit(
      observeRecurringPlan({ document, planId, date }).pipe(
        Effect.map((found) =>
          Option.toArray(found).map(({ status, plan: settings }) => `${status} ${settings.name}`)
        )
      )
    );

  const cases = [
    ["2026-03-09", "scheduled", "A"],
    ["2026-03-10", "active", "A"],
    ["2026-03-31", "active", "A"],
    ["2026-04-01", "paused", "A"],
    ["2026-04-09", "paused", "A"],
    ["2026-04-10", "active", "A"],
    ["2026-04-30", "active", "A"],
    ["2026-05-01", "active", "B"],
    ["2026-05-20", "paused", "B"],
    ["2026-05-31", "paused", "B"],
    ["2026-06-01", "stopped", "B"],
    ["2026-07-01", "stopped", "C"],
  ] as const;

  for (const [date, status, name] of cases) {
    expect(observe(date), date).toStrictEqual(Exit.succeed([`${status} ${name}`]));
  }

  expect(observe("2026-06-01", gym)).toStrictEqual(Exit.succeed(["active Otro"]));
  expect(observe("2026-06-01", nobody)).toStrictEqual(Exit.succeed([]));

  expect(observe("2026-02-30")).toStrictEqual(
    Exit.fail(InvalidRecurringEdit.make({ message: "Expected a valid local calendar date" }))
  );
});

it("refuses an edit that does not fit the current recurring plans", () => {
  const plans = build(create(), create({}, gym));
  const paused = apply(plans, turn("pause", "2026-03-11"));
  const stopped = apply(plans, turn("stop", "2026-03-11"));
  const paid = apply(plans, pay(10, "2026-03-04"));
  const associated = apply(plans, pay(10, "2026-03-04", { transactionId: uuid(50) }));
  const skipped = apply(plans, skip("2026-03-04"));
  const usd = { currency: "USD", money: money("20", "USD") } as const;
  const dollars = apply(plans, once("2026-03-04", usd));
  const transaction = { transactionId: uuid(50) };

  const cases: ReadonlyArray<readonly [string, RecurringDocument, RecurringEdit]> = [
    ["repeated plan identity", plans, create({ name: "Otro" })],
    ["plan without a name", plans, create({ name: "" }, nobody)],
    ["edit once of an unknown plan", plans, once("2026-03-04", {}, nobody)],
    ["forward edit of an unknown plan", plans, forward("2026-03-04", {}, nobody)],
    ["pause of an unknown plan", plans, turn("pause", "2026-03-04", nobody)],
    ["second pause", paused, turn("pause", "2026-03-20")],
    ["resume without a pause", plans, turn("resume", "2026-03-20")],
    ["resume before the pause", paused, turn("resume", "2026-03-10")],
    ["pause of a stopped plan", stopped, turn("pause", "2026-03-05")],
    ["stop of a stopped plan", stopped, turn("stop", "2026-03-05")],
    ["skip outside the schedule", plans, skip("2026-03-05")],
    ["edit once outside the schedule", plans, once("2026-03-05", {})],
    ["payment outside the schedule", plans, pay(11, "2026-03-05")],
    ["skip of a paid occurrence", paid, skip("2026-03-04")],
    ["edit once of a paid occurrence", paid, once("2026-03-04", {})],
    ["payment of a skipped occurrence", skipped, pay(11, "2026-03-04")],
    ["payment in another Currency", plans, pay(11, "2026-03-04", { money: usd.money })],
    ["payment in the old Currency", dollars, pay(11, "2026-03-04")],
    ["repeated mark identity", paid, pay(10, "2026-03-11")],
    ["associated Transaction", associated, pay(11, "2026-03-11", transaction)],
    ["Transaction mark beside a manual mark", paid, pay(11, "2026-03-04", transaction)],
    ["replacement of an unknown mark", paid, replace(12, mark(11, "2026-03-04"))],
    ["replacement on another date", paid, replace(10, mark(11, "2026-03-11"))],
    ["replacement on another plan", paid, replace(10, mark(11, "2026-03-04", { planId: gym }))],
    ["link to no plan", plans, { kind: "suggestion", seriesId: uuid(90), action: "link" }],
    ["link to an unknown plan", plans, link(90, nobody)],
  ];

  for (const [label, document, edit] of cases) {
    expect(decide(document, edit), label).toStrictEqual(refused);
  }

  expect([paid.revision, stopped.revision]).toStrictEqual([3, 3]);
  expect(decide(paid, turn("stop", "2026-04-01"), 2)).toStrictEqual(refused);
  expect(decide(paid, turn("stop", "2026-04-01"), 4)).toStrictEqual(refused);
});

it("replaces the later revisions of one plan with a forward edit", () => {
  const document = build(
    create({ name: "Otro" }, gym),
    create({ name: "A", firstDate: "2026-01-07" }),
    forward("2026-03-10", { name: "B" }),
    forward("2026-05-10", { name: "C" }),
    turn("stop", "2026-08-01")
  );

  const steps = [
    ["2026-06-10", "D", "2026-01-07 A, 2026-03-10 B, 2026-05-10 C, 2026-06-10 D"],
    ["2026-03-10", "E", "2026-01-07 A, 2026-03-10 E"],
    ["2026-01-06", "F", "2026-01-06 F"],
  ] as const;

  let current = document;

  for (const [date, name, expected] of steps) {
    current = apply(current, forward(date, { name }));

    expect(revisions(current), name).toBe(expected);
    expect(planOf(current).stoppedOn, name).toBe("2026-08-01");
    expect(revisions(current, gym), name).toBe("2026-03-04 Otro");
  }
});

it("freezes the old settings of paid occurrences from the date of a forward edit", () => {
  const document = build(
    create({ name: "A" }),
    create({ name: "Otro" }, gym),
    forward("2026-03-18", { name: "B" }),
    once("2026-03-25", { name: "Solo", firstDate: "2026-03-26" }),
    pay(10, "2026-03-04"),
    pay(11, "2026-03-11"),
    pay(12, "2026-03-18"),
    pay(13, "2026-03-25"),
    pay(14, "2026-03-18", { planId: gym })
  );

  const exceptions = (source: RecurringDocument): ReadonlyArray<ReadonlyArray<unknown>> =>
    source.exceptions.map((entry) => [
      entry.planId,
      entry.date,
      entry.replacement?.name,
      entry.replacement?.firstDate,
      entry.skipped,
    ]);

  const frozen = [
    [rent, "2026-03-25", "Solo", "2026-03-26", false],
    [rent, "2026-03-11", "A", "2026-03-11", false],
    [rent, "2026-03-18", "B", "2026-03-18", false],
  ];

  const edited = apply(document, forward("2026-03-11", { name: "C", money: money("400") }));

  expect(exceptions(edited)).toStrictEqual(frozen);
  expect(exceptions(apply(edited, forward("2026-03-11", { name: "D" })))).toStrictEqual(frozen);

  expect(
    project(edited)
      .filter((item) => item.planId === rent)
      .map((item) => [item.date, item.plan.name, item.status])
  ).toStrictEqual([
    ["2026-03-04", "A", "partial"],
    ["2026-03-11", "A", "partial"],
    ["2026-03-18", "B", "partial"],
    ["2026-03-25", "Solo", "partial"],
  ]);
});

it("closes, keeps or adds pauses when a plan resumes", () => {
  const cases: ReadonlyArray<
    readonly [string, ReadonlyArray<readonly ["pause" | "stop", string]>, string, string]
  > = [
    ["on the pause date", [["pause", "2026-04-01"]], "2026-04-01", "2026-04-01/2026-04-01"],
    [
      "before the stop",
      [
        ["pause", "2026-04-01"],
        ["stop", "2026-05-01"],
      ],
      "2026-04-30",
      "2026-04-01/open",
    ],
    [
      "after a stop during a pause",
      [
        ["pause", "2026-04-01"],
        ["stop", "2026-05-01"],
      ],
      "2026-05-20",
      "2026-04-01/2026-05-20",
    ],
    [
      "on a stop date that is also the pause date",
      [
        ["pause", "2026-05-01"],
        ["stop", "2026-05-01"],
      ],
      "2026-05-01",
      "2026-05-01/2026-05-01",
    ],
    ["on the stop date", [["stop", "2026-05-01"]], "2026-05-01", "2026-05-01/2026-05-01"],
    [
      "after a stop that precedes a scheduled pause",
      [
        ["pause", "2026-06-01"],
        ["stop", "2026-05-01"],
      ],
      "2026-05-20",
      "2026-06-01/open 2026-05-01/2026-05-20",
    ],
  ];

  for (const [label, edits, date, expected] of cases) {
    const document = build(
      create(),
      create({}, gym),
      turn("pause", "2026-04-15", gym),
      turn("pause", "2026-03-01"),
      turn("resume", "2026-03-10"),
      ...edits.map(([action, on]) => turn(action, on)),
      turn("resume", date)
    );

    expect(pauses(document), label).toBe(`2026-03-01/2026-03-10 ${expected}`);
    expect(planOf(document).stoppedOn, label).toBeUndefined();
    expect(pauses(document, gym), label).toBe("2026-04-15/open");
  }
});

it("records, replaces and reverses only the mark that an edit names", () => {
  const document = build(
    create(),
    create({}, gym),
    pay(10, "2026-03-04"),
    pay(11, "2026-03-04"),
    pay(12, "2026-03-11", { transactionId: uuid(50) }),
    pay(13, "2026-03-11", { transactionId: uuid(51) }),
    pay(14, "2026-03-04", { planId: gym, transactionId: uuid(52) }),
    pay(15, "2026-03-18")
  );

  const steps: ReadonlyArray<
    readonly [string, RecurringEdit, ReadonlyArray<number>, ReadonlyArray<number>]
  > = [
    [
      "replacement that keeps its Transaction",
      replace(12, mark(16, "2026-03-11", { transactionId: uuid(50) })),
      [10, 11, 13, 14, 15, 16],
      [],
    ],
    [
      "Transaction in place of the only manual mark",
      replace(15, mark(17, "2026-03-18", { transactionId: uuid(53) })),
      [10, 11, 13, 14, 16, 17],
      [],
    ],
    ["reversal of a Transaction mark", reverse(13), [10, 11, 14, 16, 17], [51]],
    ["reversal of a manual mark", reverse(10), [11, 14, 16, 17], [51, 10]],
    ["reversal of an unrecorded Transaction", reverse(60), [11, 14, 16, 17], [51, 10, 60]],
    ["repeated reversal", reverse(60), [11, 14, 16, 17], [51, 10, 60]],
  ];

  let current = document;

  for (const [label, edit, marks, excluded] of steps) {
    current = apply(current, edit);

    expect(
      current.fulfillments.map((entry) => entry.id),
      label
    ).toStrictEqual(marks.map(uuid));

    expect(current.excludedTransactionIds, label).toStrictEqual(excluded.map(uuid));
  }
});

it("keeps the latest decision about each suggested series", () => {
  const settle = (action: "dismiss" | "restore"): RecurringEdit => ({
    kind: "suggestion",
    seriesId: uuid(90),
    action,
  });

  const created = build(
    create(),
    { kind: "suggestion", seriesId: uuid(91), action: "dismiss" },
    settle("dismiss"),
    { kind: "create", id: gym, plan: plan(), seriesId: uuid(90) }
  );

  const dismissed = { seriesId: uuid(91), disposition: "dismissed" };

  expect(created.suggestions).toStrictEqual([
    dismissed,
    { seriesId: uuid(90), disposition: "linked", planId: gym },
  ]);

  const relinked = apply(created, link(90, rent));

  expect(relinked.suggestions).toStrictEqual([
    dismissed,
    { seriesId: uuid(90), disposition: "linked", planId: rent },
  ]);

  expect(apply(relinked, settle("restore")).suggestions).toStrictEqual([dismissed]);
});

const dismiss = (series: number): RecurringEdit => ({
  kind: "suggestion",
  seriesId: uuid(series),
  action: "dismiss",
});

const createFrom = (series: number, id = nobody): RecurringEdit => ({
  kind: "create",
  id,
  plan: plan(),
  seriesId: uuid(series),
});

it("applies an edit to the latest revision, whatever it is", () => {
  const document = build(create(), skip("2026-03-04"));
  const command = { expectedRevision: "latest", edit: turn("stop", "2026-03-11") } as const;

  expect(Effect.runSync(applyRecurringEdit({ document, command }))).toStrictEqual(
    apply(document, command.edit)
  );
});

it("leaves nothing to save when the result of an edit already exists", () => {
  const document = build(
    create(),
    create({}, gym),
    link(90, rent),
    dismiss(91),
    turn("stop", "2026-04-01")
  );

  const done: ReadonlyArray<readonly [string, RecurringEdit]> = [
    ["a created plan", create()],
    ["a plan created from a linked series", createFrom(90)],
    ["a dismissed series", dismiss(91)],
    ["a stopped plan", turn("stop", "2026-05-01")],
  ];

  const pending: ReadonlyArray<readonly [string, RecurringEdit]> = [
    ["another plan", create({}, nobody)],
    ["a plan from a dismissed series", createFrom(91)],
    ["a plan from a new series", createFrom(92)],
    ["another dismissal", dismiss(92)],
    ["a restored series", { kind: "suggestion", seriesId: uuid(91), action: "restore" }],
    ["a stop of an active plan", turn("stop", "2026-05-01", gym)],
    ["a resumed plan", turn("resume", "2026-05-01")],
    ["a changed plan", forward("2026-03-11")],
    ["a skip", skip("2026-03-04")],
    ["a reversal", reverse(10)],
  ];

  for (const [label, edit] of done) {
    expect(recurringEditOver({ document, edit }), label).toStrictEqual(Option.none());
  }

  for (const [label, edit] of pending) {
    expect(recurringEditOver({ document, edit }), label).toStrictEqual(Option.some(edit));
  }
});

it("fits a payment to what its occurrence already records", () => {
  const document = build(
    create(),
    create({ amountMode: "unknown" }, gym),
    create({ amountMode: "estimated", money: money("300") }, nobody),
    pay(10, "2026-03-04"),
    pay(11, "2026-03-04", { money: money("100") }),
    pay(12, "2026-03-11", { money: money("1000") }),
    pay(13, "2026-03-18"),
    pay(14, "2026-03-04", { planId: gym, money: money("50") }),
    pay(15, "2026-03-04", { planId: nobody })
  );

  const settling = { settled: true, money: money("1000") };
  const inGym = { ...settling, planId: gym };
  const inEstimate = { ...settling, planId: nobody };
  const withTransaction = { ...settling, transactionId: uuid(50) };
  const settlingRest = { ...settling, money: money("600") };
  const first = pay(20, "2026-03-25", settling);

  const cases: ReadonlyArray<readonly [string, RecurringEdit, Option.Option<RecurringEdit>]> = [
    ["completed", pay(20, "2026-03-11", settling), Option.none()],
    ["first payment", first, Option.some(first)],
    [
      "first payment of less than the plan",
      pay(20, "2026-03-25", { settled: true }),
      Option.some(pay(20, "2026-03-25", { settled: true })),
    ],
    ["partial payment", pay(20, "2026-03-18"), Option.some(pay(20, "2026-03-18"))],
    [
      "payment with a Transaction",
      pay(20, "2026-03-18", withTransaction),
      Option.some(pay(20, "2026-03-18", withTransaction)),
    ],
    [
      "settling the rest after one payment",
      pay(20, "2026-03-18", settling),
      Option.some(pay(20, "2026-03-18", settlingRest)),
    ],
    [
      "settling an unknown amount",
      pay(20, "2026-03-04", inGym),
      Option.some(replace(14, mark(20, "2026-03-04", { ...inGym, money: money("50") }))),
    ],
    [
      "settling an estimate already exceeded",
      pay(20, "2026-03-04", inEstimate),
      Option.some(replace(15, mark(20, "2026-03-04", { ...inEstimate, money: money("400") }))),
    ],
    [
      "replacing a recorded mark",
      replace(11, mark(20, "2026-03-04")),
      Option.some(replace(11, mark(20, "2026-03-04"))),
    ],
    [
      "replacing a mark that is gone",
      replace(13, mark(20, "2026-03-04")),
      Option.some(pay(20, "2026-03-04")),
    ],
    [
      "a date without an occurrence",
      replace(13, mark(20, "2026-03-05")),
      Option.some(replace(13, mark(20, "2026-03-05"))),
    ],
  ];

  for (const [label, edit, expected] of cases) {
    expect(recurringEditOver({ document, edit }), label).toStrictEqual(expected);
  }
});

it("drops only the stale marks that an edit decides, and excludes the Transactions it frees", () => {
  const document = build(
    create(),
    create({}, gym),
    pay(10, "2026-03-04", { transactionId: uuid(50) }),
    pay(11, "2026-03-11", { transactionId: uuid(51) }),
    pay(12, "2026-03-11"),
    pay(13, "2026-03-18", { transactionId: uuid(53) }),
    pay(14, "2026-03-11", { planId: gym, transactionId: uuid(54) }),
    reverse(60)
  );

  const every = [10, 11, 12, 13, 14];
  const paid = pay(20, "2026-03-11");
  const withTransaction = pay(20, "2026-03-11", { transactionId: uuid(55) });

  const cases: ReadonlyArray<
    readonly [
      string,
      RecurringEdit,
      stale: ReadonlyArray<number>,
      kept: ReadonlyArray<number>,
      excluded: ReadonlyArray<number>,
    ]
  > = [
    ["manual payment", paid, every, [10, 13, 14], [60, 51]],
    ["manual payment over one valid mark", paid, [10, 12], [10, 11, 13, 14], [60]],
    ["payment with a Transaction", withTransaction, every, [10, 13, 14], [60]],
    ["edit of one date", once("2026-03-11", {}), every, [10, 13, 14], [60]],
    ["edit from a date on", forward("2026-03-11"), every, [10, 14], [60]],
    ["edit of the other plan", forward("2026-03-04", {}, gym), every, [10, 11, 12, 13], [60]],
    ["stop", turn("stop", "2026-03-04"), every, every, [60]],
  ];

  for (const [label, edit, stale, kept, excluded] of cases) {
    expect(withoutStaleMarks({ document, invalid: stale.map(uuid), edit }), label).toStrictEqual({
      ...document,
      fulfillments: document.fulfillments.filter((entry) => kept.map(uuid).includes(entry.id)),
      excludedTransactionIds: excluded.map(uuid),
    });
  }
});

const payee = { counterparty: "Casa Luna" } as const;

const fact = (
  number: number,
  date: string,
  overrides: Partial<RecurringMatchFact> = {}
): RecurringMatchFact => ({
  id: uuid(number),
  money: money("1000"),
  date,
  direction: "outflow",
  counterparty: "Casa Luna",
  categoryId: "housing",
  ...overrides,
});

const matches = (
  document: RecurringDocument,
  facts: ReadonlyArray<RecurringMatchFact>
): ReadonlyArray<string> =>
  proposeRecurringMatches({ document, items: project(document), facts }).map(
    ({ item, fact: { id } }) =>
      `${item.planId === rent ? "rent" : "gym"} ${item.date} ${Number(id.slice(-2))}`
  );

it("matches a Transaction to an occurrence only when every detail agrees", () => {
  const cases: ReadonlyArray<
    readonly [string, Overrides, string, Partial<RecurringMatchFact>, boolean]
  > = [
    ["three days before", payee, "2026-03-07", {}, true],
    ["four days before", payee, "2026-03-06", {}, false],
    ["three days after", payee, "2026-03-13", {}, true],
    ["four days after", payee, "2026-03-14", {}, false],
    [
      "spacing, case and composition",
      { counterparty: "Café Luna" },
      "2026-03-10",
      { counterparty: " CAFÉ  ＬＵＮＡ " },
      true,
    ],
    ["sharp s", { counterparty: "Straße" }, "2026-03-10", { counterparty: "STRASSE" }, false],
    ["joined words", payee, "2026-03-10", { counterparty: "CasaLuna" }, false],
    ["Transaction without a Counterparty", payee, "2026-03-10", { counterparty: undefined }, false],
    ["plan without a Counterparty", {}, "2026-03-10", {}, false],
    ["estimated amount", { ...payee, amountMode: "estimated" }, "2026-03-10", {}, false],
    ["plan with an account", { ...payee, accountId: uuid(70) }, "2026-03-10", {}, false],
    ["another amount", payee, "2026-03-10", { money: money("1000.01") }, false],
    ["another Currency", payee, "2026-03-10", { money: money("1000", "USD") }, false],
    ["another direction", payee, "2026-03-10", { direction: "inflow" }, false],
    ["income", { ...payee, kind: "income" }, "2026-03-10", { direction: "inflow" }, true],
  ];

  for (const [label, overrides, date, details, matched] of cases) {
    const document = build(create({ frequency: "monthly", firstDate: "2026-03-10", ...overrides }));

    expect(matches(document, [fact(50, date, details)]), label).toStrictEqual(
      matched ? ["rent 2026-03-10 50"] : []
    );
  }
});

it("proposes a match only for one free Transaction and one unpaid occurrence", () => {
  const plans = build(create(payee), create({ counterparty: "Gimnasio" }, gym));
  const twins = build(create(payee), create(payee, gym));
  const first = fact(50, "2026-03-04");
  const second = fact(51, "2026-03-11");
  const other = fact(52, "2026-03-04", { counterparty: "Gimnasio" });

  const cases: ReadonlyArray<
    readonly [string, RecurringDocument, ReadonlyArray<RecurringMatchFact>, ReadonlyArray<string>]
  > = [
    [
      "separate occurrences and plans",
      plans,
      [first, second, other],
      ["rent 2026-03-04 50", "gym 2026-03-04 52", "rent 2026-03-11 51"],
    ],
    [
      "two Transactions for one occurrence",
      plans,
      [first, fact(53, "2026-03-05"), second, other],
      ["gym 2026-03-04 52", "rent 2026-03-11 51"],
    ],
    ["one Transaction for two plans", twins, [first], []],
    ["excluded Transaction", apply(plans, reverse(50)), [first, second], ["rent 2026-03-11 51"]],
    [
      "associated Transaction",
      apply(plans, pay(10, "2026-03-25", { transactionId: uuid(50) })),
      [first, second],
      ["rent 2026-03-11 51"],
    ],
    ["skipped occurrence", apply(plans, skip("2026-03-04")), [first], []],
    ["partly paid occurrence", apply(plans, pay(10, "2026-03-04")), [first], []],
    ["completed occurrence", apply(plans, pay(10, "2026-03-04", { settled: true })), [first], []],
  ];

  for (const [label, document, facts, expected] of cases) {
    expect(matches(document, facts), label).toStrictEqual(expected);
  }
});

it("records a matched Transaction as an automatic settled payment of its occurrence", () => {
  const document = build(create(payee));

  const paid = automaticFulfillments(
    proposeRecurringMatches({
      document,
      items: project(document),
      facts: [fact(50, "2026-03-05")],
    })
  );

  expect(paid).toStrictEqual([
    {
      id: uuid(50),
      planId: rent,
      date: "2026-03-04",
      actualDate: "2026-03-05",
      money: money("1000"),
      transactionId: uuid(50),
      settled: true,
      automatic: true,
    },
  ]);
});

it("expects payments only for unpaid occurrences that a Transaction could match", () => {
  const document = build(
    create({ ...payee, kind: "income" }),
    create({ counterparty: "Gimnasio", currency: "USD", money: money("20", "USD") }, gym),
    create({ ...payee, amountMode: "estimated" }, nobody),
    create({}, RecurringPlanId.make(uuid(4))),
    pay(10, "2026-03-04"),
    pay(11, "2026-03-11", { settled: true }),
    skip("2026-03-18"),
    turn("stop", "2026-03-05", gym)
  );

  expect(
    expectedPayments(project(document)).map((entry) => [amount(entry.money), entry.direction])
  ).toStrictEqual([
    ["20 USD", "outflow"],
    ["1000 COP", "inflow"],
  ]);
});

it("chooses unique matches with work proportional to the pairs", () => {
  const [item] = project(build(create(payee)));

  if (item === undefined) throw new Error("Expected an occurrence");

  for (const [ambiguous, expected] of [
    [false, 1000],
    [true, 0],
  ] as const) {
    let reads = 0;

    const pairs = Array.from({ length: 1000 }, (_, index) => ({
      item: {
        ...item,
        get planId(): RecurringPlanId {
          reads += 1;

          return RecurringPlanId.make(uuid(ambiguous ? 1 : 1000 + index));
        },
      },
      fact: {
        ...fact(50, "2026-03-04"),
        get id(): string {
          reads += 1;

          return uuid(5000 + index);
        },
      },
    }));

    expect(uniqueRecurringMatches(pairs).length, `ambiguous ${ambiguous}`).toBe(expected);
    expect(reads, `ambiguous ${ambiguous}`).toBeLessThanOrEqual(32 * pairs.length);
  }
});

it("keeps a recorded association valid only while the Transaction still agrees", () => {
  const recorded = { transactionId: uuid(50), money: money("1000"), actualDate: "2026-03-05" };

  const cases: ReadonlyArray<
    readonly [string, Overrides, Partial<RecurringMatchFact>, boolean, boolean]
  > = [
    ["unchanged", {}, {}, true, true],
    ["another Transaction", {}, { id: uuid(51) }, false, false],
    ["another amount", {}, { money: money("999") }, false, false],
    ["another Currency", {}, { money: money("1000", "USD") }, false, false],
    ["another local date", {}, { date: "2026-03-04" }, false, false],
    ["another direction", {}, { direction: "inflow" }, false, false],
    ["plan in another Currency", { currency: "USD" }, {}, false, false],
    [
      "another Currency in both",
      { currency: "USD" },
      { money: money("1000", "USD") },
      false,
      false,
    ],
    ["plan with another amount", { money: money("900") }, {}, true, false],
    ["estimated plan", { amountMode: "estimated" }, {}, true, false],
    ["another Counterparty", {}, { counterparty: "Casa Sol" }, true, false],
    ["plan with an account", { accountId: uuid(70) }, {}, true, false],
  ];

  for (const [label, overrides, details, manual, automatic] of cases) {
    const valid = (isAutomatic: boolean): boolean =>
      validRecurringFulfillment({
        mark: mark(10, "2026-03-04", { ...recorded, automatic: isAutomatic }),
        fact: fact(50, "2026-03-05", details),
        plan: plan({ ...payee, ...overrides }),
      });

    expect([valid(false), valid(true)], label).toStrictEqual([manual, automatic]);
  }
});

it("expects an inflow for income and an outflow for expenses and transfers", () => {
  const directions = (["income", "expense", "transfer"] as const).map((kind) =>
    (["inflow", "outflow"] as const).filter((direction) =>
      validAssociation({ plan: plan({ kind }), fact: fact(50, "2026-03-04", { direction }) })
    )
  );

  expect(directions).toStrictEqual([["inflow"], ["outflow"], ["outflow"]]);

  expect(
    validAssociation({
      plan: plan(),
      fact: fact(50, "2026-03-04", { money: money("1000", "USD") }),
    })
  ).toBe(false);
});

it("combines the filters of recurring occurrences", () => {
  const monthly = { frequency: "monthly" } as const;

  const items = project(
    build(
      create({ ...monthly, name: "Arriendo Casa", categoryId: uuid(80), accountId: uuid(70) }),
      create(
        {
          frequency: "yearly",
          name: "Casa de campo",
          kind: "income",
          currency: "USD",
          money: money("20", "USD"),
          categoryId: uuid(81),
          accountId: uuid(71),
        },
        gym
      ),
      create({ ...monthly, name: "Ahorro", kind: "transfer" }, nobody),
      skip("2026-03-04", true, nobody)
    )
  );

  const cases: ReadonlyArray<readonly [RecurringFilters, ReadonlyArray<string>]> = [
    [{}, [rent, gym, nobody]],
    [{ search: "cASA" }, [rent, gym]],
    [{ kind: "income" }, [gym]],
    [{ frequency: "monthly" }, [rent, nobody]],
    [{ currency: "USD" }, [gym]],
    [{ categoryId: uuid(80) }, [rent]],
    [{ accountId: uuid(71) }, [gym]],
    [{ status: "skipped" }, [nobody]],
    [{ search: "casa", frequency: "monthly", status: "unconfirmed" }, [rent]],
    [{ search: "casa", status: "skipped" }, []],
  ];

  for (const [filters, expected] of cases) {
    expect(
      filterRecurring({ items, filters }).map((item) => item.planId),
      JSON.stringify(filters)
    ).toStrictEqual(expected);
  }
});

it("summarizes completed, remaining, estimated and unknown amounts by kind and Currency", () => {
  const plans: ReadonlyArray<Overrides> = [
    {},
    { amountMode: "estimated", money: money("500") },
    { amountMode: "unknown" },
    { amountMode: "unknown" },
    { amountMode: "unknown" },
    { currency: "USD", money: money("20.5", "USD") },
    { kind: "transfer", money: money("300") },
    { kind: "income", money: money("900") },
  ];

  const planId = (index: number): RecurringPlanId => RecurringPlanId.make(uuid(101 + index));

  const items = project(
    build(
      ...plans.map((overrides, index) =>
        create({ frequency: "monthly", ...overrides }, planId(index))
      ),
      pay(10, "2026-03-04", { planId: planId(0) }),
      pay(11, "2026-03-04", { planId: planId(1), money: money("150") }),
      pay(12, "2026-03-04", { planId: planId(3), money: money("30") }),
      pay(13, "2026-03-04", { planId: planId(4), money: money("7"), settled: true })
    )
  );

  const summary = (
    source: ReadonlyArray<RecurringOccurrence>
  ): ReadonlyArray<ReadonlyArray<unknown>> =>
    summarizeRecurring(source).map((group) => [
      group.kind,
      group.currency,
      amount(group.completed),
      amount(group.remaining),
      amount(group.estimated),
      group.unknown,
    ]);

  expect(summary(items)).toStrictEqual([
    ["expense", "COP", "587 COP", "950 COP", "350 COP", 2],
    ["expense", "USD", "0 USD", "20.5 USD", "0 USD", 0],
    ["transfer", "COP", "0 COP", "300 COP", "0 COP", 0],
    ["income", "COP", "0 COP", "900 COP", "0 COP", 0],
  ]);

  const withoutRemaining = items.slice(1, 2).map((item) => {
    const { remaining: _, ...rest } = item;

    return rest;
  });

  expect(summary(withoutRemaining)).toStrictEqual([
    ["expense", "COP", "150 COP", "0 COP", "0 COP", 1],
  ]);
});

it.prop(
  "clamps both late dates to one February occurrence without drifting in March",
  { year: Schema.Int.check(Schema.isBetween({ minimum: 1900, maximum: 2200 })) },
  ({ year }) => {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

    const schedule = plan({
      frequency: "twice-monthly",
      monthDays: [30, "last"],
      firstDate: `${year}-01-30`,
    });

    expect(
      projectDates({ plan: schedule, from: `${year}-02-01`, through: `${year}-03-31` })
    ).toStrictEqual([`${year}-02-${leap ? 29 : 28}`, `${year}-03-30`, `${year}-03-31`]);
  }
);
