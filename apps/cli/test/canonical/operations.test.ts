import { type PATScope, operationCatalog } from "@fidy/server/client";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Option, Predicate, Schema, type Scope } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import {
  discoverOperations,
  formatOperationResult,
  invokeOperation,
} from "../../src/canonical/operations";
import type { CanonicalClientFactory } from "../../src/canonical/contract";
import { canonicalClientFactory } from "../../src/canonical/runtime";
import { CliFailure } from "../../src/credential/contract";
import { firstBearer, grantLifetimeMilliseconds, savedLogin } from "../support/pat";
import {
  adapterDetail,
  failureReason,
  jsonReply,
  makeCli,
  makeSource,
  makeWire,
} from "./canonical.test-fixture";

const id = "30000000-0000-4000-8000-000000000001";

const otherId = "30000000-0000-4000-8000-000000000002";

const everyScope: ReadonlyArray<PATScope> = ["read", "write", "dashboard"];

const trace = "0123456789abcdef0123456789abcdef";

const unmetered = "Información de llamadas canónicas no disponible; no se estima un saldo local.\n";

const traced = `Referencia de diagnóstico: ${trace}\n`;

const text = (value: unknown): string => JSON.stringify(value);

const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const refused = (reason: CliFailure["reason"]): Option.Option<string> => Option.some(reason);

const listCategories = ["categories", "listCategories"];

const listTransactions = ["transactions", "listTransactions"];

const deleteTransaction = ["transactions", "deleteTransaction", "--id", id];

const runBatch = ["operations", "executeAtomicBatch", "--input", "-"];

const lostTransport = (): Promise<Response> => Promise.reject(new Error(adapterDetail));

const createFlags = [
  "--amount",
  "9007199254740993.15",
  "--currency",
  "USD",
  "--direction",
  "outflow",
  "--occurred-at",
  "1970-01-01T00:00:00.000Z",
];

const createPayload = {
  money: { amount: "9007199254740993.15", currency: "USD" },
  direction: "outflow",
  occurredAt: "1970-01-01T00:00:00.000Z",
};

const replaceFlag = (name: string, value: string): ReadonlyArray<string> =>
  createFlags.with(createFlags.indexOf(name) + 1, value);

type BatchChild = Readonly<{ operation: string; input: Schema.Json }>;

const deletion = (transactionId: string): BatchChild => ({
  operation: "transactions.deleteTransaction",
  input: { params: { id: transactionId } },
});

const batchOf = (children: ReadonlyArray<BatchChild>): string =>
  text({
    payload: {
      calls: children.map((child, index) => ({
        callId: `40000000-0000-4000-8000-0000000000${index + 10}`,
        ...child,
      })),
    },
  });

it.effect("sends the same exact Money from flags and from JSON and prints it safely", () =>
  Effect.gen(function* () {
    const stored = {
      id,
      money: createPayload.money,
      direction: "outflow",
      categoryId: otherId,
      notes: "café \u001b[31m \u007f \u009b \u2028 \u202e \u2066 fin",
      occurredAt: createPayload.occurredAt,
      createdAt: "2026-02-28T23:59:59.999Z",
      revision: 0,
    };

    const reply = jsonReply({ body: { data: stored, next: [] }, status: 201 });
    const flags = makeCli({ reply, scopes: ["write"] });

    const structured = makeCli({
      reply,
      scopes: ["write"],
      input: Effect.succeed(text({ payload: createPayload })),
    });

    expect(yield* flags.run(["transactions", "createTransaction", ...createFlags])).toStrictEqual(
      Exit.succeed(false)
    );
    yield* structured.run(["transactions", "createTransaction", "--input", "movement.json"]);
    expect(structured.reads).toEqual(["movement.json"]);

    for (const cli of [flags, structured]) {
      expect(cli.sent.map(({ method, url, body }) => [method, url, decodeJson(body)])).toEqual([
        ["POST", "https://api.fidyapp.com/transactions", createPayload],
      ]);
      expect(cli.sent[0]?.headers.get("authorization")).toBe(`Bearer ${firstBearer}`);
      expect(cli.stdout()).toBe(
        `{"data":{"id":"${id}","money":{"amount":"9007199254740993.15","currency":"USD"},"direction":"outflow","categoryId":"${otherId}","notes":"café \\u001b[31m \\u007f \\u009b \\u2028 \\u202e \\u2066 fin","occurredAt":"1970-01-01T00:00:00.000Z","createdAt":"2026-02-28T23:59:59.999Z","revision":0},"next":[]}\n`
      );
    }
  })
);

