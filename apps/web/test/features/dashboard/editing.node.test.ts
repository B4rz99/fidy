import { Option, Result, Schema } from "effect";
import { expect, it } from "vitest";
import { Category, DashboardEdit, SplitWeight, WidgetId } from "@/transport/client";
import {
  dashboardAnnouncementText,
  dashboardCollisionPriority,
} from "@/features/dashboard/drag-accessibility";
import {
  type DashboardDragSource,
  type DashboardDropTarget,
  dashboardDragData,
} from "@/features/dashboard/drag-data";
import {
  dashboardTargetAcceptsSource,
  resolveDashboardDrop,
} from "@/features/dashboard/drag-model";
import {
  type DashboardGesture,
  compileDashboardGesture,
  freshWidgetId,
} from "@/features/dashboard/editor-model";
import {
  type PlacementLayout,
  applyDraftToLayout,
  applyDraftToTitle,
} from "@/features/dashboard/placement-preview";

type Edit = typeof DashboardEdit.Encoded;

type Leaf = Extract<PlacementLayout, { kind: "leaf" }>;

type Child = Extract<PlacementLayout, { kind: "split" }>["children"][number];

const id = (name: string): WidgetId =>
  WidgetId.make(`24000000-0000-4000-8000-0000000000${name.charCodeAt(0).toString(16)}`);

const editOf = Schema.decodeUnknownSync(DashboardEdit);

const listWidget = (name: string): Extract<Edit, { op: "add-widget" }>["widget"] => ({
  id: id(name),
  type: "transaction-list",
  title: name,
  limit: 5,
});

const leaf = (name: string): Leaf => {
  const edit = editOf({ op: "update-widget", widget: listWidget(name) });

  if (edit.op !== "update-widget" || edit.widget.type !== "transaction-list") {
    throw new Error("Expected a Transaction list Widget");
  }

  return { kind: "leaf", widget: { widget: edit.widget, result: { transactions: [] } } };
};

const child = (weight: number, node: PlacementLayout | string): Child => ({
  weight: SplitWeight.make(weight),
  node: Schema.is(Schema.String)(node) ? leaf(node) : node,
});

const split =
  (axis: "row" | "column") =>
  (first: Child, second: Child, ...rest: ReadonlyArray<Child>): PlacementLayout => ({
    kind: "split",
    axis,
    children: [first, second, ...rest],
  });

const row = split("row");

const column = split("column");

const draw = (node: PlacementLayout): string =>
  node.kind === "leaf"
    ? `${"kind" in node.widget ? "+" : ""}${node.widget.widget.title ?? "untitled"}`
    : `${node.axis}(${node.children.map((entry) => `${draw(entry.node)}:${entry.weight}`).join(" ")})`;

const applied = (layout: PlacementLayout, edits: ReadonlyArray<Edit>): string =>
  draw(applyDraftToLayout({ layout, edits: edits.map((edit) => editOf(edit)) }));

const add = (name: string, at: Extract<Edit, { op: "add-widget" }>["at"]): Edit => ({
  op: "add-widget",
  widget: listWidget(name),
  at,
});

const beside = (
  name: string,
  axis: "row" | "column",
  side: "before" | "after"
): Extract<Edit, { op: "add-widget" }>["at"] => ({ besideWidget: id(name), axis, side });

const move = (name: string, at: Extract<Edit, { op: "add-widget" }>["at"]): Edit => ({
  op: "move-widget",
  widgetId: id(name),
  at,
});

const removal = (name: string): Edit => ({ op: "remove-widget", widgetId: id(name) });

const swap = (name: string, other: string): Edit => ({
  op: "swap-widgets",
  widgetId: id(name),
  withWidgetId: id(other),
});

const weigh = (names: readonly [string, ...Array<string>], weight: number): Edit => ({
  op: "resize-region",
  widgetIds: [id(names[0]), ...names.slice(1).map(id)],
  size: { kind: "weight", weight },
});

