import { watch } from "node:fs";
import { BunCrypto, BunFileSystem } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  type PlatformError,
  Predicate,
  Queue,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient, HttpClient, type HttpClientError, HttpClientRequest } from "effect/http";
import { describe } from "vitest";
import { encodeJson } from "./production-fixture";
import {
  type NativeDiagnostics,
  type NativeHost,
  type NativeMode,
  type NativeProofError,
  nativeLogin,
  nativeTools,
} from "./production-native";

const relay = `#!/usr/bin/perl
use strict;
my $command = "@ARGV";
if ($command eq "--version") { print "2.1.289 0.160.0\\n"; exit 0 }
if ($command =~ /^app-server daemon (\\w+)/) {
  print qq({"managedCodexPath":"$ENV{CODEX_HOME}/codex","appServerVersion":"0.160.0"}) if $1 eq "version";
  exit 0;
}
system "stty", "raw", "-echo";
require IO::Socket::INET;
open my $file, "<", "port" or exit 70;
my $link = IO::Socket::INET->new("127.0.0.1:" . <$file>) or exit 71;
syswrite $link, "$$ " . ($ENV{ANTHROPIC_BASE_URL} || "") . "\\n";
while (1) {
  my $ready = "";
  vec($ready, fileno($_), 1) = 1 for \\*STDIN, $link;
  select $ready, undef, undef, undef;
  if (vec $ready, fileno($link), 1) {
    exit 72 unless sysread $link, my $output, 65536;
    my $code = $output =~ s/([\\0\\1])\\z// ? ord $1 : -1;
    syswrite STDOUT, $output;
    exit $code if $code >= 0;
  }
  if (vec $ready, fileno(STDIN), 1) {
    exit 73 unless sysread STDIN, my $keys, 65536;
    syswrite $link, $keys;
  }
}
`;

const authorizationUrl = "https://api.fidyapp.com/oauth/authorize?client_id=fixture&state=abc";

const callbackUrl = "http://127.0.0.1:19876/callback?code=fixture&state=abc";

const budgetId = "10000000-0000-4000-8000-000000000301";

const instant = "2026-01-01T00:00:00.000Z";

const categoryId = "10000000-0000-4000-8000-000000000007";

const listed = { data: [{ id: categoryId, label: "Mercado" }], next: [] };

const created = {
  data: {
    id: budgetId,
    categoryId,
    cap: { amount: "1000", currency: "COP" },
    groupName: "Alimentación",
    createdAt: instant,
    updatedAt: instant,
  },
  next: [],
};

const transactionId = "10000000-0000-4000-8000-000000000303";

const recorded = {
  data: {
    results: [
      {
        callId: "10000000-0000-4000-8000-000000000302",
        operation: "transactions.createTransaction",
        output: {
          data: {
            id: transactionId,
            money: { amount: "15000", currency: "COP" },
            direction: "outflow",
            categoryId,
            occurredAt: instant,
            createdAt: instant,
            revision: 0,
          },
          next: [],
        },
      },
    ],
  },
  next: [],
};

const corrected = {
  data: { ...recorded.data.results[0]?.output.data, revision: 1 },
  next: [],
};

const noticed = { data: [], next: [] };

const refusalText = (tag: string, code: string): string =>
  `{"_tag":"${tag}","error":{"code":"${code}","message":"Refused"},"next":[]}`;

const catalog = [
  "categories_listCategories",
  "budgets_createBudget",
  "operations_executeAtomicBatch",
  "transactions_updateTransaction",
  "notices_listNotices",
  "budgets_deleteBudget",
];

const prefixed = catalog.map((name) => `mcp__fidy__${name}`);

const Settings = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

const CodexConfig = Schema.Struct({
  model_providers: Schema.Struct({ fixture: Schema.Struct({ base_url: Schema.String }) }),
  mcp_servers: Schema.Struct({ fidy: Schema.Struct({ required: Schema.Boolean }) }),
});

type Link = Readonly<{
  root: string;
  pid: number;
  modelUrl: string;
  print: (text: string) => Effect.Effect<void>;
  keys: (expected: string) => Effect.Effect<void>;
  polls: (count: number) => Effect.Effect<void>;
}>;

type ProgramFailure =
  | Cause.NoSuchElementError
  | HttpClientError.HttpClientError
  | PlatformError.PlatformError
  | Schema.SchemaError;

