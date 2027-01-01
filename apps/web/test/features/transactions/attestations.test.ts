import { it } from "@effect/vitest";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Array as Arr, DateTime, Effect, Option, Schema } from "effect";
import { type JSX, type PropsWithChildren, createElement, useContext } from "react";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { TransactionCorrectionContext } from "@/features/transactions/correction-context";
import {
  type TransactionCorrections,
  transactionCorrections,
} from "@/features/transactions/corrections";
import { TransactionDetail } from "@/features/transactions/detail";
import { DetailMode } from "@/features/transactions/panel-state";
import { transactionRouteHistory } from "@/features/transactions/route-history";
import { SessionRegistryProvider } from "@/session/session";
import { type SessionContextValue, useSession } from "@/session/session-context";
import { Category, Transaction, TransactionId } from "@/transport/client";
import { workspaceCategoriesQuery } from "@/transport/workspace-query";
import { TransactionContextPanel } from "@/ui/components/transactions";
import { type Wire, categoryId, wireTransaction } from "../recurring/fixtures";
import {
  type Server,
  type Work,
  answer,
  makeServer,
  mount,
  onCleanup,
  settle,
  startBrowser,
  stopBrowser,
  unavailable,
  within,
} from "../recurring/harness";

beforeEach(() => startBrowser("2026-11-15T15:00:00Z"));

afterEach(stopBrowser);

const receiptId = "25000000-0000-4000-8000-000000000001";

const statementId = "25000000-0000-4000-8000-000000000002";

const category = Schema.decodeSync(Category)({ id: categoryId, label: "Hogar" });

const transactionWire = (id: string): Wire =>
  wireTransaction({ id, revision: 0, occurredAt: "2026-10-20T14:05:00.000Z" });

const attestation = (overrides: Wire): Wire => ({
  id: "d0000000-0000-4000-8000-000000000001",
  transactionId: receiptId,
  kind: "receipt-photo",
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
  interpretationRevision: "receipt-v2",
  createdAt: "2026-10-20T15:00:00.000Z",
  ...overrides,
});

const statementLine = attestation({
  id: "d0000000-0000-4000-8000-000000000002",
  transactionId: statementId,
  kind: "statement-line",
  timeZone: "Europe/Madrid",
  interpretationRevision: "statement-v3",
  createdAt: "2026-11-03T23:30:00.000Z",
  sourceFormat: "csv",
  statementRecordNumber: 27,
});

const inspected = (id: string, kinds: ReadonlyArray<string>, facts: Wire = {}): Response =>
  answer({
    ...transactionWire(id),
    presentation: { kind: "independent" },
    reconciliation: { kind: "independent" },
    sources: [{ transactionId: id, kinds }],
    ...facts,
  });

const linkedFacts: Wire = {
  reconciliation: {
    kind: "linked",
    firstTransaction: transactionWire(receiptId),
    secondTransaction: transactionWire(statementId),
  },
  sources: [
    { transactionId: receiptId, kinds: ["receipt-photo"] },
    { transactionId: statementId, kinds: ["statement-line"] },
  ],
};

const transactionPath = (id: string): string => `/transactions/${id}`;

const detailRoute = (id: string): string => `GET ${transactionPath(id)}`;

const attestationRoute = (id: string): string => `GET /transactions/${id}/source-attestations`;

const missing = (): Response =>
  new Response(
    '{"_tag":"NotFound","error":{"code":"not_found","message":"Missing","fields":[]},"next":[]}',
    { status: 404, headers: { "content-type": "application/json" } }
  );

type Panel = ReturnType<typeof within> &
  Readonly<{
    container: HTMLElement;
    onClose: ReturnType<typeof vi.fn>;
    show: (id: string) => Work;
    click: (name: string) => Work;
    escape: () => Work;
    corrections: () => TransactionCorrections;
    replaceUser: () => Work;
    moments: () => ReadonlyArray<string>;
  }>;

type OpenCorrections = Readonly<{
  owner: Atom.Atom<TransactionCorrections>;
  keep: (registry: AtomRegistry.AtomRegistry) => void;
}>;

