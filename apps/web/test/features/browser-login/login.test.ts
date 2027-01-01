import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { Effect, Option, type Scope } from "effect";
import { type ComponentProps, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it } from "@effect/vitest";
import { afterEach, expect, vi } from "vitest";
import { LoginPage } from "@/app/login-page";
import { BrowserSessionBoundary } from "@/session/browser-session-boundary";
import { SessionRegistryProvider } from "@/session/session";
import { useSession } from "@/session/session-context";
import { makeWebAuthClient } from "@/transport/client";
import { beginInitialBrowserRequest } from "@/transport/initial-request";
import { beginInitialBrowserSession } from "@/transport/initial-session";
import {
  type Answer,
  type Answers,
  type LoginServer,
  acknowledge,
  apiOrigin,
  authenticated,
  cutOff,
  elapsedSeconds,
  installLoginServer,
  limited,
  pass as passTime,
  pending,
  pollPath,
  refused,
  reply,
  silent,
  startedPairing,
  unavailable,
  unreachable,
  unreadable,
} from "./login-server.test-fixture";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const reactWork = (work: () => void | Promise<void>): Effect.Effect<void> =>
  Effect.tryPromise(() => Promise.resolve(act(() => Promise.resolve(work())))).pipe(Effect.orDie);

const pass = (seconds: number): Effect.Effect<void> =>
  reactWork(() => Effect.runPromise(passTime(seconds)));

const heldSession = "20000000-0000-4000-8000-000000000001";

const newSession = "20000000-0000-4000-8000-000000000002";

const live = (binding: Option.Option<string>): Answer =>
  reply({ binding: Option.getOrNull(binding) });

const signedOut = live(Option.none());

const Authentication = (): ReturnType<typeof createElement> =>
  createElement("output", { id: "authentication" }, useSession().authentication);

type LoginView = LoginServer &
  Readonly<{
    page: HTMLElement;
    logins: ReadonlyArray<Readonly<{ destination: string; at: number }>>;
    click: (name: string) => Effect.Effect<void>;
  }>;

const renderLogin = (page: HTMLElement): Effect.Effect<void, never, Scope.Scope> => {
  const request = beginInitialBrowserRequest({ apiOrigin, context: false, transactions: false });

  const boundary: ComponentProps<typeof BrowserSessionBoundary> = {
    apiOrigin,
    initial: beginInitialBrowserSession({ apiOrigin, context: false, request }),
    pending: null,
    children: (session) =>
      createElement(RouterProvider, {
        router: createRouter({
          routeTree: createRootRoute({ component: LoginPage }),
          context: {
            sessionBinding: session.binding,
            webAuthClient: makeWebAuthClient({ apiOrigin, session }),
          },
          history: createMemoryHistory({ initialEntries: ["/login"] }),
        }),
      }),
  };

  return Effect.acquireRelease(
    Effect.sync(() => createRoot(page)),
    (root) => reactWork(() => root.unmount()).pipe(Effect.andThen(pass(1)))
  ).pipe(
    Effect.flatMap((root) =>
      reactWork(() =>
        root.render(
          createElement(
            SessionRegistryProvider,
            null,
            createElement(Authentication),
            createElement(BrowserSessionBoundary, boundary)
          )
        )
      )
    ),
    Effect.andThen(pass(0))
  );
};

const attached = <Tag extends "div" | "iframe">(
  tag: Tag
): Effect.Effect<HTMLElementTagNameMap[Tag], never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const element = document.createElement(tag);
      document.body.append(element);

      return element;
    }),
    (element) => Effect.sync(() => element.remove())
  );

const openLogin = Effect.fnUntraced(function* (
  answers: Answers
): Effect.fn.Return<LoginView, never, Scope.Scope> {
  const server = installLoginServer({
    "/web/session/binding": [signedOut],
    "/web/pairings": [reply(startedPairing())],
    ...answers,
  });

  const logins: Array<Readonly<{ destination: string; at: number }>> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("location", {
    pathname: "/login",
    assign: (destination: string) => logins.push({ destination, at: elapsedSeconds() }),
  });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);

  const page = yield* attached("div");
  yield* renderLogin(page);

  const click = (name: string): Effect.Effect<void> =>
    reactWork(() => {
      const target = [...page.querySelectorAll("button")].find(
        (button) => (button.getAttribute("aria-label") ?? button.textContent) === name
      );

      if (target === undefined) throw new Error(`Missing ${name} in: ${page.textContent}`);
      target.click();
    });

  return { ...server, page, logins, click };
});

