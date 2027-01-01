import { expect, it } from "@effect/vitest";
import { Effect, Exit, Option, Predicate, Schema } from "effect";
import { applyDashboardEdit } from "~/dashboard/decisions.pure";
import {
  DashboardDocument,
  DashboardEdit,
  type DashboardFailure,
  DuplicateWidgetId,
  InvalidDashboardResult,
  LastWidgetRemoval,
  LayoutRegionSelector,
  RegionNotFound,
  RootRegionResize,
  SelfPlacement,
  TransactionListLimit,
  TransactionListWidget,
  type WeightedLayoutChild,
  WidgetId,
  WidgetNotFound,
} from "~/dashboard/model.pure";

type Layout = typeof DashboardDocument.Encoded.layout;

type Leaf = Extract<Layout, { kind: "leaf" }>;

type Child = readonly [weight: number, node: string | Layout];

type Edit = typeof DashboardEdit.Encoded;

const id = (name: string): WidgetId =>
  WidgetId.make(`20000000-0000-4000-8000-${name.charCodeAt(0).toString().padStart(12, "0")}`);

const widget = (name: string): Leaf["widget"] => ({
  id: id(name),
  title: `Widget ${name}`,
  type: "transaction-list",
  limit: 5,
});

const node = (child: string | Layout): Layout =>
  Schema.is(Schema.String)(child) ? { kind: "leaf", widget: widget(child) } : child;

const split =
  (axis: "row" | "column") =>
  (first: Child, second: Child, ...rest: ReadonlyArray<Child>): Layout => {
    const child = ([weight, content]: Child): WeightedLayoutChild<Leaf["widget"], number> => ({
      weight,
      node: node(content),
    });

    return { kind: "split", axis, children: [child(first), child(second), ...rest.map(child)] };
  };

const row = split("row");

const column = split("column");

const document = (layout: string | Layout): DashboardDocument =>
  Schema.decodeSync(DashboardDocument)({ title: "Casa", layout: node(layout) });

const applyEdit = (before: DashboardDocument, edit: Edit): ReturnType<typeof applyDashboardEdit> =>
  applyDashboardEdit({ document: before, edit: Schema.decodeSync(DashboardEdit)(edit) });

const apply = (
  before: DashboardDocument,
  edit: Edit
): Exit.Exit<DashboardDocument, DashboardFailure> =>
  applyEdit(before, edit).pipe(Effect.exit, Effect.runSync);

type Place = "top" | "bottom" | readonly ["before" | "after", string, "row" | "column"];

const at = (place: Place): Extract<Edit, { op: "add-widget" }>["at"] =>
  place === "top" || place === "bottom"
    ? place
    : { side: place[0], besideWidget: id(place[1]), axis: place[2] };

const add = (name: string, place: Place): Edit => ({
  op: "add-widget",
  widget: widget(name),
  at: at(place),
});

const move = (name: string, place: Place): Edit => ({
  op: "move-widget",
  widgetId: id(name),
  at: at(place),
});

const remove = (name: string): Edit => ({ op: "remove-widget", widgetId: id(name) });

const swap = (name: string, other: string): Edit => ({
  op: "swap-widgets",
  widgetId: id(name),
  withWidgetId: id(other),
});

const region = (names: string): LayoutRegionSelector =>
  Schema.decodeUnknownSync(LayoutRegionSelector)(Array.from(names, id));

const resize = (names: string, size: Extract<Edit, { op: "resize-region" }>["size"]): Edit => ({
  op: "resize-region",
  widgetIds: region(names),
  size,
});

const weigh = (names: string, weight: number): Edit => resize(names, { kind: "weight", weight });

const update = (name: string): Edit => ({ op: "update-widget", widget: widget(name) });

const rowOfThree = row([1, "a"], [1, "b"], [1, "c"]);

const nested = row([2, "a"], [3, column([1, "b"], [4, "c"])]);