type Program = (
  link: Link
) => Effect.Effect<number, ProgramFailure, FileSystem.FileSystem | HttpClient.HttpClient>;

const pollTicks = Effect.gen(function* () {
  const live = yield* TestClock.withLive(Clock.Clock);
  const still = yield* TestClock.make();
  const ticks = yield* Queue.unbounded<void>();

  const clock: Clock.Clock = {
    ...still,
    sleep: (duration) =>
      Duration.toMillis(duration) < 1000
        ? Queue.offer(ticks, undefined).pipe(Effect.andThen(live.sleep(Duration.millis(1))))
        : live.sleep(duration),
  };

  return {
    clock,
    polls: (count: number): Effect.Effect<void> => Queue.takeN(ticks, count).pipe(Effect.asVoid),
  };
});

const awaitProgram = Effect.fnUntraced(function* (root: string, polls: Link["polls"]) {
  const fs = yield* FileSystem.FileSystem;
  const incoming = yield* Queue.unbounded<string>();
  const connected = yield* Deferred.make<Link["print"]>();

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          open: (socket): void => {
            Deferred.doneUnsafe(
              connected,
              Effect.succeed((text) => Effect.sync(() => socket.write(text)).pipe(Effect.asVoid))
            );
          },
          data: (_socket, bytes): void => {
            Queue.offerUnsafe(incoming, bytes.toString());
          },
        },
      })
    ),
    (listener) => Effect.sync(() => listener.stop(true))
  );

  yield* fs.writeFileString(`${root}/port`, String(server.port));
  let received = "";

  const receiveUntil = (done: () => boolean): Effect.Effect<void> =>
    Effect.suspend(() =>
      done()
        ? Effect.void
        : Queue.take(incoming).pipe(
            Effect.flatMap((text) => {
              received += text;

              return receiveUntil(done);
            })
          )
    );

  const link = Effect.gen(function* () {
    const print = yield* Deferred.await(connected);
    yield* receiveUntil(() => received.includes("\n"));
    const hello = received.slice(0, received.indexOf("\n"));
    received = received.slice(hello.length + 1);
    const [pid = "", modelUrl = ""] = hello.split(" ");

    const connection: Link = {
      root,
      pid: Number(pid),
      modelUrl,
      polls,
      print,
      keys: (expected) =>
        receiveUntil(() => received.length >= expected.length).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(received).toBe(expected);
              received = "";
            })
          )
        ),
    };

    return connection;
  });

  return { link };
});

const runWith = Effect.fnUntraced(function* <A, E, R>(
  root: string,
  program: Program,
  native: Effect.Effect<A, E, R>
) {
  const { clock, polls } = yield* pollTicks;
  const connected = yield* Effect.orDie(awaitProgram(root, polls));

  const acting = Effect.gen(function* () {
    const link = yield* connected.link;
    const code = yield* program(link).pipe(Effect.orElseSucceed(() => 1));
    yield* link.print(String.fromCharCode(code));

    return yield* Effect.never;
  });

  return yield* Effect.raceFirst(
    native.pipe(Effect.provideService(Clock.Clock, clock), Effect.exit),
    acting
  ).pipe(Effect.flatten);
}, Effect.scoped);

class FakeProgram extends Context.Service<FakeProgram, string>()(
  "fidy/scripts/mcp/production-native.test/FakeProgram"
) {
  static readonly make = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = `${yield* fs.makeTempDirectoryScoped({ prefix: "fidy-native-" })}/program`;
    yield* fs.writeFileString(path, relay, { mode: 0o700 });

    return path;
  });

  static readonly layer = Layer.effect(this, this.make);
}

const privateRoot = Effect.fnUntraced(function* (host: NativeHost) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-native-" });
  yield* fs.makeDirectory(`${root}/${host}-profile`);
  yield* fs.writeFileString(`${root}/${host}-budget-private.json`, encodeJson({ id: budgetId }));

  return root;
});

const login = Effect.fnUntraced(function* (host: NativeHost, root: string, program: Program) {
  const binary = yield* FakeProgram;

  return yield* runWith(root, program, nativeLogin({ host, binary, root }));
});

const tools = Effect.fnUntraced(function* (
  input: Readonly<{ host: NativeHost; mode: NativeMode; root: string }>,
  program: Program
) {
  const binary = yield* FakeProgram;

  return yield* runWith(
    input.root,
    program,
    nativeTools({ ...input, binary, namespace: "fixture", mcpUrl: Option.none() })
  );
});

