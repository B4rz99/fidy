import { type Cause, Data, Effect, Option } from "effect";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sensitiveClipboardLifetime } from "@/browser/sensitive-clipboard";
import { SensitiveClipboardBoundary } from "@/browser/use-sensitive-clipboard";
import { ManualPATCreation } from "@/features/pats/creation";
import {
  closePages,
  control,
  find,
  holdTime,
  installClipboard,
  leavePage,
  makeServer,
  openPage,
  passTime,
  press,
  shown,
  timerSet,
} from "../provider-link/mounted-feature.fixture";

const bearer = `fin_abcd2345_${"s".repeat(43)}`;

const createdPAT = {
  id: "40000000-0000-4000-8000-000000000001",
  shortId: "abcd2345",
  recipientLabel: "Mi agente",
  scopes: ["read"],
  lifetimeDays: 30,
  createdAt: "2026-06-01T12:00:00.000Z",
  expiresAt: "2026-07-01T12:00:00.000Z",
  idleExpiresAt: "2026-07-01T12:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
};

const PATReply = Data.taggedEnum<Data.TaggedEnum<{ PAT: typeof createdPAT }>>();

const minute = 60_000;

const createPAT: Effect.Effect<HTMLElement, Cause.UnknownError> = Effect.gen(function* () {
  const server = makeServer();

  const page = openPage({
    feature: createElement(SensitiveClipboardBoundary, {
      className: Option.none(),
      lifetime: sensitiveClipboardLifetime,
      children: (clipboard) =>
        createElement(ManualPATCreation, {
          apiClient: server.clients.apiClient,
          clipboard,
          resuming: false,
        }),
    }),
    server,
    values: [],
    content: "",
  });

  const recipient = find("#pat-recipient");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
    recipient,
    "Mi agente"
  );
  flushSync(() => recipient.dispatchEvent(new Event("input", { bubbles: true })));
  flushSync(() => find('[role="checkbox"]').click());
  press("Crear token");
  press("Confirmar y crear token");
  server.answer("/pats", {
    data: {
      bearer,
      pat: PATReply.PAT(createdPAT),
    },
    next: [],
  });
  yield* shown(() => expect(page.textContent).toContain(bearer));
  yield* timerSet(10 * minute);

  return page;
});

const endings: ReadonlyArray<readonly [string, Effect.Effect<void, Cause.UnknownError>]> = [
  ["creating another PAT", Effect.sync(() => press("Crear otro token"))],
  ["leaving the page", Effect.sync(leavePage)],
  ["the tenth minute", passTime(1)],
];

beforeEach(() => holdTime());

afterEach(closePages);

it.each(endings)("%s removes a created PAT and releases its copy once", (_, end) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clipboard = installClipboard();
      const page = yield* createPAT;
      yield* passTime(5 * minute);
      press("Copiar token");
      yield* shown(() => control("Copiado"));
      yield* passTime(5 * minute - 1);
      expect(clipboard.text()).toBe(bearer);
      expect(page.textContent).toContain(bearer);

      yield* end;
      yield* shown(() => expect(page.textContent).not.toContain(bearer));
      expect(clipboard.text()).toBe("");
      leavePage();
      yield* passTime(10 * minute);
      expect(clipboard.writes).toEqual([bearer, ""]);
    })
  )
);

it.each([
  ...endings.map(([name, end]) => ({ name, end, newerText: Option.none<string>(), left: "" })),
  {
    name: "leaving the page before unrelated text",
    end: Effect.sync(leavePage),
    newerText: Option.some("ajeno"),
    left: "ajeno",
  },
])("$name undoes a pending copy without saying «Copiado»", ({ end, newerText, left }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clipboard = installClipboard();
      const page = yield* createPAT;
      yield* passTime(10 * minute - 1);
      clipboard.hold();
      press("Copiar token");
      yield* shown(() => expect(clipboard.writes).toEqual([bearer]));

      yield* end;
      yield* shown(() => expect(page.textContent).not.toContain(bearer));
      yield* clipboard.land(newerText);
      expect(clipboard.text()).toBe(left);
      expect(page.textContent).not.toContain("Copiado");
    })
  )
);
