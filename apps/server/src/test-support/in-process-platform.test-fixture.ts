import { Clock, Effect, Option, Predicate, type Scope } from "effect";
import type { Miniflare } from "miniflare";
import { BrowserOidcFixture } from "~/directory/oidc.test-fixture";
import { browserOrigins } from "~/runtime/runtime-contract";
import publicWorker from "~/workers/public-worker";
import financialClient from "./financial-client.test-fixture";
import { InProcessNamespace } from "./in-process-objects.test-fixture";
import * as loginWorker from "./login-email-worker.test-fixture";
import { type Recording, recording } from "./recording.test-fixture";
import * as coreWorker from "./settled-worker.test-fixture";
import type { nativeUserPlatform } from "./user-store.test-fixture";

type Send = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type Fixture = Pick<
  typeof coreWorker,
  "default" | "UserStore" | "Directory" | "Erasure" | "Maintenance" | "Pricing"
>;

const settings = {
  BROWSER_ORIGIN: browserOrigins.production,
  PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
  CF_VERSION_METADATA: { id: "in-process-release" },
  RESEND_API_KEY: "fixture-resend-key",
  CLOUDFLARE_ACCESS_ISSUER: "https://fixture.cloudflareaccess.com",
  CLOUDFLARE_ACCESS_AUDIENCE: "fixture-support",
  KAPSO_API_KEY: "test-kapso-key",
  KAPSO_WEBHOOK_SECRET: "test-kapso-secret",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: "portfolio",
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "123456789012345",
  GOOGLE_CLIENT_ID: "test-browser-client",
  GOOGLE_CLIENT_SECRET: "local-provider-fixture",
  GOOGLE_REDIRECT_URI: "https://api.fidyapp.com/providers/google/callback",
};

class TrackedNamespace extends InProcessNamespace<never> {
  private readonly names = new Set<string>();
  override getByName(name: string): ReturnType<InProcessNamespace<never>["getByName"]> {
    this.names.add(name);

    return super.getByName(name);
  }
  live(): ReadonlyArray<ReturnType<InProcessNamespace<never>["getByName"]>> {
    return Array.from(this.names, (name) => this.getByName(name));
  }
}

const bind = <Value>(value: unknown): Value => {
  const accepts = (candidate: unknown): candidate is Value => Predicate.isNotNullish(candidate);

  if (!accepts(value)) throw new Error("An in-process binding is missing");

  return value;
};

const namespacesOf = (
  worker: Fixture,
  environment: () => Bindings
): Readonly<
  Record<"UserStore" | "Directory" | "Erasure" | "Maintenance" | "Pricing", TrackedNamespace>
> => {
  const namespace = (type: unknown, schema?: "copied"): TrackedNamespace =>
    new TrackedNamespace(bind(type), () => bind(environment()), schema);

  return {
    UserStore: namespace(worker.UserStore),
    Directory: namespace(worker.Directory, "copied"),
    Erasure: namespace(worker.Erasure),
    Maintenance: namespace(worker.Maintenance),
    Pricing: namespace(worker.Pricing),
  };
};

type Sender = Readonly<{ fetch: Send }>;

const ledgerOf =
  (ledger: Recording<string>): Send =>
  (input, init) => {
    const request = new Request(input, init);

    if (request.method !== "PUT") return ledger.answer(new URL(request.url));

    return request.text().then((entry) => {
      ledger.push(entry);

      return new Response(null, { status: 204 });
    });
  };

class LedgerNamespace {
  private readonly ledgers = new Map<string, Recording<string>>();
  getByName(name: string): Sender {
    const ledger = this.ledgers.get(name) ?? recording<string>();
    this.ledgers.set(name, ledger);

    return { fetch: ledgerOf(ledger) };
  }
}

const providerOf = (): Send => {
  const provider = new BrowserOidcFixture(bind({}), bind({ LEDGER: new LedgerNamespace() }));

  return (input, init) => provider.fetch(new Request(input, init));
};

type Objects = ReturnType<typeof namespacesOf>;

export type InProcessPlatform = Readonly<{
  runtime: Miniflare;
  offers: Array<unknown>;
  objects: Objects;
  runDueAlarms: Effect.Effect<void>;
}>;

const liveObjects = (objects: Objects): ReturnType<TrackedNamespace["live"]> =>
  Object.values(objects).flatMap((namespace) => namespace.live());

const dueAlarms = (objects: Objects): Effect.Effect<void> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Effect.forEach(
      liveObjects(objects).filter(({ storage }) =>
        Option.exists(storage.alarm, (due) => due <= now)
      ),
      (object) => Effect.tryPromise(() => object.runAlarm()).pipe(Effect.orDie),
      { discard: true }
    )
  );

class OfferedWork {
  readonly offers: Array<unknown> = [];
  send(work: unknown): Promise<void> {
    this.offers.push(work);

    return Promise.resolve();
  }
}

