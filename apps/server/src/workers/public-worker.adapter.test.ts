import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { makeWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import type { WorkerTelemetryEvent } from "~/runtime/telemetry/telemetry-contract";
import { makePublicWorker } from "./public-worker";

const browser = "https://app.fidyapp.com";

const api = "https://api.fidyapp.com";

type Forwarded = Readonly<{ url: string; method: string; headers: Headers; body: string }>;

type Gateway = Readonly<{
  forwarded: Array<Forwarded>;
  events: Array<WorkerTelemetryEvent>;
  send: (url: string, init?: RequestInit) => Effect.Effect<Response>;
}>;

type Core = (request: Request, signal: AbortSignal) => Promise<Response>;

const environmentOf = (
  core: Core,
  origin: string = browser
): Parameters<ReturnType<typeof makePublicWorker>["fetch"]>[1] => ({
  BROWSER_ORIGIN: origin,
  LOCAL_CANONICAL_READ_BEARER: "",
  PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
  RELEASE_GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
  CORE: {
    fetch: (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);

      return core(request, init?.signal ?? request.signal);
    },
  },
});

const coreAnswer = (): Response => new Response("core-answer");

const gateway = ({ origin = browser, answer = coreAnswer } = {}): Gateway => {
  const forwarded: Array<Forwarded> = [];
  const events: Array<WorkerTelemetryEvent> = [];

  const worker = makePublicWorker(
    makeWorkerTelemetry({
      exportWork: () => undefined,
      exportEvent: (event) => events.push(event),
    })
  );

  const environment = environmentOf(
    (request) =>
      request.text().then((body) => {
        forwarded.push({
          url: request.url,
          method: request.method,
          headers: request.headers,
          body,
        });

        return answer();
      }),
    origin
  );

  return {
    forwarded,
    events,
    send: (url, init = {}): Effect.Effect<Response> => {
      const headers = new Headers(init.headers);
      headers.set("cf-connecting-ip", "192.0.2.35");

      return Effect.tryPromise(() =>
        worker.fetch(new Request(new URL(url, api), { ...init, headers }), environment)
      ).pipe(Effect.orDie);
    },
  };
};

const allowedOrigin = (response: Response): string =>
  response.headers.get("access-control-allow-origin") ?? "absent";

const session = {
  cookie: "__Host-fidy_session=opaque",
  "Fidy-Session-Binding": "10000000-0000-4000-8000-000000000061",
};

it.effect("forwards the initial context with its session but without a browser's bearer", () =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();

    const response = yield* send("/web/session/binding?context=transactions&limit=3", {
      headers: { ...session, origin: browser, authorization: "Bearer private" },
    });

    expect(yield* Effect.tryPromise(() => response.text())).toBe("core-answer");
    expect(allowedOrigin(response)).toBe(browser);
    const [request] = forwarded;
    expect(forwarded).toHaveLength(1);
    expect(request?.url).toBe(
      "https://core.internal/web/session/binding?context=transactions&limit=3"
    );
    expect(Object.fromEntries(request?.headers ?? [])).toMatchObject({
      origin: browser,
      cookie: session.cookie,
      "fidy-session-binding": session["Fidy-Session-Binding"],
    });
    expect(request?.headers.has("authorization")).toBe(false);
  })
);

it.effect.each(["https://evil.example", `${browser}.evil.example`, "http://app.fidyapp.com"])(
  "refuses a browser request from %s before Core",
  (origin) =>
    Effect.gen(function* () {
      const { forwarded, send } = gateway();
      const response = yield* send("/web/session/binding", { headers: { ...session, origin } });
      expect(response.status).toBe(403);
      expect(allowedOrigin(response)).toBe("absent");
      expect(forwarded).toEqual([]);
    })
);

const hostedPaths = [
  "/web/hosted-turns",
  "/web/hosted-turns/progress",
  "/web/hosted-turns/delivery",
  "/web/hosted-turns/conversations",
  "/web/hosted-turns/conversation",
  "/web/hosted-turns/conversation/forget",
];

it.effect.each([
  ["/web/session/binding", "GET"],
  ...hostedPaths.map((path) => [path, "POST"] as const),
] as const)("answers the preflight of %s for the configured Origin only", ([path, method]) =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();

    const preflight = (origin: string): Effect.Effect<Response> =>
      send(path, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": method,
          "access-control-request-headers": "Content-Type, Fidy-Session-Binding",
        },
      });

    const allowed = yield* preflight(browser);
    expect(allowed.status).toBe(204);
    expect(Object.fromEntries(allowed.headers)).toMatchObject({
      "access-control-allow-origin": browser,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": method,
      "access-control-allow-headers": "content-type, fidy-session-binding",
      "cache-control": "no-store",
    });
    const refused = yield* preflight("https://evil.example");
    expect(refused.status).toBe(403);
    expect(allowedOrigin(refused)).toBe("absent");
    expect(forwarded).toEqual([]);
  })
);

const aborting = (): AbortController => new AbortController();