it.for<readonly [behavior: string, before: string | Layout, edit: Edit, after: string | Layout]>([
  ["wraps one Widget to add at the top", "a", add("n", "top"), column([1, "n"], [1, "a"])],
  [
    "wraps a row to add at the bottom",
    rowOfThree,
    add("n", "bottom"),
    column([1, rowOfThree], [1, "n"]),
  ],
  [
    "prepends to a column and leaves its weights alone",
    column([2, "a"], [6, "b"]),
    add("n", "top"),
    column([1, "n"], [2, "a"], [6, "b"]),
  ],
  [
    "appends to a column and leaves its weights alone",
    column([2, "a"], [6, "b"]),
    add("n", "bottom"),
    column([2, "a"], [6, "b"], [1, "n"]),
  ],
  [
    "splits a Widget into a row before it",
    "a",
    add("n", ["before", "a", "row"]),
    row([1, "n"], [1, "a"]),
  ],
  [
    "splits a Widget into a column after it",
    "a",
    add("n", ["after", "a", "column"]),
    column([1, "a"], [1, "n"]),
  ],
  [
    "flattens a new split of the parent's axis and keeps every share",
    row([3, "a"], [2, "b"]),
    add("n", ["after", "a", "row"]),
    row([3, "a"], [3, "n"], [4, "b"]),
  ],
  [
    "reduces flattened weights to the smallest whole ratio",
    row([2, "a"], [2, "b"]),
    add("n", ["before", "a", "row"]),
    row([1, "n"], [1, "a"], [2, "b"]),
  ],
  [
    "accepts exact normalized weights of 1000",
    row([1, "a"], [500, "b"]),
    add("n", ["after", "a", "row"]),
    row([1, "a"], [1, "n"], [1000, "b"]),
  ],
  [
    "keeps a perpendicular sibling when it flattens",
    nested,
    add("n", ["after", "a", "row"]),
    row([1, "a"], [1, "n"], [3, column([1, "b"], [4, "c"])]),
  ],
  [
    "keeps a perpendicular parent when it flattens a nested row",
    column([2, row([1, "a"], [3, "b"])], [5, "c"]),
    add("n", ["after", "b", "row"]),
    column([2, row([2, "a"], [3, "b"], [3, "n"])], [5, "c"]),
  ],
  [
    "adds a perpendicular split beside a later nested sibling",
    nested,
    add("n", ["before", "c", "row"]),
    row([2, "a"], [3, column([1, "b"], [4, row([1, "n"], [1, "c"])])]),
  ],
  [
    "keeps a split that still has two children after a removal",
    row([2, "a"], [3, "b"], [5, "c"]),
    remove("b"),
    row([2, "a"], [5, "c"]),
  ],
  ["collapses a split left with one child", nested, remove("c"), row([2, "a"], [3, "b"])],
  ["collapses the root split to its last Widget", row([2, "a"], [3, "b"]), remove("a"), "b"],
  [
    "flattens a row that a collapse exposes and keeps every share",
    row([6, column([1, "x"], [1, row([2, "a"], [3, "b"])])], [4, "c"]),
    remove("x"),
    row([6, "a"], [9, "b"], [10, "c"]),
  ],
  [
    "moves a Widget to the top edge",
    row([1, "a"], [3, "b"]),
    move("b", "top"),
    column([1, "b"], [1, "a"]),
  ],
  [
    "moves a nested Widget to the bottom edge",
    nested,
    move("b", "bottom"),
    column([1, row([2, "a"], [3, "c"])], [1, "b"]),
  ],
  [
    "moves a Widget before another and keeps the destination's shares",
    row([1, "a"], [3, "b"], [2, "c"]),
    move("a", ["before", "b", "row"]),
    row([3, "a"], [3, "b"], [4, "c"]),
  ],
  [
    "moves a Widget after another inside a nested region",
    nested,
    move("a", ["after", "c", "column"]),
    column([1, "b"], [2, "c"], [2, "a"]),
  ],
  [
    "moves a Widget beside a sibling that comes later than the first",
    row([1, "a"], [3, "b"], [2, "c"]),
    move("a", ["after", "c", "column"]),
    row([3, "b"], [2, column([1, "c"], [1, "a"])]),
  ],
  ["keeps the only Widget at the root edge", "a", move("a", "bottom"), "a"],
  [
    "swaps two Widgets and nothing else",
    row([2, "a"], [3, column([1, "b"], [4, "c"])], [7, "d"]),
    swap("a", "c"),
    row([2, "c"], [3, column([1, "b"], [4, "a"])], [7, "d"]),
  ],
  [
    "resizes a region against its next sibling",
    row([1, "a"], [1, "b"], [1, "c"]),
    weigh("b", 1.5),
    row([1, "a"], [1.5, "b"], [0.5, "c"]),
  ],
  [
    "resizes by a fraction and keeps the pair's total",
    row([1, "a"], [1, "b"]),
    weigh("a", 1.375),
    row([1.375, "a"], [0.625, "b"]),
  ],
  [
    "resizes the last region against its previous sibling, which keeps the minimum",
    row([5, "a"], [1, "b"], [1, "c"]),
    weigh("c", 4),
    row([5, "a"], [0.001, "b"], [1.999, "c"]),
  ],
  [
    "never lets the sibling of a resized region exceed the maximum",
    row([1000, "a"], [500, "b"]),
    weigh("a", 100),
    row([500, "a"], [1000, "b"]),
  ],
  [
    "resizes a compound region",
    row([2, column([1, "a"], [4, "b"])], [3, "c"]),
    weigh("ab", 1),
    row([1, column([1, "a"], [4, "b"])], [4, "c"]),
  ],
  [
    "resizes a nested Widget",
    nested,
    weigh("c", 3),
    row([2, "a"], [3, column([2, "b"], [3, "c"])]),
  ],
  [
    "normalizes decimal weights in a later removal",
    row([1.375, "a"], [0.625, "b"], [1, "c"]),
    remove("c"),
    row([11, "a"], [5, "b"]),
  ],
  [
    "normalizes decimal weights in a later move",
    row([1.375, "a"], [0.625, "b"], [1, "c"]),
    move("c", ["after", "b", "row"]),
    row([22, "a"], [5, "b"], [5, "c"]),
  ],
])("%s", ([, before, edit, after]) => {
  expect(apply(document(before), edit)).toStrictEqual(Exit.succeed(document(after)));
});

