import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Option } from "effect";
import { describe, expect } from "vitest";
import { registeredConnectionInstitutionIds } from "~/connections/declarations";
import { ScheduledWorkFailed } from "~/maintenance/maintenance-contract";
import type { TelemetryWorkRecord } from "~/observability/declarations";
import { makeWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import { makeCoreWorker } from "~/workers/core-worker";
import { makePublicWorker } from "~/workers/public-worker";

type CoreWorker = ReturnType<typeof makeCoreWorker>;

type CoreEnvironment = Parameters<CoreWorker["fetch"]>[1];

type PublicEnvironment = Parameters<ReturnType<typeof makePublicWorker>["fetch"]>[1];

const api = "https://api.fidyapp.com";

const application = "https://app.fidyapp.com";

const gitRevision = "1a".repeat(20);

const contractDigest = "2b".repeat(32);

const available = `{"contractDigest":"${contractDigest}","gitRevision":"${gitRevision}","status":"available"}`;

const privateDetail = "SELECT secret FROM users ON object-7";

const bearer = { authorization: `Bearer fin_abcd1234_${"s".repeat(43)}` };

const securityHeaders = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "cross-origin-resource-policy": "same-site",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000",
  vary: "Origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const coreDefaults: CoreEnvironment = {
  BROWSER_ORIGIN: application,
  RELEASE_GIT_SHA: gitRevision,
  CONTRACT_DIGEST: contractDigest,
  KAPSO_API_KEY: "",
  KAPSO_WEBHOOK_SECRET: "",
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: "",
  CLOUDFLARE_ACCESS_ISSUER: "",
  CLOUDFLARE_ACCESS_AUDIENCE: "",
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "",
  WOMPI_PRIVATE_KEY: "",
  WOMPI_INTEGRITY_SECRET: "",
};

type Answer = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;

const answerOf = (work: () => Promise<Response>): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(work);
    const body = yield* Effect.tryPromise(() => response.text());

    return { status: response.status, headers: Object.fromEntries(response.headers), body };
  }).pipe(Effect.orDie);

type Setup = Readonly<{
  core: Partial<CoreEnvironment>;
  ingress: Partial<PublicEnvironment>;
  exportWork: (record: TelemetryWorkRecord) => void;
}>;

type Workers = Readonly<{
  records: ReadonlyArray<TelemetryWorkRecord>;
  forwarded: ReadonlyArray<string>;
  core: CoreWorker;
  environment: CoreEnvironment;
  request: (path: string, init?: RequestInit) => Effect.Effect<Answer>;
}>;

const makeWorkers = (options: Partial<Setup> = {}): Workers => {
  const records: Array<TelemetryWorkRecord> = [];
  const forwarded: Array<string> = [];

  const telemetry = makeWorkerTelemetry((record) => {
    records.push(record);
    options.exportWork?.(record);
  });

  const core = makeCoreWorker({ telemetry, institutions: registeredConnectionInstitutionIds });
  const environment = { ...coreDefaults, ...options.core };

  const ingress = {
    BROWSER_ORIGIN: application,
    RELEASE_GIT_SHA: gitRevision,
    LOCAL_CANONICAL_READ_BEARER: "",
    PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
    CORE: {
      fetch: (input: Parameters<Fetcher["fetch"]>[0], init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        forwarded.push(`${request.method} ${request.url}`);

        return core.fetch(request, environment);
      },
    },
    ...options.ingress,
  };

  const request = (path: string, init?: RequestInit): Effect.Effect<Answer> =>
    answerOf(() => makePublicWorker(telemetry).fetch(new Request(api + path, init), ingress));

  return { records, forwarded, core, environment, request };
};

type Settled = ReadonlyArray<PromiseSettledResult<void>>;

const settle = (work: () => Promise<void>): Effect.Effect<Settled> =>
  Effect.tryPromise(() => Promise.allSettled([work()])).pipe(Effect.orDie);

const fulfilled: Settled = [{ status: "fulfilled", value: undefined }];

const latencyMilliseconds: unknown = expect.any(Number);

const traceId: unknown = expect.stringMatching(/^[0-9a-f]{32}$/u);

const spanId: unknown = expect.stringMatching(/^[0-9a-f]{16}$/u);