it.effect("forwards no aborted request and aborts Core when a pending one is aborted", () =>
  Effect.gen(function* () {
    const signals: Array<AbortSignal> = [];
    const arrived = Promise.withResolvers<void>();
    const worker = makePublicWorker(makeWorkerTelemetry(() => undefined));

    const environment = environmentOf((_request, signal) => {
      signals.push(signal);
      arrived.resolve();

      return Promise.withResolvers<Response>().promise;
    });

    const request = (signal: AbortSignal): Request =>
      new Request(`${api}/web/session/binding`, {
        headers: { ...session, origin: browser },
        signal,
      });

    yield* Effect.tryPromise(() =>
      expect(worker.fetch(request(AbortSignal.abort()), environment)).rejects.toThrow()
    );
    expect(signals).toEqual([]);
    const abort = aborting();
    const pending = worker.fetch(request(abort.signal), environment);
    yield* Effect.tryPromise(() => arrived.promise);
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    abort.abort();
    yield* Effect.tryPromise(() => expect(pending).rejects.toThrow());
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  })
);

const refund = "/internal/support/billing-refunds";

const refundRead = `${refund}/10000000-0000-4000-8000-000000000051/10000000-0000-4000-8000-000000000052`;

it.effect.each([
  ["POST", "/internal/titular-erasure"],
  ["POST", "/internal/support-recovery"],
  ["POST", refund],
  ["GET", refundRead],
  ["POST", refundRead],
] as const)(
  "forwards operator %s %s without an Origin and refuses the browser's",
  ([method, path]) =>
    Effect.gen(function* () {
      const { forwarded, send } = gateway();
      const overrides = { "cloudflare-workers-version-overrides": 'core="private"' };
      const assertion = { "cf-access-jwt-assertion": "signed" };
      yield* send(path, { method, headers: { ...overrides, ...assertion } });
      yield* send(path, { method, headers: overrides });
      expect(
        forwarded.map(({ headers, ...request }) => [
          request.method,
          request.url,
          headers.get("cf-access-jwt-assertion"),
          headers.has("cloudflare-workers-version-overrides"),
        ])
      ).toEqual([
        [method, `https://core.internal${path}`, "signed", false],
        [method, `https://core.internal${path}`, "", false],
      ]);
      const refused = yield* send(path, { method, headers: { ...assertion, origin: browser } });
      expect(refused.status).toBe(403);
      expect(forwarded).toHaveLength(2);
    })
);

it.effect("forwards a browser's Category listing without its version override", () =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();

    const response = yield* send("/categories", {
      headers: {
        ...session,
        origin: browser,
        "cloudflare-workers-version-overrides": 'core="private"',
      },
    });

    expect(response.status).toBe(200);
    expect(forwarded.map(({ url }) => url)).toEqual(["https://core.internal/categories"]);
    expect(forwarded[0]?.headers.get("cookie")).toBe(session.cookie);
    expect(forwarded[0]?.headers.has("cloudflare-workers-version-overrides")).toBe(false);
  })
);

it.effect.each([
  ["/health", { cookie: session.cookie }, ["cookie"]],
  ["/categories", { authorization: "Bearer opaque" }, ["authorization", "x-canonical-source"]],
  ["/budgets", { authorization: "Bearer opaque" }, ["authorization", "x-canonical-source"]],
  [
    "/web/privacy/erasure",
    { ...session, origin: browser, "content-type": "application/json" },
    ["content-type", "cookie", "fidy-session-binding", "origin"],
  ],
] as const)("gives Core only the headers of %s that Fidy reads", ([path, sent, read]) =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();

    yield* send(path, {
      method: path === "/web/privacy/erasure" ? "POST" : "GET",
      headers: {
        ...sent,
        baggage: "claimed=1",
        "cloudflare-workers-version-overrides": 'core="private"',
        "fidy-indexed-recovery": "1",
        "fidy-internal-pat-reference": "claimed",
        "Fidy-Trace-Id": "1".repeat(32),
        traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
        "x-fidy-session-carrier": "app",
      },
    });

    expect(forwarded.map(({ headers }) => Array.from(headers.keys()).toSorted())).toEqual([
      [...read, "x-fidy-traceparent"],
    ]);
  })
);

it.effect("forwards retained-Turn recovery exactly and refuses other Origins and methods", () =>
  Effect.gen(function* () {
    const path = "/web/hosted-turns/progress";

    const { forwarded, send } = gateway({
      answer: () => new Response("retained", { status: 202 }),
    });

    const body = '{ "turnId": "10000000-0000-4000-8000-000000000071" }';
    const headers = { ...session, authorization: "Bearer private" };

    const response = yield* send(path, {
      method: "POST",
      headers: { ...headers, origin: browser, "content-type": "application/json" },
      body,
    });

    expect(response.status).toBe(202);
    expect(yield* Effect.tryPromise(() => response.text())).toBe("retained");
    expect(allowedOrigin(response)).toBe(browser);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const [request] = forwarded;
    expect(request).toMatchObject({ method: "POST", body, url: `https://core.internal${path}` });
    expect(Object.fromEntries(request?.headers ?? [])).toMatchObject({
      cookie: session.cookie,
      "fidy-session-binding": session["Fidy-Session-Binding"],
    });
    expect(request?.headers.has("authorization")).toBe(false);

    const missing = yield* send(path, { method: "POST", headers, body });

    const foreign = yield* send(path, {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body,
    });

    const read = yield* send(path, { headers: { ...headers, origin: browser } });

    expect([missing, foreign].map((refused) => [refused.status, allowedOrigin(refused)])).toEqual([
      [403, "absent"],
      [403, "absent"],
    ]);
    expect(read.status).toBe(405);
    expect(read.headers.get("allow")).toBe("POST");
    expect(forwarded).toHaveLength(1);
  })
);

