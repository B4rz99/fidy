import { Clock, Effect, Schema } from "effect";
import { productionTopology } from "~/runtime/runtime-contract";
import { newId } from "~/secret-material/secret-material";
import {
  type NativeSubject,
  type makeSharedNativeTransactionJourney,
  nativeBrowserWrite,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { DashboardView } from "./declarations";
import { DashboardDocument, type DashboardEdit, type Widget } from "./model.pure";

export type Journey = Effect.Success<ReturnType<typeof makeSharedNativeTransactionJourney>>;

type Input = Readonly<{ method: string; path: string } & ({} | { body: unknown })>;

export type Reply = Readonly<{ status: number; body: Schema.Json }>;

const reply = (response: Effect.Effect<Response>): Effect.Effect<Reply> =>
  response.pipe(
    Effect.flatMap((received) =>
      native(() => received.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
        Effect.orDie,
        Effect.map((body) => ({ status: received.status, body }))
      )
    )
  );

export type Call = (input: Input) => Effect.Effect<Reply>;

export const session =
  (journey: Journey) =>
  (subject: NativeSubject): Call =>
  (input) =>
    reply(nativeBrowserWrite(journey)(subject, input));

const patSecretLength = 43;

export const issuePAT = Effect.fn(function* (
  db: Journey,
  { user }: NativeSubject,
  scopes: ReadonlyArray<string>
) {
  const [shortId = ""] = newId().split("-");
  const token = `fin_${shortId}_${"x".repeat(patSecretLength)}`;
  yield* seedNativePAT({
    db,
    userId: user,
    token,
    scopes,
    current: yield* Clock.currentTimeMillis,
  });

  const requestOf = (input: Input, headers: Readonly<Record<string, string>>): Request =>
    new Request(`https://${productionTopology.ingress.hostname}${input.path}`, {
      method: input.method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...headers,
      },
      body: "body" in input ? JSON.stringify(input.body) : null,
    });

  const send = (...input: Parameters<typeof requestOf>): Effect.Effect<Reply> =>
    reply(native(() => db.send(requestOf(...input))));

  return {
    call: (input: Input): Effect.Effect<Reply> => send(input, {}),
    retry:
      (key: string): Call =>
      (input) =>
        send(input, { "Fidy-Retry-Key": key }),
  };
});

export const initialize = { method: "POST", path: "/dashboard/initialize" };

export const readDocument = { method: "GET", path: "/dashboard" };

export const readView = { method: "GET", path: "/dashboard/view" };

export const edit = (body: typeof DashboardEdit.Encoded): Input => ({
  method: "POST",
  path: "/dashboard/edits",
  body,
});

const uuidTailLength = 12;

const uuid = (prefix: string, index: number): string =>
  `${prefix}0000000-0000-4000-8000-${String(index).padStart(uuidTailLength, "0")}`;

export const widgetId = (index: number): string => uuid("2", index);

export const batch = (
  ...calls: ReadonlyArray<readonly [operation: string, payload?: unknown]>
): Input => ({
  method: "POST",
  path: "/operations/atomic-batch",
  body: {
    calls: calls.map(([operation, payload], index) => ({
      callId: uuid("3", index),
      operation,
      input: payload === undefined ? {} : { payload },
    })),
  },
});

export const storedDashboards = "SELECT revision FROM user_documents WHERE kind='dashboard'";

export type EncodedWidget = typeof Widget.Encoded;

export const showWidgets =
  ({ owner }: Journey) =>
  (
    { user }: NativeSubject,
    widgets: readonly [EncodedWidget, ...ReadonlyArray<EncodedWidget>]
  ): Effect.Effect<void> => {
    const leaves = widgets.map((widget) => ({ weight: 1, node: { kind: "leaf", widget } }));

    const layout =
      widgets.length === 1 ? leaves[0]?.node : { kind: "split", axis: "row", children: leaves };

    return Schema.decodeUnknownEffect(DashboardDocument)({ title: "Casa", layout }).pipe(
      Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(DashboardDocument))),
      Effect.orDie,
      Effect.flatMap((document) =>
        native(() =>
          owner(user).exec("INSERT INTO user_documents VALUES(?,'dashboard',?,1)", user, document)
        )
      ),
      Effect.asVoid
    );
  };

type ViewLayout = (typeof DashboardView.Encoded)["layout"];

type Shown = Extract<ViewLayout, { kind: "leaf" }>["widget"]["result"];

const shown = (layout: ViewLayout): ReadonlyArray<Shown> =>
  layout.kind === "leaf"
    ? [layout.widget.result]
    : layout.children.flatMap(({ node }) => shown(node));

const View = Schema.Struct({ data: Schema.toEncoded(DashboardView) });

export const shownResults = (call: Call): Effect.Effect<ReadonlyArray<Shown>> =>
  call(readView).pipe(
    Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(View)(body)),
    Effect.orDie,
    Effect.map(({ data }) => shown(data.layout))
  );
