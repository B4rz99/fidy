import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { Clock, Effect, Option } from "effect";
import { directoryName } from "~/directory/directory-contract";
import { browserOrigins } from "~/runtime/runtime-contract";
import { ProviderState } from "~/subscription/wompi-cancellation.test-fixture";
import coreWorker, {
  Directory,
  Erasure,
  Maintenance,
  StatementExtractionWorkflowV1,
  UserStore,
} from "~/workers/core-worker";
import emailWorker from "~/workers/email-worker";
import publicWorker from "~/workers/public-worker";
import {
  InProcessNamespace,
  type InProcessObject,
  isDurableObjectNamespace,
} from "~/test-support/in-process-objects.test-fixture";
import { type MemoryBucket, memoryBucket, standIn } from "./memory-bucket.test-fixture";

export const kapsoWebhookSecret = "callback-fixture-secret";

export const portfolio = "123456789012345";

const maximumRetries = 3;

const commitLength = 40;

const bound = <Environment>(
  namespace: InProcessNamespace<Environment>
): InProcessNamespace<Environment> & DurableObjectNamespace => {
  if (isDurableObjectNamespace(namespace)) return namespace;

  throw new Error("The in-process namespace did not open");
};

type QueuedMessage = Readonly<{ queue: string; body: unknown; attempts: number }>;

type Environment = Parameters<typeof coreWorker.fetch>[1] &
  ConstructorParameters<typeof UserStore>[1] &
  ConstructorParameters<typeof Directory>[1] &
  ConstructorParameters<typeof Maintenance>[1] &
  ConstructorParameters<typeof Erasure>[1];

const immediateStep = standIn<WorkflowStep>({
  do: <Value>(
    _name: string,
    { retries }: WorkflowStepConfig,
    run: () => Promise<Value>
  ): Promise<Value> => {
    const attempt = (left: number): Promise<Value> =>
      run().catch((cause: unknown) => (left === 0 ? Promise.reject(cause) : attempt(left - 1)));

    return attempt(retries?.limit ?? 0);
  },
});

type StatementWorkflows = Readonly<{ binding: Workflow; running: ReadonlySet<Promise<void>> }>;

const statementWorkflows = (environment: () => Environment): StatementWorkflows => {
  const statuses = new Map<string, InstanceStatus["status"]>();
  const running = new Set<Promise<void>>();

  const create = ({ id, params }: { id: string; params: unknown }): Promise<void> => {
    if (statuses.has(id)) return Promise.reject(new Error("The Workflow instance exists"));
    statuses.set(id, "running");

    const event = standIn<Parameters<StatementExtractionWorkflowV1["run"]>[0]>({ payload: params });
    const context = standIn<ConstructorParameters<typeof StatementExtractionWorkflowV1>[0]>({});

    const work = new StatementExtractionWorkflowV1(context, environment())
      .run(event, immediateStep)
      .then(
        () => statuses.set(id, "complete"),
        () => statuses.set(id, "errored")
      )
      .then(() => {
        running.delete(work);
      });

    running.add(work);

    return Promise.resolve();
  };

  const get = (id: string): Promise<Pick<WorkflowInstance, "status">> =>
    Promise.resolve({ status: () => Promise.resolve({ status: statuses.get(id) ?? "unknown" }) });

  return { binding: standIn<Workflow>({ create, get }), running };
};

type Queues = Readonly<{
  binding: (name: string) => Queue;
  waiting: ReadonlyArray<QueuedMessage>;
  dead: ReadonlyArray<QueuedMessage>;
  deliver: (environment: Environment) => Promise<void>;
}>;

const memoryQueues = (): Queues => {
  const waiting: QueuedMessage[] = [];
  const dead: QueuedMessage[] = [];

  const binding = (queue: string): Queue =>
    standIn<Queue>({
      send: (body: unknown): Promise<void> => {
        waiting.push({ queue, body: structuredClone(body), attempts: 0 });

        return Promise.resolve();
      },
    });

  const deliver = (environment: Environment): Promise<void> => {
    const queue = waiting[0]?.queue ?? "";
    const messages = waiting.filter((message) => message.queue === queue);
    const others = waiting.filter((message) => message.queue !== queue);
    const acknowledged = new Set<QueuedMessage>();
    waiting.splice(0, waiting.length, ...others);

    const batch = standIn<MessageBatch>({
      queue,
      messages: messages.map((message, index) => ({
        id: String(index),
        attempts: message.attempts + 1,
        body: message.body,
        ack: (): Set<QueuedMessage> => acknowledged.add(message),
      })),
    });

    return coreWorker.queue(batch, environment).catch(() => {
      for (const message of messages) {
        if (acknowledged.has(message)) continue;
        const attempts = message.attempts + 1;
        (attempts > maximumRetries ? dead : waiting).push({ ...message, attempts });
      }
    });
  };

  return { binding, waiting, dead, deliver };
};