it.effect("sends the same query string from flags and from JSON", () =>
  Effect.gen(function* () {
    const from = "2026-01-01T00:00:00.000Z";
    const flags = makeCli();

    const structured = makeCli({
      input: Effect.succeed(text({ query: { currency: "USD", from, amount: "12.5" } })),
    });

    yield* flags.run([
      ...listTransactions,
      "--amount",
      "12.5",
      "--from",
      from,
      "--currency",
      "USD",
    ]);
    yield* structured.run([...listTransactions, "--input", "-"]);

    const queries = [...flags.sent, ...structured.sent].map(({ url }) =>
      Object.fromEntries(new URL(url).searchParams)
    );

    const expected = { amount: "12.5", currency: "USD", from };
    expect(queries).toEqual([expected, expected]);
  })
);

it.effect("refuses invalid flags before any request or file read", () =>
  Effect.gen(function* () {
    const cli = makeCli({ scopes: ["write"] });

    const invalid = [
      [...createFlags, "--input", "-"],
      ["--input", "-", ...createFlags],
      [...createFlags, "--amount", "1"],
      [...createFlags, "--payload.category-id", id],
      [...createFlags, "--notes", "privado"],
      [...createFlags, "--unknown", "1"],
      [...createFlags.slice(2), "--amount=12.5"],
      [...createFlags, "--category-id"],
      createFlags.slice(2),
      [],
      replaceFlag("--amount", "12.345"),
      replaceFlag("--amount", "1e3"),
      replaceFlag("--amount", "0"),
      replaceFlag("--amount", "-1"),
      replaceFlag("--currency", "XXX"),
      replaceFlag("--direction", "sideways"),
      replaceFlag("--occurred-at", "2026-02-30T00:00:00.000Z"),
      [...createFlags, "--category-id", "food"],
    ];

    const exits = yield* Effect.forEach(invalid, (flags) =>
      cli.run(["transactions", "createTransaction", ...flags])
    );

    expect(exits.map(failureReason)).toStrictEqual(invalid.map(() => refused("InvalidInput")));
    expect([cli.sent, cli.reads, cli.stdout()]).toEqual([[], [], ""]);
  })
);

it.effect("refuses invalid structured input before a request", () =>
  Effect.gen(function* () {
    const outcome = Effect.fn(function* (
      args: ReadonlyArray<string>,
      input: Effect.Effect<string, CliFailure>
    ) {
      const cli = makeCli({ input });
      const reason = failureReason(yield* cli.run(args));
      expect([cli.sent, cli.stdout()]).toEqual([[], ""]);

      return { reason, reads: cli.reads };
    });

    const documents = [
      "not json",
      text({ query: { limit: "0" } }),
      text({ query: { limit: "101" } }),
      text({ query: {}, payload: {} }),
      text({ query: {}, responseMode: "response-only" }),
      text({ query: { unknown: "1" } }),
    ];

    expect(
      yield* Effect.forEach(documents, (document) =>
        outcome([...listTransactions, "--input", "-"], Effect.succeed(document))
      )
    ).toStrictEqual(documents.map(() => ({ reason: refused("InvalidInput"), reads: ["-"] })));

    const commands = [
      [...listCategories, "--input", "-"],
      [...listTransactions, "--input", "-", "--input", "-"],
      [...listTransactions, "--input"],
    ];

    expect(
      yield* Effect.forEach(commands, (args) => outcome(args, Effect.succeed(text({ query: {} }))))
    ).toStrictEqual(commands.map(() => ({ reason: refused("InvalidInput"), reads: [] })));

    const oversized = Effect.fail(
      new CliFailure({ reason: "InputTooLarge", cause: Option.none() })
    );

    expect(yield* outcome([...listTransactions, "--input", "-"], oversized)).toStrictEqual({
      reason: refused("InputTooLarge"),
      reads: ["-"],
    });
  })
);

