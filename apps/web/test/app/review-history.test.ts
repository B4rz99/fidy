import { it } from "@effect/vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useSearch,
} from "@tanstack/react-router";
import { Effect, Predicate, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { type JSX, createElement } from "react";
import { beforeAll, expect } from "vitest";
import { NeedsReviewFeature } from "@/features/needs-review/feature";
import { ReviewCommand } from "@/transport/client";
import { reactRendered } from "../support/transitions";
import {
  type Backend,
  type Reply,
  answer,
  currentTime,
  field,
  freezeTime,
  linksIn,
  makeBackend,
  market,
  page,
  profile,
  renderRouter,
  uid,
} from "./application.test-fixture";

const { control, controls, expectText, press, type } = page;

const past = "2026-11-14T15:00:00.000Z";

const ahead = "2026-12-14T15:00:00.000Z";

const workspaceRoute = "/ingestion/review-workspace";

const editRoute = `POST ${workspaceRoute}/edits`;

type Material = Readonly<{ available: boolean }> &
  Partial<Readonly<{ text: string; truncated: boolean; reason: string }>>;

type Item = Readonly<{
  id: string;
  source: string;
  status: string;
  expiresAt: string;
  revision: number;
  timeZone: string;
  reason: string;
  createdAt: string;
  preview: Readonly<{ counterparty: string; amount: string; currency: string }>;
}> &
  Partial<Readonly<{ transactionId: string }>>;

type Original = Readonly<{ originalExpiresAt: string; material: Material }>;

type Entry = Original & Readonly<{ reference: string; item: Item }>;

const retained: Material = { available: true, text: "Compra por 25.000", truncated: false };

const expiredMaterial: Material = { available: false, reason: "expired" };

const entry = (index: number, fields: Partial<Item & Original>): Entry => {
  const { originalExpiresAt = ahead, material = retained, ...item } = fields;

  return {
    reference: `Fila ${index}`,
    originalExpiresAt,
    material,
    item: {
      id: uid(index),
      source: "statement",
      status: "pending",
      expiresAt: ahead,
      revision: 3,
      timeZone: profile.timeZone,
      reason: "ambiguous-currency",
      createdAt: "2026-11-01T15:00:00.000Z",
      preview: { counterparty: `Comercio ${index}`, amount: "25.000", currency: "COP" },
      ...item,
    },
  };
};

const workspace = (entries: ReadonlyArray<Entry>): Reply =>
  answer({ pendingCount: 0, total: entries.length, items: entries.map(({ item }) => item) });

const reviewSearch = Schema.decodeUnknownSync(
  Schema.Struct({ status: Schema.optionalKey(Schema.String) })
);

const ReviewPage = (): JSX.Element => {
  const { status } = useSearch({ strict: false });

  const filter = status === "history" ? "history" : "pending";
  const props = { active: true, page: 0, filter, children: null } as const;

  return createElement(NeedsReviewFeature, props);
};

const openHistory = Effect.fnUntraced(function* (entries: ReadonlyArray<Entry>) {
  yield* freezeTime;

  const backend = makeBackend({
    "GET /user": () => Response.json({ data: profile, categories: [market], next: [] }),
    [`GET ${workspaceRoute}`]: workspace(entries),
    [`GET ${workspaceRoute}/context`]: answer({
      items: entries.map(({ item, reference, originalExpiresAt }) => ({
        id: item.id,
        reference,
        expiresAt: originalExpiresAt,
      })),
    }),
    ...Object.fromEntries(
      entries.flatMap(({ item, material }) => [
        [`GET ${workspaceRoute}/${item.id}`, answer({ item, revision: item.revision })],
        [`GET ${workspaceRoute}/${item.id}/material`, answer(material)],
      ])
    ),
  });

  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make()),
    (owned) => Effect.sync(() => owned.dispose())
  );

  const root = createRootRoute();

  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/app/needs-review",
        validateSearch: reviewSearch,
        component: ReviewPage,
      }),
    ]),
    context: { apiClient: backend.apiClient },
    history: createMemoryHistory({ initialEntries: ["/app/needs-review?status=history"] }),
  });

  const container = yield* renderRouter({ router, registry, wrap: (content) => content });

  return { backend, container };
});

const detail = (): Element => {
  const [shown] = Array.from(document.querySelectorAll("section[data-review]")).filter(
    (section) => section.closest("[hidden]") === null
  );

  if (shown === undefined) throw new Error("Missing NeedsReviewItem details");

  return shown;
};

const materialRequests = ({ routes }: Backend): ReadonlyArray<string> =>
  routes().filter((route) => route.endsWith("/material"));

const sourceNames = { statement: "Extracto", media: "Imagen", email: "Correo" };

const choose = (source: keyof typeof sourceNames, reference: string): ReturnType<typeof press> =>
  reactRendered(() => control("button", `Abrir ${sourceNames[source]} ${reference}`)).pipe(
    Effect.andThen(press("button", `Abrir ${sourceNames[source]} ${reference}`))
  );

const whatsapp = { "Abrir WhatsApp": "https://wa.me/12056871742" };

const instructions = {
  statement: ["WhatsApp que tienes vinculado", "inicias una nueva revisión"],
  media: ["Vuelve a enviar la imagen", "Este elemento seguirá vencido"],
  email: [
    "Reenvía otra vez el correo original de tu banco a tu dirección de reenvío",
    "Si no la tienes, pídela en el chat de Fidy en WhatsApp.",
    "Este elemento seguirá vencido",
    "pasa a una nueva revisión",
  ],
};