export type InProcessCore = Readonly<{
  environment: Environment;
  buckets: Readonly<Record<"statements" | "email" | "samples", MemoryBucket>>;
  queues: Omit<Queues, "deliver">;
  user: (id: string) => InProcessObject<Environment>;
  directory: InProcessObject<Environment>;
  provider: InProcessObject<ProviderEnvironment>;
  outbound: typeof globalThis.fetch;
  request: (request: Request) => Promise<Response>;
  email: (message: Parameters<typeof emailWorker.email>[0]) => Promise<void>;
  settle: Effect.Effect<void>;
}>;

type ProviderEnvironment = ConstructorParameters<typeof ProviderState>[1];

const promised = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const settling = ({
  users,
  queues,
  workflows,
  environment,
}: Readonly<{
  users: ReadonlyMap<string, InProcessObject<Environment>>;
  queues: Queues;
  workflows: StatementWorkflows;
  environment: Environment;
}>): Effect.Effect<void> => {
  const quiet = promised(() =>
    Promise.all([...workflows.running, ...Array.from(users.values(), (user) => user.settled())])
  );

  const advance = Effect.gen(function* () {
    yield* quiet;
    yield* quiet;

    if (queues.waiting.length > 0) {
      yield* promised(() => queues.deliver(environment));

      return true;
    }

    const now = yield* Clock.currentTimeMillis;

    const due = Array.from(users.values()).filter(({ storage }) =>
      Option.exists(storage.alarm, (instant) => instant <= now)
    );

    yield* Effect.forEach(due, (user) => promised(() => user.runAlarm()), { discard: true });

    return due.length > 0;
  });

  return advance.pipe(Effect.repeat({ while: (more) => more }), Effect.asVoid);
};

const deployment = {
  BROWSER_ORIGIN: browserOrigins.production,
  CF_VERSION_METADATA: { id: "in-process" },
  RELEASE_GIT_SHA: "0".repeat(commitLength),
  SQLITE_STORE_CAPACITY_BYTES: "1000000000",
  KAPSO_API_KEY: "fixture",
  KAPSO_WEBHOOK_SECRET: kapsoWebhookSecret,
  WHATSAPP_BUSINESS_PORTFOLIO_ID: portfolio,
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "987654321012345",
  OPENAI_API_KEY: "test-key",
  HOSTED_AI_MODEL: "gpt-6-luna",
  CLOUDFLARE_ACCESS_ISSUER: "https://fixture.cloudflareaccess.com",
  CLOUDFLARE_ACCESS_AUDIENCE: "fixture-support",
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
};

export const inProcessCore = (overrides: Readonly<Record<string, string>> = {}): InProcessCore => {
  const buckets = { statements: memoryBucket(), email: memoryBucket(), samples: memoryBucket() };
  const queues = memoryQueues();
  const workflows = statementWorkflows(() => environment);
  const users = new Map<string, InProcessObject<Environment>>();
  const stores = bound(new InProcessNamespace<Environment>(UserStore, () => environment, "copied"));

  const directories = bound(
    new InProcessNamespace<Environment>(Directory, () => environment, "copied")
  );

  const user = (id: string): InProcessObject<Environment> => {
    const store = stores.getByName(id);
    users.set(id, store);

    return store;
  };

  const environment: Environment = standIn<Environment>({
    ...deployment,
    ...overrides,
    STATEMENT_STAGING_BUCKET: buckets.statements.binding,
    EMAIL_BUCKET: buckets.email.binding,
    SAMPLE_BUCKET: buckets.samples.binding,
    STATEMENT_EXTRACTION_QUEUE: queues.binding("statements"),
    FORWARDED_EMAIL_QUEUE: queues.binding("forwarded-email"),
    HOSTED_WHATSAPP_QUEUE: queues.binding("hosted"),
    STATEMENT_EXTRACTION_WORKFLOW: workflows.binding,
    USER_STORE: stores,
    DIRECTORY: directories,
    MAINTENANCE: bound(new InProcessNamespace<Environment>(Maintenance, () => environment)),
    ERASURE: bound(new InProcessNamespace<Environment>(Erasure, () => environment)),
  });

  const provider = new InProcessNamespace<ProviderEnvironment>(ProviderState, () =>
    standIn<ProviderEnvironment>({})
  ).getByName("provider");

  const publicEnvironment = standIn<Parameters<typeof publicWorker.fetch>[1]>({
    BROWSER_ORIGIN: deployment.BROWSER_ORIGIN,
    PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
    RELEASE_GIT_SHA: deployment.RELEASE_GIT_SHA,
    CORE: { fetch: (request: Request) => coreWorker.fetch(request, environment) },
  });

  return {
    environment,
    buckets,
    queues,
    user,
    directory: directories.getByName(directoryName),
    provider,
    outbound: Object.assign(
      (input: string | URL | Request, init?: RequestInit) => provider.fetch(input, init),
      { preconnect: () => undefined }
    ),
    request: (request) => publicWorker.fetch(request, publicEnvironment),
    email: (message) => emailWorker.email(message, environment),
    settle: settling({ users, queues, workflows, environment }),
  };
};
