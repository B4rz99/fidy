import { describe, expect, it } from "@effect/vitest";
import {
  StartedBrowserLoginPairing,
  browserLoginApprovalUrl,
  categoryIds,
} from "@fidy/server/client";
import { Effect, Fiber, Layer, Option, Schema } from "effect";
import { HttpClient } from "effect/http";
import { Approve, FromAppFrame, Run, ToAppFrame } from "@/bridge/protocol";
import { runBridge } from "@/bridge/remote";
import {
  type AppCommand,
  type AppState,
  ContinueWithWhatsApp,
  Login,
  Logout,
  State,
} from "@/commands/catalog";
import { dismissedIdentity } from "@/commands/login-approval.fixture";
import { OpenedPage } from "@/commands/opened-page.fixture";
import {
  Cancel,
  ProviderSheet,
  ReopenWhatsApp,
  SheetDismissed,
  choosingLogin,
} from "@/features/authentication/contract";
import { OpenCategory, SelectPeriod } from "@/features/dashboard/contract";
import { routeNamed } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import { signedOut } from "@/session/contract";
import type { HostFailure } from "../cli/host";
import { sendRemoteCommand } from "../cli/remote";
import { alice, bob, namesOf, usualMovements } from "./fixtures";
import { origins } from "./in-process-server";
import { goTo } from "./moves";
import { openApp } from "./open-app";

const host = "127.0.0.1";

const approval = "POST /approve";

const redeem = "POST /app/pairings/redeem";

const state = State.make({});

const openRemoteApp = Effect.fnUntraced(function* (port: number) {
  const app = yield* openApp({
    session: "None",
    transactions: usualMovements,
    pairingLifetime: "30 days",
  });

  const target = { fixtureOrigin: origins.fixtures, port };

  yield* runBridge({ host, ...target }).pipe(
    Effect.provideService(
      ProviderSheet,
      ProviderSheet.of({ open: () => Effect.succeed(SheetDismissed.make({})) })
    ),
    app.within,
    Effect.forkScoped
  );

  return {
    ...app,
    page: app.within(Effect.flatMap(OpenedPage, ({ latest }) => latest)),
    remote: (command: AppCommand): Effect.Effect<AppState, HostFailure> =>
      sendRemoteCommand(command, target).pipe(
        Effect.provideService(HttpClient.HttpClient, app.network.client),
        Effect.scoped
      ),
  };
});

const userOf = ({ session }: Pick<AppState, "session">): string =>
  "user" in session ? session.user.id : session._tag;

const publicCode = Schema.decodeSync(StartedBrowserLoginPairing.fields.publicCode)("BCDF-GHJK");

const encodeToApp = Schema.encodeSync(ToAppFrame);

const strayApproval = Schema.encodeSync(FromAppFrame)(Approve.make({ publicCode, as: "alice" }));

const connectFrom = (port: number, origin?: string): Effect.Effect<ReadonlyArray<string>> =>
  Effect.callback((resume) => {
    const received: Array<string> = [];

    const socket = new WebSocket(`ws://${host}:${port}`, {
      headers: origin === undefined ? {} : { origin },
    });

    socket.onmessage = ({ data }): void => {
      received.push(String(data));
      socket.send(strayApproval);
    };

    socket.onclose = (): void => resume(Effect.succeed(received));

    return Effect.sync(() => socket.close());
  });

