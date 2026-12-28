import { expect, layer } from "@effect/vitest";
import { Effect, Option, Predicate } from "effect";
import { WhatsAppBusinessPhoneNumberId, WhatsAppMediaId } from "~/whatsapp/declarations";
import type { OutboundHttpService } from "~/outbound-http/operations";
import { TestCrypto } from "~/test-support/crypto-harness";
import { readWhatsAppMedia } from "./operations";

const bytes = new TextEncoder().encode("date,amount,currency\n2026-04-01,13000,COP");

const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const metadata = {
  id: "statement123",
  mime_type: "text/csv",
  sha256,
  file_size: String(bytes.length),
  download_url: "https://api.kapso.ai/meta/whatsapp/media_download?token=signed-private-token",
  download_url_expires_at: "2026-04-03T12:14:00Z",
};

layer(TestCrypto)((it) => {
  it.effect("retrieves verified bytes when Kapso reports a numeric file size", () =>
    Effect.gen(function* () {
      const outbound: OutboundHttpService = {
        execute: (request) =>
          Effect.succeed({
            status: 200,
            headers: {},
            body: Predicate.isTagged(request, "KapsoMediaMetadata")
              ? new TextEncoder().encode(JSON.stringify({ ...metadata, file_size: bytes.length }))
              : bytes,
          }),
      };

      expect(yield* readWhatsAppMedia({ ...input, outbound })).toEqual({
        bytes,
        sha256,
      });
    })
  );

  it.effect("refuses redirected, failed and length-mismatched downloads", () =>
    Effect.forEach(
      [
        { status: 302, body: bytes },
        { status: 503, body: bytes },
        { status: 200, body: new Uint8Array(bytes.length + 1) },
        { status: 200, body: new Uint8Array(0) },
      ],
      (download) =>
        Effect.gen(function* () {
          const outbound: OutboundHttpService = {
            execute: (request) =>
              Effect.succeed(
                Predicate.isTagged(request, "KapsoMediaMetadata")
                  ? {
                      status: 200,
                      headers: {},
                      body: new TextEncoder().encode(JSON.stringify(metadata)),
                    }
                  : { ...download, headers: {} }
              ),
          };

          expect((yield* readWhatsAppMedia({ ...input, outbound }).pipe(Effect.flip))._tag).toBe(
            "WhatsAppMediaUnavailable"
          );
        }),
      { discard: true }
    )
  );
  it.effect("rejects a downloaded body whose declared digest does not match its bytes", () =>
    Effect.gen(function* () {
      const outbound: OutboundHttpService = {
        execute: (request) =>
          Effect.succeed({
            status: 200,
            headers: {},
            body: Predicate.isTagged(request, "KapsoMediaMetadata")
              ? new TextEncoder().encode(JSON.stringify({ ...metadata, sha256: "0".repeat(64) }))
              : bytes,
          }),
      };

      expect((yield* readWhatsAppMedia({ ...input, outbound }).pipe(Effect.flip))._tag).toBe(
        "WhatsAppMediaUnavailable"
      );
    })
  );

  const input = {
    kind: "statement" as const,
    mediaId: WhatsAppMediaId.make("statement123"),
    businessPhoneNumberId: WhatsAppBusinessPhoneNumberId.make("12345"),
    current: Date.parse("2026-04-03T12:10:00Z"),
  };

  it.effect(
    "retrieves bounded statement bytes through metadata and the fixed signed-download operation",
    () =>
      Effect.gen(function* () {
        let calls = 0;

        const outbound: OutboundHttpService = {
          execute: (request) => {
            calls += 1;

            return Effect.succeed({
              status: 200,
              headers: {},
              body: Predicate.isTagged(request, "KapsoMediaMetadata")
                ? new TextEncoder().encode(JSON.stringify(metadata))
                : bytes,
            });
          },
        };

        expect(yield* readWhatsAppMedia({ ...input, outbound })).toEqual({
          bytes,
          sha256,
        });
        expect(calls).toBe(2);
      })
  );

  it.effect.each([
    { kind: "photo" as const, mime_type: "image/jpeg", calls: 2 },
    { kind: "photo" as const, mime_type: "image/png", calls: 2 },
    { kind: "photo" as const, mime_type: "text/csv", calls: 1 },
    { kind: "photo" as const, mime_type: "image/webp", calls: 1 },
    { kind: "statement" as const, mime_type: "image/png", calls: 1 },
  ])(
    "downloads $mime_type as a $kind only when that kind admits it",
    ({ calls, kind, mime_type }) =>
      Effect.gen(function* () {
        let requests = 0;

        const outbound: OutboundHttpService = {
          execute: (request) => {
            requests += 1;

            return Effect.succeed({
              status: 200,
              headers: {},
              body: Predicate.isTagged(request, "KapsoMediaMetadata")
                ? new TextEncoder().encode(JSON.stringify({ ...metadata, mime_type }))
                : bytes,
            });
          },
        };

        const read = yield* readWhatsAppMedia({ ...input, kind, outbound }).pipe(Effect.option);

        expect(Option.isSome(read)).toBe(calls === 2);
        expect(requests).toBe(calls);
      })
  );

  it.effect.each([
    { download_url: "https://attacker.invalid/?token=secret" },
    {
      download_url: "https://user:secret@api.kapso.ai/meta/whatsapp/media_download?token=signed",
    },
    { download_url: "http://api.kapso.ai/meta/whatsapp/media_download?token=signed" },
    {
      download_url: "https://api.kapso.ai/meta/whatsapp/media_download?token=signed&extra=secret",
    },
    {
      download_url: "https://api.kapso.ai/meta/whatsapp/media_download?token=signed&token=other",
    },
    {
      download_url: "https://api.kapso.ai/meta/whatsapp/media_download?token=signed#fragment",
    },
    { download_url: "https://api.kapso.ai/meta/whatsapp/media_download?token=" },
    { download_url: "https://api.kapso.ai/other?token=signed" },
    { download_url_expires_at: "not-a-time" },
    { id: "foreign" },
    { download_url_expires_at: "2026-04-03T12:09:00Z" },
    { mime_type: "image/jpeg" },
    { file_size: "999999999" },
    { file_size: 999999999 },
    { file_size: 0 },
    { file_size: -1 },
    { file_size: 1.5 },
    { file_size: null },
    { file_size: true },
  ])(
    "rejects foreign origins, wrong media, expired links and non-statement MIME before download",
    (change) =>
      Effect.gen(function* () {
        let calls = 0;

        const outbound: OutboundHttpService = {
          execute: () => {
            calls += 1;

            return Effect.succeed({
              status: 200,
              headers: {},
              body: new TextEncoder().encode(JSON.stringify({ ...metadata, ...change })),
            });
          },
        };

        expect((yield* readWhatsAppMedia({ ...input, outbound }).pipe(Effect.flip))._tag).toBe(
          "WhatsAppMediaUnavailable"
        );
        expect(calls).toBe(1);
      })
  );
});
