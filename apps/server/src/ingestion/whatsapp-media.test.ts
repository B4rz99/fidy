import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Layer, Match, Option, Redacted, Schema } from "effect";
import {
  OutboundHttpFailure,
  type OutboundHttpRequest,
  type OutboundHttpResponse,
} from "~/outbound-http/declarations";
import type { OutboundHttpService } from "~/outbound-http/operations";
import { UnknownJsonString } from "~/schema-codecs/declarations";
import { TestCrypto } from "~/test-support/crypto-harness";
import { WhatsAppBusinessPhoneNumberId, WhatsAppMediaId } from "~/whatsapp/declarations";
import { StatementContentDigest, maximumStatementBytes } from "./model.pure";
import { readWhatsAppMedia } from "./operations";

const content = new TextEncoder().encode("fecha,valor\n2026-09-01,45000\n");

const contentDigest = StatementContentDigest.make(
  "b5b5535410fc6f76823e03824daf667b731b74ea32d1d72fc90a15e53ca2310c"
);

const link = "https://api.kapso.ai/meta/whatsapp/media_download?token=signed%2Ftoken";

const linkWith = (token: string): string => link.replace("signed%2Ftoken", token);

const metadata = {
  id: "media-1",
  mime_type: "text/csv",
  sha256: contentDigest,
  file_size: 29,
  download_url: link,
  download_url_expires_at: "2026-09-01T12:00:00.001Z",
};

const response = (status: number, body: Uint8Array): OutboundHttpResponse => ({
  status,
  headers: {},
  body,
});

const complete = Effect.succeed(response(200, content));

type Answers = Readonly<{
  metadata: Readonly<Partial<Record<keyof typeof metadata, Schema.Json>>>;
  metadataStatus: number;
  download: Effect.Effect<OutboundHttpResponse, OutboundHttpFailure>;
}>;

const read = Effect.fn(function* (answers: Partial<Answers>) {
  const requests: Array<string> = [];

  const record = (request: string, answer: Answers["download"]): Answers["download"] =>
    Effect.suspend(() => {
      requests.push(request);

      return answer;
    });

  const json = yield* Schema.encodeEffect(UnknownJsonString)({ ...metadata, ...answers.metadata });

  const outbound: OutboundHttpService = {
    execute: Match.type<OutboundHttpRequest>().pipe(
      Match.tag("KapsoMediaMetadata", ({ mediaId, businessPhoneNumberId }) =>
        record(
          `metadata ${mediaId} ${businessPhoneNumberId}`,
          Effect.succeed(response(answers.metadataStatus ?? 200, new TextEncoder().encode(json)))
        )
      ),
      Match.tag("KapsoMediaDownload", ({ token }) =>
        record(`download ${Redacted.value(token)}`, answers.download ?? complete)
      ),
      Match.orElse((request) => Effect.die(request))
    ),
  };

  const outcome = yield* readWhatsAppMedia({
    outbound,
    mediaId: WhatsAppMediaId.make("media-1"),
    businessPhoneNumberId: WhatsAppBusinessPhoneNumberId.make("123456789"),
    current: DateTime.toEpochMillis(DateTime.makeUnsafe("2026-09-01T12:00:00.000Z")),
  }).pipe(
    Effect.catch(({ _tag }) => Effect.succeed(_tag)),
    Effect.provide(yield* Layer.build(TestCrypto))
  );

  return { requests, outcome };
});

const metadataRequest = "metadata media-1 123456789";

const delivered = (token: string): Effect.Success<ReturnType<typeof read>> => ({
  requests: [metadataRequest, `download ${token}`],
  outcome: { bytes: content, sha256: contentDigest },
});

const stoppedByMetadata = { requests: [metadataRequest], outcome: "WhatsAppMediaUnavailable" };

const stoppedByDownload = { ...delivered("signed/token"), outcome: "WhatsAppMediaUnavailable" };

const longest = "t".repeat(8192);

it.effect.each([
  ["a file", {}, "signed/token"],
  ["a token of 8,192 characters", { download_url: linkWith(longest) }, longest],
  ["a file size in text", { file_size: "29" }, "signed/token"],
  ["a CSV labelled as binary", { mime_type: "application/octet-stream" }, "signed/token"],
  ["a CSV labelled as old Excel", { mime_type: "application/vnd.ms-excel" }, "signed/token"],
] as const)("fetches %s by its metadata and signed download", ([_case, fields, token]) =>
  Effect.gen(function* () {
    expect(yield* read({ metadata: fields })).toStrictEqual(delivered(token));
  })
);

it.effect.each([maximumStatementBytes + 1, "5242881"])(
  "tells a file of %s bytes is too large without downloading it",
  (size) =>
    Effect.gen(function* () {
      expect(yield* read({ metadata: { file_size: size } })).toStrictEqual({
        requests: [metadataRequest],
        outcome: "WhatsAppMediaTooLarge",
      });
    })
);

it.effect.each([
  ["another origin", { download_url: link.replace("api.kapso.ai", "api.kapso.co") }],
  ["another port", { download_url: link.replace("kapso.ai", "kapso.ai:8443") }],
  ["a user", { download_url: link.replace("//", "//user@") }],
  ["a password", { download_url: link.replace("//", "//:secret@") }],
  ["http", { download_url: link.replace("https", "http") }],
  ["another path", { download_url: link.replace("media_download", "media") }],
  ["a fragment", { download_url: `${link}#part` }],
  ["an extra parameter", { download_url: `${link}&next=1` }],
  ["a repeated token", { download_url: `${link}&token=other` }],
  ["an empty token", { download_url: linkWith("") }],
  ["a token of 8,193 characters", { download_url: linkWith("t".repeat(8193)) }],
  ["no link", { download_url: "media_download" }],
  ["an expiry that is now", { download_url_expires_at: "2026-09-01T12:00:00.000Z" }],
  ["an expiry that is no time", { download_url_expires_at: "soon" }],
  ["the id of another media", { id: "media-2" }],
  ...[0, -29, 29.5, null, true, "0", "29.5"].map(
    (size) => [`the size ${JSON.stringify(size)}`, { file_size: size }] as const
  ),
] as const)("stops before the download when the metadata has %s", ([_case, fields]) =>
  Effect.gen(function* () {
    expect(yield* read({ metadata: fields })).toStrictEqual(stoppedByMetadata);
  })
);

it.effect("stops before the download when the metadata request is refused", () =>
  Effect.gen(function* () {
    expect(yield* read({ metadataStatus: 404 })).toStrictEqual(stoppedByMetadata);
  })
);

const failure = new OutboundHttpFailure({
  reason: "transport-failed",
  responseStatus: Option.none(),
  responseHeaders: {},
});

it.effect.each([
  ["redirects", {}, Effect.succeed(response(302, content))],
  ["fails", {}, Effect.fail(failure)],
  ["is longer than announced", { file_size: 28 }, complete],
  ["is empty", {}, Effect.succeed(response(200, new Uint8Array()))],
  ["is shorter than the largest size", { file_size: maximumStatementBytes }, complete],
  ["has another digest", {}, Effect.succeed(response(200, content.toReversed()))],
] as const)("gives no media when the download %s", ([_case, fields, download]) =>
  Effect.gen(function* () {
    expect(yield* read({ metadata: fields, download })).toStrictEqual(stoppedByDownload);
  })
);