const invoke = ({
  operation,
  scopes,
  clientFactory,
}: Readonly<{
  operation: string;
  scopes: ReadonlyArray<PATScope>;
  clientFactory: CanonicalClientFactory;
}>): Effect.Effect<Option.Option<string>, never, Scope.Scope> => {
  const { grant, bearer } = savedLogin();

  return invokeOperation({
    id: operation,
    input: {},
    credential: { bearer, grant: { ...grant, pat: { ...grant.pat, scopes } } },
    httpClient: HttpClient.make(() => Effect.die("unexpected request")),
    clientFactory,
    stderr: () => Effect.void,
    json: true,
  }).pipe(Effect.exit, Effect.map(failureReason));
};

it.effect("closes a defect inside the typed client as an uncertain result", () =>
  Effect.gen(function* () {
    const broken = (): Effect.Effect<never> => Effect.die(adapterDetail);

    const clientFactory: CanonicalClientFactory = () =>
      Effect.succeed({
        categories: { listCategories: broken },
        ingestion: { enableEmailForwarding: broken },
      });

    const reasons = yield* Effect.forEach(
      ["categories.listCategories", "ingestion.enableEmailForwarding"],
      (operation) => invoke({ operation, scopes: everyScope, clientFactory })
    );

    expect(reasons).toStrictEqual([refused("TransportUnavailable"), refused("MutationAmbiguous")]);
  })
);

const grantedIds = (scopes: ReadonlyArray<PATScope>): ReadonlyArray<string> =>
  operationCatalog.operations
    .filter(({ policy: { access } }) => {
      if (!Predicate.isTagged(access, "UserOwnedAgentScoped")) return false;

      return Predicate.isTagged(access.scope, "Operation")
        ? scopes.includes(access.scope.capability)
        : scopes.includes("write") || scopes.includes("dashboard");
    })
    .map((operation) => operation.id);

it.effect.each([
  [[], [], ["identity.getCurrentUser", "operations.executeAtomicBatch"]],
  [
    ["read"],
    ["categories.listCategories", "dashboard.getDashboard", "quota.getQuota"],
    ["transactions.createTransaction", "operations.executeAtomicBatch", "pats.listPATs"],
  ],
  [
    ["write"],
    ["transactions.createTransaction", "operations.executeAtomicBatch"],
    ["transactions.listTransactions", "dashboard.applyDashboardEdit", "pats.revokeAllPATs"],
  ],
  [
    ["dashboard"],
    ["dashboard.applyDashboardEdit", "operations.executeAtomicBatch"],
    [
      "dashboard.getDashboard",
      "transactions.deleteTransaction",
      "recovery.rotateBackupRecoveryCode",
    ],
  ],
] as const)(
  "discovers and invokes only what a grant of %j allows",
  ([scopes, included, excluded]) =>
    Effect.gen(function* () {
      const discovered = discoverOperations(scopes).map((operation) => operation.id);
      expect(discovered).toEqual(grantedIds(scopes));
      expect(discovered).toEqual(expect.arrayContaining([...included]));

      const absent = operationCatalog.operations
        .map((operation): string => operation.id)
        .filter((operation) => !grantedIds(scopes).includes(operation));

      expect(absent).toEqual(expect.arrayContaining([...excluded]));

      const reasons = yield* Effect.forEach([...absent, "categories.unknown"], (operation) =>
        invoke({ operation, scopes, clientFactory: () => Effect.die("unexpected client") })
      );

      expect(reasons).toStrictEqual(
        [...absent, "unknown"].map(() => refused("OperationUnavailable"))
      );
    })
);