it.each([
  ["one-quarter", 2, 3],
  ["one-third", 2, 2],
  ["one-half", 2, 1],
  ["two-thirds", 4, 1],
  ["three-quarters", 6, 1],
] as const)("gives a region exactly %s whatever the current weights", (ratio, share, sibling) => {
  const before = document(row([7, "a"], [0.5, "b"], [90, "c"]));

  expect(apply(before, resize("b", { kind: "ratio", ratio }))).toStrictEqual(
    Exit.succeed(document(row([sibling, "a"], [share, "b"], [sibling, "c"])))
  );
});

it("changes only the title", () => {
  const before = document(nested);

  expect(apply(before, { op: "set-title", title: "Viajes" })).toStrictEqual(
    Exit.succeed({ ...before, title: "Viajes" })
  );
});

it("replaces a nested Widget's whole configuration and keeps its identity and position", () => {
  const replacement = {
    id: id("c"),
    type: "custom-metric",
    label: "Promedio",
    aggregation: "average",
    period: "last-week",
  } as const;

  const after = row([2, "a"], [3, column([1, "b"], [4, { kind: "leaf", widget: replacement }])]);

  expect(apply(document(nested), { op: "update-widget", widget: replacement })).toStrictEqual(
    Exit.succeed(document(after))
  );
});

const missing = (name: string, role: "edit-target" | "placement-target"): DashboardFailure =>
  new WidgetNotFound({ widgetId: id(name), role });

const duplicate = new DuplicateWidgetId({ widgetId: id("b") });

const noncanonical = new InvalidDashboardResult({
  issues: [
    {
      path: Option.some("layout.children.0.node.axis"),
      message: "Expected canonical layout without nested splits on the same axis",
    },
  ],
});

