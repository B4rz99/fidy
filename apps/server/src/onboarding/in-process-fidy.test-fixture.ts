import { type Cause, Clock, Config, Effect, Option, Predicate, Schema, type Scope } from "effect";
import type { Miniflare } from "miniflare";
import { vi } from "vitest";
import { HostedProviderControl } from "~/agent/provider.test-fixture";
import { BrowserOidcFixture } from "~/directory/oidc.test-fixture";
import { ProactivityDeliveryWorkflow } from "~/insights/insights-runtime";
import { ConnectionSynchronizationWorkflow } from "~/connections/connections-runtime";
import financialClient from "~/test-support/financial-client.test-fixture";
import { FixtureLedger } from "~/test-support/fixture-ledger.test-fixture";
import {
  InProcessNamespace,
  type InProcessObject,
} from "~/test-support/in-process-objects.test-fixture";
import {
  Directory,
  Erasure,
  Maintenance,
  Pricing,
  UserStore,
} from "~/test-support/settled-worker.test-fixture";
import { native, userStoreImageVariable } from "~/test-support/user-store.test-fixture";
import coreWorker from "~/workers/core-worker";
import publicWorker from "~/workers/public-worker";

type CoreEnvironment = ConstructorParameters<typeof UserStore>[1] &
  ConstructorParameters<typeof Directory>[1] &
  ConstructorParameters<typeof Erasure>[1] &
  ConstructorParameters<typeof Maintenance>[1] &
  ConstructorParameters<typeof Pricing>[1] &
  ConstructorParameters<typeof ProactivityDeliveryWorkflow>[1] &
  Parameters<typeof coreWorker.queue>[1] &
  Readonly<{ CONNECTION_FIXTURE: DurableObjectNamespace }>;

type ProviderEnvironment = ConstructorParameters<typeof HostedProviderControl>[1] &
  ConstructorParameters<typeof BrowserOidcFixture>[1];

const holds =
  <Value>(property: string) =>
  (candidate: unknown): candidate is Value =>
    Predicate.hasProperty(candidate, property);

const coreEnvironment = Schema.decodeUnknownSync(
  Schema.declare(holds<CoreEnvironment>("USER_STORE"))
);

const providerEnvironment = Schema.decodeUnknownSync(
  Schema.declare(holds<ProviderEnvironment>("LEDGER"))
);

const localRuntime = Schema.decodeUnknownSync(Schema.declare(holds<Miniflare>("dispatchFetch")));

const messageBatch = Schema.decodeUnknownSync(
  Schema.declare(holds<MessageBatch<unknown>>("messages"))
);

const workflowStep = Schema.decodeUnknownSync(Schema.declare(holds<WorkflowStep>("do")));

type WorkflowStep = Parameters<ProactivityDeliveryWorkflow["run"]>[1];

const fetcher = Schema.decodeUnknownSync(Schema.declare(holds<Fetcher>("fetch")));

const objectState = Schema.decodeUnknownSync(Schema.declare(holds<DurableObjectState>("storage")));

const proactivityEvent = Schema.decodeUnknownSync(
  Schema.declare(holds<Parameters<ProactivityDeliveryWorkflow["run"]>[0]>("payload"))
);

const synchronizationEvent = Schema.decodeUnknownSync(
  Schema.declare(holds<Parameters<ConnectionSynchronizationWorkflow["run"]>[0]>("payload"))
);

export const keyValueStorage = (state: DurableObjectState): DurableObjectState => {
  const entries = new Map<string, unknown>();

  Object.assign(state.storage, {
    get: (key: string) => Promise.resolve(entries.get(key)),
    put: (key: string, value: unknown) =>
      Promise.resolve(entries.set(key, value)).then(() => undefined),
    delete: (key: string) => Promise.resolve(entries.delete(key)),
    list: () =>
      Promise.resolve(new Map([...entries].sort(([left], [right]) => left.localeCompare(right)))),
  });

  return state;
};

class Ledger extends FixtureLedger {
  constructor(...[state, environment]: ConstructorParameters<typeof FixtureLedger>) {
    super(keyValueStorage(state), environment);
  }
}