describe("the command line of a running Fidy", () => {
  it.effect("drives the app itself, which keeps its place between commands", () =>
    Effect.gen(function* () {
      const { remote, observed } = yield* openRemoteApp(4281);

      expect(yield* Effect.result(remote(Login.make({ as: "nobody" })))).toMatchObject({
        failure: { reason: "ApprovalRefused" },
      });

      const loggedIn = yield* remote(Login.make({ as: "alice" }));

      expect(userOf(loggedIn)).toBe(alice);
      expect(userOf(yield* observed)).toBe(alice);

      yield* remote(SelectPeriod.make({ period: "last-month" }));

      const category = yield* remote(OpenCategory.make({ category: categoryIds.transporte }));

      expect(category.route).toStrictEqual(routeNamed("movimientos"));
      expect(category.historyFilters).toMatchObject({
        category: Option.some(categoryIds.transporte),
        period: Option.some("last-month"),
      });
      expect(namesOf(category.historyRows)).toStrictEqual(["Cabify"]);

      yield* remote(goTo("presupuestos"));

      const stayed = yield* remote(state);

      expect(stayed.route).toStrictEqual(routeNamed("presupuestos"));
      expect(stayed.dashboard).toMatchObject({ period: "last-month" });

      yield* remote(Logout.make({}));

      expect((yield* observed).session).toStrictEqual(signedOut);
    })
  );

  it.effect("reopens and cancels a WhatsApp login, and never reports the page", () =>
    Effect.gen(function* () {
      const { remote, page } = yield* openRemoteApp(4282);
      const waiting = yield* remote(ContinueWithWhatsApp.make({ as: dismissedIdentity }));

      expect(waiting.authentication).toMatchObject({
        publicCode,
        confirmationNumber: 42,
      });
      expect(yield* page).toStrictEqual(Option.none());

      const reopened = yield* remote(ReopenWhatsApp.make({}));

      expect(reopened.authentication).toStrictEqual(waiting.authentication);
      expect(reopened.openedPage).toStrictEqual(Option.none());
      expect(yield* page).toStrictEqual(Option.some(browserLoginApprovalUrl(publicCode)));
      expect((yield* remote(Cancel.make({}))).authentication).toStrictEqual(choosingLogin);
      expect(userOf(yield* remote(ContinueWithWhatsApp.make({ as: "bob" })))).toBe(bob);
    })
  );

  it.effect("interrupts a login whose client leaves before its approval", () =>
    Effect.gen(function* () {
      const { remote, network } = yield* openRemoteApp(4283);
      const { asked, release } = yield* network.hold(approval);
      const login = yield* Effect.forkChild(remote(Login.make({ as: "alice" })));

      yield* asked;
      yield* Fiber.interrupt(login);
      yield* release;

      expect(userOf(yield* remote(state))).toBe("SignedOut");
      expect(network.sent(redeem)).toBe(0);
      expect(userOf(yield* remote(Login.make({ as: "bob" })))).toBe(bob);
    })
  );

  it.effect("keeps a WhatsApp login waiting when its client leaves", () =>
    Effect.gen(function* () {
      const { remote, network } = yield* openRemoteApp(4284);
      const { asked } = yield* network.hold(approval);
      const login = yield* Effect.forkChild(remote(ContinueWithWhatsApp.make({ as: "alice" })));

      yield* asked;
      yield* Fiber.interrupt(login);

      const poll = yield* network.hold(redeem);

      yield* poll.asked;

      const waiting = yield* remote(state);

      expect(waiting.authentication).toMatchObject({ publicCode });
      expect(waiting.session).toStrictEqual(signedOut);
    })
  );

  it.effect("answers only the app, and approves nothing outside a login", () =>
    Effect.gen(function* () {
      const port = 4285;
      const { client, sent } = (yield* openApp()).network;

      yield* sendRemoteCommand(state, { fixtureOrigin: origins.fixtures, port }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.scoped,
        Effect.forkScoped
      );
      yield* Effect.yieldNow;

      const plain = yield* HttpClient.get(`http://${host}:${port}`).pipe(
        Effect.provideContext(yield* Layer.build(nativeHttpClient))
      );

      expect(plain.status).toBe(426);

      const strangers = yield* Effect.forEach(
        ["https://fidyapp.com", `http://localhost:${port}`, `http://${host}:80`, "null"],
        (origin) => connectFrom(port, origin)
      );

      expect(strangers).toStrictEqual([[], [], [], []]);
      expect(yield* connectFrom(port, `http://${host}:${port}`)).toStrictEqual([
        encodeToApp(Run.make({ command: state })),
      ]);
      expect(sent(approval)).toBe(0);
    })
  );
});
