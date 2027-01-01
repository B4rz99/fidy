import { RouterContextProvider, createRootRoute, createRouter } from "@tanstack/react-router";
import { DateTime, Effect, Option, Schema } from "effect";
import { act, createElement } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type DashboardEditor, DashboardViewComponent } from "@/features/dashboard/view";
import { DashboardEdit, IanaTimeZone, WidgetId } from "@/transport/client";

type View = Parameters<typeof DashboardViewComponent>[0]["view"];

const timeZone = IanaTimeZone.make("America/Bogota");

const view: View = {
  title: "Mi tablero",
  context: {
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone,
    calculatedAt: DateTime.makeUnsafe("2026-11-08T12:00:00Z"),
  },
  layout: {
    kind: "leaf",
    widget: {
      widget: {
        id: WidgetId.make("24000000-0000-4000-8000-000000000301"),
        type: "spending-chart",
        title: "Gastos por categoría",
        groupBy: "category",
        period: "this-month",
      },
      result: {
        appliedPeriod: {
          requested: "this-month",
          from: DateTime.makeUnsafe("2026-11-01T05:00:00Z"),
          toExclusive: DateTime.makeUnsafe("2026-12-01T05:00:00Z"),
          timeZone,
        },
        buckets: [],
      },
    },
  },
};

const addition = Schema.decodeSync(DashboardEdit)({
  op: "add-widget",
  at: "bottom",
  widget: {
    id: "24000000-0000-4000-8000-000000000302",
    type: "transaction-list",
    title: "Compras recientes",
    limit: 5,
  },
});

const router = createRouter({ routeTree: createRootRoute() });

let container: HTMLElement;

let root: Root;

const reactWork = (work: () => void): Promise<void> =>
  Promise.resolve(act(() => Promise.resolve(work())));

const page = (editor: Partial<DashboardEditor> = {}): ReturnType<typeof createElement> =>
  createElement(RouterContextProvider, {
    router,
    children: createElement(DashboardViewComponent, {
      view,
      initialEditing: false,
      editor: Option.some({
        catalog: [],
        error: Option.none(),
        onGesture: () => undefined,
        save: () => Promise.resolve(true),
        discard: () => undefined,
        saving: false,
        dirty: false,
        disabled: false,
        draftEdits: [],
        ...editor,
      }),
    }),
  });

const show = (editor: Partial<DashboardEditor> = {}): Promise<void> =>
  reactWork(() => root.render(page(editor)));

const buttons = (): ReadonlyArray<string> =>
  Array.from(
    container.querySelectorAll("button"),
    (button) => button.getAttribute("aria-label") ?? button.textContent
  );

const button = (name: string): HTMLButtonElement => {
  const found = Array.from(container.querySelectorAll("button")).find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name
  );

  if (found === undefined) throw new Error(`Missing ${name}`);

  return found;
};

const press = (name: string): Promise<void> => reactWork(() => button(name).click());

beforeAll(() => DashboardViewComponent.preloadInteractions());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() =>
  reactWork(() => root.unmount()).then(() => {
    container.remove();
    vi.unstubAllGlobals();
  })
);

it("explains a spending Widget without spending before any chart code arrives", () => {
  act(() => root.render(page()));

  expect(container.querySelector("h2")?.textContent).toBe("Gastos por categoría");
  expect(container.textContent).toContain("No hay transacciones en este periodo");
});

it("offers saving only while editing a changed draft, and leaves editing only when it applies", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const [rejected, accepted] = [
        Promise.withResolvers<boolean>(),
        Promise.withResolvers<boolean>(),
      ];

      const save = vi
        .fn<DashboardEditor["save"]>()
        .mockReturnValueOnce(rejected.promise)
        .mockReturnValueOnce(accepted.promise);

      yield* Effect.tryPromise(() => show({ save }));
      expect(buttons()).toEqual(["Personalizar"]);
      yield* Effect.tryPromise(() => press("Personalizar"));
      expect(buttons()).not.toContain("Personalizar");
      expect(button("Cancelar").disabled).toBe(false);
      expect(button("Guardar").disabled).toBe(true);

      yield* Effect.tryPromise(() => show({ save, dirty: true, draftEdits: [addition] }));
      expect(container.textContent).toContain("Compras recientes");
      expect(container.textContent).toContain("Los datos se calculan al guardar.");
      yield* Effect.tryPromise(() => press("Guardar"));
      expect(save).toHaveBeenCalledOnce();
      expect(buttons()).toContain("Guardar");
      yield* Effect.tryPromise(() => reactWork(() => rejected.resolve(false)));
      expect(buttons()).toContain("Guardar");
      yield* Effect.tryPromise(() => press("Guardar"));
      yield* Effect.tryPromise(() => reactWork(() => accepted.resolve(true)));
      expect(buttons()).toEqual(["Personalizar"]);
      expect(save).toHaveBeenCalledTimes(2);
    })
  ));

it("discards the draft once and leaves editing on cancel", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const discard = vi.fn();
      yield* Effect.tryPromise(() => show({ discard, dirty: true, draftEdits: [addition] }));
      yield* Effect.tryPromise(() => press("Personalizar"));
      expect(discard).not.toHaveBeenCalled();
      yield* Effect.tryPromise(() => press("Cancelar"));
      expect(discard).toHaveBeenCalledOnce();
      expect(buttons()).toEqual(["Personalizar"]);
    })
  ));

it("returns focus to the rename control only after its rename is cancelled", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.tryPromise(() => show());
      yield* Effect.tryPromise(() => press("Personalizar"));
      expect(document.activeElement).toBe(document.body);
      yield* Effect.tryPromise(() => press("Renombrar tablero"));
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Nuevo nombre del tablero");
      yield* Effect.tryPromise(() => press("Cancelar cambio de nombre del tablero"));
      expect(document.activeElement).toBe(button("Renombrar tablero"));
    })
  ));
