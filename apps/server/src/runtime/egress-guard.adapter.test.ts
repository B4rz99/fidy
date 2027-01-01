import { it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import type { Miniflare } from "miniflare";
import { afterEach, expect } from "vitest";
import { flushEgressReports, takeLocalRuntimeEscapes } from "~/test-support/egress-guard";
import { localMiniflare } from "~/test-support/local-runtime";
import { native } from "~/test-support/user-store.test-fixture";

const worker = `export default {
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/outbound") {
      return fetch("https://provider.example/path").then((reply) =>
        reply.text().then((text) => new Response(reply.status + " " + text))
      );
    }
    if (pathname === "/stays") return new Response(null, { status: 302, headers: { location: "/landed" } });
    if (pathname === "/leaves") return Response.redirect("https://provider.example/landed", 302);
    if (pathname === "/socket") {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.addEventListener("message", ({ data }) => server.send("echo " + data));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("local " + pathname);
  },
};`;

class Runtime extends Context.Service<Runtime, Miniflare>()(
  "@fidy/server/runtime/egress-guard.adapter.test/Runtime"
) {}

const runtimeLayer = Layer.effect(
  Runtime,
  Effect.acquireRelease(
    Effect.sync(() =>
      localMiniflare({
        workers: [
          {
            config: {
              type: "worker",
              name: "egress",
              compatibilityDate: "2026-09-08",
              manifest: {
                mainModule: "index.mjs",
                modules: { "index.mjs": { type: "esm", contents: worker } },
              },
            },
          },
        ],
      })
    ),
    (runtime) => native(() => runtime.dispose())
  )
);

const { fetch: fetchFromTest } = globalThis;

const escapes = (): Promise<ReadonlyArray<string>> =>
  flushEgressReports().then(takeLocalRuntimeEscapes);

const refusalOf = <Value>(request: () => Promise<Value>): Effect.Effect<string> =>
  Effect.tryPromise(request).pipe(
    Effect.flip,
    Effect.map(({ cause }) => String(cause)),
    Effect.orDie
  );

const textAt = (url: string): Effect.Effect<string, never, Runtime> =>
  Effect.flatMap(Runtime, (runtime) =>
    native(() => runtime.dispatchFetch(url).then((reply) => reply.text()))
  );

const upgrade = { headers: { Upgrade: "websocket" } };

const echoThrough = (runtime: Miniflare): Promise<string | ArrayBuffer | Uint8Array> =>
  runtime.dispatchFetch("http://localhost/socket", upgrade).then(({ webSocket }) => {
    const message = Promise.withResolvers<string | ArrayBuffer | Uint8Array>();

    webSocket?.addEventListener("message", ({ data }) => {
      message.resolve(data);
      webSocket.close();
    });
    webSocket?.accept();
    webSocket?.send("hello");

    return message.promise;
  });

afterEach(escapes);

it.layer(runtimeLayer, { excludeTestServices: true })((test) => {
  test.effect("refuses a fetch from an adapter test to the internet", () =>
    Effect.gen(function* () {
      expect(yield* refusalOf(() => fetchFromTest("https://provider.example/path"))).toContain(
        "outside the local runtime"
      );
      expect(yield* native(escapes)).toEqual([
        "The test process addressed https://provider.example",
      ]);
    })
  );

  test.effect("answers production addresses and local redirects from the local Worker", () =>
    Effect.gen(function* () {
      expect(yield* textAt("https://api.fidyapp.com/direct")).toBe("local /direct");
      expect(yield* textAt("https://api.fidyapp.com/stays")).toBe("local /landed");
      expect(yield* native(escapes)).toEqual([]);
    })
  );

  test.effect("refuses a Worker's own request and a redirect that leave the local runtime", () =>
    Effect.gen(function* () {
      const runtime = yield* Runtime;

      expect(yield* textAt("http://localhost/outbound")).toMatch(
        /^500 .*outside the local runtime/u
      );
      expect(yield* native(escapes)).toEqual([
        "A Worker under test addressed https://provider.example",
      ]);

      expect(yield* refusalOf(() => runtime.dispatchFetch("http://localhost/leaves"))).toContain(
        "outside the local runtime"
      );
      expect(yield* native(escapes)).toEqual([
        "A redirect from the local runtime addressed https://provider.example",
      ]);
    })
  );

  test.effect("opens WebSocket dispatches only to loopback", () =>
    Effect.gen(function* () {
      const runtime = yield* Runtime;

      expect(yield* native(() => echoThrough(runtime))).toBe("echo hello");
      expect(
        yield* refusalOf(() => runtime.dispatchFetch("https://api.fidyapp.com/socket", upgrade))
      ).toContain("outside the local runtime");
      expect(yield* native(escapes)).toEqual([
        "A Miniflare WebSocket dispatch addressed https://api.fidyapp.com",
      ]);
    })
  );
});