const openCorrections = ({ client }: Server): OpenCorrections => {
  const categories = workspaceCategoriesQuery(client).view;

  const { action, firstPage, state } = transactionRouteHistory({
    client,
    search: {},
    timeZone: "America/Bogota",
    now: DateTime.nowUnsafe(),
    initialPages: 1,
  });

  const owner = transactionCorrections({
    client,
    firstPage,
    categories,
    history: state,
    historyAction: action,
    saved: () => undefined,
  });

  return {
    owner,
    keep: (registry): void => {
      onCleanup(registry.mount(categories));
      onCleanup(registry.mount(state));
      onCleanup(registry.get(owner).mount());
    },
  };
};

type SignedIn = Readonly<{ session: SessionContextValue; registry: AtomRegistry.AtomRegistry }>;

const Corrections = ({
  owner,
  onSession,
  children,
}: PropsWithChildren<
  Readonly<{
    owner: Atom.Atom<TransactionCorrections>;
    onSession: (signedIn: SignedIn) => void;
  }>
>): JSX.Element => {
  onSession({ session: useSession(), registry: useContext(RegistryContext) });

  return createElement(
    TransactionCorrectionContext.Provider,
    { value: Option.some(useAtomValue(owner)) },
    children
  );
};

const openPanel = (server: Server): Work<Panel> =>
  Effect.gen(function* () {
    const { container, render } = mount();
    const { owner, keep } = openCorrections(server);
    const onClose = vi.fn();
    const sessions: Array<SignedIn> = [];
    const current = (): SignedIn => Option.getOrThrow(Arr.last(sessions));

    const panel = {
      active: true,
      locked: false,
      onClose,
      title: "Detalle de transacción",
      returnFocusId: Option.none(),
      children: null,
    } as const;

    const show = (shown: string): Work =>
      render(
        createElement(
          SessionRegistryProvider,
          null,
          createElement(
            Corrections,
            { owner, onSession: (signedIn) => sessions.push(signedIn) },
            createElement(
              TransactionContextPanel,
              { ...panel, identity: shown },
              createElement(TransactionDetail, {
                renderPanel: (content) => content,
                apiClient: server.client,
                transaction: Schema.decodeUnknownSync(Transaction)(transactionWire(shown)),
                categories: [category],
                locale: "es-CO",
                timeZone: "America/Bogota",
                onDeleted: () => undefined,
                onRefresh: () => undefined,
                onClose,
                editable: true,
                inspectable: true,
                fromReview: false,
                recurringMonth: Option.none(),
                mode: DetailMode.Editing(),
                onMode: () => undefined,
              })
            )
          )
        )
      );

    yield* show(receiptId);
    yield* settle(() => keep(current().registry));
    yield* settle();
    const page = within(container);

    return {
      ...page,
      container,
      onClose,
      show,
      click: (name) => settle(() => page.button(name).click()),
      escape: () =>
        settle(() => {
          document.activeElement?.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
          );
        }),
      corrections: () => current().registry.get(owner),
      replaceUser: () => settle(() => current().session.replaceAuthenticationLifetime()),
      moments: () =>
        Array.from(container.querySelectorAll("li"), ({ textContent }) =>
          textContent.replaceAll(/\s/gu, " ")
        ),
    };
  });

it.live("reads the SourceAttestations only when opened and returns to the unsaved draft", () =>
  Effect.gen(function* () {
    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, ["receipt-photo"]),
      [attestationRoute(receiptId)]: () => answer([attestation({})]),
    });

    const panel = yield* openPanel(server);
    yield* settle(() => panel.type("Contraparte", "Claro Hogar"));
    expect(server.requests(attestationRoute(receiptId))).toHaveLength(0);

    yield* panel.click("De dónde salió: Foto de recibo");
    expect(server.requests(attestationRoute(receiptId))).toHaveLength(1);
    expect(document.activeElement).toBe(panel.button("Volver al detalle"));
    expect(panel.moments()).toEqual([
      expect.stringContaining("Hiciste el gasto20 de octubre de 2026"),
      expect.stringContaining(
        "Llegó en la foto de un recibo20 de octubre de 2026 a las 10:00 a. m."
      ),
    ]);

    yield* panel.escape();
    expect(panel.onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(panel.button("De dónde salió: Foto de recibo"));
    expect(panel.input("Contraparte").value).toBe("Claro Hogar");
  })
);