const loginCause = (failure: NativeProofError): string => {
  const cause = failure.cause.pipe(Redacted.value, Cause.squash);

  return Predicate.hasProperty(cause, "reason") ? String(cause.reason) : String(cause);
};

const openAuthorization = ({ root, print }: Link): Effect.Effect<void> =>
  Effect.callback((resume) => {
    const watcher = watch(root, (_event, name) => {
      if (name === "codex-authorize-url.txt" || name === "claude-authorize-url.txt") {
        resume(Effect.void);
      }
    });

    Effect.runSync(print(`Open ${authorizationUrl}\r\n`));

    return Effect.sync(() => watcher.close());
  });

const post = Effect.fnUntraced(function* (url: string, body: unknown) {
  const response = yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.bodyJsonUnsafe(body),
    HttpClient.execute
  );

  const events = yield* response.text;

  const offered =
    /"type":"(?:tool_use|function_call)","(?:id|call_id)":"([^"]+)","name":"([^"]+)"/u.exec(events);

  return Option.fromNullishOr(offered).pipe(Option.map(([, id = "", name = ""]) => ({ id, name })));
});

const askClaude = (
  { modelUrl }: Link,
  names: ReadonlyArray<string> = prefixed,
  results: ReadonlyArray<unknown> = []
): ReturnType<typeof post> =>
  post(`${modelUrl}/v1/messages`, {
    model: "fixture",
    tools: names.map((name) => ({ name })),
    messages: [{ role: "user", content: results }],
  });

type Reply = Readonly<{ content: string; failed: boolean; names: ReadonlyArray<string> }>;

const success = (content: string, names = prefixed): Reply => ({ content, failed: false, names });

const declined: Reply = {
  content: refusalText("UserActionRequired", "user_action_required"),
  failed: true,
  names: prefixed,
};

const unavailable: Reply = { ...declined, content: refusalText("Unavailable", "unavailable") };

const runCalls = (
  link: Link,
  offered: Effect.Success<ReturnType<typeof post>>,
  replies: ReadonlyArray<Reply>
): Effect.Effect<ReadonlyArray<string>, HttpClientError.HttpClientError, HttpClient.HttpClient> => {
  const [reply, ...later] = replies;

  if (Option.isNone(offered) || reply === undefined) return Effect.succeed([]);
  const { id, name } = offered.value;

  const result = {
    type: "tool_result",
    tool_use_id: id,
    content: reply.content,
    is_error: reply.failed,
  };

  return askClaude(link, reply.names, [result]).pipe(
    Effect.flatMap((next) => runCalls(link, next, later)),
    Effect.map((names) => [name, ...names])
  );
};

const replying =
  (...replies: ReadonlyArray<Reply>): Program =>
  (link) =>
    askClaude(link).pipe(
      Effect.flatMap((offered) => runCalls(link, offered, replies)),
      Effect.as(0)
    );

const confirming =
  (reply: Reply, keys = "\x1b"): Program =>
  (link) =>
    askClaude(link).pipe(
      Effect.tap(link.print("Confirmar la acción\r\n")),
      Effect.tap(link.keys(keys)),
      Effect.flatMap((offered) => runCalls(link, offered, [reply])),
      Effect.as(0)
    );

const exiting =
  (code: number): Program =>
  () =>
    Effect.succeed(code);

const listingAnotherTool: Program = (link) =>
  askClaude(link, ["mcp__fidy__memory_recall"]).pipe(Effect.as(0));

const authorizing =
  (code: number): Program =>
  (link) =>
    openAuthorization(link).pipe(Effect.as(code));

const settingsPath = (root: string): string => `${root}/claude-profile/.claude.json`;

const readSettings = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* Schema.decodeEffect(Settings)(yield* fs.readFileString(settingsPath(root)));
});

const pastingCallback: Program = Effect.fnUntraced(function* (link: Link) {
  const fs = yield* FileSystem.FileSystem;
  const { root } = link;
  yield* openAuthorization(link);
  yield* fs.writeFileString(`${root}/callback`, `${callbackUrl}\n`);
  yield* fs.rename(`${root}/callback`, `${root}/claude-callback-url.txt`);
  yield* link.keys(`${callbackUrl}\r`);

  const changed = {
    ...(yield* readSettings(root)),
    hasCompletedOnboarding: false,
    theme: "light",
    account: "kept",
  };

  yield* fs.writeFileString(settingsPath(root), encodeJson(changed));

  return 0;
});

