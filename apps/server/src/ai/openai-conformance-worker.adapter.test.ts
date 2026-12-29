import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Response as MiniflareResponse } from "miniflare";
import { localMiniflare } from "~/test-support/local-runtime";

const bundle = Effect.tryPromise(() =>
  Bun.build({
    entrypoints: [new URL("./openai-conformance-worker.ts", import.meta.url).pathname],
    target: "browser",
  }).then(({ outputs }) => outputs[0]?.text() ?? "")
);

it.live("calls only OpenAI with the bearer key and does not follow a redirect", () =>
  Effect.gen(function* () {
    const contents = yield* bundle;
    const requests: Array<unknown> = [];

    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() =>
        localMiniflare({
          workers: [
            {
              config: {
                type: "worker",
                name: "openai-conformance",
                compatibilityDate: "2026-09-08",
                env: {
                  OPENAI_API_KEY: { type: "text", value: "synthetic-openai-key" },
                  HOSTED_AI_MODEL: { type: "text", value: "gpt-6-luna" },
                },
                manifest: {
                  mainModule: "index.mjs",
                  modules: { "index.mjs": { type: "esm", contents } },
                },
              },
              dev: {
                outboundService: {
                  type: "fetcher",
                  handler: (request): MiniflareResponse => {
                    requests.push({
                      url: request.url,
                      method: request.method,
                      authorization: request.headers.get("authorization"),
                    });

                    return new MiniflareResponse(null, {
                      status: 307,
                      headers: { location: "https://redirected.invalid/" },
                    });
                  },
                },
              },
            },
          ],
        })
      ),
      (instance) => Effect.tryPromise(() => instance.dispose()).pipe(Effect.orDie)
    );

    const response = yield* Effect.tryPromise(() =>
      runtime.dispatchFetch("https://worker.invalid/conformance", { method: "POST" })
    );

    expect(yield* Effect.tryPromise(() => response.json())).toStrictEqual({
      modelApprovalRevision: "openai-gpt-6-luna-v1",
      outcome: "non_conforming",
      check: "canonical_recurring_read",
      category: "ProviderUnavailable",
    });
    expect(response.status).toBe(503);
    expect(requests).toEqual([
      {
        url: "https://api.openai.com/v1/chat/completions",
        method: "POST",
        authorization: "Bearer synthetic-openai-key",
      },
    ]);
  })
);