const OperationHelp = Schema.Struct({
  id: Schema.String,
  requiresInput: Schema.Boolean,
  flags: Schema.Array(Schema.Unknown),
  structured: Schema.Unknown,
  flagHelp: Schema.String,
  input: Schema.Unknown,
});

const decodeHelp = Schema.decodeEffect(Schema.fromJsonString(OperationHelp));

const decodeCommands = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ commands: Schema.Array(OperationHelp) }))
);

it.effect("prints discovery and operation help for the grant without a request", () =>
  Effect.gen(function* () {
    const listing = makeCli({ scopes: ["dashboard"] });
    expect(yield* listing.run(["commands"])).toStrictEqual(Exit.succeed(false));
    expect((yield* decodeCommands(listing.stdout())).commands.map(({ id: name }) => name)).toEqual([
      "dashboard.initializeDashboard",
      "dashboard.applyDashboardEdit",
      "operations.executeAtomicBatch",
    ]);

    const readable = makeCli({ scopes: ["dashboard"], json: false });
    yield* readable.run(["--help"]);
    expect(readable.stdout()).toContain("\ndashboard initializeDashboard — ");

    const nested = makeCli();
    yield* nested.run(["transactions", "getTransaction", "--help"]);
    const help = yield* decodeHelp(nested.stdout());
    expect(help).toMatchObject({
      id: "transactions.getTransaction",
      requiresInput: true,
      flags: [{ name: "id", path: ["params", "id"], required: true }],
      input: { schema: { properties: { params: { properties: { id: {} } } } } },
    });

    const plain = makeCli();
    yield* plain.run([...listCategories, "--help"]);
    expect((yield* decodeHelp(plain.stdout())).requiresInput).toBe(false);
    expect([listing, readable, nested, plain].flatMap((cli) => cli.sent)).toEqual([]);
  })
);

it.effect("describes a batch by exactly the child mutations of the grant", () =>
  Effect.gen(function* () {
    const mentioned = Effect.fn(function* (scopes: ReadonlyArray<PATScope>) {
      const cli = makeCli({ scopes });
      yield* cli.run(["operations", "executeAtomicBatch", "--help"]);
      const help = yield* decodeHelp(cli.stdout());
      expect(help.flags).toEqual([]);
      expect(help.structured).toEqual([{ path: ["payload", "calls"], required: true }]);
      expect(help.flagHelp).toContain("--input");
      const input = text(help.input);

      return operationCatalog.operations
        .map((operation): string => operation.id)
        .filter((operation) => input.includes(`"${operation}"`));
    });

    expect(yield* mentioned(["read", "dashboard"])).toEqual([
      "dashboard.initializeDashboard",
      "dashboard.applyDashboardEdit",
    ]);
    expect(yield* mentioned(["write"])).toEqual(
      grantedIds(["write"]).filter((operation) => operation !== "operations.executeAtomicBatch")
    );
  })
);

it.effect("sends a batch of up to twelve long children once and prints its correlation", () =>
  Effect.gen(function* () {
    const envelope = text({
      data: {
        results: [id, otherId].map((transactionId, index) => ({
          callId: `40000000-0000-4000-8000-0000000000${11 - index}`,
          operation: "transactions.deleteTransaction",
          output: { data: transactionId, next: [] },
        })),
      },
      next: [],
    });

    const input = batchOf([
      ...Array.from({ length: 11 }, () => ({
        operation: "transactions.createTransaction",
        input: { payload: { ...createPayload, notes: "€".repeat(500) } },
      })),
      deletion(id),
    ]);

    expect(new TextEncoder().encode(input).byteLength).toBeGreaterThan(16_384);

    const cli = makeCli({
      reply: jsonReply({ body: envelope }),
      scopes: ["write"],
      input: Effect.succeed(input),
    });

    expect(yield* cli.run(runBatch)).toStrictEqual(Exit.succeed(false));
    expect(cli.sent.map(({ method, url }) => [method, url])).toEqual([
      ["POST", "https://api.fidyapp.com/operations/atomic-batch"],
    ]);
    expect({ payload: decodeJson(cli.sent[0]?.body ?? "") }).toEqual(decodeJson(input));
    expect(cli.stdout()).toBe(`${envelope}\n`);
    expect(cli.stderr()).toBe(unmetered);
  })
);