const share = (
  name: string,
  ratio: "one-half" | "two-thirds" | "one-quarter" | "three-quarters"
): Edit => ({ op: "resize-region", widgetIds: [id(name)], size: { kind: "ratio", ratio } });

const stack = column(child(1, "A"), child(2, "B"), child(5, "C"));

const nested = row(child(1, "A"), child(4, column(child(2, "B"), child(3, "C"))));

const layoutCases: ReadonlyArray<
  readonly [name: string, layout: PlacementLayout, edits: ReadonlyArray<Edit>, expected: string]
> = [
  ["adds last in a column", stack, [add("D", "bottom")], "column(A:1 B:2 C:5 +D:1)"],
  ["adds first in a column", stack, [add("D", "top")], "column(+D:1 A:1 B:2 C:5)"],
  ["adds above a lone Widget", leaf("A"), [add("D", "top")], "column(+D:1 A:1)"],
  [
    "adds below a whole row",
    nested,
    [add("D", "bottom")],
    "column(row(A:1 column(B:2 C:3):4):1 +D:1)",
  ],
  [
    "shares the place of a neighbor on the same axis",
    row(child(1, "A"), child(3, "B")),
    [add("D", beside("B", "row", "after"))],
    "row(A:2 B:3 +D:3)",
  ],
  ["unwraps the survivor of a pair", row(child(1, "A"), child(3, "B")), [removal("A")], "B"],
  ["keeps the other siblings after a removal", stack, [removal("B")], "column(A:1 C:5)"],
  ["unwraps the survivor of a nested pair", nested, [removal("C")], "row(A:1 B:4)"],
  [
    "joins a surviving region to the split around it",
    row(
      child(1, "A"),
      child(4, column(child(1, "B"), child(1, row(child(1, "C"), child(3, "D")))))
    ),
    [removal("B")],
    "row(A:1 C:1 D:3)",
  ],
  [
    "moves to the right on another axis",
    stack,
    [move("A", beside("C", "row", "after"))],
    "column(B:2 row(C:1 A:1):5)",
  ],
  [
    "moves to the left on another axis",
    stack,
    [move("A", beside("C", "row", "before"))],
    "column(B:2 row(A:1 C:1):5)",
  ],
  [
    "moves above a sibling on the same axis",
    stack,
    [move("A", beside("C", "column", "before"))],
    "column(B:4 A:5 C:5)",
  ],
  [
    "moves out of a nested pair to the end",
    nested,
    [move("B", "bottom")],
    "column(row(A:1 C:4):1 B:1)",
  ],
  [
    "moves a pending Widget",
    stack,
    [add("D", "bottom"), move("D", beside("A", "row", "before"))],
    "column(row(+D:1 A:1):1 B:2 C:5)",
  ],
  ["swaps distant siblings in place", stack, [swap("A", "C")], "column(C:1 B:2 A:5)"],
  ["swaps across regions in place", nested, [swap("C", "A")], "row(C:1 column(B:2 A:3):4)"],
  [
    "resizes against the following sibling",
    column(child(3, "A"), child(1, "B"), child(1, "C")),
    [weigh(["B"], 1.5)],
    "column(A:3 B:1.5 C:0.5)",
  ],
  [
    "resizes the last sibling against the previous one",
    column(child(3, "A"), child(1, "B"), child(1, "C")),
    [weigh(["C"], 1.5)],
    "column(A:3 B:0.5 C:1.5)",
  ],
  [
    "resizes a region of several Widgets",
    nested,
    [weigh(["B", "C"], 3)],
    "row(A:2 column(B:2 C:3):3)",
  ],
  ["resizes inside a nested region", nested, [weigh(["B"], 1)], "row(A:1 column(B:1 C:4):4)"],
  [
    "leaves the neighbor the minimum weight",
    row(child(1, "A"), child(1, "B")),
    [weigh(["A"], 5)],
    "row(A:1.999 B:0.001)",
  ],
  [
    "keeps the neighbor within the maximum weight",
    row(child(900, "A"), child(300, "B")),
    [weigh(["A"], 100)],
    "row(A:200 B:1000)",
  ],
  ["gives half to one of three", stack, [share("A", "one-half")], "column(A:2 B:1 C:1)"],
  ["gives two thirds to the last", stack, [share("C", "two-thirds")], "column(A:1 B:1 C:4)"],
  [
    "gives three quarters to one of two",
    row(child(1, "A"), child(1, "B")),
    [share("B", "three-quarters")],
    "row(A:1 B:3)",
  ],
  [
    "applies each edit to the result of the previous one",
    stack,
    [add("D", "bottom"), removal("A"), swap("D", "B"), weigh(["D"], 1)],
    "column(+D:1 C:6 B:1)",
  ],
  [
    "leaves the layout alone for a title",
    nested,
    [{ op: "set-title", title: "Casa" }],
    draw(nested),
  ],
  ["ignores the removal of an unknown Widget", stack, [removal("X")], draw(stack)],
  ["ignores a move of an unknown Widget", stack, [move("X", "top")], draw(stack)],
  [
    "keeps a Widget in place when its new neighbor is missing",
    stack,
    [move("A", beside("X", "row", "after"))],
    draw(stack),
  ],
  ["ignores a swap from an unknown Widget", stack, [swap("X", "A")], draw(stack)],
  ["ignores a swap with an unknown Widget", stack, [swap("A", "X")], draw(stack)],
  ["ignores a resize of an unknown Widget", stack, [weigh(["X"], 2)], draw(stack)],
  ["ignores a resize of part of a region", nested, [weigh(["A", "B"], 2)], draw(nested)],
  [
    "ignores a new configuration of an unknown Widget",
    stack,
    [{ op: "update-widget", widget: listWidget("X") }],
    draw(stack),
  ],
];

