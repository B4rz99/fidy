import { RegistryContext } from "@effect/atom-react";
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { type Cause, DateTime, Effect, Layer, Option, Predicate, Queue, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { type ReactNode, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import {
  type FidyClient,
  type WebAuthClient,
  makeFidyClient,
  makeWebAuthClient,
} from "@/transport/client";
import { CurrentBindingContext } from "@/session/current-binding";
import { rendered, signalChange } from "../../support/transitions";

export type Server = Readonly<{
  clients: Readonly<{ apiClient: FidyClient; webAuthClient: WebAuthClient }>;
  sent: ReadonlyArray<Readonly<{ path: string; body: unknown }>>;
  unanswered: () => number;
  answer: (path: string, body: unknown, status?: number) => void;
}>;

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export const makeServer = (): Server => {
  const sent: Array<Server["sent"][number]> = [];
  const replies = new Map<string, Queue.Queue<Response>>();
  let unanswered = 0;

  const repliesTo = (path: string): Queue.Queue<Response> => {
    const queue = replies.get(path) ?? Effect.runSync(Queue.unbounded<Response>());
    replies.set(path, queue);

    return queue;
  };

  const http = HttpClient.make((request) =>
    Effect.suspend(() => {
      const path = new URL(request.url).pathname;

      sent.push({
        path,
        body: Predicate.isTagged(request.body, "Uint8Array")
          ? decodeJson(new TextDecoder().decode(request.body.body))
          : undefined,
      });
      unanswered += 1;
      signalChange();

      return Queue.take(repliesTo(path)).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        Effect.ensuring(
          Effect.sync(() => {
            unanswered -= 1;
          })
        )
      );
    })
  );

  const options = {
    apiOrigin: "https://api.test.fidyapp.com",
    httpClient: Layer.succeed(HttpClient.HttpClient, http),
  };

  return {
    clients: { apiClient: makeFidyClient(options), webAuthClient: makeWebAuthClient(options) },
    sent,
    unanswered: () => unanswered,
    answer: (path, body, status = 200): void => {
      Queue.offerUnsafe(repliesTo(path), Response.json(body, { status }));
    },
  };
};

const closings: Array<() => void> = [];

export const closePages = (): void => {
  for (const close of closings.splice(0)) close();
  sessionStorage.clear();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};

export const openPage = ({
  feature,
  server,
  values,
  content,
}: Readonly<{
  feature: ReactNode;
  server: Server;
  values: ReadonlyArray<readonly [Atom.Atom<unknown>, unknown]>;
  content: string;
}>): HTMLElement => {
  const workspace = document.createElement("div");
  workspace.className = "application-workspace";
  workspace.innerHTML = content;
  const container = document.createElement("div");
  workspace.prepend(container);
  document.body.append(workspace);
  const registry = AtomRegistry.make({ initialValues: values });
  const root = createRoot(container);

  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory(),
    context: server.clients,
  });

  closings.push(() => {
    flushSync(() => root.unmount());
    registry.dispose();
    workspace.remove();
  });
  flushSync(() =>
    root.render(
      createElement(
        RegistryContext.Provider,
        { value: registry },
        createElement(
          CurrentBindingContext.Provider,
          { value: Option.some({ read: Effect.succeed("none") }) },
          createElement(RouterContextProvider, { router, children: feature })
        )
      )
    )
  );

  return workspace;
};

export const find = (selector: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(selector);

  if (found === null) throw new Error(`Missing ${selector}`);

  return found;
};

export const control = (name: string): HTMLElement => {
  const found = Array.from(document.querySelectorAll<HTMLElement>("button,a")).find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent).trim() === name
  );

  if (found === undefined) throw new Error(`Missing ${name}`);

  return found;
};

export const press = (name: string): void => {
  const pressed = control(name);
  pressed.focus();
  flushSync(() => pressed.click());
};

export const leavePage = (): void => {
  flushSync(() => window.dispatchEvent(new Event("pagehide")));
};

export const holdTime = (): void => {
  vi.useFakeTimers({
    now: DateTime.makeUnsafe("2026-06-01T12:00:00.000Z").epochMilliseconds,
    toFake: ["Date", "setTimeout", "clearTimeout"],
  });
  const schedule = globalThis.setTimeout;

  vi.spyOn(globalThis, "setTimeout").mockImplementation((...input) => {
    const timer = schedule.call(globalThis, ...input);
    signalChange();

    return timer;
  });
};

export const timerSet = (milliseconds: number): Effect.Effect<void, Cause.UnknownError> =>
  shown(() => {
    expect(vi.mocked(globalThis.setTimeout).mock.calls.map(([, delay]) => delay)).toContain(
      milliseconds
    );
  });

export const passTime = (milliseconds: number): Effect.Effect<void, Cause.UnknownError> =>
  Effect.tryPromise(() => vi.advanceTimersByTimeAsync(milliseconds)).pipe(Effect.asVoid);

export const shown = <A>(observe: () => A): Effect.Effect<A, Cause.UnknownError> =>
  rendered(observe).pipe(Effect.tap(() => passTime(0)));

export const focusReaches = (selector: string): Effect.Effect<string, Cause.UnknownError> =>
  shown(() => {
    const focused = find(selector);
    expect(document.activeElement).toBe(focused);

    return focused.textContent;
  });

type Clipboard = Readonly<{
  text: () => string;
  writes: ReadonlyArray<string>;
  replace: (text: string) => void;
  hold: () => void;
  land: (newerText: Option.Option<string>) => Effect.Effect<void, Cause.UnknownError>;
}>;

export const installClipboard = (): Clipboard => {
  const writes: Array<string> = [];
  const open = Promise.resolve(Option.none<string>());
  const held = Promise.withResolvers<Option.Option<string>>();
  let gate = open;
  let text = "";

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      readText: () => Promise.resolve(text),
      writeText: (next: string) => {
        writes.push(next);
        signalChange();

        return gate.then((newerText) => {
          text = Option.getOrElse(newerText, () => next);
        });
      },
    },
  });

  return {
    text: () => text,
    writes,
    replace: (next): void => {
      text = next;
    },
    hold: (): void => {
      gate = held.promise;
    },
    land: (newerText): Effect.Effect<void, Cause.UnknownError> => {
      gate = open;
      held.resolve(newerText);

      return passTime(0);
    },
  };
};