const journeying = (called: Array<string>): Program =>
  Effect.fnUntraced(function* (link: Link) {
    expect(yield* readSettings(link.root)).toMatchObject({
      hasCompletedOnboarding: true,
      theme: "dark",
      account: "kept",
      mcpServers: { fidy: { type: "http", url: "https://api.fidyapp.com/mcp" } },
    });
    yield* link.print("Do you want to use this API key?\r\n");
    yield* link.keys("\x1b[A\r");
    yield* link.print("Allow the fidy MCP server\r\n");
    yield* link.keys("\r");

    const replies = [listed, created, recorded, corrected, noticed].map((value) =>
      success(encodeJson(value))
    );

    called.push(...(yield* runCalls(link, yield* askClaude(link), replies)));

    return 0;
  });

const startingSlowly: Program = Effect.fnUntraced(function* (link: Link) {
  const fs = yield* FileSystem.FileSystem;
  const toml = Bun.TOML.parse(yield* fs.readFileString(`${link.root}/codex-profile/config.toml`));
  const config = yield* Schema.decodeUnknownEffect(CodexConfig)(toml);
  const fidy = { name: "mcp__fidy", tools: catalog.map((name) => ({ name })) };
  const shell = { name: "shell" };

  const ask = (input: ReadonlyArray<unknown>): ReturnType<typeof post> =>
    post(`${config.model_providers.fixture.base_url}/responses`, {
      tools: config.mcp_servers.fidy.required ? [shell, fidy] : [shell],
      input,
    });

  yield* link.polls(50);
  const { id } = yield* Effect.fromOption(yield* ask([]));
  yield* ask([{ type: "function_call_output", call_id: id, output: encodeJson(listed) }]);

  return 0;
});

const probing = (observed: Array<unknown>): Program =>
  Effect.fnUntraced(function* (link: Link) {
    const url = `${link.modelUrl}/v1/messages`;

    const probes = yield* Effect.forEach(
      [
        HttpClientRequest.head(url),
        HttpClientRequest.options(url),
        HttpClientRequest.post(`${link.modelUrl}/v1/other`),
      ],
      (request) => HttpClient.execute(request)
    );

    observed.push(...probes.map(({ status }) => status));
    const toolless = yield* askClaude(link, []);
    const offered = yield* askClaude(link);
    const pending = yield* askClaude(link);
    observed.push(...[toolless, offered, pending].map(Option.map(({ name }) => name)));
    yield* runCalls(link, offered, [success(encodeJson(listed))]);

    return 0;
  });

const losingCatalog: Program = (link) =>
  replying(success(encodeJson(listed), prefixed.slice(0, 1)))(link).pipe(
    Effect.andThen(Effect.never)
  );

const announcing =
  (started: Deferred.Deferred<number>): Program =>
  ({ pid }) =>
    Deferred.succeed(started, pid).pipe(Effect.andThen(Effect.never));

const signalling =
  (pid: number): (() => boolean) =>
  () =>
    process.kill(pid, 0);

type Refused = readonly [string, NativeMode, Program, Partial<NativeDiagnostics>];

const refusedRuns: ReadonlyArray<Refused> = [
  ["exits early", "refresh", exiting(0), { received: 0, invoked: 0 }],
  [
    "never lists the planned tool",
    "refresh",
    listingAnotherTool,
    { received: 0, invoked: 0, toolNames: ["mcp__fidy__memory_recall"] },
  ],
  [
    "returns a malformed result",
    "refresh",
    replying(success("malformed")),
    { received: 1, resultsValid: false },
  ],
  [
    "cancels without a confirmation form",
    "cancel",
    replying(declined),
    { received: 1, resultsValid: true, formValid: false },
  ],
  [
    "asks for a confirmation while it records and corrects",
    "journey",
    confirming(success(encodeJson(listed)), " \x1b[B\r"),
    { formValid: false },
  ],
  [
    "cancels with another refusal",
    "cancel",
    confirming(unavailable),
    { received: 1, resultsValid: false, formValid: true },
  ],
  [
    "is refused headless with another code",
    "headless",
    replying(unavailable),
    {
      requested: 1,
      received: 1,
      invoked: 1,
      resultsValid: false,
      formValid: true,
      failedTool: "deleteBudget",
      nextTool: "none",
      errorCode: "unavailable",
    },
  ],
];