const heading = ({ page }: LoginView): string => page.querySelector("h1")?.textContent ?? "";

const authentication = ({ page }: LoginView): string =>
  page.querySelector("#authentication")?.textContent ?? "";

const loggedInAt = (at: number): LoginView["logins"] => [{ destination: "/app/dashboard", at }];

it.live("announces the WhatsApp number and waits through lost responses to log in once", () =>
  Effect.gen(function* () {
    const view = yield* openLogin({
      "/web/pairings": [Effect.delay(reply(startedPairing(631)), "1 second")],
      [pollPath]: [pending, silent, unavailable, pending, authenticated],
    });

    yield* view.click("WhatsApp");
    const announcement = view.page.querySelector('[aria-live="polite"]');
    expect(announcement?.textContent).toContain("Iniciando vinculación segura…");
    yield* pass(1);
    expect(announcement?.isConnected).toBe(true);
    expect(announcement?.textContent).toBe("Toca este número en WhatsApp 47");
    expect(view.page.textContent).toContain("Válido durante 10:00");

    yield* pass(30);
    expect(view.page.textContent).toContain("Válido durante 10:00");
    yield* pass(1);
    expect(view.page.textContent).toContain("Válido durante 09:59");
    expect(view.page.textContent).toContain("Código BCDF-GHJK");
    expect(view.page.textContent).toContain("Esperando tu confirmación");
    expect(view.logins).toEqual([]);
    expect(authentication(view)).toBe("signed-out");

    yield* pass(60);
    expect(view.requestedAt(pollPath)).toEqual([6, 11, 26, 31, 36]);
    expect(view.logins).toEqual(loggedInAt(36));
    expect(authentication(view)).toBe("signed-in");
  })
);

it.live("completes login only for a WebSession other than the one held before it", () =>
  Effect.gen(function* () {
    const view = yield* openLogin({
      "/web/session/binding": [
        live(Option.some(heldSession)),
        live(Option.some(heldSession)),
        signedOut,
        unreachable,
        unreachable,
        live(Option.some(newSession)),
      ],
      [pollPath]: [unreachable],
    });

    yield* view.click("WhatsApp");
    yield* pass(60);
    expect(view.requestedAt(pollPath)).toEqual([5, 10, 15, 20]);
    expect(view.logins).toEqual(loggedInAt(20));
  })
);

it.live("says how each unsuccessful pairing ended and polls it no more", () =>
  Effect.gen(function* () {
    const view = yield* openLogin({
      "/web/pairings": [
        reply(startedPairing()),
        reply(startedPairing()),
        reply(startedPairing(112)),
      ],
      [pollPath]: [refused, unreadable, unreachable, silent],
    });

    yield* view.click("WhatsApp");
    yield* pass(50);
    expect(heading(view)).toBe("Acceso no autorizado");

    yield* view.click("Iniciar otra solicitud");
    yield* pass(50);
    expect(heading(view)).toBe("No pudimos confirmar el acceso");

    yield* view.click("Iniciar otra solicitud");
    yield* pass(11);
    expect(view.page.textContent).toContain("Esperando tu confirmación");
    yield* pass(1);
    expect(heading(view)).toBe("El código venció");
    yield* pass(60);
    expect(view.requestedAt(pollPath)).toEqual([5, 55, 105, 110]);
    expect(view.logins).toEqual([]);
  })
);

const fill = (view: LoginView, name: string, value: string): void => {
  const field = view.page.querySelector<HTMLInputElement>(`input[name="${name}"]`);

  if (field === null) throw new Error(`Missing ${name} in: ${view.page.textContent}`);
  field.value = value;
};

const approved = reply({ status: "pairing_approved" });