const resubmissionLinks = {
  statement: whatsapp,
  media: whatsapp,
  email: {
    ...whatsapp,
    "Guía para configurar el reenvío automático en Gmail": "https://docs.fidyapp.com/correo/gmail",
  },
};

beforeAll(() => NeedsReviewFeature.preload());

it.live("explains how to resubmit each expired source without requesting its original", () =>
  Effect.gen(function* () {
    const cases = [
      { source: "statement", fields: { status: "expired", expiresAt: past } },
      { source: "statement", fields: { status: "pending", expiresAt: currentTime } },
      { source: "statement", fields: { status: "pending", originalExpiresAt: past } },
      { source: "statement", fields: { status: "skipped", originalExpiresAt: currentTime } },
      { source: "media", fields: { status: "expired", expiresAt: past } },
      { source: "email", fields: { status: "expired", expiresAt: past } },
    ] as const;

    const { backend, container } = yield* openHistory(
      cases.map(({ source, fields }, index) => entry(index + 10, { source, ...fields }))
    );

    yield* Effect.forEach(
      cases,
      Effect.fnUntraced(function* ({ source }, index) {
        yield* choose(source, `Fila ${index + 10}`);
        yield* reactRendered(() => expectText(detail(), instructions[source]));
        expect(linksIn(detail())).toEqual(resubmissionLinks[source]);
        expect(detail().textContent).not.toContain(`Comercio ${index + 10}`);
        expect(controls("button", "Confirmar")).toEqual([]);
      })
    );

    expect(container.textContent).not.toContain("Comercio 10");
    expect(materialRequests(backend)).toEqual([]);
    expect(backend.routes().filter((route) => route.startsWith("POST"))).toEqual([]);
  })
);

it.live("explains resubmission when only the server knows that the original expired", () =>
  Effect.gen(function* () {
    yield* openHistory([
      entry(20, { source: "media", status: "pending", material: expiredMaterial }),
      entry(21, { source: "email", status: "expired" }),
    ]);

    yield* choose("media", "Fila 20");
    yield* reactRendered(() => expectText(detail(), instructions.media));
    expect(linksIn(detail())).toEqual(resubmissionLinks.media);
    yield* choose("email", "Fila 21");
    yield* reactRendered(() => expectText(detail(), instructions.email));
    expect(linksIn(detail())).toEqual(resubmissionLinks.email);
  })
);

it.live("links a created item to its Transaction after its original expired", () =>
  Effect.gen(function* () {
    const entries = [
      entry(30, { status: "created", transactionId: uid(130), expiresAt: past }),
      entry(31, { status: "created", transactionId: uid(131), originalExpiresAt: past }),
      entry(32, { status: "created", transactionId: uid(132), material: expiredMaterial }),
    ];

    yield* openHistory(entries);

    yield* Effect.forEach(
      [30, 31, 32],
      Effect.fnUntraced(function* (index) {
        yield* choose("statement", `Fila ${index}`);
        yield* reactRendered(() =>
          expect(linksIn(detail())).toEqual({
            "Ver transacción": `/app/transactions?transaction=${uid(index + 100)}`,
          })
        );
        expect(detail().textContent).not.toMatch(/Vuelve a enviar|nueva revisión/u);
      })
    );

    yield* reactRendered(() => expectText(detail(), ["El material original venció."]));
  })
);

it.live("names the order, search and empty result of the history and pending views", () =>
  Effect.gen(function* () {
    yield* openHistory([entry(40, { status: "skipped" })]);

    const views = [
      {
        order: "Por fecha límite, las más antiguas primero",
        search: "Buscar en el historial",
        empty: "Sin elementos del historial en esta página",
      },
      {
        order: "Vencen primero",
        search: "Buscar pendientes",
        empty: "Sin pendientes en esta página",
      },
    ];

    const visible = (name: "order" | "empty"): ReadonlyArray<string> =>
      views.flatMap((view) => (controls("h2, p", view[name]).length > 0 ? [view[name]] : []));

    yield* Effect.forEach(
      views,
      Effect.fnUntraced(function* ({ order, search, empty }) {
        yield* reactRendered(() => expect(visible("order")).toEqual([order]));
        expect(field(search).placeholder).toBe(search);
        yield* type(search, "sin coincidencias");
        yield* reactRendered(() => expect(visible("empty")).toEqual([empty]));
        yield* press("nav button", "Pendientes");
      })
    );
  })
);

it.live("restores a skipped item from its details without selecting it first", () =>
  Effect.gen(function* () {
    const skipped = entry(50, { status: "skipped" });
    const { backend, container } = yield* openHistory([skipped]);

    backend.reply(editRoute, () => {
      backend.reply(`GET ${workspaceRoute}`, workspace([]));

      return Response.json({
        data: [{ item: { ...skipped.item, status: "pending", revision: 4 }, revision: 4 }],
        next: [],
      });
    });

    yield* reactRendered(() => control("button", "Restaurar a Pendientes"));
    expectText(detail(), ["Elemento omitido"]);
    expect(document.querySelector('[role="checkbox"][aria-checked="true"]')).toBeNull();
    yield* press("button", "Restaurar a Pendientes");
    yield* reactRendered(() => expectText(container, ["1 elemento restaurado en Pendientes."]));

    const edits = backend.requests.filter(({ route }) => route === editRoute);
    expect(edits).toHaveLength(1);

    const command = yield* Schema.decodeEffect(Schema.fromJsonString(ReviewCommand))(
      edits[0]?.body ?? ""
    );

    expect(Predicate.isTagged(command, "Restore")).toBe(true);
    expect(command).toMatchObject({ items: [{ id: uid(50), revision: 3 }] });
  })
);