const image = Effect.runSync(
  Config.String(userStoreImageVariable).pipe(
    Effect.flatMap((path) => Effect.tryPromise(() => Bun.file(path).text())),
    Effect.orDie,
    Effect.cached
  )
);

const portfolio = "123456789012345";

const template = (name: string, body: string): string =>
  JSON.stringify({ name, language: "es", approval: "approved", body });

const configuration = {
  BROWSER_ORIGIN: "https://app.fidyapp.com",
  CF_VERSION_METADATA: { id: "local" },
  SQLITE_STORE_CAPACITY_BYTES: "1000000000",
  KAPSO_API_KEY: "test-kapso-key",
  KAPSO_WEBHOOK_SECRET: "test-kapso-secret",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: portfolio,
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "987654321012345",
  OPENAI_API_KEY: "fixture-openai",
  HOSTED_AI_MODEL: "gpt-6-luna",
  PROACTIVITY_ENABLED: "enabled",
  GOOGLE_CLIENT_ID: "test-browser-client",
  GOOGLE_CLIENT_SECRET: "local-provider-fixture",
  GOOGLE_REDIRECT_URI: "https://api.fidyapp.com/providers/google/callback",
  MICROSOFT_CLIENT_ID: "test-browser-client",
  MICROSOFT_CLIENT_SECRET: "local-provider-fixture",
  MICROSOFT_REDIRECT_URI: "https://api.fidyapp.com/providers/microsoft/callback",
  RESEND_API_KEY: "fixture-resend-key",
  PROACTIVITY_TEMPLATE_JSON: template("fidy_reminder", "Fidy te avisa: {{1}} Más en Fidy."),
  WEEKLY_QUESTION_TEMPLATE_JSON: template(
    "fidy_weekly_question",
    "Fidy te avisa: {{1}} Más en Fidy."
  ),
  WEEKLY_SUMMARY_TEMPLATE_JSON: template(
    "fidy_weekly_summary",
    "Tu resumen semanal: {{1}} Consulta tus movimientos en Fidy."
  ),
  NOTICE_TEMPLATES_JSON: JSON.stringify({
    ProviderLinkReminder: {
      name: "fidy_provider_link_reminder",
      language: "es",
      approval: "approved",
      body: "Tu periodo de prueba de Fidy está por terminar. Entra a app.fidyapp.com y vincula Google o Microsoft para recuperar tu cuenta de Fidy si cambias o pierdes tu WhatsApp.",
    },
    GmailForwardingVerified: {
      name: "fidy_gmail_forwarding_verified",
      language: "es",
      approval: "approved",
      body: "Confirmé la verificación de Gmail. Ahora crea el filtro de tus bancos con el paso 2 de la guía: https://docs.fidyapp.com/correo/gmail",
    },
  }),
} as const;

const queueNames = [
  "HOSTED_WHATSAPP_QUEUE",
  "WEEKLY_DELIVERY_QUEUE",
  "CONNECTION_SYNCHRONIZATION_QUEUE",
  "BILLING_COLLECTION_QUEUE",
  "BROWSER_PAIRING_EMAIL_QUEUE",
] as const;

type QueueName = (typeof queueNames)[number];

type Namespace = InProcessNamespace<CoreEnvironment>;

type WorkflowRun = (instanceId: string, payload: unknown) => Promise<void>;

class InlineWorkflow {
  private readonly started = new Set<string>();
  private readonly run: WorkflowRun;
  constructor(run: WorkflowRun) {
    this.run = run;
  }
  create({ id, params }: Readonly<{ id: string; params: unknown }>): Promise<void> {
    if (this.started.has(id)) return Promise.reject(new Error("instance.already_exists"));
    this.started.add(id);

    return this.run(id, params);
  }
}

class InlineQueue {
  readonly messages: Array<unknown> = [];
  send(message: unknown): Promise<void> {
    this.messages.push(message);

    return Promise.resolve();
  }
}

const isStepWork = Schema.is(
  Schema.declare((candidate: unknown): candidate is () => Promise<Schema.Json> =>
    Predicate.isFunction(candidate)
  )
);