it.each(layoutCases)("the draft layout %s", (...[, layout, edits, expected]) => {
  expect(applied(layout, edits)).toBe(expected);
});

it("shows added and updated Widgets as pending with their new configuration and no results", () => {
  const added = editOf(add("D", "bottom"));

  const updated = editOf({
    op: "update-widget",
    widget: { ...listWidget("A"), title: "Mercado", limit: 9 },
  });

  if (added.op !== "add-widget" || updated.op !== "update-widget") {
    throw new Error("Expected Widget edits");
  }

  expect(
    applyDraftToLayout({ layout: row(child(1, "A"), child(3, "B")), edits: [updated, added] })
  ).toEqual(
    column(
      child(
        1,
        row(
          child(1, { kind: "leaf", widget: { kind: "pending-widget", widget: updated.widget } }),
          child(3, "B")
        )
      ),
      child(1, { kind: "leaf", widget: { kind: "pending-widget", widget: added.widget } })
    )
  );
});

it("titles the draft with its last title edit", () => {
  const titled = (edits: ReadonlyArray<Edit>): string =>
    applyDraftToTitle({ title: "Mi tablero", edits: edits.map((edit) => editOf(edit)) });

  expect(titled([removal("A")])).toBe("Mi tablero");
  expect(
    titled([{ op: "set-title", title: "Casa" }, { op: "set-title", title: "Viaje" }, removal("A")])
  ).toBe("Viaje");
});

const dragged: DashboardDragSource = { kind: "widget", widgetId: id("A"), label: "Gastos" };

const cataloged: DashboardDragSource = {
  kind: "catalog",
  entry: {
    id: "monthly-spending",
    name: "Gastos",
    description: "Gastos por categoría",
    widget: {
      type: "spending-chart",
      title: "Gastos del mes",
      groupBy: "category",
      period: "last-month",
    },
  },
};

const edgeOf = (
  name: string,
  edge: Extract<DashboardDropTarget, { kind: "widget-edge" }>["edge"]
): DashboardDropTarget => ({ kind: "widget-edge", widgetId: id(name), edge });