it.live("explains both originals of a linked pair in their captured time zones", () =>
  Effect.gen(function* () {
    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, [], linkedFacts),
      [attestationRoute(receiptId)]: () => answer([statementLine, attestation({})]),
    });

    const panel = yield* openPanel(server);
    yield* panel.click("De dónde salió: Foto de recibo y línea de extracto");
    expect(panel.moments()).toEqual([
      expect.stringContaining("Hiciste el gasto20 de octubre de 2026"),
      expect.stringContaining(
        "Llegó en la foto de un reciboOriginal 1 · 20 de octubre de 2026 a las 10:00 a. m."
      ),
      expect.stringContaining(
        "Llegó en un extractoOriginal 2 · 4 de noviembre de 2026 a las 12:30 a. m. · CSV, fila 27"
      ),
    ]);
    expect(panel.moments().slice(1)).toEqual([
      expect.stringContaining(
        "Datos técnicos del original 1MercadoColombiaIdiomaEspañol (Colombia)Zona horariaAmerica/BogotaVersión de lecturareceipt-v2"
      ),
      expect.stringContaining("Datos técnicos del original 2"),
    ]);
  })
);

it.live.each([
  { title: "a missing Transaction", reply: missing },
  { title: "a Transaction without SourceAttestations", reply: (): Response => answer([]) },
])("retries a failed SourceAttestation read and tells it apart from $title", ({ reply }) =>
  Effect.gen(function* () {
    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, ["receipt-photo"]),
      [attestationRoute(receiptId)]: unavailable,
    });

    const panel = yield* openPanel(server);
    yield* panel.click("De dónde salió: Foto de recibo");
    expect(panel.container.textContent).toContain("No pudimos consultar el origen.");

    server.answer(attestationRoute(receiptId), reply);
    yield* panel.click("Reintentar");
    expect(document.activeElement).toBe(panel.button("Volver al detalle"));
    expect(panel.container.textContent).toContain("El origen no está disponible.");
    expect(panel.buttons(/^Reintentar$/u)).toHaveLength(0);
  })
);

it.live("never shows a late SourceAttestation under another Transaction", () =>
  Effect.gen(function* () {
    const late = Promise.withResolvers<Response>();

    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, ["receipt-photo"]),
      [detailRoute(statementId)]: () => inspected(statementId, ["statement-line"]),
      [attestationRoute(receiptId)]: () => late.promise,
      [attestationRoute(statementId)]: () => answer([statementLine]),
    });

    const panel = yield* openPanel(server);
    yield* panel.click("De dónde salió: Foto de recibo");
    yield* panel.show(statementId);
    yield* settle();
    yield* panel.click("De dónde salió: Línea de extracto");
    yield* settle(() => late.resolve(answer([attestation({})])));
    expect(panel.container.textContent).toContain("Llegó en un extracto");
    expect(panel.container.textContent).not.toContain("Llegó en la foto de un recibo");
  })
);

it.live("never shows a pending SourceAttestation to the User who replaced its owner", () =>
  Effect.gen(function* () {
    const [first, second] = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];

    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, ["receipt-photo"]),
      [attestationRoute(receiptId)]: () => first.promise,
    });

    const panel = yield* openPanel(server);
    yield* panel.click("De dónde salió: Foto de recibo");
    server.answer(detailRoute(receiptId), () => inspected(receiptId, ["statement-line"]));
    server.answer(attestationRoute(receiptId), () => second.promise);
    yield* panel.replaceUser();
    yield* settle(() => first.resolve(answer([attestation({})])));
    expect(panel.buttonNames()).not.toContain("Volver al detalle");

    yield* panel.click("De dónde salió: Línea de extracto");
    expect(server.requests(attestationRoute(receiptId))).toHaveLength(2);
    expect(panel.moments()).toEqual([]);

    yield* settle(() => second.resolve(answer([{ ...statementLine, transactionId: receiptId }])));
    expect(panel.container.textContent).toContain("Llegó en un extracto");
    expect(panel.container.textContent).not.toContain("Llegó en la foto de un recibo");
  })
);

it.live("opens the SourceAttestations when the Transaction could not be inspected", () =>
  Effect.gen(function* () {
    const server = makeServer({
      [detailRoute(receiptId)]: unavailable,
      [attestationRoute(receiptId)]: () => answer([attestation({}), statementLine]),
    });

    const panel = yield* openPanel(server);
    yield* panel.click("De dónde salió");
    expect(panel.container.textContent).toContain("Llegó en la foto de un recibo");
    expect(panel.container.textContent).toContain(
      "Viene de dos registros vinculados. Los datos actuales pueden incluir correcciones tuyas."
    );
  })
);

