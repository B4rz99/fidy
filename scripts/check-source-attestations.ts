import { BunFileSystem, BunRuntime } from "@effect/platform-bun";
import { type Cause, Config, Effect, Layer, Option, Runtime, type Scope } from "effect";
import type { Miniflare } from "miniflare";
import type { Browser, BrowserContext, Page, Route } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { browserOrigins } from "../apps/server/src/runtime/runtime-contract";
import { native } from "../apps/server/src/test-support/user-store.test-fixture";
import {
  type FixtureUser,
  appFixtureUsers,
  approvePairingAs,
  prepareFixtureUser,
} from "../apps/server/src/web-session/app-login.test-fixture";
import { BrowserRuntime, forward } from "./dev-browser-api";

const { chromium, expect: playwrightExpect } = await import("@playwright/test");

const expect = playwrightExpect.configure({ timeout: 15_000 });

const root = fileURLToPath(new URL("../", import.meta.url));

const artifact = `${root}.local/browser/source-attestations`;

const app = browserOrigins.acceptance;

const apiPort = 4174;

const renderDelay = 1000;

const attestationReads = "**/transactions/*/source-attestations";

const viewports = {
  desktop: { width: 1280, height: 860 },
  mobile: { width: 390, height: 844 },
} as const;

type Work<A = void> = Effect.Effect<A, Cause.UnknownError>;

const step = <A>(run: () => Promise<A>): Work<A> => Effect.tryPromise(run);

const buildApplication = Effect.gen(function* () {
  const build = Bun.spawn(
    [process.execPath, "--bun", "vite", "build", "--emptyOutDir", "--outDir", artifact],
    {
      cwd: `${root}apps/web`,
      env: { ...Bun.env, VITE_API_ORIGIN: `https://127.0.0.1:${apiPort}` },
      stdout: "ignore",
      stderr: "inherit",
    }
  );

  if ((yield* step(() => build.exited)) !== 0) {
    return yield* Effect.die("The web application did not build");
  }
});

const serveApplication = (request: Request): Promise<Response> => {
  const file = Bun.file(artifact + new URL(request.url).pathname);

  return file
    .exists()
    .then((found) => new Response(found ? file : Bun.file(`${artifact}/index.html`)));
};

const serve = (
  port: number,
  fetch: (request: Request) => Promise<Response>
): Effect.Effect<unknown, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port,
        tls: {
          cert: Bun.file(`${root}.local/browser/cert.pem`),
          key: Bun.file(`${root}.local/browser/key.pem`),
        },
        fetch,
      })
    ),
    (server) => native(() => server.stop(true))
  );

const signIn = Effect.fn(function* (runtime: Miniflare, page: Page, user: FixtureUser) {
  yield* step(() => page.goto(`${app}/login`));
  yield* step(() => page.getByRole("button", { name: "WhatsApp" }).click());
  const code = yield* step(() => page.getByText(/^Código [A-Z2-9]{4}-[A-Z2-9]{4}$/u).innerText());
  yield* approvePairingAs(runtime, user.caller, code.replace("Código ", ""));
  yield* step(() => page.waitForURL("**/app/**"));
});

const openTransactions = (page: Page): Work<unknown> =>
  step(() => page.goto(`${app}/app/transactions`));

const capture = Effect.fn(function* (page: Page, counterparty: string) {
  yield* openTransactions(page);
  yield* step(() => page.getByRole("button", { name: "+ Registrar" }).click());
  const form = page.getByRole("dialog", { name: "Registrar transacción" });
  yield* step(() => form.getByLabel("Monto", { exact: true }).fill("48900"));
  yield* step(() => form.getByLabel("Contraparte (opcional)").fill(counterparty));
  yield* step(() => form.getByRole("button", { name: "Registrar", exact: true }).click());
  yield* step(() => expect(rowOf(page, counterparty)).toBeVisible());
});

const rowOf = (page: Page, counterparty: string): ReturnType<Page["getByRole"]> =>
  page.getByRole("button", { name: `Ver transacción ${counterparty}` }).first();

const entryOf = (page: Page): ReturnType<Page["getByRole"]> =>
  page.getByRole("button", { name: "De dónde salió: Registro manual" });

const viewOf = (page: Page): ReturnType<Page["getByRole"]> =>
  page.getByRole("region", { name: "De dónde salió" });

const openView = Effect.fn(function* (page: Page, counterparty: string) {
  yield* step(() => rowOf(page, counterparty).click());
  yield* step(() => entryOf(page).click());
});

type Held = Readonly<{ reached: Promise<void>; release: () => Promise<void> }>;

const holdNextRead = Effect.fn(function* (page: Page) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();

  const hold = (route: Route): Promise<void> => {
    const response = route.fetch();
    reached.resolve(response.then(() => undefined));

    return Promise.all([response, released.promise])
      .then(([answer]) => route.fulfill({ response: answer }))
      .catch(() => undefined)
      .then(answered.resolve);
  };

  yield* step(() => page.route(attestationReads, hold, { times: 1 }));

  return {
    reached: reached.promise,
    release: (): Promise<void> => {
      released.resolve();

      return answered.promise.then(() => page.waitForTimeout(renderDelay));
    },
  } satisfies Held;
});

const lunch = "Crepes & Waffles";

const taxi = "Cabify";

const lunchZone = "America/Lima";

