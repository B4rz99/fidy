import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { documentParsingWorker } from "./document-parsing-worker";

const ceiling = 5_242_880;

const csv = "fecha,valor\n2026-08-01,100\n2026-08-02,200\n2026-08-03,300\n";

type Body = ConstructorParameters<typeof Response>[0];

type Answer = Readonly<{ status: number; body: unknown }>;

const parse = Effect.fnUntraced(function* (
  body: Body,
  init: RequestInit = {},
  env: Readonly<Record<string, string>> = {}
) {
  const response = yield* Effect.tryPromise(() =>
    documentParsingWorker.fetch(
      new Request("https://documents.test/statement", { ...init, method: "POST", body }),
      env
    )
  );

  const answer: unknown = yield* Effect.tryPromise(() => response.json());

  return { status: response.status, body: answer } satisfies Answer;
});

const fixture = Effect.fnUntraced(function* (path: string) {
  return yield* Effect.tryPromise(() => Bun.file(new URL(path, import.meta.url)).bytes());
});

const claiming = (contentType: string): RequestInit => ({
  headers: { "content-type": contentType },
});

const rejected = (status: number, reason: string): Answer => ({
  status,
  body: { outcome: "rejected", reason },
});

const elapsed: unknown = expect.toSatisfy((milliseconds: number) => milliseconds >= 0);

const parsed = (format: string, rowCount: number): Answer => ({
  status: 200,
  body: { outcome: "parsed", format, rowCount, elapsedMilliseconds: elapsed },
});

it.effect("parses only with the configured proof key", () =>
  Effect.gen(function* () {
    const withKey = (key: string): ReturnType<typeof parse> =>
      parse(csv, { headers: { "X-Xlsx-Proof-Key": key } }, { XLSX_PROOF_KEY: "right" });

    expect(yield* withKey("wrong")).toEqual(rejected(404, "not-found"));
    expect(yield* withKey("right")).toEqual(parsed("csv", 3));
  })
);

it.effect("recognizes statements from their bytes and makes no network request", () =>
  Effect.gen(function* () {
    const network = vi.spyOn(globalThis, "fetch");
    const xlsx = yield* fixture("../ingestion/internal/fixtures/synthetic-statement.xlsx");
    expect(yield* parse(csv, claiming("application/pdf"))).toEqual(parsed("csv", 3));
    expect(yield* parse(xlsx, claiming("text/csv"))).toEqual(parsed("xlsx", 2));
    expect(network).not.toHaveBeenCalled();
  })
);

it.effect.each(["valid-document.pdf", "protected-document.pdf", "valid-image.png"])(
  "refuses %s as an unsupported format",
  (name) =>
    Effect.gen(function* () {
      const bytes = yield* fixture(`./fixtures/${name}`);
      expect(yield* parse(bytes, claiming("text/csv"))).toEqual(
        rejected(422, "unsupported-format")
      );
    })
);

it.effect("refuses a declared length above the ceiling before reading the body", () =>
  Effect.gen(function* () {
    let reads = 0;

    const declaring = (length: number): ReturnType<typeof parse> =>
      parse(
        new ReadableStream<Uint8Array>(
          {
            pull: (controller): void => {
              reads += 1;
              controller.enqueue(new TextEncoder().encode(csv));
              controller.close();
            },
          },
          { highWaterMark: 0 }
        ),
        { headers: { "content-length": String(length) } }
      );

    expect(yield* declaring(ceiling + 1)).toEqual(rejected(413, "resource-limit"));
    expect(reads).toBe(0);
    expect(yield* declaring(ceiling)).toEqual(parsed("csv", 3));
  })
);

it.effect("cancels a stream soon after it crosses the ceiling", () =>
  Effect.gen(function* () {
    let reads = 0;
    const cancelled = Promise.withResolvers<string>();

    const endless = new ReadableStream<Uint8Array>(
      {
        pull: (controller): void => {
          reads += 1;
          controller.enqueue(new Uint8Array(ceiling / 5));
        },
        cancel: (): void => cancelled.resolve("cancelled"),
      },
      { highWaterMark: 0 }
    );

    expect(yield* parse(endless)).toEqual(rejected(413, "resource-limit"));
    expect(yield* Effect.tryPromise(() => cancelled.promise)).toBe("cancelled");
    expect(reads).toBeLessThanOrEqual(7);
  })
);

const makeAbortController = (): AbortController => new AbortController();

it.effect("answers cancelled and cancels the stream when the request is aborted", () =>
  Effect.gen(function* () {
    const abort = makeAbortController();
    const cancelled = Promise.withResolvers<string>();

    const silent = new ReadableStream<Uint8Array>(
      {
        pull: (): void => abort.abort(),
        cancel: (): void => cancelled.resolve("cancelled"),
      },
      { highWaterMark: 0 }
    );

    expect(yield* parse(silent, { signal: abort.signal })).toEqual(rejected(499, "cancelled"));
    expect(yield* Effect.tryPromise(() => cancelled.promise)).toBe("cancelled");
  })
);