it.effect("refuses invalid batches, and children outside the grant, before a request", () =>
  Effect.gen(function* () {
    const invalid = [
      text({}),
      text({ payload: {} }),
      batchOf([]),
      text({ payload: { calls: [{ callId: "first", ...deletion(id) }] } }),
      batchOf(Array.from({ length: 13 }, () => deletion(id))),
      batchOf([deletion(id), { operation: "categories.listCategories", input: {} }]),
      batchOf([deletion(id), { operation: "operations.executeAtomicBatch", input: {} }]),
      batchOf([deletion(id), { operation: "recovery.rotateBackupRecoveryCode", input: {} }]),
      batchOf([deletion(id), { operation: "pats.revokeAllPATs", input: {} }]),
      batchOf([
        deletion(id),
        {
          operation: "transactions.createTransaction",
          input: { payload: { ...createPayload, money: { amount: "1.234", currency: "USD" } } },
        },
      ]),
    ];

    const outcome = Effect.fn(function* (input: string, scopes: ReadonlyArray<PATScope>) {
      const cli = makeCli({ scopes, input: Effect.succeed(input) });
      const reason = failureReason(yield* cli.run(runBatch));
      expect([cli.sent, cli.stdout()]).toEqual([[], ""]);

      return reason;
    });

    expect(yield* Effect.forEach(invalid, (input) => outcome(input, everyScope))).toStrictEqual(
      invalid.map(() => refused("InvalidInput"))
    );

    const initialize = { operation: "dashboard.initializeDashboard", input: {} };

    const foreign = [
      [deletion(id), initialize],
      [initialize, deletion(id)],
    ];

    expect(
      yield* Effect.forEach(foreign, (children) => outcome(batchOf(children), ["write"]))
    ).toStrictEqual(foreign.map(() => refused("OperationUnavailable")));
  })
);

it.effect("claims that a batch was not committed only when the server names the failed child", () =>
  Effect.gen(function* () {
    const reject = Effect.fn(function* (
      code: string,
      status: number,
      child: Partial<
        Readonly<{ failedCallIndex: number; operation: string; fields: ReadonlyArray<string> }>
      >
    ) {
      const envelope = text({ error: { code, message: "Refused.", ...child }, next: [] });

      const cli = makeCli({
        reply: jsonReply({ body: envelope, status, headers: { "fidy-trace-id": trace } }),
        scopes: ["write"],
        input: Effect.succeed(batchOf([deletion(id), deletion(otherId)])),
      });

      const exit = yield* cli.run(runBatch);

      return { exit, printed: cli.stdout() === `${envelope}\n`, output: cli.stdout(), cli };
    });

    const named = { operation: "transactions.deleteTransaction", fields: [] };
    const rejected = yield* reject("unavailable", 400, { failedCallIndex: 0, ...named });
    expect([rejected.exit, rejected.printed]).toStrictEqual([Exit.succeed(true), true]);
    expect(rejected.cli.stderr()).toBe(
      `${unmetered}El lote fue rechazado; sus cambios de dominio no se confirmaron. La evidencia de rechazo del servidor puede conservarse. Revisa el hijo indicado y sus permisos antes de enviar un lote corregido.\n${traced}`
    );

    const unnamed = yield* reject("scope_missing", 403, {});
    expect([unnamed.exit, unnamed.printed]).toStrictEqual([Exit.succeed(true), true]);
    expect(unnamed.cli.stderr()).toBe(`${unmetered}${traced}`);

    const ambiguous = yield* reject("unavailable", 503, {});
    expect(failureReason(ambiguous.exit)).toStrictEqual(refused("MutationAmbiguous"));
    expect([ambiguous.output, ambiguous.cli.stderr()]).toEqual(["", traced]);
  })
);