it.for<readonly [behavior: string, before: string | Layout, edit: Edit, failure: DashboardFailure]>(
  [
    [
      "weights above 1000",
      row([1, "a"], [501, "b"]),
      add("n", ["after", "a", "row"]),
      noncanonical,
    ],
    ["a duplicate at the root", nested, add("b", "top"), duplicate],
    ["a duplicate of the target", nested, add("b", ["after", "b", "row"]), duplicate],
    ["a duplicate before the target", rowOfThree, add("b", ["after", "c", "row"]), duplicate],
    ["a duplicate nested after the target", nested, add("b", ["after", "a", "column"]), duplicate],
    [
      "adding beside a missing Widget",
      nested,
      add("n", ["after", "z", "row"]),
      missing("z", "placement-target"),
    ],
    [
      "moving beside a missing Widget",
      nested,
      move("b", ["after", "z", "row"]),
      missing("z", "placement-target"),
    ],
    ["moving a missing Widget", nested, move("z", "top"), missing("z", "edit-target")],
    ["removing a missing Widget", nested, remove("z"), missing("z", "edit-target")],
    ["updating a missing Widget", nested, update("z"), missing("z", "edit-target")],
    ["swapping a missing Widget", nested, swap("z", "a"), missing("z", "edit-target")],
    ["swapping with a missing Widget", nested, swap("c", "z"), missing("z", "placement-target")],
    ["removing the last Widget", "a", remove("a"), new LastWidgetRemoval({ widgetId: id("a") })],
    [
      "moving a Widget beside itself",
      nested,
      move("c", ["after", "c", "row"]),
      new SelfPlacement({ widgetId: id("c") }),
    ],
    [
      "swapping a Widget with itself",
      nested,
      swap("c", "c"),
      new SelfPlacement({ widgetId: id("c") }),
    ],
    [
      "resizing the root",
      nested,
      weigh("abc", 2),
      new RootRegionResize({ widgetIds: region("abc") }),
    ],
    [
      "resizing a region selected out of order",
      nested,
      weigh("cb", 2),
      new RegionNotFound({ widgetIds: region("cb") }),
    ],
    [
      "resizing a region selected with one foreign Widget",
      nested,
      weigh("bd", 2),
      new RegionNotFound({ widgetIds: region("bd") }),
    ],
    [
      "resizing part of a region",
      row([1, column([1, "a"], [1, "b"], [1, "c"])], [1, "d"]),
      weigh("ab", 2),
      new RegionNotFound({ widgetIds: region("ab") }),
    ],
    [
      "resizing more than a region",
      nested,
      weigh("bcd", 2),
      new RegionNotFound({ widgetIds: region("bcd") }),
    ],
  ]
)("refuses %s", ([, before, edit, failure]) => {
  expect(apply(document(before), edit)).toStrictEqual(Exit.fail(failure));
});

const failedPaths = (
  before: DashboardDocument,
  edit: DashboardEdit
): ReadonlyArray<Option.Option<string>> =>
  Effect.runSync(
    applyDashboardEdit({ document: before, edit }).pipe(
      Effect.flip,
      Effect.map((failure) =>
        Predicate.isTagged(failure, "InvalidDashboardResult")
          ? failure.issues.map(({ path }) => path)
          : []
      )
    )
  );

const twentyFour = Array.from("cdefghijklmnopqrstuvwx", (name): Child => [1, name]);

const fullRow = document(row([1, "a"], [1, "b"], ...twentyFour));

it.each([
  ["to its row", add("z", ["after", "a", "row"]), "layout.children"],
  ["below one of its Widgets", add("z", ["after", "a", "column"]), "layout.children.23.node"],
  ["at the bottom", add("z", "bottom"), "layout.children.1.node"],
] as const)("refuses to add a 25th Widget %s", (_, edit, path) => {
  expect(failedPaths(fullRow, Schema.decodeSync(DashboardEdit)(edit))).toEqual([Option.some(path)]);
});

const unknownCategory = Schema.String.pipe(Schema.brand("CategoryId")).make("restaurantes");

const listWidget = TransactionListWidget.make({ id: id("a"), limit: TransactionListLimit.make(5) });

const documentWith = (invalid: TransactionListWidget): DashboardDocument => ({
  title: "Casa",
  layout: { kind: "leaf", widget: invalid },
});

it.each([
  {
    problem: "every invalid field",
    before: documentWith({ ...listWidget, categories: [unknownCategory] }),
    paths: [Option.some("title"), Option.some("layout.widget.categories.0")],
  },
  {
    problem: "a Widget that is not a record",
    before: documentWith(Object.assign(() => undefined, listWidget)),
    paths: [Option.some("title"), Option.some("layout.widget")],
  },
])("revalidates the whole result and reports $problem", ({ before, paths }) => {
  expect(failedPaths(before, { op: "set-title", title: " Casa" })).toEqual(paths);
});

it("reports a failure of the document itself without a path", () => {
  const before = Object.assign(() => undefined, document("a"));

  expect(failedPaths(before, { op: "move-widget", widgetId: id("a"), at: "top" })).toEqual([
    Option.none(),
  ]);
});
