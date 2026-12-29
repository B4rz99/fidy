import { RegistryContext } from "@effect/atom-react";
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { act, createElement, useContext } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { SessionRegistryProvider } from "@/session/session";
import { type SessionContextValue, useSession } from "@/session/session-context";
import { freshQuery, readFreshQuery } from "@/transport/fresh-query";
import { makeTally } from "../support/transitions";

type Mounted = Readonly<{ session: SessionContextValue; registry: AtomRegistry.AtomRegistry }>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.effect(
  "ends strict fresh reads of the replaced authentication lifetime and reads in the new one",
  () =>
    Effect.gen(function* () {
      const mounted: Array<Mounted> = [];

      const Probe = (): ReturnType<typeof createElement> => {
        mounted.push({ session: useSession(), registry: useContext(RegistryContext) });

        return createElement("span");
      };

      const current = (): Mounted => {
        const latest = mounted.at(-1);

        if (latest === undefined) throw new Error("The provider did not render its children");

        return latest;
      };

      const loads = yield* makeTally;
      const reply = Deferred.makeUnsafe<string>();

      const query = freshQuery({
        runtime: Atom.runtime(Layer.empty),
        load: Effect.andThen(loads.add, Deferred.await(reply)),
      });

      const root = createRoot(document.createElement("div"));
      act(() => root.render(createElement(SessionRegistryProvider, null, createElement(Probe))));
      const { registry: replaced, session } = current();
      const pending = yield* Effect.forkChild(readFreshQuery({ registry: replaced, query }));
      yield* loads.reaches(1);

      act(() => session.replaceAuthenticationLifetime());
      const { registry } = current();
      expect(registry).not.toBe(replaced);
      expect(yield* Fiber.join(pending)).toBe(false);
      expect(yield* readFreshQuery({ registry: replaced, query })).toBe(false);
      expect(loads.current()).toBe(1);

      const renewed = yield* Effect.forkChild(readFreshQuery({ registry, query }));
      yield* loads.reaches(2);
      yield* reply.pipe(Deferred.succeed("facts"));
      expect(yield* Fiber.join(renewed)).toBe(true);
      act(() => root.unmount());
    })
);