const dropped = (targetData: unknown, canceled = false): Option.Option<string> =>
  dashboardAnnouncementText.ended({
    canceled,
    sourceData: dragged,
    targetData,
    targetAriaLabel: Option.none(),
  });

it.each<[DashboardDropTarget, string]>([
  [{ kind: "dashboard-edge", edge: "top" }, "inicio del tablero"],
  [{ kind: "dashboard-edge", edge: "bottom" }, "final del tablero"],
  [edgeOf("B", "top"), "arriba del Widget"],
  [edgeOf("B", "right"), "a la derecha del Widget"],
  [edgeOf("B", "bottom"), "debajo del Widget"],
  [edgeOf("B", "left"), "a la izquierda del Widget"],
  [edgeOf("B", "center"), "el centro del Widget para intercambiar posiciones"],
])("announces the destination of a drag over and onto %j", (target, destination) => {
  expect(dashboardAnnouncementText.over(dragged, target, Option.none())).toEqual(
    Option.some(`Gastos. ${destination}.`)
  );
  expect(dropped(target)).toEqual(Option.some(`Gastos. ${destination}.`));
});

it("announces the start, the labeled target, the cancellation and the missed drop of a drag", () => {
  const target = edgeOf("B", "top");
  const label = Option.some("Colocar arriba de Mercado");

  expect(dashboardAnnouncementText.started(dragged)).toEqual(Option.some("Moviendo Gastos."));
  expect(dashboardAnnouncementText.started(cataloged)).toEqual(Option.some("Moviendo Gastos."));
  expect(dashboardAnnouncementText.over(cataloged, target, label)).toEqual(
    Option.some("Gastos. Colocar arriba de Mercado.")
  );
  expect(
    dashboardAnnouncementText.ended({
      canceled: false,
      sourceData: dragged,
      targetData: target,
      targetAriaLabel: label,
    })
  ).toEqual(Option.some("Gastos. Colocar arriba de Mercado."));
  expect(dropped(target, true)).toEqual(Option.some("Movimiento de Gastos cancelado."));
  expect(dropped(undefined)).toEqual(Option.some("Gastos no fue movido."));
  expect(dashboardAnnouncementText.started({ kind: "file" })).toEqual(Option.none());
  expect(dashboardAnnouncementText.over({ kind: "file" }, target, label)).toEqual(Option.none());
  expect(dashboardAnnouncementText.over(dragged, { kind: "file" }, label)).toEqual(Option.none());
});

it("accepts only drag data with a valid Widget id and a known edge", () => {
  const { decodeSource, decodeTarget } = dashboardDragData;
  const target = edgeOf("B", "center");

  expect(decodeSource(dragged)).toEqual(Option.some(dragged));
  expect(decodeSource(cataloged)).toEqual(Option.some(cataloged));
  expect(decodeTarget(target)).toEqual(Option.some(target));
  expect(decodeSource({ ...dragged, widgetId: "A" })).toEqual(Option.none());
  expect(decodeTarget({ ...target, widgetId: "B" })).toEqual(Option.none());
  expect(decodeTarget({ ...target, edge: "middle" })).toEqual(Option.none());
  expect(decodeTarget({ kind: "dashboard-edge", edge: "left" })).toEqual(Option.none());
});

const drop = (
  source: DashboardDragSource,
  target: Option.Option<DashboardDropTarget>,
  canceled = false
): Option.Option<DashboardGesture> =>
  resolveDashboardDrop({
    canceled,
    source: Option.some(source),
    target,
    makeWidgetId: () => Option.some(id("N")),
  });