const recorded = {
  release: gitRevision,
  provider: "cloudflare-workers",
  attempt: 1,
  latencyMilliseconds,
  traceId,
  spanId,
};

const isCors = (name: string): boolean => name.startsWith("access-control-allow-");

const coreHealth = (core: Partial<CoreEnvironment>): Effect.Effect<Answer> => {
  const worker = makeWorkers({ core });

  return answerOf(() =>
    worker.core.fetch(new Request("https://core.internal/health"), worker.environment)
  );
};

describe("Worker requests", () => {
  it.live("reports the release through one ingress-to-Core call under one trace", () =>
    Effect.gen(function* () {
      const { records, forwarded, request } = makeWorkers();
      const { status, headers, body } = yield* request("/health");

      expect([status, body]).toEqual([200, available]);
      expect(forwarded).toEqual(["GET https://core.internal/health"]);

      const succeeded = {
        traceId: headers["fidy-trace-id"],
        outcome: "succeeded",
        statusClass: "2xx",
      };

      expect(records).toStrictEqual([
        { ...recorded, ...succeeded, operation: "worker.core.fetch" },
        { ...recorded, ...succeeded, operation: "worker.public.fetch" },
      ]);
      expect(new Set(records.map(({ spanId }) => spanId)).size).toBe(2);
    })
  );

  it.live("answers Core health without caching and never echoes a malformed release", () =>
    Effect.gen(function* () {
      const uncached = { "cache-control": "no-store" };

      const malformed = [
        { RELEASE_GIT_SHA: "private-revision" },
        { RELEASE_GIT_SHA: `${gitRevision}a` },
        { CONTRACT_DIGEST: "private-digest" },
        { CONTRACT_DIGEST: contractDigest.slice(1) },
      ];

      expect(yield* coreHealth({})).toMatchObject({
        status: 200,
        headers: uncached,
        body: available,
      });
      expect(yield* Effect.forEach(malformed, coreHealth)).toMatchObject(
        malformed.map(() => ({ status: 503, headers: uncached, body: '{"status":"unavailable"}' }))
      );
    })
  );

  it.live("records a storage failure once per Worker and tells the User only to retry", () =>
    Effect.gen(function* () {
      const lookups: Array<string> = [];

      const directory = {
        getByName: (name: string): Pick<Fetcher, "fetch"> => ({
          fetch: (): Promise<Response> => {
            lookups.push(name);

            return Promise.reject(new Error(privateDetail));
          },
        }),
      };

      const { records, request } = makeWorkers({
        core: { DIRECTORY: directory, USER_STORE: directory },
      });

      const { status, body } = yield* request("/categories", {
        headers: { ...bearer, "cf-connecting-ip": "203.0.113.7" },
      });

      expect(status).toBe(503);
      expect(body).toBe(
        '{"error":{"code":"unavailable","message":"The operation is unavailable. Retry later."},"next":[]}'
      );
      expect(lookups).toHaveLength(1);

      const failed = { outcome: "failed", statusClass: "5xx" };

      expect(records).toStrictEqual([
        { ...recorded, ...failed, operation: "worker.core.fetch" },
        { ...recorded, ...failed, operation: "worker.public.fetch" },
      ]);
    })
  );

  it.live("records an unknown path under a malformed release once as an unknown release", () =>
    Effect.gen(function* () {
      const { records, request } = makeWorkers({ ingress: { RELEASE_GIT_SHA: privateDetail } });

      expect((yield* request("/unknown")).status).toBe(404);
      expect(records).toStrictEqual([
        {
          ...recorded,
          release: "unknown",
          operation: "worker.public.fetch",
          outcome: "rejected",
          statusClass: "4xx",
        },
      ]);
    })
  );

  it.live("gives credentialed access to the configured application origin only", () =>
    Effect.gen(function* () {
      const origins = [application, "http://127.0.0.1:5173", "https://127.0.0.1:4173"];

      const responses = yield* Effect.forEach(origins, (origin) =>
        makeWorkers({ ingress: { BROWSER_ORIGIN: origin } }).request("/health", {
          headers: { origin },
        })
      );

      expect(responses).toMatchObject(
        origins.map((origin) => ({
          status: 200,
          headers: {
            ...securityHeaders,
            "access-control-allow-credentials": "true",
            "access-control-allow-origin": origin,
          },
        }))
      );

      const { forwarded, request } = makeWorkers();
      const refused = yield* request("/health", { headers: { origin: `${application}.evil.com` } });

      expect(refused).toMatchObject({ status: 403, body: '{"status":"forbidden_origin"}' });
      expect(Object.keys(refused.headers).filter(isCors)).toEqual([]);
      expect(forwarded).toEqual([]);
    })
  );

  it.live("is unavailable for every request when its origin is outside the topology", () =>
    Effect.gen(function* () {
      const origin = "https://preview.fidyapp.com";
      const { forwarded, request } = makeWorkers({ ingress: { BROWSER_ORIGIN: origin } });

      const responses = yield* Effect.all([
        request("/health"),
        request("/health", { headers: { origin } }),
        request("/categories", { method: "OPTIONS", headers: { origin } }),
        request("/unknown"),
      ]);

      expect(responses.map(({ status }) => status)).toEqual([503, 503, 503, 503]);
      expect(responses.flatMap(({ headers }) => Object.keys(headers)).filter(isCors)).toEqual([]);
      expect(forwarded).toEqual([]);
    })
  );

  it.live("answers the category preflight itself and refuses other methods and headers", () =>
    Effect.gen(function* () {
      const { forwarded, request } = makeWorkers();

      const preflight = (method: string, headers: string): Effect.Effect<Answer> =>
        request("/categories", {
          method: "OPTIONS",
          headers: {
            origin: application,
            "access-control-request-method": method,
            "access-control-request-headers": headers,
          },
        });

      expect(yield* preflight("GET", "Authorization")).toMatchObject({
        status: 204,
        headers: {
          "access-control-allow-origin": application,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET",
          "access-control-allow-headers": "authorization",
          "access-control-max-age": "600",
        },
      });
      expect((yield* preflight("DELETE", "authorization")).status).toBe(403);
      expect((yield* preflight("GET", "authorization, x-private")).status).toBe(403);
      expect(forwarded).toEqual([]);
    })
  );

  it.live("hides unknown and private paths and refuses categories without a credential", () =>
    Effect.gen(function* () {
      const { forwarded, request } = makeWorkers();

      const paths = ["/", "/unknown", "/health/", "/internal", "/watchdog", "/pat-route"];

      const envelope =
        '{"error":{"code":"unauthenticated","message":"Present a valid credential and retry."},"next":[]}';

      const refusal = {
        status: 401,
        headers: { "www-authenticate": "Bearer" },
        body: envelope,
      };

      expect(yield* Effect.forEach(paths, (path) => request(path))).toMatchObject(
        paths.map(() => ({ status: 404, headers: securityHeaders, body: "{}" }))
      );
      expect(yield* request("/categories")).toMatchObject(refusal);
      expect(
        yield* request("/categories", { headers: { authorization: "Basic abc" } })
      ).toMatchObject(refusal);
      expect(forwarded).toEqual([]);
    })
  );
});

