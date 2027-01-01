import { expect, it } from "@effect/vitest";
import { Cause, Context, Effect, Exit, Fiber, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { OutboundHttpLive } from "~/outbound-http/outbound-http-runtime";
import { accessSigningKeysOutboundHttp } from "~/outbound-http/operations";
import { handleSupportProof } from "~/recovery/internal/support-recovery";

const instant = 1_700_000_000_000;

const issuedAt = instant / 1000;

const lifetime = 900;

const audience = "support";

const signing = Effect.gen(function* () {
  const { privateKey, publicKey } = yield* Effect.tryPromise(() => generateKeyPair("RS256"));
  const jwk = yield* Effect.tryPromise(() => exportJWK(publicKey));

  return { privateKey, keys: { keys: [{ ...jwk, kid: "access", alg: "RS256" }] } };
}).pipe(Effect.orDie, Effect.cached, Effect.runSync);

type HeldBody = Readonly<{
  stream: ReadableStream<Uint8Array>;
  pulled: Promise<void>;
  cancelled: Promise<void>;
  wasPulled: () => boolean;
}>;

const never = Promise.withResolvers<void>().promise;

const heldBody = (answer: Option.Option<Uint8Array>, settled: Promise<void> = never): HeldBody => {
  const pulled = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let reads = 0;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull: (controller): Promise<void> => {
        reads += 1;
        pulled.resolve();

        if (Option.isNone(answer)) return never;
        controller.enqueue(answer.value);

        return Promise.resolve();
      },
      cancel: (): Promise<void> => {
        cancelled.resolve();

        return settled;
      },
    },
    { highWaterMark: 0 }
  );

  return {
    stream,
    pulled: pulled.promise,
    cancelled: cancelled.promise,
    wasPulled: () => reads > 0,
  };
};

const payload = JSON.stringify({
  pairingCode: "ABCD-2345",
  backupRecoveryCode: "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
});

let issuers = 0;

const controller = (): AbortController => new AbortController();

const fetching = (answer: Effect.Effect<Response>): typeof globalThis.fetch =>
  Object.assign(
    (_input: string | URL | Request, init?: RequestInit) =>
      Effect.runPromise(
        answer,
        Option.match(Option.fromNullishOr(init?.signal), {
          onNone: () => ({}),
          onSome: (signal) => ({ signal }),
        })
      ),
    { preconnect: (): void => undefined }
  );

const scene = Effect.fn(function* (
  keys: (published: Response) => Effect.Effect<Response>,
  body: BodyInit = payload,
  expiresAt: number = issuedAt + lifetime
) {
  yield* TestClock.setTime(instant);
  const { privateKey, keys: published } = yield* signing;
  issuers += 1;
  const issuer = `https://support-${issuers}.cloudflareaccess.com`;
  const decisions: Array<string> = [];
  const abort = controller();

  const assertion = yield* Effect.tryPromise(() =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "access" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject("operator")
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAt)
      .sign(privateKey)
  );

  const clients = yield* Layer.build(OutboundHttpLive).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetching(keys(Response.json(published))))
  );

  const http = yield* accessSigningKeysOutboundHttp(issuer).pipe(
    Effect.provideService(HttpClient.HttpClient, Context.get(clients, HttpClient.HttpClient))
  );

  const request = new Request("https://core.internal/internal/support-recovery", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-access-jwt-assertion": assertion },
    body,
    signal: abort.signal,
    duplex: "half",
  });

  const answer = handleSupportProof({
    request,
    http,
    config: { CLOUDFLARE_ACCESS_ISSUER: issuer, CLOUDFLARE_ACCESS_AUDIENCE: audience },
    admit: ({ subject }) => {
      decisions.push(`admit ${subject}`);

      return Promise.resolve("allowed");
    },
    approve: ({ operator, publicCode }) => {
      decisions.push(`approve ${operator.subject} ${publicCode}`);

      return Promise.resolve(Response.json({ status: "approved" }));
    },
  });

  return { answer, abort, decisions };
});

