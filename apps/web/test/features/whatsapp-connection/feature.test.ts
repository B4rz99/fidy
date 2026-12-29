import { type Cause, Effect } from "effect";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { whatsappConnectionInitialValue } from "@/features/whatsapp-connection/code";
import { WhatsAppFirstPrompt } from "@/features/whatsapp-connection/feature";
import {
  type Server,
  closePages,
  control,
  find,
  focusReaches,
  holdTime,
  makeServer,
  openPage,
  passTime,
  press,
  shown,
  timerSet,
} from "../provider-link/mounted-feature.fixture";

const offer = "Registra tus gastos por WhatsApp";

const nextPrompt = "Siguiente aviso";

const code = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const issuePath = "/web/whatsapp/connection";

const standingPath = "/web/whatsapp/connection/standing";

const decisionPath = "/web/whatsapp/connection/decision";

const question = "¿Conectar el WhatsApp terminado en 4567?";

type Standing = Parameters<typeof whatsappConnectionInitialValue>[0];

const confirming: Standing = { status: "confirming", phoneSuffix: "4567" };

type OpenedPrompt = Readonly<{ server: Server; page: HTMLElement }>;

const openPrompt = (
  standing: Standing = { status: "missing" },
  content = "<h1>Tablero</h1>"
): OpenedPrompt => {
  const server = makeServer();

  const page = openPage({
    feature: createElement(WhatsAppFirstPrompt, { children: nextPrompt }),
    server,
    values: [whatsappConnectionInitialValue(standing)],
    content,
  });

  return { server, page };
};

const receiveCode = (server: Server): Effect.Effect<string, Cause.UnknownError> => {
  press("Conectar WhatsApp");
  expect(find("output").textContent).toBe("Creando tu código…");
  expect(control("Conectar WhatsApp").textContent).toBe("Conectar WhatsApp");
  server.answer(issuePath, { code, expiresAt: Date.UTC(2026, 5, 1, 12, 10) });

  return focusReaches('[role="note"][tabindex="-1"]');
};

beforeEach(() => holdTime());

afterEach(closePages);

it("shows only the next prompt to a User with a WhatsAppIdentity", () => {
  expect(openPrompt({ status: "connected" }).page.textContent).toBe(`${nextPrompt}Tablero`);
});

it("connects WhatsApp from the first prompt to the page heading", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { server, page } = openPrompt(
        { status: "missing" },
        "<div hidden><h1>Oculto</h1></div><div inert><h1>Inerte</h1></div><h1 id='visible'>Tablero</h1>"
      );

      expect(page.textContent).toContain(offer);
      expect(page.textContent).not.toContain(nextPrompt);

      expect(yield* receiveCode(server)).toContain("Envía el código desde WhatsApp");
      const link = new URL(control("Abrir WhatsApp").getAttribute("href") ?? "");
      expect(link.origin + link.pathname).toBe("https://wa.me/12056871742");
      expect(link.searchParams.get("text")).toBe(`Conectar WhatsApp ${code}`);

      server.answer(standingPath, { status: "waiting", expiresAt: 0 });
      yield* timerSet(3_000);
      expect(page.textContent).toContain("Envía el código desde WhatsApp");
      server.answer(standingPath, confirming);
      yield* passTime(3_000);
      yield* shown(() => expect(page.textContent).toContain(question));
      expect(yield* focusReaches('[role="note"][tabindex="-1"]')).toContain(question);
      expect(server.sent.map(({ path }) => path)).toEqual([issuePath, standingPath, standingPath]);

      server.answer(decisionPath, { status: "connected" });
      press("Sí, conectar");
      yield* shown(() => expect(page.textContent).toContain("WhatsApp conectado"));
      expect(yield* focusReaches('[role="note"][tabindex="-1"]')).toContain("WhatsApp conectado");
      expect(server.sent.at(-1)).toEqual({ path: decisionPath, body: { decision: "confirm" } });

      press("Entendido");
      expect(page.textContent).not.toContain("WhatsApp");
      expect(page.textContent).toContain(nextPrompt);
      expect(document.activeElement).toBe(find("#visible"));
    })
  ));

it.each([
  {
    choice: "Sí, conectar",
    decision: "confirm",
    status: 200,
    answer: "connected",
    role: "note",
    told: "WhatsApp conectado",
  },
  {
    choice: "Sí, conectar",
    decision: "confirm",
    status: 409,
    answer: "expired",
    role: "alert",
    told: "El código venció",
  },
  {
    choice: "No soy yo",
    decision: "reject",
    status: 200,
    answer: "cancelled",
    role: "alert",
    told: "No conectamos ese WhatsApp",
  },
])(
  "restores the confirmation after a reload: «$choice» sends $decision, and a $status $answer answer is told",
  ({ choice, decision, status, answer, role, told }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { server, page } = openPrompt(confirming);
        expect(yield* focusReaches('[role="note"][tabindex="-1"]')).toContain(question);
        server.answer(decisionPath, { status: answer }, status);
        press(choice);

        yield* shown(() => expect(page.textContent).not.toContain(question));
        expect(document.activeElement).toBe(find(`[role="${role}"]`));
        expect(document.activeElement?.textContent).toContain(told);
        expect(server.sent).toEqual([{ path: decisionPath, body: { decision } }]);
        expect(page.textContent.includes(offer)).toBe(role === "alert");
        expect(page.textContent.includes("WhatsApp conectado")).toBe(role === "note");
      })
    )
);

it("asks a stale session to log in again", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { server } = openPrompt();
      server.answer(issuePath, { status: "stale" }, 403);
      press("Conectar WhatsApp");

      expect(yield* focusReaches('[role="alert"]')).toContain(
        "inicia sesión de nuevo antes de conectar tu WhatsApp"
      );
      expect(control("Iniciar sesión de nuevo").getAttribute("href")).toBe("/login");
    })
  ));

it("withdraws a waiting code on «Cancelar» and keeps the prompt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { server, page } = openPrompt();
      yield* receiveCode(server);
      server.answer(decisionPath, { status: "withdrawn" });
      press("Cancelar");

      expect(yield* focusReaches('[role="alert"]')).toContain("Cancelaste el código");
      expect(server.sent.at(-1)).toEqual({ path: decisionPath, body: { decision: "withdraw" } });
      expect(server.unanswered()).toBe(0);
      expect(page.textContent).toContain(offer);
    })
  ));

it.each([
  ["declined", "Rechazaste la conexión en WhatsApp"],
  ["already_connected", "Ese WhatsApp ya tiene una cuenta"],
  ["phone_missing", "WhatsApp no compartió tu número"],
])("tells a %s refusal from WhatsApp apart from an expired code", (status, told) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { server, page } = openPrompt();
      yield* receiveCode(server);
      server.answer(standingPath, { status });

      expect(yield* focusReaches('[role="alert"]')).toContain(told);
      expect(page.textContent).not.toContain("El código venció");
    })
  )
);

it.each([
  ["the main landmark of a page without a heading", "<main>Contenido</main>", "main"],
  ["the workspace of a page without either", "", ".application-workspace"],
])("«Ahora no» hides the prompt and moves focus to %s", (_, content, target) => {
  const { page } = openPrompt({ status: "missing" }, content);
  press("Ahora no conectar WhatsApp");
  expect(page.textContent).not.toContain(offer);
  expect(document.activeElement).toBe(find(target));
});
