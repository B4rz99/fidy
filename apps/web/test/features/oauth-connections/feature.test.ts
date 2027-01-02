import { RegistryContext } from "@effect/atom-react";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { Effect, Option } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { it } from "@effect/vitest";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { OAuthReviewFeature } from "@/features/oauth-connections/feature";
import { CurrentBindingContext } from "@/session/current-binding";
import {
  type Server,
  closePages,
  control,
  find,
  holdTime,
  makeServer,
  press,
  shown,
} from "../provider-link/mounted-feature.fixture";

const requestId = "f1d1a000-0000-4000-8000-000000000001";

const reviewPath = "/web/oauth/review";

const startPath = "/web/providers/google/start";

const firstPolicy = {
  consentRevision: "web-provider-2026-05-01",
  consentText: "Autorizo el tratamiento de mis datos para usar Fidy.",
  consentPolicyUrl: "https://fidyapp.com/privacidad/2026-05",
};

const changedPolicy = {
  consentRevision: "web-provider-2026-06-01",
  consentText: "Autorizo el tratamiento de mis datos, también los de mi correo.",
  consentPolicyUrl: "https://fidyapp.com/privacidad/2026-06",
};

const review = {
  requestId,
  claimedClientName: "Asistente",
  scopes: ["read", "write"],
  permissions: [
    { scope: "read", label: "Consultar", description: "Lee tus datos" },
    { scope: "write", label: "Crear y modificar", description: "Registra tus gastos" },
  ],
  requestExpiresAt: "2026-06-01T12:10:00.000Z",
  reviewedAt: "2026-06-01T12:00:00.000Z",
  connectAvailable: true,
  visitor: "unknown",
  defaultLifetimeDays: 365,
  ...firstPolicy,
};

const pairing = {
  pairingId: "30000000-0000-4000-8000-000000000001",
  privateVerifier: "v".repeat(43),
  publicCode: "BCDF-GHJK",
  confirmationNumber: 47,
  expiresAt: "2026-06-01T12:10:00.000Z",
  pollingIntervalSeconds: 5,
};

const closings: Array<() => void> = [];

const openReview = Effect.fn(function* (visitor: "unknown" | "signed-in-user" = "unknown") {
  const server = makeServer();
  server.answer(reviewPath, { ...review, visitor });
  const root = createRootRoute();

  const route = createRoute({
    getParentRoute: () => root,
    path: "/oauth/review/$requestId",
    component: OAuthReviewFeature,
  });

  const router = createRouter({
    routeTree: root.addChildren([route]),
    context: server.clients,
    history: createMemoryHistory({ initialEntries: [`/oauth/review/${requestId}`] }),
  });

  yield* Effect.tryPromise(() => router.load());
  const container = document.createElement("div");
  document.body.append(container);
  const registry = AtomRegistry.make();
  const mounted = createRoot(container);

  closings.push(() => {
    flushSync(() => mounted.unmount());
    registry.dispose();
    container.remove();
  });
  flushSync(() =>
    mounted.render(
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
  );
  yield* shown(() => control("Cancelar"));

  return { server, page: container };
});

const consent = (): HTMLElement => find('[data-provider-consent-check] [role="checkbox"]');

const accept = (): void => {
  flushSync(() => consent().click());
  expect(consent().getAttribute("aria-checked")).toBe("true");
};

const startWithGoogle = (server: Server): void => {
  server.answer("/web/pairings", pairing);
  press("Continuar con Google");
};

const verifyWithGoogle = (server: Server): void => {
  server.answer(startPath, { authorizationUrl: "about:blank#provider" });
  server.answer("/web/providers/google/status", { status: "verified" });
  startWithGoogle(server);
};

const sentTo = (server: Server, path: string): ReadonlyArray<unknown> =>
  server.sent.flatMap((request) => (request.path === path ? [request.body] : []));

beforeEach(() => {
  holdTime();
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.spyOn(window, "open").mockImplementation(() => {
    const frame = document.createElement("iframe");
    document.body.append(frame);

    return frame.contentWindow;
  });
});

afterEach(() => {
  for (const close of closings.splice(0)) close();
  closePages();
  document.body.replaceChildren();
});

it.live.each([
  {
    when: "the sign-in starts",
    lapse: (server: Server): void => {
      server.answer(startPath, { status: "invalid" }, 400);
      server.answer(reviewPath, { error: "invalid_request" }, 400);
      startWithGoogle(server);
    },
  },
  {
    when: "the sign-in is approved",
    lapse: (server: Server): void => {
      server.answer("/web/oauth/connect", { error: "invalid_request" }, 400);
      verifyWithGoogle(server);
    },
  },
])("says the request is no longer available when it lapsed before $when", ({ lapse }) =>
  Effect.gen(function* () {
    const { server, page } = yield* openReview();
    accept();
    lapse(server);

    yield* shown(() => expect(page.textContent).toContain("Solicitud no disponible"));
    expect(page.textContent).toContain("Puede haber vencido o haberse utilizado.");
    expect(page.textContent).not.toContain("cancelación");
  })
);

it.live("says a cancellation is unconfirmed only after the User tried to cancel", () =>
  Effect.gen(function* () {
    const { server, page } = yield* openReview("signed-in-user");
    server.answer("/web/oauth/cancel", { error: "temporarily_unavailable" }, 503);
    press("Cancelar");

    yield* shown(() => expect(page.textContent).toContain("Cancelación sin confirmar"));
  })
);

it.live("shows a changed policy and asks for Consent again without losing the selection", () =>
  Effect.gen(function* () {
    const { server, page } = yield* openReview();
    flushSync(() => find("#oauth-write").click());
    press("30 días");
    accept();
    server.answer(startPath, { status: "invalid" }, 400);
    server.answer(reviewPath, { ...review, ...changedPolicy });
    startWithGoogle(server);

    yield* shown(() => expect(page.textContent).toContain(changedPolicy.consentText));
    expect(page.textContent).not.toContain(firstPolicy.consentText);
    expect(find("[data-provider-consent-check] a").getAttribute("href")).toBe(
      changedPolicy.consentPolicyUrl
    );
    expect(find("[data-provider-feedback]").textContent).toContain("política de privacidad");
    expect(consent().getAttribute("aria-checked")).toBe("false");
    expect(control("Continuar con Google").hasAttribute("disabled")).toBe(true);
    expect(document.querySelector("#oauth-read:checked")).not.toBeNull();
    expect(document.querySelector("#oauth-write:checked")).toBeNull();
    expect(control("30 días").getAttribute("aria-pressed")).toBe("true");

    accept();
    startWithGoogle(server);
    yield* shown(() => expect(sentTo(server, startPath)).toHaveLength(2));
    expect(sentTo(server, startPath)).toMatchObject([
      { consentRevision: firstPolicy.consentRevision },
      { consentRevision: changedPolicy.consentRevision },
    ]);
  })
);

it.live(
  "lets the User repeat an approval without reading again a request it may have claimed",
  () =>
    Effect.gen(function* () {
      const { server } = yield* openReview();
      accept();
      server.answer("/web/oauth/connect", { error: "temporarily_unavailable" }, 503);
      verifyWithGoogle(server);

      const feedback = yield* shown(() => find("[data-provider-feedback]"));
      expect(feedback.textContent).toContain("La solicitud sigue disponible");
      expect(sentTo(server, reviewPath)).toHaveLength(1);
      expect(consent().getAttribute("aria-checked")).toBe("true");
      expect(control("Continuar con Google").hasAttribute("disabled")).toBe(false);
    })
);
