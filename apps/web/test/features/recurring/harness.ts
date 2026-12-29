import { RegistryContext } from "@effect/atom-react";
import { type Cause, Effect, Layer, Option, Predicate, Schema } from "effect";
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { type ReactNode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import { type FidyClient, makeFidyClient } from "@/transport/client";
import { categoryId } from "./fixtures";

export type Seen = Readonly<{
  method: string;
  path: string;
  query: Readonly<Record<string, string>>;
  body: Schema.Json;
}>;

type Reply = Response | Promise<Response>;

type Handler = (seen: Seen) => Reply;

export type Server = Readonly<{
  client: FidyClient;
  answer: (route: string, handler: Handler) => void;
  requests: (route: string) => ReadonlyArray<Seen>;
}>;

const refusedStatus = 400;

const unavailableStatus = 503;

export const answer = (data: Schema.Json): Response => Response.json({ data, next: [] });

export const unavailable = (): Response => new Response(null, { status: unavailableStatus });

export const unreadable = (): Response => Response.json({});

export const refused = (): Response =>
  new Response(
    '{"_tag":"ValidationFailed","error":{"code":"validation_failed","message":"Rejected","fields":[]},"next":[]}',
    { status: refusedStatus, headers: { "content-type": "application/json" } }
  );

const profile = {
  id: "10000000-0000-4000-8000-000000000001",
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
  createdAt: "2026-01-01T00:00:00.000Z",
  trialPeriod: { startedAt: "2026-01-01T00:00:00.000Z", endsAt: "2026-01-08T00:00:00.000Z" },
};

const profileReads = {
  "GET /user": (): Response => answer(profile),
  "GET /categories": (): Response => answer([{ id: categoryId, label: "Hogar" }]),
};

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export const makeServer = (handlers: Readonly<Record<string, Handler>>): Server => {
  const seen: Array<Seen> = [];

  const active = new Map<string, Handler>([
    ...Object.entries(profileReads),
    ...Object.entries(handlers),
  ]);

  const http = HttpClient.make((request) => {
    const entry: Seen = {
      method: request.method,
      path: new URL(request.url).pathname,
      query: Object.fromEntries(new URLSearchParams(UrlParams.toString(request.urlParams))),
      body: Predicate.isTagged(request.body, "Uint8Array")
        ? decodeBody(new TextDecoder().decode(request.body.body))
        : null,
    };

    seen.push(entry);
    const handler = active.get(`${entry.method} ${entry.path}`) ?? unavailable;

    return Effect.tryPromise(() => Promise.resolve(handler(entry))).pipe(
      Effect.orDie,
      Effect.map((response) => HttpClientResponse.fromWeb(request, response))
    );
  });

  return {
    client: makeFidyClient({
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    }),
    answer: (route, handler) => active.set(route, handler),
    requests: (route) => seen.filter(({ method, path }) => `${method} ${path}` === route),
  };
};

const cleanups: Array<() => void> = [];

export const onCleanup = (cleanup: () => void): void => {
  cleanups.push(cleanup);
};

export const startBrowser = (now: string): void => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: (): void => undefined,
    removeEventListener: (): void => undefined,
  }));
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
};

export const stopBrowser = (): void => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

export type Work<A = void> = Effect.Effect<A, Cause.UnknownError>;

export const settle = (work: () => void = () => undefined): Work =>
  Effect.tryPromise(() =>
    Promise.resolve(
      act(() => {
        work();

        return vi.advanceTimersByTimeAsync(1).then(() => undefined);
      })
    )
  );

export type Mounted = Readonly<{
  container: HTMLElement;
  registry: AtomRegistry.AtomRegistry;
  render: (node: ReactNode) => Work;
  unmount: () => void;
}>;

export const mount = (): Mounted => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const registry = AtomRegistry.make();
  let mounted = true;

  const unmount = (): void => {
    if (!mounted) return;
    mounted = false;
    act(() => root.unmount());
    container.remove();
  };

  onCleanup(() => {
    unmount();
    registry.dispose();
  });

  return {
    container,
    registry,
    render: (node) =>
      settle(() => {
        root.render(createElement(RegistryContext.Provider, { value: registry }, node));
      }),
    unmount,
  };
};

const accessibleName = (element: Element): string =>
  (element.getAttribute("aria-label") ?? element.textContent).replaceAll(/\s+/gu, " ").trim();

export type Page = Readonly<{
  buttons: (name: RegExp) => ReadonlyArray<HTMLElement>;
  buttonNames: () => ReadonlyArray<string>;
  button: (name: string) => HTMLElement;
  isPressed: (name: string) => boolean;
  field: (label: string) => HTMLElement;
  input: (label: string) => HTMLInputElement;
  type: (label: string, value: string) => void;
}>;

const asInput = Schema.decodeUnknownSync(Schema.instanceOf(HTMLInputElement));

const found = <A>(element: Option.Option<A>, name: string): A =>
  Option.getOrThrowWith(element, () => new Error(`Missing ${name}`));

export const within = (scope: ParentNode): Page => {
  const all = (): ReadonlyArray<HTMLElement> => Array.from(scope.querySelectorAll("button"));

  const field = (label: string): HTMLElement =>
    found(
      Option.fromUndefinedOr(
        Array.from(scope.querySelectorAll("label")).find(({ textContent }) => textContent === label)
      ).pipe(
        Option.flatMap(({ htmlFor }) => Option.fromNullOr(document.getElementById(htmlFor))),
        Option.orElse(() =>
          Option.fromNullOr(scope.querySelector<HTMLElement>(`input[aria-label="${label}"]`))
        )
      ),
      label
    );

  const button = (name: string): HTMLElement =>
    found(Option.fromUndefinedOr(all().find((element) => accessibleName(element) === name)), name);

  return {
    buttons: (name) => all().filter((element) => name.test(accessibleName(element))),
    buttonNames: () => all().map(accessibleName),
    button,
    isPressed: (name) => button(name).getAttribute("aria-pressed") === "true",
    field,
    input: (label) => asInput(field(label)),
    type: (label, value): void => {
      const input = asInput(field(label));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
  };
};
