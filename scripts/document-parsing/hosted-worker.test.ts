import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { deleteProofWorker } from "./hosted-worker";
import { ProofHttpLive } from "./local-workerd-http";

const accessMarker = "access-marker";

const providerMarker = "provider-marker";

const refusal = (...codes: ReadonlyArray<string>): ReadonlyArray<unknown> => [
  "HostedProofCommandFailed",
  "delete",
  1,
  codes,
];

const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

type TrackedBody = Readonly<{
  stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  drained: Promise<void>;
  state: () => Readonly<{ cancelled: boolean; locked: boolean; unread: number }>;
}>;

const trackedBody = (...chunks: ReadonlyArray<Uint8Array<ArrayBuffer>>): TrackedBody => {
  const pending = [...chunks];
  const drained = Promise.withResolvers<void>();
  const never = Promise.withResolvers<void>().promise;
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull: (controller): Promise<void> => {
        const chunk = pending.shift();

        if (chunk === undefined) {
          drained.resolve();

          return never;
        }

        controller.enqueue(chunk);

        return Promise.resolve();
      },
      cancel: (): Promise<void> => {
        cancelled = true;

        return never;
      },
    },
    { highWaterMark: 0 }
  );

  return {
    stream,
    drained: drained.promise,
    state: () => ({ cancelled, locked: stream.locked, unread: pending.length }),
  };
};

const released = { cancelled: true, locked: false, unread: 0 };

const addressOf = (input: string | URL | Request): string =>
  Predicate.isString(input) || !("url" in input) ? input.toString() : input.url;

type Deletion = Readonly<{
  requests: ReadonlyArray<Request>;
  deletion: Effect.Effect<void, ReadonlyArray<unknown>, HttpClient.HttpClient>;
}>;

const deleteWith = (name: string, respond: () => Response): Deletion => {
  const requests: Array<Request> = [];

  const answer = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push(new Request(addressOf(input), init));

      return Promise.resolve(respond());
    },
    { preconnect: fetch.preconnect }
  );

  const environment = ConfigProvider.fromUnknown({
    CLOUDFLARE_ACCOUNT_ID: "account/7",
    CLOUDFLARE_API_TOKEN: accessMarker,
  });

  return {
    requests,
    deletion: deleteProofWorker(name).pipe(
      Effect.provideService(FetchHttpClient.Fetch, answer),
      Effect.provideService(ConfigProvider.ConfigProvider, environment),
      Effect.mapError((failure) => {
        const shown = Bun.inspect(failure, { depth: 20 });
        expect(shown).not.toContain(accessMarker);
        expect(shown).not.toContain(providerMarker);

        return [failure._tag, failure.operation, failure.exitCode, failure.codes];
      })
    ),
  };
};

const failureOf = (
  respond: () => Response
): Effect.Effect<ReadonlyArray<unknown>, void, HttpClient.HttpClient> =>
  Effect.flip(deleteWith("xlsx-proof-0123abcd", respond).deletion);

layer(ProofHttpLive)((it) => {
  it.effect.each([
    "xlsx-proof-0123abc",
    "xlsx-proof-0123abcde",
    "xlsx-proof-0123ABCD",
    "xlsx-proof-0123abcg",
    "my-xlsx-proof-0123abcd",
    "production",
  ])("refuses to delete %s before any request", (name) =>
    Effect.gen(function* () {
      const { requests, deletion } = deleteWith(name, () => new Response());

      expect(yield* Effect.flip(deletion)).toEqual(refusal());
      expect(requests).toEqual([]);
    })
  );

  it.effect("deletes the named script of the account with one authenticated request", () =>
    Effect.gen(function* () {
      const { requests, deletion } = deleteWith("xlsx-proof-0123abcd", () => new Response());
      yield* deletion;

      expect(
        requests.map(({ method, url, headers }) => [method, url, headers.get("authorization")])
      ).toEqual([
        [
          "DELETE",
          "https://api.cloudflare.com/client/v4/accounts/account%2F7/workers/scripts/xlsx-proof-0123abcd",
          `Bearer ${accessMarker}`,
        ],
      ]);
    })
  );

  it.effect("refuses a redirect without following it", () =>
    Effect.gen(function* () {
      const { requests, deletion } = deleteWith("xlsx-proof-0123abcd", () =>
        Response.redirect("https://elsewhere.invalid/", 307)
      );

      expect(yield* Effect.flip(deletion)).toEqual(refusal());
      expect(requests.map(({ redirect }) => redirect)).toEqual(["manual"]);
    })
  );

  it.effect("reads an error response of 64 KiB and refuses one byte more", () =>
    Effect.gen(function* () {
      const largest = encode(`{"errors":[{"code":10000}]}`.padEnd(65_536));
      const headers = { "content-length": "65536" };
      const accepted = yield* failureOf(() => new Response(largest, { status: 403, headers }));
      expect(accepted).toEqual(refusal("10000"));

      const streamed = trackedBody(largest, encode(" "), encode(" "));
      const overflow = yield* failureOf(() => new Response(streamed.stream, { status: 403 }));
      expect(overflow).toEqual(refusal());
      expect(streamed.state()).toEqual({ ...released, unread: 1 });

      const declared = trackedBody(encode(`{"errors":[{"code":10000}]}`));

      const early = yield* failureOf(
        () => new Response(declared.stream, { status: 403, headers: { "content-length": "65537" } })
      );

      expect(early).toEqual(refusal());
      expect(declared.state()).toEqual({ ...released, unread: 1 });
    })
  );

  it.effect.each([
    providerMarker,
    `{"errors":"${providerMarker}"}`,
    `{"errors":[{"code":"${providerMarker}"}]}`,
  ])("hides the malformed error body %s", (body) =>
    Effect.gen(function* () {
      const failure = yield* failureOf(() => new Response(body, { status: 500 }));
      expect(failure).toEqual(refusal());
    })
  );

  it.effect("gives a stalled error body 10 seconds", () =>
    Effect.gen(function* () {
      const body = trackedBody();

      const failing = yield* failureOf(() => new Response(body.stream, { status: 500 })).pipe(
        Effect.forkChild
      );

      yield* Effect.tryPromise(() => body.drained);
      yield* TestClock.adjust("9999 millis");
      expect(body.state()).toEqual({ cancelled: false, locked: true, unread: 0 });
      yield* TestClock.adjust("1 millis");

      expect(yield* Fiber.join(failing)).toEqual(refusal());
      expect(body.state()).toEqual(released);
    })
  );

  it.effect("releases a stalled error body on interruption", () =>
    Effect.gen(function* () {
      const body = trackedBody();

      const { deletion } = deleteWith(
        "xlsx-proof-0123abcd",
        () => new Response(body.stream, { status: 500 })
      );

      const deleting = yield* Effect.forkChild(deletion);
      yield* Effect.tryPromise(() => body.drained);
      yield* Fiber.interrupt(deleting);

      expect(body.state()).toEqual(released);
    })
  );
});