it.live.each([
  { when: "before the first poll", at: 2, polls: [authenticated], polled: [2] },
  { when: "between two polls", at: 7, polls: [pending, authenticated], polled: [5, 7] },
  {
    when: "during an unanswered poll",
    at: 6,
    polls: [Effect.delay(pending, "3 seconds"), authenticated],
    polled: [5, 8],
  },
  {
    when: "in an answer that is lost",
    at: 7,
    acceptance: cutOff,
    polls: [pending, authenticated],
    polled: [5, 10],
  },
])("redeems an emailed code accepted $when at $polled s", (accepted) =>
  Effect.gen(function* () {
    const view = yield* openLogin({
      "/web/email/authentication/start": [
        acknowledge({ status: "pending", retryAfterSeconds: 60 }),
      ],
      "/web/email/authentication/complete": [accepted.acceptance ?? approved],
      [pollPath]: accepted.polls,
    });

    yield* view.click("Correo verificado");
    fill(view, "email", "persona@example.com");
    yield* view.click("Enviar código");
    yield* pass(accepted.at);
    fill(view, "combinedCode", "abcdefghjklmnpqrstuvwx29");
    yield* view.click("Confirmar y entrar");
    yield* pass(60);
    expect(view.requestedAt("/web/email/authentication/complete")).toEqual([accepted.at]);
    expect(view.requestedAt(pollPath)).toEqual(accepted.polled);
    expect(view.logins).toEqual(loggedInAt(accepted.polled.at(-1) ?? 0));
  })
);

type Provider = "google" | "microsoft" | "apple";

const labels = { google: "Google", microsoft: "Microsoft", apple: "Apple" };

const completionPath = (provider: Provider): string => `/web/providers/${provider}/complete`;

const providerApproved = reply({ status: "approved" });

const continueWith = Effect.fnUntraced(function* (
  provider: Provider,
  completions: ReadonlyArray<Answer>,
  answers: Answers
): Effect.fn.Return<LoginView, never, Scope.Scope> {
  const view = yield* openLogin({
    [`/web/providers/${provider}/start`]: [reply({ authorizationUrl: "about:blank#provider" })],
    [`/web/providers/${provider}/status`]: [reply({ status: "verified" })],
    [completionPath(provider)]: completions,
    ...answers,
  });

  const frame = yield* attached("iframe");
  vi.spyOn(window, "open").mockReturnValue(frame.contentWindow);
  yield* view.click(`Continuar con ${labels[provider]}`);
  yield* pass(0);

  return view;
});

it.live("repeats a limited provider completion and redemption when their limits pass", () =>
  Effect.gen(function* () {
    const view = yield* continueWith("google", [limited(7), providerApproved], {
      [pollPath]: [limited(7), authenticated],
    });

    yield* pass(6);
    expect(view.page.textContent).toContain("Esperando confirmación");
    yield* pass(7);
    expect(view.page.textContent).toContain("Esperando confirmación");
    expect(view.logins).toEqual([]);
    yield* pass(60);
    expect(view.requestedAt(completionPath("google"))).toEqual([0, 7]);
    expect(view.requestedAt(pollPath)).toEqual([7, 14]);
    expect(view.logins).toEqual(loggedInAt(14));
  })
);

it.live("redeems a new User's login only once the BackupRecoveryCode is saved", () =>
  Effect.gen(function* () {
    const code = "BCDFG-HJKMN-PQRST-VWXYZ-23456";

    const view = yield* continueWith(
      "microsoft",
      [limited(7), reply({ status: "created", backupRecoveryCode: code })],
      { [pollPath]: [authenticated] }
    );

    yield* pass(20);
    expect(view.page.querySelector('[aria-label="Código de recuperación"]')?.textContent).toBe(
      code
    );
    expect(view.requestedAt(pollPath)).toEqual([]);
    yield* view.click("Ya lo guardé");
    yield* pass(60);
    expect(view.requestedAt(completionPath("microsoft"))).toEqual([0, 7]);
    expect(view.requestedAt(pollPath)).toEqual([20]);
    expect(view.logins).toEqual(loggedInAt(20));
  })
);

it.live(
  "completes a provider login whose redemption response was lost once its WebSession arrived",
  () =>
    Effect.gen(function* () {
      const view = yield* continueWith("apple", [providerApproved], {
        "/web/session/binding": [signedOut, live(Option.some(newSession))],
        [pollPath]: [cutOff],
      });

      yield* pass(60);
      expect(view.requestedAt(pollPath)).toEqual([0]);
      expect(view.logins).toEqual(loggedInAt(0));
    })
);

it.live("never repeats a provider completion whose response was lost", () =>
  Effect.gen(function* () {
    const view = yield* continueWith("google", [cutOff], { [pollPath]: [authenticated] });

    yield* pass(60);
    expect(view.page.querySelector("[data-provider-feedback]")?.textContent).toContain(
      "No pudimos confirmar el acceso"
    );
    expect(view.requestedAt(completionPath("google"))).toEqual([0]);
    expect(view.requestedAt(pollPath)).toEqual([]);
    expect(view.logins).toEqual([]);
  })
);
