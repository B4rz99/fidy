import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { documentExtractionWorker } from "./document-extraction-worker";

type Binding = Parameters<typeof documentExtractionWorker.fetch>[1]["AI"]["toMarkdown"];

type Documents = Parameters<Binding>[0];

type Body = ConstructorParameters<typeof Response>[0];

type Answer = Readonly<{ status: number; body: unknown }>;

type Conversion = Readonly<{
  calls: ReadonlyArray<Documents>;
  send: (request: Request) => ReturnType<typeof answerOf>;
}>;

const ceiling = 5_242_880;

const answerOf = Effect.fnUntraced(function* (request: Request, toMarkdown: Binding) {
  const response = yield* Effect.tryPromise(() =>
    documentExtractionWorker.fetch(request, { AI: { toMarkdown } })
  );

  const body: unknown = yield* Effect.tryPromise(() => response.json());

  return { status: response.status, body } satisfies Answer;
});

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const fixture = Effect.fnUntraced(function* (name: string) {
  return yield* Effect.tryPromise(() =>
    Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).bytes()
  );
});

const smallestPdf = bytesOf("%PDF-1.7\n%%EOF");

const png = (width: number, height: number): Uint8Array<ArrayBuffer> => {
  const header = new Uint8Array(24);
  header.set(Uint8Array.fromBase64("iVBORw0KGgoAAAANSUhEUg=="));
  const view = new DataView(header.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);

  return header;
};

const extraction = (body: Body, init: RequestInit = {}): Request =>
  new Request("https://documents.test/extract", { ...init, method: "POST", body });

const markdown = { data: "# Extracto", format: "markdown" };

const converting = (
  reply: () => ReturnType<Binding> = () => Promise.resolve([markdown])
): Conversion => {
  const calls: Array<Documents> = [];

  const toMarkdown: Binding = (documents) => {
    calls.push(documents);

    return reply();
  };

  return { calls, send: (request) => answerOf(request, toMarkdown) };
};

const rejected = (status: number, reason: string): Answer => ({
  status,
  body: { outcome: "rejected", reason },
});

const elapsed: unknown = expect.toSatisfy((milliseconds: number) => milliseconds >= 0);

const converted = (outputBytes: number): Answer => ({
  status: 200,
  body: { outcome: "converted", outputBytes, elapsedMilliseconds: elapsed },
});

it.effect.each([
  {
    file: "valid-document.pdf",
    claimed: "image/png",
    name: "statement.pdf",
    type: "application/pdf",
  },
  { file: "valid-image.png", claimed: "application/pdf", name: "statement.png", type: "image/png" },
])("converts $file once under the name its bytes give it", ({ file, claimed, name, type }) =>
  Effect.gen(function* () {
    const { calls, send } = converting(() =>
      Promise.resolve([{ data: "Señal ✓", format: "markdown" }])
    );

    const bytes = yield* fixture(file);
    expect(yield* send(extraction(bytes, { headers: { "content-type": claimed } }))).toEqual(
      converted(10)
    );
    const documents = calls.flat();
    expect(documents.map((document) => [document.name, document.blob.type])).toEqual([
      [name, type],
    ]);
    expect(
      yield* Effect.tryPromise(() => Promise.all(documents.map(({ blob }) => blob.bytes())))
    ).toEqual([bytes]);
  })
);

it.effect.each([
  ["null", null],
  ["no list", markdown],
  ["an empty list", []],
  ["two results", [markdown, markdown]],
  ["missing markdown", [{ format: "markdown" }]],
  ["markdown that is not text", [{ data: 7, format: "markdown" }]],
  ["another format", [{ data: "<p>Extracto</p>", format: "html" }]],
  ["a reported error", [{ error: "private detail", format: "error" }]],
] as const)("reports a failed conversion when the binding answers %s", ([, reply]) =>
  Effect.gen(function* () {
    const { send } = converting(() => Promise.resolve(reply));
    expect(yield* send(extraction(smallestPdf))).toEqual(rejected(422, "conversion-failed"));
  })
);

it.effect("reports a failed conversion when the binding rejects", () =>
  Effect.gen(function* () {
    const { send } = converting(() => Promise.reject(new Error("private detail")));
    expect(yield* send(extraction(smallestPdf))).toEqual(rejected(422, "conversion-failed"));
  })
);

it.effect("refuses unusable documents before calling the binding", () =>
  Effect.gen(function* () {
    const { calls, send } = converting();
    const image = yield* fixture("valid-image.png");

    const cases = [
      [bytesOf("fecha,valor\n2026-08-01,100"), rejected(422, "unsupported-format")],
      [image.slice(0, 23), rejected(422, "malformed-file")],
      [bytesOf("%PDF-1.7\n%%EO"), rejected(422, "malformed-file")],
      [yield* fixture("protected-document.pdf"), rejected(422, "password-required")],
      [png(10_001, 1), rejected(413, "resource-limit")],
      [png(1, 10_001), rejected(413, "resource-limit")],
      [png(10_000, 4001), rejected(413, "resource-limit")],
    ] as const;

    expect(yield* Effect.forEach(cases, ([body]) => send(extraction(body)))).toEqual(
      cases.map(([, refusal]) => refusal)
    );
    expect(calls).toEqual([]);
    expect(yield* send(extraction(png(10_000, 4000)))).toEqual(converted(10));
  })
);

it.effect("refuses a declared length only above the input ceiling", () =>
  Effect.gen(function* () {
    const { calls, send } = converting();

    const declaring = (length: number): Request =>
      extraction(smallestPdf, { headers: { "content-length": String(length) } });

    expect(yield* send(declaring(ceiling + 1))).toEqual(rejected(413, "resource-limit"));
    expect(calls).toEqual([]);
    expect(yield* send(declaring(ceiling))).toEqual(converted(10));
  })
);

it.effect("cancels a stream that crosses the input ceiling and reads one that reaches it", () =>
  Effect.gen(function* () {
    const { calls, send } = converting();
    const cancelled = Promise.withResolvers<string>();
    const full = new Uint8Array(ceiling);

    const crossing = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        controller.enqueue(full);
        controller.enqueue(new Uint8Array(1));
      },
      cancel: (): void => cancelled.resolve("cancelled"),
    });

    expect(yield* send(extraction(crossing))).toEqual(rejected(413, "resource-limit"));
    expect(yield* Effect.tryPromise(() => cancelled.promise)).toBe("cancelled");
    expect(yield* send(extraction(full))).toEqual(rejected(422, "unsupported-format"));
    expect(calls).toEqual([]);
  })
);

it.effect("limits the converted text by its UTF-8 bytes", () =>
  Effect.gen(function* () {
    const convert = (data: string): ReturnType<typeof answerOf> =>
      converting(() => Promise.resolve([{ data, format: "markdown" }])).send(
        extraction(smallestPdf)
      );

    const largest = "é".repeat(524_288);
    expect(yield* convert(largest)).toEqual(converted(1_048_576));
    expect(yield* convert(`${largest}a`)).toEqual(rejected(413, "resource-limit"));
  })
);

const makeAbortController = (): AbortController => new AbortController();

it.effect("answers cancelled when the request is aborted during the conversion", () =>
  Effect.gen(function* () {
    const abort = makeAbortController();

    const { send } = converting(() => {
      abort.abort();

      return Promise.withResolvers<never>().promise;
    });

    expect(yield* send(extraction(smallestPdf, { signal: abort.signal }))).toEqual(
      rejected(499, "cancelled")
    );
  })
);