const returnsToDraft = Effect.fn(function* (page: Page) {
  let reads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/source-attestations")) reads += 1;
  });
  yield* openTransactions(page);
  yield* step(() => rowOf(page, lunch).click());
  yield* step(() => page.getByLabel("Contraparte", { exact: true }).fill("Borrador"));
  yield* step(() => expect(entryOf(page)).toBeVisible());
  expect(reads).toBe(0);
  yield* step(() => entryOf(page).click());
  yield* step(() => expect(viewOf(page)).toContainText("La registraste a mano"));
  yield* step(() => expect(viewOf(page)).toContainText(lunchZone));
  yield* step(() => expect(page.getByRole("button", { name: "Volver al detalle" })).toBeFocused());
  yield* step(() => page.keyboard.press("Escape"));
  yield* step(() => expect(viewOf(page)).toHaveCount(0));
  yield* step(() => expect(entryOf(page)).toBeFocused());
  yield* step(() =>
    expect(page.getByLabel("Contraparte", { exact: true })).toHaveValue("Borrador")
  );
});

const retriesFailedRead = Effect.fn(function* (page: Page) {
  yield* openTransactions(page);
  yield* step(() => page.route(attestationReads, (route) => route.abort()));
  yield* openView(page, lunch);
  yield* step(() => expect(viewOf(page)).toContainText("No pudimos consultar el origen."));
  yield* step(() => page.unroute(attestationReads));
  yield* step(() => page.getByRole("button", { name: "Reintentar" }).click());
  yield* step(() => expect(viewOf(page)).toContainText("La registraste a mano"));
  yield* step(() => expect(viewOf(page)).not.toContainText("No pudimos"));
});

const keepsLatestSelection = Effect.fn(function* (page: Page) {
  yield* openTransactions(page);
  const held = yield* holdNextRead(page);
  yield* openView(page, lunch);
  yield* step(() => held.reached);
  yield* step(() => page.getByRole("button", { name: "Cerrar detalle" }).click());
  yield* step(() => expect(viewOf(page)).toHaveCount(0));
  yield* openView(page, taxi);
  yield* step(() => expect(viewOf(page)).toContainText("America/Bogota"));
  yield* step(held.release);
  yield* step(() => expect(viewOf(page)).toContainText(taxi));
  yield* step(() => expect(viewOf(page)).toContainText("America/Bogota"));
  yield* step(() => expect(viewOf(page)).not.toContainText(lunchZone));
});

const hidesReplacedUser = Effect.fn(function* (
  runtime: Miniflare,
  context: BrowserContext,
  page: Page
) {
  yield* openTransactions(page);
  const held = yield* holdNextRead(page);
  yield* openView(page, lunch);
  yield* step(() => held.reached);

  const other = yield* step(() => context.newPage());
  yield* step(() => other.setViewportSize(viewports.desktop));
  yield* openTransactions(other);
  yield* step(() => other.getByRole("button", { name: "Cerrar sesión" }).click());
  yield* signIn(runtime, other, appFixtureUsers.bob);
  yield* step(held.release);
  yield* step(() => expect(page.getByText(lunchZone)).toHaveCount(0));
  yield* step(() => expect(page.getByText(lunch)).toHaveCount(0));

  yield* openTransactions(page);
  yield* step(() =>
    expect(page.getByRole("heading", { name: "No hay transacciones" })).toBeVisible()
  );
  yield* step(() => expect(page.getByText("COP -48.900,00")).toHaveCount(0));
});

const openContext = (
  browser: Browser,
  viewport: keyof typeof viewports
): Effect.Effect<BrowserContext, Cause.UnknownError, Scope.Scope> =>
  Effect.acquireRelease(
    step(() => browser.newContext({ viewport: viewports[viewport], ignoreHTTPSErrors: true })),
    (context) => native(() => context.close())
  );

const captureHistory = Effect.fn(function* (runtime: Miniflare, browser: Browser) {
  const owner = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", {
      name: appFixtureUsers.alice.userId,
    })
  );

  const moveTo = (zone: string): Effect.Effect<unknown> =>
    native(() => owner.exec("UPDATE users SET time_zone=?", zone));

  const context = yield* openContext(browser, "desktop");
  const page = yield* step(() => context.newPage());
  yield* signIn(runtime, page, appFixtureUsers.alice);
  yield* moveTo(lunchZone);
  yield* capture(page, lunch);
  yield* moveTo("America/Bogota");
  yield* capture(page, taxi);
});

const runJourneys = Effect.fn(function* (
  runtime: Miniflare,
  browser: Browser,
  viewport: keyof typeof viewports
) {
  const context = yield* openContext(browser, viewport);
  const page = yield* step(() => context.newPage());
  yield* signIn(runtime, page, appFixtureUsers.alice);
  yield* returnsToDraft(page);
  yield* retriesFailedRead(page);
  yield* keepsLatestSelection(page);
  yield* hidesReplacedUser(runtime, context, page);
  process.stdout.write(`${viewport}: passed\n`);
}, Effect.scoped);

const journeys = Effect.gen(function* () {
  yield* buildApplication;
  const runtime = yield* BrowserRuntime;
  yield* prepareFixtureUser(runtime, appFixtureUsers.alice);
  yield* prepareFixtureUser(runtime, appFixtureUsers.bob);
  yield* serve(Number(new URL(app).port), serveApplication);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  yield* serve(apiPort, (request) => run(forward(runtime, request)));
  const executable = yield* Config.String("ASSESSMENT_CHROMIUM").pipe(Config.option);

  const browser = yield* Effect.acquireRelease(
    step(() => chromium.launch({ executablePath: Option.getOrUndefined(executable) })),
    (launched) => native(() => launched.close())
  );

  yield* captureHistory(runtime, browser).pipe(Effect.scoped);

  yield* runJourneys(runtime, browser, "desktop");
  yield* runJourneys(runtime, browser, "mobile");
});

BunRuntime.runMain(
  journeys.pipe(
    Effect.scoped,
    Effect.provide(BrowserRuntime.layer.pipe(Layer.provideMerge(BunFileSystem.layer)))
  ),
  { teardown: (exit) => Runtime.defaultTeardown(exit, (code) => process.exit(code)) }
);
