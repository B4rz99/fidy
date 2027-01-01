import { it } from "@effect/vitest";
import { type Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { expect, vi } from "vitest";
import publicWorker from "~/workers/public-worker";

const manifest = "https://github.com/B4rz99/fidy/releases/latest/download/latest.txt";

const tagged = "https://github.com/B4rz99/fidy/releases/download/cli-v1.2.3/latest.txt";

const asset =
  "https://release-assets.githubusercontent.com/github-production-release-asset/1?token=signed";

type ReleaseHost = (url: string, init: RequestInit) => Promise<Response>;

const stubReleaseHost = (answer: ReleaseHost): ReturnType<typeof vi.fn<ReleaseHost>> => {
  const host = vi.fn(answer);
  vi.stubGlobal("fetch", (input: string | URL, init: RequestInit = {}) =>
    host(String(input), init)
  );

  return host;
};

const requestLatest = (init: RequestInit = {}): Effect.Effect<Response, Cause.UnknownError> =>
  Effect.tryPromise(() =>
    publicWorker.fetch(new Request("https://api.fidyapp.com/cli/latest.txt?version=9.9.9", init), {
      BROWSER_ORIGIN: "https://app.fidyapp.com",
      LOCAL_CANONICAL_READ_BEARER: "",
      PAT_ADMISSION_KEY: "",
      RELEASE_GIT_SHA: "c".repeat(40),
      CORE: { fetch: () => Promise.reject(new Error("Core must not be reached")) },
    })
  );

const received = Effect.fn(function* (init: RequestInit = {}) {
  const response = yield* requestLatest(init);

  return { status: response.status, body: yield* Effect.tryPromise(() => response.text()) };
});

const unavailable = { status: 503, body: "CLI release unavailable.\n" };

const redirect = (location: string): Response =>
  new Response(null, { status: 302, headers: { location } });

const makeAbortController = (): AbortController => new AbortController();

const longestVersion = `1.2.${"3".repeat(60)}`;

it.effect("publishes the latest version without passing the caller's request on", () =>
  Effect.gen(function* () {
    const host = stubReleaseHost(() => Promise.resolve(new Response("1.2.3")));

    const response = yield* requestLatest({
      headers: { authorization: "Bearer private", cookie: "private=1" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain\b/u);
    expect(yield* Effect.tryPromise(() => response.text())).toBe("1.2.3\n");
    expect(host).toHaveBeenCalledOnce();
    const [url, init] = host.mock.lastCall ?? [];
    const headers = new Headers(init?.headers);
    expect(url).toBe(manifest);
    expect(init).toMatchObject({ credentials: "omit", redirect: "manual" });
    expect([headers.get("authorization"), headers.get("cookie")]).toEqual([null, null]);
  })
);

it.effect.each([
  { release: "a version with its own newline", body: "1.2.3\n", expected: "1.2.3\n" },
  { release: "a 64-byte version", body: longestVersion, expected: `${longestVersion}\n` },
  { release: "a missing release", body: "1.2.3", status: 404 },
  { release: "a failing host", body: "1.2.3", status: 500 },
  { release: "a prefixed version", body: "v1.2.3" },
  { release: "an incomplete version", body: "1.2" },
  { release: "a version with a suffix", body: "1.2.3-rc.1" },
  { release: "a 65-byte version", body: `${longestVersion}3` },
])("answers $release with a version line or 503", ({ body, status = 200, expected }) =>
  Effect.gen(function* () {
    stubReleaseHost(() => Promise.resolve(new Response(body, { status })));

    expect(yield* received()).toEqual(
      expected === undefined ? unavailable : { status: 200, body: expected }
    );
  })
);

it.effect("stops reading a release body past 4,096 bytes", () =>
  Effect.gen(function* () {
    const cancelled = vi.fn();
    let chunks = 0;

    stubReleaseHost(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull: (controller): void => {
                chunks += 1;
                controller.enqueue(new Uint8Array(1024).fill(49));

                if (chunks === 8) controller.close();
              },
              cancel: cancelled,
            },
            { highWaterMark: 0 }
          )
        )
      )
    );

    expect(yield* received()).toEqual(unavailable);
    expect(chunks).toBe(5);
    expect(cancelled).toHaveBeenCalledOnce();
  })
);

it.effect("refuses another method without contacting the release host", () =>
  Effect.gen(function* () {
    const host = stubReleaseHost(() => Promise.resolve(new Response("1.2.3")));

    expect((yield* received({ method: "POST" })).status).toBe(405);
    expect(host).not.toHaveBeenCalled();
  })
);

it.effect("aborts the release request when the public request is cancelled", () =>
  Effect.gen(function* () {
    const controller = makeAbortController();
    const contacted = yield* Deferred.make<AbortSignal>();

    stubReleaseHost((_url, { signal }) => {
      const pending = Promise.withResolvers<Response>();

      if (signal !== null && signal !== undefined) {
        signal.addEventListener("abort", () => pending.reject(new Error("aborted")));
        Deferred.doneUnsafe(contacted, Effect.succeed(signal));
      }

      return pending.promise;
    });

    const caller = yield* requestLatest({ signal: controller.signal }).pipe(
      Effect.exit,
      Effect.forkScoped
    );

    const signal = yield* Deferred.await(contacted);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(Exit.isFailure(yield* Fiber.join(caller))).toBe(true);
    expect(signal.aborted).toBe(true);
  })
);

it.effect.each([
  {
    route: "follows two redirects to the release asset",
    locations: [tagged, asset],
    requested: [manifest, tagged, asset],
    answer: { status: 200, body: "1.2.3\n" },
  },
  {
    route: "refuses a redirect to another host",
    locations: ["https://assets.example/github-production-release-asset/1"],
    requested: [manifest],
    answer: unavailable,
  },
  {
    route: "gives up on a redirect loop after three requests",
    locations: [tagged, tagged, tagged, tagged],
    requested: [manifest, tagged, tagged],
    answer: unavailable,
  },
])("$route", ({ locations, requested, answer }) =>
  Effect.gen(function* () {
    const remaining = [...locations];

    const host = stubReleaseHost(() => {
      const location = remaining.shift();

      return Promise.resolve(location === undefined ? new Response("1.2.3") : redirect(location));
    });

    expect(yield* received()).toEqual(answer);
    expect(host.mock.calls.map(([url]) => url)).toEqual(requested);
  })
);