const inlineStep = workflowStep({
  do: (...step: ReadonlyArray<unknown>): Promise<Schema.Json> => {
    const work = step.at(-1);

    return isStepWork(work) ? work() : Promise.reject(new Error("A Workflow step needs its work"));
  },
  sleep: () => Promise.resolve(),
  sleepUntil: () => Promise.resolve(),
});

const executionContext = Schema.decodeUnknownSync(
  Schema.declare(holds<ExecutionContext>("waitUntil"))
)({ waitUntil: () => undefined });

type Rows = ReadonlyArray<Record<string, SqlStorageValue>>;

export type FidyObject = Readonly<{
  fetch: InProcessObject<CoreEnvironment>["fetch"];
  rows: (sql: string, ...bindings: ReadonlyArray<SqlStorageValue>) => Rows;
  alarm: Effect.Effect<void, Cause.UnknownError>;
  scheduledAlarm: Effect.Effect<Option.Option<number>>;
  settled: Effect.Effect<void>;
}>;

const objectOf = (object: InProcessObject<CoreEnvironment>): FidyObject => ({
  fetch: (input, init) => object.fetch(input, init),
  rows: (sql, ...bindings) => object.storage.sql.exec(sql, ...bindings).toArray(),
  alarm: Effect.tryPromise(() => object.runAlarm()),
  scheduledAlarm: native(() => object.storage.getAlarm()).pipe(Effect.map(Option.fromNullOr)),
  settled: native(() => object.settled()),
});

export type Fidy = Readonly<{
  runtime: Miniflare;
  directory: FidyObject;
  user: (id: string) => FidyObject;
  provider: Pick<HostedProviderControl, "fetch">;
  queued: (queue: QueueName) => ReadonlyArray<unknown>;
  drain: (queue: QueueName) => Effect.Effect<void>;
  advance: (milliseconds: number) => Effect.Effect<void>;
}>;

type Overrides = Partial<
  Readonly<{
    userSchema: "migrated" | "copied";
    UserStore: ConstructorParameters<typeof InProcessNamespace<CoreEnvironment>>[0];
    bindings: Readonly<Record<string, string | InProcessNamespace<{}>>>;
  }>
>;

type Providers = Pick<Fidy, "provider"> &
  Readonly<{ fetch: (request: Request) => Promise<Response> }>;

const openProviders = (): Providers => {
  const environment = providerEnvironment({
    LEDGER: new InProcessNamespace(Ledger, () => ({})),
    APPLE_PUBLIC_KEY: {},
  });

  const controls = new InProcessNamespace(HostedProviderControl, () => environment);

  const provider = new HostedProviderControl(
    objectState(controls.getByName("provider")),
    environment
  );

  const oidc = new BrowserOidcFixture(executionContext, environment);
  const hosted = new Set(["api.openai.com", "api.kapso.ai"]);

  return {
    provider,
    fetch: (request) =>
      hosted.has(new URL(request.url).hostname) ? provider.fetch(request) : oidc.fetch(request),
  };
};

type OpenCore = Readonly<{
  bindings: CoreEnvironment;
  namespaces: ReadonlyMap<string, Namespace>;
  queues: ReadonlyMap<string, InlineQueue>;
}>;

