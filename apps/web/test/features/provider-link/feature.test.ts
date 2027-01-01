import { Effect } from "effect";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { providerLinkInitialValue } from "@/features/provider-link/code";
import { ProviderLinkPrompt } from "@/features/provider-link/feature";
import {
  type Server,
  closePages,
  control,
  find,
  focusReaches,
  holdTime,
  installClipboard,
  makeServer,
  openPage,
  press,
  shown,
} from "./mounted-feature.fixture";

const offer = "Protege tu cuenta con Google o Microsoft";

const notNow = "Ahora no vincular una cuenta";

const recoveryCode = "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2";

const authorizationUrl = "https://provider.example/authorize";

const pairing = {
  pairingId: "30000000-0000-4000-8000-000000000001",
  privateVerifier: "v".repeat(43),
  publicCode: "BCDF-GHJK",
  confirmationNumber: 47,
  expiresAt: "2026-06-01T12:10:00.000Z",
  pollingIntervalSeconds: 5,
};

const proof = { pairingId: pairing.pairingId, privateVerifier: pairing.privateVerifier };

const onScreen = (width: number): void => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: width >= Number(/min-width: (\d+)px/u.exec(query)?.[1]),
    addEventListener: (): void => undefined,
    removeEventListener: (): void => undefined,
  }));
};

type OpenedPrompt = Readonly<{ server: Server; page: HTMLElement }>;

const openPrompt = (standing: "missing" | "established" = "missing"): OpenedPrompt => {
  const server = makeServer();

  const page = openPage({
    feature: createElement(ProviderLinkPrompt),
    server,
    content: "<h1>Tablero</h1>",
    values: [providerLinkInitialValue(standing)],
  });

  return { server, page };
};

type Popup = Readonly<{ visited: ReadonlyArray<string>; closed: () => boolean }>;

const installPopup = (closedAfterVisit = false): Popup => {
  const visited: Array<string> = [];
  let closed = false;

  const close = (): void => {
    closed = true;
  };

  const location = {
    replace: (url: string): void => {
      visited.push(url);
      closed = closedAfterVisit;
    },
  };

  vi.spyOn(window, "open").mockReturnValue(
    new Proxy(window, {
      get: (_, member): boolean | typeof close | typeof location => {
        if (member === "closed") return closed;

        return member === "location" ? location : close;
      },
      set: (): boolean => true,
    })
  );

  return { visited, closed: () => closed };
};

const answerStart = (server: Server, provider: string): void => {
  server.answer("/web/pairings", pairing);
  server.answer(`/web/providers/${provider}/start`, { authorizationUrl });
};

const answerLink = (
  server: Server,
  { status, body }: Readonly<{ status: number; body: unknown }>
): void => {
  answerStart(server, "google");
  server.answer("/web/providers/google/status", { status: "verified" });
  server.answer("/web/providers/google/link", body, status);
};

beforeEach(() => {
  holdTime();
  onScreen(390);
});

afterEach(closePages);

it("prompts only a User without a ProviderCredential, until «Ahora no» for the browser session", () => {
  expect(openPrompt("established").page.textContent).toBe("Tablero");
  closePages();
  onScreen(390);

  const { page } = openPrompt();
  const note = find('[role="note"]');
  expect(document.getElementById(note.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
    offer
  );
  expect(page.querySelector('[role="alert"]')).toBeNull();
  press(notNow);
  expect(page.textContent).toBe("Tablero");
  expect(document.activeElement).toBe(find("h1"));

  expect(openPrompt().page.textContent).toBe("Tablero");
  sessionStorage.clear();
  expect(openPrompt().page.textContent).toContain(offer);
});

it("offers both providers from a header control on a desktop", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      onScreen(1280);
      const { page } = openPrompt();
      expect(page.querySelector('[role="note"]')).toBeNull();
      expect(() => control("Vincular con Google")).toThrow("Missing");
      press(offer);
      yield* shown(() => control("Vincular con Google"));
      expect(control("Vincular con Microsoft")).toBeDefined();
    })
  ));