it.effect(
  "treats every unusable response as ambiguous for mutations and unavailable for queries",
  () =>
    Effect.gen(function* () {
      const emptyList = '{"data":[],"next":[]}';
      const responseLimit = 1_048_576;

      const unusable = [
        jsonReply({ body: "<html>" }),
        jsonReply({ body: {}, status: 503 }),
        jsonReply({ body: { data: 7, next: [] } }),
        jsonReply({ body: {}, status: 302, headers: { location: "https://evil.example" } }),
        jsonReply({ body: emptyList.padEnd(responseLimit + 1) }),
        jsonReply({ body: { data: [], next: [{ tool: "unknown.operation", hint: "Try it." }] } }),
        lostTransport,
      ];

      const outcomes = yield* Effect.forEach(unusable, (reply) =>
        Effect.gen(function* () {
          const query = makeCli({ reply });
          const mutation = makeCli({ reply, scopes: ["write"] });

          const reasons = [
            yield* query.run(listCategories),
            yield* mutation.run(deleteTransaction),
          ];

          return {
            reasons: reasons.map(failureReason),
            requests: [query.sent.length, mutation.sent.length],
            output: [query.stdout(), query.stderr(), mutation.stdout(), mutation.stderr()],
          };
        })
      );

      expect(outcomes).toStrictEqual(
        unusable.map(() => ({
          reasons: [refused("TransportUnavailable"), refused("MutationAmbiguous")],
          requests: [1, 1],
          output: ["", "", "", ""],
        }))
      );

      const largest = makeCli({ reply: jsonReply({ body: emptyList.padEnd(responseLimit) }) });
      expect(yield* largest.run(listCategories)).toStrictEqual(Exit.succeed(false));
      expect(largest.stdout()).toBe(`${emptyList}\n`);
    })
);

it.effect.each([
  ["a mutation at its deadline", ["write"], deleteTransaction, "deadline", "MutationAmbiguous"],
  ["an interrupted mutation", ["write"], deleteTransaction, "interruption", "warned"],
  ["an interrupted query", ["read"], listCategories, "interruption", "silent"],
] as const)("cancels the pending response of %s", ([, scopes, args, ending, expected]) =>
  Effect.gen(function* () {
    const source = makeSource({ end: "hold" });
    const cli = makeCli({ reply: () => new Response(source.stream), scopes });
    const fiber = yield* Effect.forkChild(cli.run(args));
    yield* Deferred.await(source.waiting);
    yield* ending === "deadline" ? TestClock.adjust("15 seconds") : Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);

    expect(Exit.hasInterrupts(exit)).toBe(ending === "interruption");
    expect(Exit.isSuccess(exit) ? failureReason(exit.value) : Option.none()).toStrictEqual(
      ending === "deadline" ? refused(expected) : Option.none()
    );
    expect([source.cancels(), source.stream.locked, cli.sent.length]).toEqual([1, false, 1]);
    expect(cli.stdout()).toBe("");

    const warning =
      '{"code":"MutationAmbiguous","message":"No se puede confirmar el resultado de la mutación: el servidor puede haber confirmado cambios. No repitas la solicitud a ciegas. Inspecciona el estado actual o sigue únicamente el protocolo de reintento seguro explícito de la operación. No se reintenta automáticamente."}\n';

    expect(cli.stderr()).toBe(expected === "warned" ? warning : "");
  })
);

const metered = {
  "fidy-canonical-allowance": "canonical_call",
  "fidy-canonical-limit": "50",
  "fidy-canonical-remaining": "37",
  "fidy-canonical-reset": "2026-12-01T05:00:00.000Z",
};