it.live("keeps focus in the detail when a Correction started behind the SourceAttestations", () =>
  Effect.gen(function* () {
    const server = makeServer({
      "GET /transactions": () => answer([transactionWire(receiptId)]),
      [`PUT ${transactionPath(receiptId)}`]: () => Promise.withResolvers<Response>().promise,
      [detailRoute(receiptId)]: () => inspected(receiptId, ["receipt-photo"]),
      [attestationRoute(receiptId)]: () => answer([attestation({})]),
    });

    const panel = yield* openPanel(server);
    yield* panel.click("De dónde salió: Foto de recibo");
    yield* settle(() =>
      panel.corrections().submit({
        kind: "single",
        origin: "inline",
        transaction: { id: TransactionId.make(receiptId), revision: 0 },
        changes: { counterparty: "Claro Hogar" },
      })
    );
    expect(panel.corrections()).toMatchObject({ status: "saving", locked: true });

    yield* panel.escape();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Detalle de transacción");
    yield* panel.click("De dónde salió: Foto de recibo");
    expect(panel.buttonNames()).not.toContain("Volver al detalle");
  })
);

it.live.each([
  {
    kind: "manual",
    revision: "manual-v1",
    entry: "Registro manual",
    title: "La registraste a mano",
  },
  {
    kind: "manual",
    revision: "user-reviewed-v1",
    entry: "Registro manual",
    title: "La revisaste y aprobaste",
  },
  {
    kind: "notification-email",
    revision: "email-v1",
    entry: "Correo de notificación",
    title: "Llegó en un correo",
  },
  {
    kind: "connection-movement",
    revision: "movement-v1",
    entry: "Movimiento bancario",
    title: "Llegó desde tu banco",
  },
])(
  "says $title for a $kind SourceAttestation read as $revision",
  ({ kind, revision, entry, title }) =>
    Effect.gen(function* () {
      const server = makeServer({
        [detailRoute(receiptId)]: () => inspected(receiptId, [kind]),
        [attestationRoute(receiptId)]: () =>
          answer([attestation({ kind, interpretationRevision: revision })]),
      });

      const panel = yield* openPanel(server);
      yield* panel.click(`De dónde salió: ${entry}`);
      expect(panel.moments()[1]).toContain(title);
    })
);

const originals = (...revisions: readonly [number, number]): Wire => ({
  ...linkedFacts,
  revision: 0,
  reconciliation: {
    kind: "linked",
    firstTransaction: { ...transactionWire(receiptId), revision: revisions[0] },
    secondTransaction: { ...transactionWire(statementId), revision: revisions[1] },
  },
});

it.live("puts a SourceAttestation captured before the occurrence first", () =>
  Effect.gen(function* () {
    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, [], { direction: "inflow" }),
      [attestationRoute(receiptId)]: () =>
        answer([attestation({ createdAt: "2026-10-19T15:00:00.000Z" })]),
    });

    const panel = yield* openPanel(server);
    yield* settle(() => panel.buttons(/^De dónde salió/u)[0]?.click());
    expect(panel.moments()).toEqual([
      expect.stringContaining("Llegó en la foto de un recibo19 de octubre de 2026"),
      expect.stringContaining("Recibiste el dinero20 de octubre de 2026"),
    ]);
  })
);

it.live.each([
  { title: "an uncorrected Transaction", facts: { revision: 0 }, corrected: false },
  { title: "a corrected Transaction", facts: { revision: 1 }, corrected: true },
  { title: "an uncorrected linked pair", facts: originals(0, 0), corrected: false },
  { title: "a linked pair with a corrected original", facts: originals(0, 1), corrected: true },
])("says whether the current facts include Corrections for $title", ({ facts, corrected }) =>
  Effect.gen(function* () {
    const server = makeServer({
      [detailRoute(receiptId)]: () => inspected(receiptId, [], facts),
      [attestationRoute(receiptId)]: () => answer([attestation({})]),
    });

    const panel = yield* openPanel(server);
    yield* settle(() => panel.buttons(/^De dónde salió/u)[0]?.click());
    expect(panel.container.textContent).toContain("Llegó en la foto de un recibo");
    expect(
      panel.container.textContent.includes("Los datos actuales incluyen correcciones tuyas.")
    ).toBe(corrected);
  })
);
