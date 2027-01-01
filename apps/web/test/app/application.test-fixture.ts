import { RegistryContext } from "@effect/atom-react";
import { type AnyRouter, RouterProvider } from "@tanstack/react-router";
import { type Cause, DateTime, Effect, Layer, Option, Predicate, type Scope } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse, UrlParams } from "effect/http";
import type { AtomRegistry } from "effect/reactivity";
import { type ReactNode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { CurrentBindingContext } from "@/session/current-binding";
import type { BrowserClientOptions } from "@/transport/browser-client-layer";
import { type FidyClient, makeFidyClient } from "@/transport/client";
import { signalChange } from "../support/transitions";

const apiOrigin = "https://api.test.fidyapp.com";

export const currentTime = "2026-11-15T15:00:00.000Z";

export const now = DateTime.toEpochMillis(DateTime.makeUnsafe(currentTime));

export const uid = (index: number): string =>
  `24000000-0000-4000-8000-${String(index).padStart("000000000000".length, "0")}`;

export const profile = {
  id: uid(1),
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
  createdAt: "2026-01-01T00:00:00.000Z",
  trialPeriod: { startedAt: "2026-01-01T00:00:00.000Z", endsAt: "2026-01-08T00:00:00.000Z" },
};

export const market = { id: uid(2), label: "Mercado" };

export type SeenRequest = Readonly<{
  route: string;
  query: Readonly<Record<string, string>>;
  body: string;
}>;

export type Reply = (request: SeenRequest) => Response | Promise<Response>;

type Replies = Readonly<Record<string, Reply>>;

export const answer =
  (data: unknown): Reply =>
  () =>
    Response.json({ data, next: [] });

export const unavailable: Reply = () => new Response("unavailable", { status: 503 });

export type Backend = Readonly<{
  httpClient: Layer.Layer<HttpClient.HttpClient>;
  apiClient: FidyClient;
  requests: ReadonlyArray<SeenRequest>;
  routes: () => ReadonlyArray<string>;
  reply: (route: string, reply: Reply) => void;
}>;

const seenRequest = (request: HttpClientRequest.HttpClientRequest): SeenRequest => ({
  route: `${request.method} ${new URL(request.url).pathname}`,
  query: Object.fromEntries(new URLSearchParams(UrlParams.toString(request.urlParams))),
  body: Predicate.isTagged(request.body, "Uint8Array")
    ? new TextDecoder().decode(request.body.body)
    : "",
});

export const makeBackend = (initial: Replies): Backend => {
  const replies = new Map(Object.entries(initial));
  const requests: Array<SeenRequest> = [];

  const httpClient = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const seen = seenRequest(request);
        requests.push(seen);
        signalChange();
        const reply = replies.get(seen.route) ?? unavailable;
        const response = yield* Effect.tryPromise(() => Promise.resolve(reply(seen)));

        return HttpClientResponse.fromWeb(request, response);
      }).pipe(Effect.orDie)
    )
  );

  return {
    httpClient,
    apiClient: makeFidyClient({ apiOrigin, httpClient }),
    requests,
    routes: () => requests.map(({ route }) => route),
    reply: (route, reply): void => {
      replies.set(route, reply);
    },
  };
};

export const clientOptions = (backend: Backend): BrowserClientOptions => ({
  apiOrigin,
  httpClient: backend.httpClient,
});

type HeldReply = Readonly<{ reply: Reply; release: () => void }>;

export const holdReply = (reply: Reply): HeldReply => {
  const released = Promise.withResolvers<void>();

  return {
    reply: (request) => released.promise.then(() => reply(request)),
    release: released.resolve,
  };
};

export const freezeTime: Effect.Effect<void, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => {
    vi.useFakeTimers({
      now,
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
  }),
  () => Effect.sync(() => vi.useRealTimers())
);

class Unobserved {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const stubBrowser = (): void => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", Unobserved);
  vi.stubGlobal("IntersectionObserver", Unobserved);
  vi.stubGlobal("CSS", { supports: () => true });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.startsWith("(min-width"),
    addEventListener: (): void => undefined,
    removeEventListener: (): void => undefined,
  }));
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
};

export const work = (run: () => void | Promise<void>): Effect.Effect<void, Cause.UnknownError> =>
  Effect.tryPromise(() => Promise.resolve(act(() => Promise.resolve(run()))));

export const renderRouter = Effect.fnUntraced(function* ({
  router,
  registry,
  wrap,
}: Readonly<{
  router: AnyRouter;
  registry: AtomRegistry.AtomRegistry;
  wrap: (content: ReactNode) => ReactNode;
}>) {
  yield* Effect.acquireRelease(Effect.sync(stubBrowser), () =>
    Effect.sync(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    })
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  yield* Effect.addFinalizer(() =>
    work(() => root.unmount()).pipe(
      Effect.orDie,
      Effect.andThen(Effect.sync(() => container.remove()))
    )
  );
  yield* Effect.tryPromise(() => router.load());
  yield* work(() =>
    root.render(
      wrap(
        createElement(
          RegistryContext.Provider,
          { value: registry },
          createElement(
            CurrentBindingContext.Provider,
            { value: Option.some({ read: Effect.succeed("none") }) },
            createElement(RouterProvider, { router })
          )
        )
      )
    )
  );

  return container;
});

export const nameOf = (element: Element): string =>
  (element.getAttribute("aria-label") ?? element.textContent).replaceAll(/\s+/gu, " ").trim();

const controls = (selector: string, name: string): ReadonlyArray<HTMLElement> =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => nameOf(element) === name && element.closest("[hidden]") === null
  );

const control = (selector: string, name: string): HTMLElement => {
  const [found] = controls(selector, name);

  if (found === undefined) throw new Error(`Missing ${selector} "${name}"`);

  return found;
};

const press = (selector: string, name: string): Effect.Effect<void, Cause.UnknownError> =>
  work(() => control(selector, name).click());

export const linksIn = (container: ParentNode): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Array.from(container.querySelectorAll("a"), (link) => [
      nameOf(link),
      link.getAttribute("href") ?? "",
    ])
  );

export const field = (label: string): HTMLInputElement => {
  const found = Array.from(document.querySelectorAll("input")).find(
    (input) =>
      input.closest("[hidden]") === null &&
      (nameOf(input) === label ||
        Array.from(input.labels ?? []).some((element) => nameOf(element) === label))
  );

  if (found === undefined) throw new Error(`Missing field "${label}"`);

  return found;
};

const type = (label: string, text: string): Effect.Effect<void, Cause.UnknownError> =>
  work(() => {
    const input = field(label);
    Reflect.set(HTMLInputElement.prototype, "value", text, input);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const expectText = (container: Element, texts: ReadonlyArray<string>): void => {
  for (const text of texts) expect(container.textContent).toContain(text);
};

export const page = { control, controls, expectText, press, type };