const uncapped = {
  ...metered,
  "fidy-canonical-limit": "uncapped",
  "fidy-canonical-remaining": "uncapped",
};

const counter =
  "37 de 50 llamadas canónicas restantes, compartidas por todos tus PAT. Reinicio: 2026-12-01T05:00:00.000Z (UTC).\n";

const unlimited =
  "El servidor indica acceso sin medidor comercial mensual; siguen aplicando las protecciones de solicitudes y seguridad.\n";

const waiting = (seconds: number): string =>
  `El servidor indica esperar ${seconds} segundos; no se reintenta automáticamente.\n`;

const protection =
  "Es una protección de solicitudes o seguridad, no agotamiento del cupo comercial. Respeta Retry-After cuando esté disponible.\n";

const consent = "Revisa y restaura el Consentimiento en la aplicación web antes de continuar.\n";

const failures: ReadonlyArray<
  Readonly<{
    status: number;
    error: Readonly<Record<string, string | number>>;
    headers: Readonly<Record<string, string>>;
    advice: string;
  }>
> = [
  {
    status: 429,
    error: {
      code: "quota_exhausted",
      allowance: "canonical_call",
      resetsAt: "2026-12-01T05:00:00.000Z",
    },
    headers: metered,
    advice: `${counter}La capacidad sigue siendo Free; espera el reinicio exacto indicado por el servidor o revisa las siguientes operaciones permitidas. No se reintenta automáticamente.\n`,
  },
  {
    status: 429,
    error: { code: "rate_limited", retryAfterSeconds: 12 },
    headers: { ...uncapped, "retry-after": "12" },
    advice: `${unlimited}${waiting(12)}${protection}`,
  },
  {
    status: 429,
    error: { code: "rate_limited" },
    headers: { ...metered, "fidy-canonical-remaining": "51", "x-private": "server detail" },
    advice: `${unmetered}${protection}`,
  },
  {
    status: 402,
    error: { code: "paywall_required" },
    headers: metered,
    advice: `${counter}Esta capacidad requiere Pro; revisa las siguientes operaciones permitidas.\n`,
  },
  {
    status: 401,
    error: { code: "unauthenticated" },
    headers: { ...metered, "fidy-trace-id": trace },
    advice: `${counter}${traced}El acceso puede estar vencido o revocado. Revisa fidy status y el permiso en la web; usa logout y login si necesitas otro permiso.\n`,
  },
  {
    status: 403,
    error: { code: "user_action_required" },
    headers: { "retry-after": "Thu, 01 Jan 1970 00:01:30 GMT" },
    advice: `${unmetered}${waiting(90)}${consent}`,
  },
  {
    status: 403,
    error: { code: "consent_required" },
    headers: { "fidy-trace-id": `${trace}ff` },
    advice: `${unmetered}${consent}`,
  },
];

it.effect("prints a declared failure unchanged with its own advice and never retries", () =>
  Effect.gen(function* () {
    const outcomes = yield* Effect.forEach(failures, ({ status, error, headers }) =>
      Effect.gen(function* () {
        const { code, ...details } = error;
        const envelope = text({ error: { code, message: "Refused.", ...details }, next: [] });
        const cli = makeCli({ reply: jsonReply({ body: envelope, status, headers }) });
        const exit = yield* cli.run(listCategories);
        expect(cli.stdout()).toBe(`${envelope}\n`);

        return { exit, requests: cli.sent.length, advice: cli.stderr() };
      })
    );

    expect(outcomes).toStrictEqual(
      failures.map(({ advice }) => ({ exit: Exit.succeed(true), requests: 1, advice }))
    );
  })
);