const openCore = (storeImage: string, overrides: Overrides): OpenCore => {
  const environment = (): CoreEnvironment => bindings;
  const queues = new Map(queueNames.map((name) => [name, new InlineQueue()]));

  const namespaces = new Map([
    [
      "USER_STORE",
      new InProcessNamespace(
        overrides.UserStore ?? UserStore,
        environment,
        overrides.userSchema ?? "copied"
      ),
    ],
    ["DIRECTORY", new InProcessNamespace<CoreEnvironment>(Directory, environment, "copied")],
    ["ERASURE", new InProcessNamespace<CoreEnvironment>(Erasure, environment)],
    ["MAINTENANCE", new InProcessNamespace<CoreEnvironment>(Maintenance, environment)],
    ["PRICING", new InProcessNamespace<CoreEnvironment>(Pricing, environment)],
  ]);

  const proactivity = new InlineWorkflow((instanceId, payload) =>
    new ProactivityDeliveryWorkflow(executionContext, bindings).run(
      proactivityEvent({ instanceId, payload }),
      inlineStep
    )
  );

  const synchronization = new InlineWorkflow((instanceId, payload) =>
    new ConnectionSynchronizationWorkflow(executionContext, bindings).run(
      synchronizationEvent({ instanceId, payload }),
      inlineStep
    )
  );

  const bindings: CoreEnvironment = coreEnvironment({
    ...configuration,
    ...Object.fromEntries(namespaces),
    ...Object.fromEntries(queues),
    FIXTURE_USER_STORE_IMAGE: storeImage,
    CONNECTION_SYNCHRONIZATION_QUEUE_NAME: "CONNECTION_SYNCHRONIZATION_QUEUE",
    WEEKLY_DELIVERY_WORKFLOW: proactivity,
    CONNECTION_SYNCHRONIZATION_WORKFLOW: synchronization,
    ...overrides.bindings,
  });

  return { bindings, namespaces, queues };
};

const replaceGlobals = Effect.fn(function* (providers: Providers) {
  const now = yield* Clock.currentTimeMillis;

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      vi.useFakeTimers({ toFake: ["Date"], now });
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
        providers.fetch(new Request(input, init))
      );
    }),
    () =>
      Effect.sync(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      })
  );
});

const present = <Key, Value>(entries: ReadonlyMap<Key, Value>, key: Key): Value =>
  Option.getOrThrowWith(
    Option.fromUndefinedOr(entries.get(key)),
    () => new Error("Missing in-process binding " + String(key))
  );

const drainInto =
  (queue: InlineQueue, name: string, bindings: CoreEnvironment): (() => Promise<void>) =>
  () =>
    coreWorker.queue(
      messageBatch({
        queue: name,
        messages: queue.messages.splice(0).map((body, index) => ({
          id: String(index),
          body,
          attempts: 1,
          ack: () => undefined,
          retry: () => queue.send(body),
        })),
      }),
      bindings
    );

export const openFidy = Effect.fn(function* (overrides: Overrides = {}) {
  const { bindings, namespaces, queues } = openCore(yield* image, overrides);
  const providers = openProviders();
  yield* replaceGlobals(providers);

  const dispatchFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    publicWorker.fetch(new Request(input, init), {
      ...bindings,
      LOCAL_CANONICAL_READ_BEARER: "",
      PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
      CORE: {
        fetch: (request, options) => coreWorker.fetch(new Request(request, options), bindings),
      },
    });

  const ingress = fetcher({ fetch: dispatchFetch });

  const named = (binding: string, name: string): FidyObject =>
    objectOf(present(namespaces, binding).getByName(name));

  const queueNamed = (name: QueueName): InlineQueue => present(queues, name);

  const fidy: Fidy = {
    runtime: localRuntime({
      dispatchFetch,
      getWorker: (name: string) =>
        Promise.resolve({
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            name === "core"
              ? coreWorker.fetch(new Request(input, init), bindings)
              : financialClient.fetch(new Request(input, init), { INGRESS: ingress }),
        }),
      unsafeGetDurableObjectStorage: (_worker: string, owner: string, { name }: { name: string }) =>
        Promise.resolve({
          exec: (sql: string, ...values: ReadonlyArray<SqlStorageValue>) =>
            Promise.resolve().then(() =>
              named(owner === "UserStore" ? "USER_STORE" : owner.toUpperCase(), name).rows(
                sql,
                ...values
              )
            ),
        }),
      getDurableObjectNamespace: (binding: string) => Promise.resolve(present(namespaces, binding)),
    }),
    directory: named("DIRECTORY", "directory-v1"),
    user: (id) => named("USER_STORE", id),
    provider: providers.provider,
    queued: (name) => queueNamed(name).messages,
    drain: (name) => native(drainInto(queueNamed(name), name, bindings)),
    advance: (milliseconds) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        vi.setSystemTime(now + milliseconds);
      }),
  };

  return fidy;
}) satisfies (overrides?: Overrides) => Effect.Effect<Fidy, never, Scope.Scope>;