const FakePrograms = Layer.mergeAll(
  FakeProgram.layer.pipe(Layer.provideMerge(BunFileSystem.layer)),
  BunCrypto.layerSecureRandom,
  FetchHttpClient.layer
);

describe.concurrent("native programs", () => {
  layer(FakePrograms)((it) => {
    it.effect("completes a Codex login without a pasted callback", () =>
      Effect.gen(function* () {
        const root = yield* privateRoot("codex");
        const outcome = yield* login("codex", root, authorizing(0));
        const fs = yield* FileSystem.FileSystem;

        expect(outcome).toEqual({ host: "codex", passed: true });
        expect(yield* fs.readFileString(`${root}/codex-authorize-url.txt`)).toBe(authorizationUrl);
      })
    );

    it.effect.each<readonly [string, Program]>([
      ["exits 1", authorizing(1)],
      ["never opens an authorization URL", exiting(0)],
    ])("fails a Codex login that %s", ([, program]) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(login("codex", yield* privateRoot("codex"), program));

        expect([failure.phase, loginCause(failure)]).toEqual(["login", "login incomplete"]);
      })
    );

    it.effect("carries a Claude login into a journey that creates a Budget", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* privateRoot("claude");
        const budget = `${root}/claude-budget-private.json`;
        yield* fs.remove(budget);
        const outcome = yield* login("claude", root, pastingCallback);
        expect(outcome).toEqual({ host: "claude", passed: true });
        const called: Array<string> = [];

        const summary = yield* tools({ host: "claude", mode: "journey", root }, journeying(called));

        expect(summary).toEqual({
          host: "claude",
          mode: "journey",
          expected: 5,
          received: 5,
          nativeFormAnswered: false,
          passed: true,
        });
        expect(called).toEqual(prefixed.slice(0, 5));
        expect(yield* fs.readFileString(budget)).toBe(encodeJson({ id: budgetId }));
      })
    );

    it.effect("requires Fidy in the first catalog of a Codex that starts slowly", () =>
      Effect.gen(function* () {
        const root = yield* privateRoot("codex");
        const summary = yield* tools({ host: "codex", mode: "refresh", root }, startingSlowly);

        expect(summary).toMatchObject({ expected: 1, received: 1, passed: true });
      })
    );

    it.effect("offers a tool call only for a catalog without a pending call", () =>
      Effect.gen(function* () {
        const observed: Array<unknown> = [];
        const root = yield* privateRoot("claude");
        yield* tools({ host: "claude", mode: "refresh", root }, probing(observed));

        expect(observed).toEqual([
          204,
          204,
          404,
          Option.none(),
          Option.some("mcp__fidy__categories_listCategories"),
          Option.none(),
        ]);
      })
    );

    it.effect("passes a cancellation answered on the confirmation form", () =>
      Effect.gen(function* () {
        const root = yield* privateRoot("claude");

        const summary = yield* tools(
          { host: "claude", mode: "cancel", root },
          confirming(declined)
        );

        expect(summary).toMatchObject({ received: 1, nativeFormAnswered: true, passed: true });
      })
    );

    it.effect.each(refusedRuns)("fails a run that %s", ([, mode, program, diagnostics]) =>
      Effect.gen(function* () {
        const root = yield* privateRoot("claude");
        const failure = yield* Effect.flip(tools({ host: "claude", mode, root }, program));

        expect([failure.phase, failure.reason]).toEqual([mode, "incomplete tools"]);
        expect(Option.getOrThrow(failure.diagnostics)).toMatchObject(diagnostics);
      })
    );

    it.effect("fails a journey whose later catalog loses the planned tool", () =>
      Effect.gen(function* () {
        const root = yield* privateRoot("claude");

        const failure = yield* Effect.flip(
          tools({ host: "claude", mode: "journey", root }, losingCatalog)
        );

        expect(failure.reason).toBe("canned_response:missing tool");
      })
    );

    it.effect("ends the native program of an interrupted run", () =>
      Effect.gen(function* () {
        const root = yield* privateRoot("claude");
        const started = yield* Deferred.make<number>();

        const running = yield* Effect.forkChild(
          tools({ host: "claude", mode: "refresh", root }, announcing(started))
        );

        const signal = signalling(yield* Deferred.await(started));
        expect(signal()).toBe(true);
        yield* Fiber.interrupt(running);

        expect(signal).toThrow("ESRCH");
      })
    );
  });
});