const deliver = (
  worker: ReturnType<typeof makeWorkers>,
  queue: string,
  message: unknown
): Effect.Effect<Settled> =>
  settle(() =>
    worker.core.queue(
      {
        queue,
        metadata: { metrics },
        messages: [
          {
            id: "message",
            timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
            body: message,
            attempts: 1,
            ack: () => undefined,
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      },
      worker.environment
    )
  );

const scheduledTime = 1_800_000_000_000;

const metrics = { backlogCount: 0, backlogBytes: 0 };

const runCron = Effect.fnUntraced(function* (
  broken: Partial<CoreEnvironment>,
  watchdogStatus: number = 204
) {
  const sent: Array<unknown> = [];
  const watched: Array<string> = [];

  const watch = (name: string, request: Request): Promise<Response> => {
    const scheduledAt = request.headers.get("x-maintenance-scheduled-at");
    watched.push(`${name} ${request.method} ${request.url} ${scheduledAt}`);

    return Promise.resolve(new Response(null, { status: watchdogStatus }));
  };

  const { core, environment, records } = makeWorkers({
    core: {
      ASYNC_HEALTH_ENABLED: "enabled",
      OPERATIONAL_CANARY_QUEUE: {
        metrics: () => Promise.resolve(metrics),
        send: (message) => {
          sent.push(message);

          return Promise.resolve({ metadata: { metrics } });
        },
        sendBatch: () => Promise.reject(new Error("unused")),
      },
      MAINTENANCE: {
        getByName: (name): Pick<Fetcher, "fetch"> => ({
          fetch: (input) => watch(name, new Request(input)),
        }),
      },
      ...broken,
    },
  });

  const exit = yield* settle(() =>
    core.scheduled({ scheduledTime, cron: "* * * * *", noRetry: () => undefined }, environment)
  );

  return { exit, sent, watched, records };
});

describe("Core background work", () => {
  it.live("rejects an unreadable payload, recorded once, even when the exporter throws", () =>
    Effect.gen(function* () {
      const quiet = makeWorkers();

      const broken = makeWorkers({
        exportWork: () => {
          throw new Error("exporter down");
        },
      });

      const rejected = [{ status: "rejected", reason: new Error("Unknown email work") }];
      const failed = [{ ...recorded, operation: "worker.core.queue", outcome: "failed" }];

      expect(yield* deliver(quiet, "forwarded", { note: privateDetail })).toStrictEqual(rejected);
      expect(yield* deliver(broken, "forwarded", { note: privateDetail })).toStrictEqual(rejected);
      expect(quiet.records).toStrictEqual(failed);
      expect(broken.records).toStrictEqual(failed);
    })
  );

  it.live("starts the canary Workflow for a current canary from its own Queue only", () =>
    Effect.gen(function* () {
      const created: Array<unknown> = [];
      const unused = (): Promise<never> => Promise.reject(new Error("unused"));

      const instance = {
        id: "canary",
        status: unused,
        pause: unused,
        resume: unused,
        terminate: unused,
        restart: unused,
        sendEvent: unused,
        delete: unused,
        subscribe: unused,
      };

      const worker = makeWorkers({
        core: {
          OPERATIONAL_CANARY_QUEUE_NAME: "canary",
          OPERATIONAL_CANARY_WORKFLOW: {
            create: (input) => {
              created.push(input);

              return Promise.resolve(instance);
            },
            get: unused,
            createBatch: unused,
            deleteBatch: unused,
          },
        },
      });

      const now = yield* Clock.currentTimeMillis;
      const sentAtMs = now - (now % 300_000);
      const params = { version: 1, sentAtMs };

      expect(yield* deliver(worker, "canary", params)).toStrictEqual(fulfilled);
      expect(created).toEqual([{ id: `operational-canary-${sentAtMs / 300_000}`, params }]);

      const refused = yield* Effect.all([
        deliver(worker, "other", params),
        deliver(worker, "canary", { ...params, sentAtMs: now - 700_000 }),
        deliver(worker, "canary", { ...params, sentAtMs: now + 700_000 }),
      ]);

      expect(refused.flat().filter(({ status }) => status === "rejected")).toHaveLength(3);
      expect(created).toHaveLength(1);
      expect(worker.records.map(({ outcome }) => outcome).join(" ")).toBe(
        "succeeded failed failed failed"
      );
    })
  );

  it.live("fails a cron run once when any one of its activities fails", () =>
    Effect.gen(function* () {
      const canary = [{ version: 1, sentAtMs: scheduledTime }];

      const watchdog = [
        `core-maintenance-v1 POST https://maintenance.invalid/watchdog ${scheduledTime}`,
      ];

      expect(yield* runCron({})).toStrictEqual({
        exit: fulfilled,
        sent: canary,
        watched: watchdog,
        records: [{ ...recorded, operation: "worker.core.scheduled", outcome: "succeeded" }],
      });

      const failure = {
        exit: [{ status: "rejected", reason: new ScheduledWorkFailed({ cause: Option.none() }) }],
        sent: canary,
        watched: watchdog,
        records: [{ ...recorded, operation: "worker.core.scheduled", outcome: "failed" }],
      };

      expect(yield* runCron({ PROACTIVITY_ENABLED: "enabled" })).toStrictEqual(failure);
      expect(yield* runCron({ OPERATIONAL_CANARY_QUEUE: undefined })).toStrictEqual({
        ...failure,
        sent: [],
      });
      expect(yield* runCron({}, 500)).toStrictEqual(failure);
      expect(yield* runCron({ MAINTENANCE: undefined })).toStrictEqual({ ...failure, watched: [] });
    })
  );
});
