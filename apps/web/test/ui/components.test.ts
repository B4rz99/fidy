import { type Cause, Effect, Option } from "effect";
import { it } from "@effect/vitest";
import { type ReactNode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { ChatWindow } from "@/ui/components/chat";
import { ChoiceDropdown, InlineChoiceDropdown } from "@/ui/components/choice-dropdown";
import { TransactionCandidate } from "@/ui/components/transaction-candidate";
import { currencyChoices } from "@/ui/currency-choices";
import { rendered } from "../support/transitions";

type Choice = Readonly<{ value: string; label: string }>;

const viewport = Object.assign(new EventTarget(), { narrow: false });

const work = (change: () => void): Effect.Effect<void, Cause.UnknownError> =>
  Effect.tryPromise(() =>
    Promise.resolve(
      act(() => {
        change();

        return Promise.resolve();
      })
    )
  );

const chatWindow = {
  open: true,
  onOpenChange: (): void => undefined,
  prepare: (): void => undefined,
  children: null,
};

const mounted = Effect.acquireRelease(
  Effect.sync(() => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    return {
      container,
      render: (node: ReactNode): Effect.Effect<void, Cause.UnknownError> =>
        work(() => root.render(node)),
      close: work(() => root.unmount()).pipe(
        Effect.ensuring(Effect.sync(() => container.remove()))
      ),
    };
  }),
  ({ close }) => Effect.orDie(close)
);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches(): boolean {
      return viewport.narrow && query.includes("max-width");
    },
    addEventListener: viewport.addEventListener.bind(viewport),
    removeEventListener: viewport.removeEventListener.bind(viewport),
  }));
});

afterEach(() => {
  viewport.narrow = false;
  vi.unstubAllGlobals();
});

it.live("fixes an open chat window to the viewport only while the window is narrow", () =>
  Effect.gen(function* () {
    const { render } = yield* mounted;
    yield* render(
      createElement(ChatWindow, chatWindow, createElement("input", { "aria-label": "Borrador" }))
    );
    const draft = document.querySelector('[aria-label="Borrador"]');
    expect(draft).not.toBeNull();

    const placed = (position: string): Effect.Effect<void> =>
      rendered(() => {
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog?.parentElement?.style.position).toBe(position);
      });

    const resize = (narrow: boolean): Effect.Effect<void, Cause.UnknownError> =>
      work(() => {
        viewport.narrow = narrow;
        viewport.dispatchEvent(new Event("change"));
      });

    yield* placed("absolute");
    yield* resize(true);
    yield* placed("fixed");
    yield* resize(false);
    yield* placed("absolute");
    expect(document.querySelector('[aria-label="Borrador"]')).toBe(draft);
  })
);

it.live.each(["field", "inline"])(
  "reads the options of a %s choice menu only when it opens and reports a choice once",
  (kind) =>
    Effect.gen(function* () {
      const { container, render } = yield* mounted;
      const chosen: Array<string> = [];
      let reads = 0;
      let labels = ["Comida"];

      const option = (value: string): Choice => ({
        value,
        get label(): string {
          reads += 1;

          return value;
        },
      });

      const shared = {
        label: "Categoría",
        value: "Comida",
        disabled: false,
        leading: null,
        children: null,
        onChange: (value: string): void => {
          chosen.push(value);
        },
      };

      const menu = (): ReactNode =>
        kind === "field"
          ? createElement(ChoiceDropdown, {
              ...shared,
              id: "category",
              width: "full",
              triggerLabel: Option.some("Elegir"),
              options: labels.map(option),
            })
          : createElement(
              InlineChoiceDropdown,
              { ...shared, getOptions: () => labels.map(option) },
              "Elegir"
            );

      yield* render(menu());
      const trigger = container.querySelector("button");
      expect(trigger?.textContent).toBe("Elegir");
      expect(reads).toBe(0);
      labels = ["Comida", "Mercado"];

      if (kind === "field") yield* render(menu());
      yield* work(() => trigger?.click());
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
      expect(items.map((item) => item.textContent)).toStrictEqual(["Comida", "Mercado"]);
      yield* work(() => items[1]?.click());
      expect(chosen).toStrictEqual(["Mercado"]);
    })
);

it.live("names the distinguishing context of a Transaction candidate only when it has one", () =>
  Effect.gen(function* () {
    const { container, render } = yield* mounted;

    const text = (context: Option.Option<string>): Effect.Effect<string, Cause.UnknownError> =>
      render(
        createElement(TransactionCandidate, {
          name: "Café",
          date: "15 oct",
          amount: "$ 20.000",
          notes: "",
          inflow: false,
          selected: false,
          disabled: false,
          onSelect: () => undefined,
          context,
        })
      ).pipe(Effect.map(() => container.querySelector("button")?.textContent ?? ""));

    expect(yield* text(Option.some("Cuenta terminada en 12"))).toContain("Cuenta terminada en 12");
    yield* text(Option.none());
    expect(container.querySelector('[data-transaction-candidate="context"]')).toBeNull();
  })
);

it("reads a Currency choice as its code and its capitalized Spanish name", () => {
  expect(currencyChoices(["USD", "COP"])).toStrictEqual([
    { value: "USD", label: "USD · Dólar estadounidense" },
    { value: "COP", label: "COP · Peso colombiano" },
  ]);
});