it("turns a drop into one move, swap or added Widget, and an ineffective drop into nothing", () => {
  const edge = edgeOf("B", "left");
  const top: DashboardDropTarget = { kind: "dashboard-edge", edge: "top" };

  expect(dashboardCollisionPriority(3)).toBeGreaterThan(dashboardCollisionPriority(1));

  expect(
    [edgeOf("A", "left"), edge, top].map((target) =>
      dashboardTargetAcceptsSource({ source: Option.some(dragged), target })
    )
  ).toEqual([false, true, true]);

  expect(drop(dragged, Option.some(edge))).toEqual(
    Option.some({ kind: "move-widget", widgetId: id("A"), target: edge })
  );
  expect(drop(dragged, Option.some(edgeOf("B", "center")))).toEqual(
    Option.some({ kind: "swap-widgets", widgetId: id("A"), withWidgetId: id("B") })
  );
  expect(drop(cataloged, Option.some(edgeOf("B", "center")))).toEqual(
    Option.some({
      kind: "add-catalog-widget",
      entry: cataloged.entry,
      newWidgetId: id("N"),
      target: edgeOf("B", "center"),
    })
  );
  expect(drop(dragged, Option.some(edge), true)).toEqual(Option.none());
  expect(drop(dragged, Option.none())).toEqual(Option.none());
  expect(drop(dragged, Option.some(edgeOf("A", "center")))).toEqual(Option.none());
  expect(drop(dragged, Option.some(edgeOf("A", "top")))).toEqual(Option.none());
});

const budget = {
  id: id("P"),
  type: "budget-bar",
  title: "Salidas",
  categoryId: "24000000-0000-4000-8000-000000000201",
  currency: "COP",
} as const;

const budgetWidget = (): Extract<DashboardGesture, { kind: "configure-budget" }>["widget"] => {
  const edit = editOf({ op: "update-widget", widget: budget });

  if (edit.op !== "update-widget" || edit.widget.type !== "budget-bar") {
    throw new Error("Expected a Budget Widget");
  }

  return edit.widget;
};

const otherCategoryId = Category.fields.id.make("24000000-0000-4000-8000-000000000202");

const moveTo = (target: DashboardDropTarget): DashboardGesture => ({
  kind: "move-widget",
  widgetId: id("A"),
  target,
});

it.each<[string, DashboardGesture, Edit]>([
  ["the left edge", moveTo(edgeOf("B", "left")), move("A", beside("B", "row", "before"))],
  ["the right edge", moveTo(edgeOf("B", "right")), move("A", beside("B", "row", "after"))],
  ["the top edge", moveTo(edgeOf("B", "top")), move("A", beside("B", "column", "before"))],
  ["the bottom edge", moveTo(edgeOf("B", "bottom")), move("A", beside("B", "column", "after"))],
  ["the center", moveTo(edgeOf("B", "center")), move("A", beside("B", "row", "after"))],
  ["a swap", { kind: "swap-widgets", widgetId: id("A"), withWidgetId: id("B") }, swap("A", "B")],
  [
    "a catalog entry",
    {
      kind: "add-catalog-widget",
      entry: cataloged.entry,
      newWidgetId: id("N"),
      target: { kind: "dashboard-edge", edge: "bottom" },
    },
    {
      op: "add-widget",
      at: "bottom",
      widget: {
        id: id("N"),
        type: "spending-chart",
        title: "Gastos del mes",
        groupBy: "category",
        period: "last-month",
      },
    },
  ],
  [
    "a resized region",
    { kind: "resize-region", widgetIds: [id("B"), id("A"), id("C")], weight: 1.5 },
    weigh(["B", "A", "C"], 1.5),
  ],
  [
    "a configured Budget",
    {
      kind: "configure-budget",
      widget: budgetWidget(),
      target: { categoryId: otherCategoryId, currency: "USD" },
    },
    { op: "update-widget", widget: { ...budget, categoryId: otherCategoryId, currency: "USD" } },
  ],
])("compiles %s to one edit", (_case, gesture, expected) => {
  expect(compileDashboardGesture(gesture)).toEqual(Result.succeed(editOf(expected)));
});

it("creates distinct canonical version 4 UUIDs for new Widgets", () => {
  const ids = Array.from({ length: 64 }, freshWidgetId);

  expect(new Set(ids).size).toBe(64);
  expect(
    ids.filter(
      (value) =>
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
    )
  ).toEqual([]);
});
