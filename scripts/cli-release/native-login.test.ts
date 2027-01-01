import { BunFileSystem } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient, HttpClient } from "effect/http";
import { runOperationCommand } from "../../apps/cli/src/canonical/operations";
import { canonicalClientFactory } from "../../apps/cli/src/canonical/runtime";
import { runCommand } from "../../apps/cli/src/command/operations";
import type { NativeSecrets } from "../../apps/cli/src/credential/contract";
import { openCredentialStore } from "../../apps/cli/src/credential/runtime";
import { makePairingClient } from "../../apps/cli/src/direct-client/runtime";
import {
  alice,
  nativeBrowserWrite,
  nativeTransactionJourney,
} from "../../apps/server/src/test-support/financial-user-store.test-fixture";
import { closeIdleRuntimes } from "../../apps/server/src/test-support/runtime-pool";
import { native } from "../../apps/server/src/test-support/user-store.test-fixture";

const Review = Schema.Struct({
  data: Schema.Struct({
    results: Schema.Tuple([
      Schema.Struct({
        output: Schema.Struct({ data: Schema.Struct({ pairingId: Schema.String }) }),
      }),
    ]),
  }),
});

const addressOf = (input: string | URL | Request): string =>
  Predicate.isString(input) || !("url" in input) ? input.toString() : input.url;

const memorySecrets = (): NativeSecrets => {
  const secrets = new Map<string, Redacted.Redacted<string>>();

  return {
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
    set: (name, value) => Effect.sync(() => secrets.set(name, value)).pipe(Effect.asVoid),
    delete: (name) => Effect.sync(() => secrets.delete(name)).pipe(Effect.asVoid),
  };
};

const approveInBrowser = Effect.fnUntraced(function* (
  server: Effect.Success<typeof nativeTransactionJourney>,
  approvalUrl: string
) {
  const batch = (operation: string, payload: unknown): Effect.Effect<Response> =>
    nativeBrowserWrite(server)(alice, {
      path: "/operations/atomic-batch",
      method: "POST",
      body: {
        calls: [{ callId: "816551ab-a25e-4167-b87c-f7cc68890161", operation, input: { payload } }],
      },
    });

  const publicCode = new URL(approvalUrl).searchParams.get("cliCode");
  const reviewed = yield* batch("pats.inspectPATPairing", { publicCode });

  const { data } = yield* native(() => reviewed.json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Review)),
    Effect.orDie
  );

  const { pairingId } = data.results[0].output.data;
  expect((yield* batch("pats.approvePATPairing", { pairingId })).status).toBe(200);
});

const loginJourney = Effect.gen(function* () {
  yield* TestClock.setTime(yield* TestClock.withLive(Clock.currentTimeMillis));
  const server = yield* nativeTransactionJourney;
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const credentials = yield* openCredentialStore(`${directory}/cli`, memorySecrets());
  const approved = yield* Deferred.make<void>();
  const printed: Array<string> = [];

  const print = (text: string): Effect.Effect<void> =>
    Effect.sync(() => {
      printed.push(text);
    });

  const transport = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      server.send(new Request(addressOf(input), init)),
    { preconnect: fetch.preconnect }
  );

  yield* Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;

    const login = yield* runCommand(
      ["login", "--recipient", "Mi agente", "--scopes", "read", "--lifetime", "7"],
      {
        ...credentials,
        pairing: yield* makePairingClient(httpClient),
        readLine: () => Effect.die("The flags answer every question"),
        emit: (event) => print(Bun.inspect(event, { depth: 20 })),
      },
      (url) =>
        approveInBrowser(server, url).pipe(Effect.andThen(Deferred.succeed(approved, undefined)))
    ).pipe(Effect.forkChild);

    yield* Effect.raceFirst(Deferred.await(approved), Fiber.join(login));
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(login);

    const { grant, bearer } = yield* credentials.store.load.pipe(Effect.flatMap(Effect.fromOption));
    expect([grant.pat.recipientLabel, grant.pat.scopes]).toEqual(["Mi agente", ["read"]]);

    const failed = yield* runOperationCommand(["categories", "listCategories"], {
      store: credentials.store,
      httpClient,
      clientFactory: canonicalClientFactory,
      readInput: () => Effect.die("The operation takes no input"),
      stdout: print,
      stderr: print,
      json: true,
    });

    expect(failed).toBe(false);
    expect(printed.join("\n")).toContain(`"label":"Mercado"`);
    expect(printed.join("\n")).not.toContain(Redacted.value(bearer));
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, transport));
}).pipe(Effect.scoped, Effect.ensuring(closeIdleRuntimes));

layer(BunFileSystem.layer)((it) => {
  it.layer(FetchHttpClient.layer)((it) => {
    it.effect(
      "logs in with a browser-approved read grant and lists the User's categories",
      () => loginJourney
    );
  });
});