const expectUnauthorized = Effect.fn(function* (response: Response) {
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(yield* Effect.tryPromise(() => response.json())).toEqual({ status: "unauthorized" });
});

it.effect("approves once with an assertion that only the supplied Clock finds current", () =>
  Effect.gen(function* () {
    const { answer, decisions } = yield* scene(Effect.succeed);

    expect((yield* answer).status).toBe(200);
    expect(decisions).toEqual(["admit operator", "approve operator ABCD-2345"]);
  })
);

it.effect("refuses an assertion that lives longer than 15 minutes before any admission", () =>
  Effect.gen(function* () {
    const { answer, decisions } = yield* scene(Effect.succeed, payload, issuedAt + lifetime + 1);

    yield* expectUnauthorized(yield* answer);
    expect(decisions).toEqual([]);
  })
);

it.effect.each([
  { name: "at its exact expiry", before: lifetime, during: lifetime },
  { name: "issued in the future", before: -1, during: -1 },
  { name: "that expires while the signing keys load", before: 0, during: lifetime },
])("refuses an assertion $name before any admission", ({ before, during }) =>
  Effect.gen(function* () {
    const loading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const { answer, decisions } = yield* scene((published) =>
      Effect.sync(loading.resolve).pipe(
        Effect.andThen(Effect.tryPromise(() => release.promise)),
        Effect.orDie,
        Effect.as(published)
      )
    );

    yield* TestClock.setTime(instant + before * 1000);
    const running = yield* Effect.forkScoped(answer);
    yield* Effect.tryPromise(() => loading.promise);
    yield* TestClock.setTime(instant + during * 1000);
    release.resolve();
    yield* expectUnauthorized(yield* Fiber.join(running));
    expect(decisions).toEqual([]);
  })
);

it.effect.each([
  { name: "settles", settled: Promise.resolve() },
  { name: "never settles", settled: Promise.withResolvers<void>().promise },
])("refuses oversized signing keys whose cancel $name without reading the request", ({ settled }) =>
  Effect.gen(function* () {
    const keys = heldBody(Option.some(new Uint8Array(1_000_000)), settled);
    const body = heldBody(Option.none());

    const { answer, decisions } = yield* scene(
      () => Effect.sync(() => new Response(keys.stream)),
      body.stream
    );

    yield* expectUnauthorized(yield* answer);
    yield* Effect.tryPromise(() => keys.cancelled);
    expect(keys.stream.locked).toBe(false);
    expect(body.wasPulled()).toBe(false);
    expect(decisions).toEqual([]);
  })
);

it.effect.each(["request", "fiber"])("aborts the signing keys load with its %s", (source) =>
  Effect.gen(function* () {
    const loading = Promise.withResolvers<void>();
    let aborted = false;

    const markAborted = Effect.sync(() => {
      aborted = true;
    });

    const body = heldBody(Option.none());

    const { answer, abort, decisions } = yield* scene(
      () =>
        Effect.sync(loading.resolve).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => markAborted)
        ),
      body.stream
    );

    const running = yield* Effect.forkScoped(answer);
    yield* Effect.tryPromise(() => loading.promise);

    if (source === "request") {
      abort.abort();
      yield* expectUnauthorized(yield* Fiber.join(running));
    } else {
      yield* Fiber.interrupt(running);
    }

    expect(aborted).toBe(true);
    expect(body.wasPulled()).toBe(false);
    expect(decisions).toEqual([]);
  })
);

it.effect.each(["request", "fiber"])("releases a body being read with its %s", (source) =>
  Effect.gen(function* () {
    const body = heldBody(Option.none());
    const { answer, abort, decisions } = yield* scene(Effect.succeed, body.stream);
    const running = yield* Effect.forkScoped(answer);
    yield* Effect.tryPromise(() => body.pulled);

    if (source === "request") abort.abort();
    else yield* running.pipe(Fiber.interrupt, Effect.forkScoped);

    const exit = yield* Fiber.await(running);
    yield* Effect.tryPromise(() => body.cancelled);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(body.stream.locked).toBe(false);
    expect(decisions).toEqual(["admit operator"]);
  })
);