it.effect.each([
  ["a wrong host", "https://app.fidyapp.com/mcp", {}],
  ["a wrong scheme", "http://api.fidyapp.com/mcp", {}],
  ["a wrong port", "https://api.fidyapp.com:8443/mcp", {}],
  ["a different Host header", `${api}/mcp`, { host: "evil.example" }],
  ["the browser's Origin", `${api}/mcp`, { origin: browser }],
  ["its own Origin", `${api}/mcp`, { origin: api }],
  ["a null Origin", `${api}/mcp`, { origin: "null" }],
  ["an empty Origin", `${api}/mcp`, { origin: "" }],
] as const)("refuses an MCP request with %s before Core", ([_name, url, headers]) =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();
    const response = yield* send(url, { method: "POST", headers, body: "{}" });
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(forwarded).toEqual([]);
  })
);

it.effect.each([
  [browser, api],
  ["http://127.0.0.1:5173", "http://127.0.0.1:8787"],
  ["https://127.0.0.1:4173", "https://127.0.0.1:4174"],
] as const)("admits MCP without an Origin for browser %s only at %s", ([origin, own]) =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway({ origin });
    const host = new URL(own).host;
    yield* send(`${own}/mcp`, { method: "POST", headers: { host }, body: "{}" });
    expect(forwarded).toMatchObject([
      { url: "https://core.internal/mcp", method: "POST", body: "{}" },
    ]);
    const elsewhere = own === api ? "http://127.0.0.1:8787" : api;
    expect((yield* send(`${elsewhere}/mcp`, { method: "POST", body: "{}" })).status).toBe(403);
    expect(forwarded).toHaveLength(1);
  })
);

it.effect("issues a fresh trace receipt and gives Core only its own trace", () =>
  Effect.gen(function* () {
    const claim = "1".repeat(32);

    const { events, forwarded, send } = gateway({
      answer: () =>
        new Response(null, { headers: { "Fidy-Trace-Id": claim, "Server-Timing": "core;dur=1" } }),
    });

    const response = yield* send("/web/session/binding?private-query=1", {
      headers: {
        ...session,
        origin: browser,
        cookie: "private-cookie=1",
        baggage: "private-baggage=1",
        traceparent: `00-${claim}-${"2".repeat(16)}-01`,
        "x-fidy-traceparent": `00-${claim}-${"2".repeat(16)}-01`,
        "Fidy-Trace-Id": claim,
      },
    });

    const receipt = response.headers.get("Fidy-Trace-Id") ?? "";
    expect(receipt).toMatch(/^[0-9a-f]{32}$/u);
    expect(receipt).not.toBe(claim);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("server-timing")).toBe("core;dur=1");
    const exposed = response.headers.get("access-control-expose-headers")?.split(", ");
    expect(exposed).toEqual(expect.arrayContaining(["Fidy-Trace-Id", "Server-Timing"]));
    const [request] = forwarded;
    const [span] = events;
    expect(events).toMatchObject([
      { event: "span", traceId: receipt, data: { "fidy.operation": "worker.public.fetch" } },
    ]);
    expect(request?.headers.get("x-fidy-traceparent")).toBe(`00-${receipt}-${span?.spanId}-01`);
    expect(
      ["traceparent", "baggage", "Fidy-Trace-Id"].filter((name) => request?.headers.has(name))
    ).toEqual([]);
    expect(Bun.inspect(events, { depth: 9 })).not.toContain("private-");
  })
);

it.effect("answers an unknown path with 404 and a receipt but without Core", () =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();
    const response = yield* send("/unknown");
    expect(response.status).toBe(404);
    expect(response.headers.get("Fidy-Trace-Id")).toMatch(/^[0-9a-f]{32}$/u);
    expect(forwarded).toEqual([]);
  })
);

it.effect("gives Core the Wompi checksum only when the provider sent it", () =>
  Effect.gen(function* () {
    const { forwarded, send } = gateway();
    const path = "/providers/wompi/billing-events";
    yield* send(path, { method: "POST", headers: { "x-event-checksum": "signed" }, body: "{}" });
    yield* send(path, { method: "POST", body: "{}" });
    expect(forwarded.map(({ headers }) => headers.get("x-event-checksum") ?? "absent")).toEqual([
      "signed",
      "absent",
    ]);
  })
);