class Bindings {
  readonly SQLITE_STORE_CAPACITY_BYTES = "1000000000";
  readonly USER_STORE: TrackedNamespace;
  readonly DIRECTORY: TrackedNamespace;
  readonly ERASURE: TrackedNamespace;
  readonly MAINTENANCE: TrackedNamespace;
  readonly PRICING: TrackedNamespace;
  readonly FIXTURE_PROVIDER: Sender;
  readonly BROWSER_PAIRING_EMAIL_QUEUE = new OfferedWork();
  constructor(objects: Objects, provider: Send) {
    this.USER_STORE = objects.UserStore;
    this.DIRECTORY = objects.Directory;
    this.ERASURE = objects.Erasure;
    this.MAINTENANCE = objects.Maintenance;
    this.PRICING = objects.Pricing;
    this.FIXTURE_PROVIDER = { fetch: provider };
    Object.assign(this, settings);
  }
}

type Workers = Readonly<{ ingress: Send; core: Send; client: Send }>;

const workersOf = (
  worker: Fixture,
  { environment, background }: { environment: Bindings; background: Array<Promise<unknown>> }
): Workers => {
  const context = {
    waitUntil: (work: Promise<unknown>): void => {
      background.push(work.catch(() => undefined));
    },
  };

  const core: Send = (input, init) =>
    worker.default.fetch(new Request(input, init), bind(environment), context);

  const ingress: Send = (input, init) =>
    publicWorker.fetch(new Request(input, init), bind({ ...settings, CORE: { fetch: core } }));

  const client: Send = (input, init) =>
    financialClient.fetch(new Request(input, init), { INGRESS: bind({ fetch: ingress }) });

  return { ingress, core, client };
};

type Statement = [query: string, ...bindings: ReadonlyArray<SqlStorageValue>];

const storageOf =
  (objects: Objects) =>
  (
    _worker: string,
    type: keyof Objects,
    { name }: Readonly<{ name: string }>
  ): Promise<Readonly<{ exec: (...query: Statement) => Promise<ReadonlyArray<unknown>> }>> => {
    const { sql } = objects[type].getByName(name).storage;

    return Promise.resolve({
      exec: (...query) => Promise.resolve(query).then((call) => sql.exec(...call).toArray()),
    });
  };

const runtimeOf = (
  { ingress, core, client }: Workers,
  { environment, objects }: Readonly<{ environment: Bindings; objects: Objects }>
): Miniflare =>
  bind({
    dispatchFetch: ingress,
    getBindings: () => Promise.resolve(environment),
    getWorker: (name: string) =>
      Promise.resolve({ fetch: name === "financial-client" ? client : core }),
    getDurableObjectNamespace: (binding: keyof Bindings) => Promise.resolve(environment[binding]),
    unsafeGetDurableObjectStorage: storageOf(objects),
    unsafeEvictDurableObject: (
      _worker: string,
      type: keyof Objects,
      { name }: Readonly<{ name: string }>
    ) => {
      const instance = objects[type].getByName(name);

      return instance.settled().then(() => instance.evict());
    },
  });

const routeEgress = (provider: Send): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const confined = Object.getOwnPropertyDescriptor(globalThis, "fetch") ?? {};
      Object.assign(globalThis, { fetch: provider });

      return confined;
    }),
    (confined) =>
      Effect.sync(() => {
        Object.defineProperty(globalThis, "fetch", confined);
      })
  ).pipe(Effect.asVoid);

const settled = (
  background: ReadonlyArray<Promise<unknown>>,
  objects: Objects
): Effect.Effect<void> =>
  Effect.tryPromise(() =>
    Promise.all([...background, ...liveObjects(objects).map((object) => object.settled())])
  ).pipe(Effect.orDie, Effect.asVoid);

const launchOn = (worker: Fixture): Effect.Effect<InProcessPlatform, never, Scope.Scope> =>
  Effect.gen(function* () {
    const provider = providerOf();
    const objects: Objects = namespacesOf(worker, () => environment);
    const environment = new Bindings(objects, provider);
    const background: Array<Promise<unknown>> = [];
    const workers = workersOf(worker, { environment, background });
    yield* routeEgress(provider);
    yield* Effect.addFinalizer(() => settled(background, objects));

    return {
      offers: environment.BROWSER_PAIRING_EMAIL_QUEUE.offers,
      objects,
      runDueAlarms: dueAlarms(objects),
      runtime: runtimeOf(workers, { environment, objects }),
    };
  });

export const inProcessPlatform = launchOn(coreWorker);

export const inProcessLoginPlatform = launchOn({ ...coreWorker, ...loginWorker });

export const inProcessUserPlatform: typeof nativeUserPlatform = Effect.succeed(() =>
  inProcessPlatform.pipe(Effect.map(({ runtime }) => runtime))
);