it.effect("shows the allowance and only the permitted suggestions of a successful call", () =>
  Effect.gen(function* () {
    const envelope = text({
      data: [{ id, label: "Mercado" }],
      next: [
        { tool: "dashboard.initializeDashboard", hint: "Set it up." },
        { tool: "transactions.listTransactions", args: { query: {} }, hint: "See \u009b history." },
      ],
    });

    const cli = makeCli({
      reply: jsonReply({ body: envelope, headers: { ...metered, "fidy-trace-id": trace } }),
    });

    expect(yield* cli.run(listCategories)).toStrictEqual(Exit.succeed(false));
    expect(cli.stdout()).toBe(`${envelope.replace("\u009b", "\\u009b")}\n`);
    expect(cli.stderr()).toBe(
      `${counter}"Posible siguiente operación: fidy transactions listTransactions. See \\u009b history. Los argumentos sugeridos son parciales; revisa --help. No se ejecuta automáticamente."\n`
    );
    expect(cli.sent.map(({ url }) => url)).toEqual(["https://api.fidyapp.com/categories"]);
  })
);

it.effect("shows the diagnostic reference of an undecodable response but no malformed one", () =>
  Effect.gen(function* () {
    const shown = yield* Effect.forEach([trace, `${trace}ff`], (reference) => {
      const cli = makeCli({
        reply: jsonReply({ body: "<html>", headers: { "fidy-trace-id": reference } }),
      });

      return cli.run(listCategories).pipe(Effect.map(() => cli.stderr()));
    });

    expect(shown).toEqual([traced, ""]);
  })
);

it("titles readable results by their outcome and keeps JSON results bare", () => {
  const result = {
    envelope: { data: "1\u202e" },
    retryAfterSeconds: Option.none(),
    allowance: Option.none(),
    traceId: Option.none(),
  };

  expect(
    [
      { result: { ...result, failed: false }, json: false },
      { result: { ...result, failed: true }, json: false },
      { result: { ...result, failed: true }, json: true },
    ].map(formatOperationResult)
  ).toEqual([
    'Resultado de la operación:\n{"data":"1\\u202e"}\n',
    'La operación devolvió un fallo:\n{"data":"1\\u202e"}\n',
    '{"data":"1\\u202e"}\n',
  ]);
});

it.effect("requires a saved login that has not reached its exact expiration", () =>
  Effect.gen(function* () {
    const absent = makeCli({ saved: Option.none() });
    expect(failureReason(yield* absent.run(listCategories))).toStrictEqual(
      refused("LoginRequired")
    );

    const cli = makeCli();
    yield* TestClock.setTime(grantLifetimeMilliseconds - 1);
    expect(yield* cli.run(listCategories)).toStrictEqual(Exit.succeed(false));
    yield* TestClock.setTime(grantLifetimeMilliseconds);
    expect(failureReason(yield* cli.run(listCategories))).toStrictEqual(refused("Expired"));
    expect([absent.sent.length, cli.sent.length]).toEqual([0, 1]);
  })
);

it.effect("refuses invalid path, query and payload fields inside the typed client", () =>
  Effect.gen(function* () {
    const wire = makeWire(jsonReply());

    const client = yield* canonicalClientFactory({
      httpClient: yield* HttpClient.HttpClient.pipe(Effect.provideContext(wire.context)),
      credential: savedLogin(),
      captureRetry: () => {},
      captureAllowance: () => {},
      captureTrace: () => {},
    });

    const parts = { params: {}, query: {}, payload: {}, headers: {} };

    const exits = yield* Effect.forEach(
      [
        client.transactions?.getTransaction?.({ ...parts, params: { id: "not-an-id" } }),
        client.transactions?.listTransactions?.({ ...parts, query: { currency: "XXX" } }),
        client.transactions?.createTransaction?.({ ...parts, payload: { direction: "outflow" } }),
      ],
      (call) => Effect.exit(call ?? Effect.succeed("missing"))
    ).pipe(Effect.provideContext(wire.context));

    expect(exits.map(Exit.isFailure)).toEqual([true, true, true]);
    expect(wire.sent).toEqual([]);
  })
);