it("keeps focus on the unavailable provider while the User signs in, then offers to retry after «Cancelar»", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const popup = installPopup();
      const { server } = openPrompt();
      answerStart(server, "google");
      press("Vincular con Google");
      yield* shown(() => expect(server.sent).toHaveLength(3));

      expect(document.activeElement).toBe(control("Vincular con Google"));
      expect(control("Vincular con Google").getAttribute("aria-disabled")).toBe("true");
      expect(find('[role="status"]').textContent).toContain("Completa el inicio de sesión");
      expect(popup.closed()).toBe(false);

      press("Cancelar");
      expect(find("[data-provider-feedback]").textContent).toContain("Cancelaste la vinculación");
      expect(find("[data-provider-feedback]").textContent).toContain(
        "código de recuperación nuevo en Cuenta"
      );
      expect(document.activeElement).toBe(control(notNow));
      expect(control("Vincular con Google").getAttribute("aria-disabled")).not.toBe("true");
      expect(popup.closed()).toBe(true);
      expect(server.unanswered()).toBe(0);
    })
  ));

it("links after the provider returns although the popup looks closed, and discloses the BackupRecoveryCode once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const listeners: Array<{ onmessage: (event: { data: string }) => void }> = [];

      vi.stubGlobal(
        "BroadcastChannel",
        class {
          onmessage = (): void => undefined;

          constructor() {
            listeners.push(this);
          }

          close = (): void => undefined;
        }
      );
      const popup = installPopup(true);
      const clipboard = installClipboard();
      const { server, page } = openPrompt();
      answerStart(server, "microsoft");
      press("Vincular con Microsoft");
      yield* shown(() => expect(server.sent).toHaveLength(3));
      expect(popup.visited).toEqual([authorizationUrl]);

      server.answer("/web/providers/microsoft/status", { status: "pending" });
      server.answer("/web/providers/microsoft/status", { status: "verified" });
      server.answer("/web/providers/microsoft/link", {
        status: "linked",
        backupRecoveryCode: recoveryCode,
      });

      for (const listener of listeners) listener.onmessage({ data: "returned" });
      yield* Effect.tryPromise(() => vi.advanceTimersByTimeAsync(1000));

      expect(yield* focusReaches('[role="note"]')).toContain(recoveryCode);
      expect(page.textContent).not.toContain("Cancelaste");
      expect(server.sent).toEqual([
        { path: "/web/pairings", body: undefined },
        { path: "/web/providers/microsoft/start", body: { ...proof, intent: "link" } },
        { path: "/web/providers/microsoft/status", body: proof },
        { path: "/web/providers/microsoft/status", body: proof },
        { path: "/web/providers/microsoft/link", body: proof },
      ]);

      press("Copiar código");
      yield* shown(() => control("Copiado"));
      expect(clipboard.text()).toBe(recoveryCode);
      press("Ya lo guardé");
      expect(page.textContent).toBe("Tablero");
      expect(document.activeElement).toBe(find("h1"));
    })
  ));

it.each([
  [409, "owned", "Esa cuenta ya pertenece a otro usuario de Fidy."],
  [403, "stale", "Por seguridad, inicia sesión de nuevo antes de vincular tu cuenta."],
])("announces a %i %s refusal while focus stays on the chosen provider", (status, refusal, told) =>
  Effect.runPromise(
    Effect.gen(function* () {
      installPopup();
      const { server, page } = openPrompt();
      answerLink(server, { status, body: { status: refusal } });
      press("Vincular con Google");

      const alert = yield* shown(() => find('[role="alert"]'));
      expect(alert.textContent).toContain(told);
      expect(document.activeElement).toBe(control("Vincular con Google"));
      expect(page.querySelector("code")).toBeNull();
    })
  )
);

it("is uncertain when the answer to a link cannot be read, because the account may be linked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      installPopup();
      const { server } = openPrompt();
      answerLink(server, { status: 200, body: { status: "linked" } });
      press("Vincular con Google");

      const feedback = yield* shown(() => find("[data-provider-feedback]"));
      expect(feedback.textContent).toContain("No pudimos confirmar la vinculación");
      expect(feedback.getAttribute("role")).toBe("note");
    })
  ));

it("tells a User whose account already has a ProviderCredential and retires the prompt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      installPopup();
      const { server, page } = openPrompt();
      answerLink(server, { status: 409, body: { status: "linked" } });
      press("Vincular con Google");

      expect(yield* focusReaches('[role="note"]')).toContain(
        "Tu cuenta de Fidy ya tiene Google o Microsoft vinculado."
      );
      press("Entendido");
      expect(page.textContent).toBe("Tablero");
      expect(document.activeElement).toBe(find("h1"));
    })
  ));
