import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import publicWorker from "~/workers/public-worker";

const admissionKey = "test-only-admission-key-with-32-bytes";

const production = "https://app.fidyapp.com";

const forged = { "x-forwarded-for": "198.51.100.99", "x-pat-source": "f".repeat(64) };

const startPairing = Effect.fn(function* (
  headers: Readonly<Record<string, string>>,
  browserOrigin: string = production,
  key: string = admissionKey
) {
  const forwarded: Array<string> = [];

  const response = yield* Effect.tryPromise(() =>
    publicWorker.fetch(
      new Request("https://api.fidyapp.com/pat-pairings", { method: "POST", headers }),
      {
        BROWSER_ORIGIN: browserOrigin,
        LOCAL_CANONICAL_READ_BEARER: "",
        PAT_ADMISSION_KEY: key,
        RELEASE_GIT_SHA: "c".repeat(40),
        CORE: {
          fetch: (input) => {
            forwarded.push(new Request(input).headers.get("x-pat-source") ?? "");

            return Promise.resolve(new Response());
          },
        },
      }
    )
  );

  return { status: response.status, forwarded };
});

const visitors: ReadonlyArray<
  Readonly<{
    visitor: string;
    headers: Readonly<Record<string, string>>;
    browserOrigin: string;
    source: string;
  }>
> = [
  {
    visitor: "its connecting address",
    headers: { "cf-connecting-ip": "198.51.100.10" },
    browserOrigin: production,
    source: "2eea6d81082ac0ab24b3694acf738bdea4155622f325ba3fc904e6f00eca50d8",
  },
  {
    visitor: "its connecting address despite forged headers",
    headers: { ...forged, "cf-connecting-ip": "198.51.100.11" },
    browserOrigin: production,
    source: "a582a80e248392163c9bc888a52d8ab0d66b5bd05cf48901908bdea1bf4c8bb3",
  },
  {
    visitor: "one fixed local development visitor",
    headers: forged,
    browserOrigin: "http://127.0.0.1:5173",
    source: "dcc0529af14ac6092d694ce4d9a09ff70c2081eeb3b0ae958c6c731c89f6ad0f",
  },
];

it.effect.each(visitors)(
  "derives the anonymous source from $visitor",
  ({ headers, browserOrigin, source }) =>
    Effect.gen(function* () {
      expect(yield* startPairing(headers, browserOrigin)).toEqual({
        status: 200,
        forwarded: [source],
      });
    })
);

it.effect("forwards nothing to Core without a connecting address or a long enough key", () =>
  Effect.gen(function* () {
    const refused = { status: 503, forwarded: [] };

    expect(yield* startPairing({})).toEqual(refused);
    expect(yield* startPairing(forged)).toEqual(refused);
    expect(yield* startPairing(forged, "https://127.0.0.1:4173")).toEqual(refused);
    expect(
      yield* startPairing(
        { "cf-connecting-ip": "198.51.100.10" },
        production,
        admissionKey.slice(0, 31)
      )
    ).toEqual(refused);
  })
);
