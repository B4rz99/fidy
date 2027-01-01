import { expect, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import type { Miniflare } from "miniflare";
import { localMiniflare } from "~/test-support/local-runtime";
import { native, workerManifest } from "~/test-support/user-store.test-fixture";

type Answer = Readonly<{ status: number; text: string }>;

type AnswerPattern = Readonly<{ status: number; text: unknown }>;

const rightKey = "synthetic-proof-key";

class ParserProof extends Context.Service<ParserProof, Miniflare>()(
  "@fidy/server/documents/document-parsing-limits.adapter.test/ParserProof"
) {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const manifest = yield* workerManifest("./documents/durable-parser-proof-worker.ts");

      return yield* Effect.acquireRelease(
        Effect.sync(() =>
          localMiniflare({
            workers: [
              {
                config: {
                  type: "worker",
                  name: "parser-proof",
                  compatibilityDate: "2026-09-08",
                  exports: { XlsxParserProof: { type: "durable-object", storage: "sqlite" } },
                  env: {
                    XLSX_PROOF_KEY: { type: "text", value: rightKey },
                    PARSER_PROOF: {
                      type: "durable-object",
                      worker: "parser-proof",
                      exportName: "XlsxParserProof",
                    },
                  },
                  manifest,
                },
              },
            ],
          })
        ),
        (runtime) => native(() => runtime.dispose())
      );
    })
  );
}

const parse = Effect.fnUntraced(function* (body: string | Uint8Array, key: string = rightKey) {
  const runtime = yield* ParserProof;

  const response = yield* native(() =>
    runtime.dispatchFetch("https://documents.test/statement", {
      method: "POST",
      headers: { "X-Xlsx-Proof-Key": key, connection: "close" },
      body,
    })
  );

  return {
    status: response.status,
    text: yield* native(() => response.text()),
  } satisfies Answer;
});

const parseFixture = Effect.fnUntraced(function* (name: string) {
  const path = `../ingestion/internal/fixtures/shared-string-${name}.xlsx`;

  return yield* parse(yield* native(() => Bun.file(new URL(path, import.meta.url)).bytes()));
});

const rejected = (status: number, reason: string): Answer => ({
  status,
  text: `{"outcome":"rejected","reason":"${reason}"}`,
});

const parsed = (format: string, rowCount: number): AnswerPattern => {
  const text: unknown = expect.stringContaining(
    `"format":"${format}","outcome":"parsed","rowCount":${rowCount}}`
  );

  return { status: 200, text };
};

it.layer(ParserProof.layer)((test) => {
  test.effect("refuses delimiter floods at the byte ceiling and keeps parsing statements", () =>
    Effect.gen(function* () {
      const floods = yield* Effect.forEach([",", ";", "\t"], (delimiter) =>
        parse(delimiter.repeat(5_242_880))
      );

      const refusal = rejected(413, "resource-limit");
      expect(floods).toEqual([refusal, refusal, refusal]);
      expect(
        yield* parse(
          'fecha,valor,detalle\n2026-08-01,100,"Mercado, centro\nlocal ""A"""\n2026-08-02,200,Taxi\n'
        )
      ).toEqual(parsed("csv", 2));
    })
  );

  test.effect("refuses only shared strings whose expanded total passes the limit", () =>
    Effect.gen(function* () {
      expect(yield* parseFixture("total-limit")).toEqual(rejected(413, "resource-limit"));
      expect(yield* parseFixture("small")).toEqual(parsed("xlsx", 1));
      expect(yield* parseFixture("row-limit")).toEqual(parsed("xlsx", 1));
    })
  );

  test.effect("guards the Durable Object with its key and serves concurrent statements", () =>
    Effect.gen(function* () {
      const one = "fecha,valor\n2026-08-01,100\n";
      expect(yield* parse(one, "wrong")).toEqual({ status: 404, text: "" });
      expect(yield* parse("")).toEqual(rejected(422, "malformed-file"));
      expect(
        yield* Effect.all([parse(one), parse(`${one}2026-08-02,200\n2026-08-03,300\n`)], {
          concurrency: 2,
        })
      ).toEqual([parsed("csv", 1), parsed("csv", 3)]);
    })
  );
});
