import { Result, Schema } from "effect";
import { expect, it } from "vitest";
import { RawEmailIngestSample } from "./material";

const refusalFor = (expiresAt: string): string =>
  Schema.decodeResult(RawEmailIngestSample)({
    id: "00000000-0000-4000-8000-000000000001",
    receivedEmailId: "email-1",
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone: "America/Bogota",
    sourceFormat: "notification-email",
    sourceProvider: "cloudflare-email",
    parserRevision: "parser-v1",
    content: {
      receivedEmailId: "email-1",
      from: "ana@x.co",
      to: [],
      subject: "Compra",
      inlineImages: [],
      createdAt: "2026-12-01T10:00:00.000Z",
    },
    retainedAt: "2026-12-01T10:00:00.000Z",
    expiresAt,
  }).pipe(Result.match({ onSuccess: () => "none", onFailure: (error) => error.message }));

it("keeps a raw email sample only when it expires after it was retained", () => {
  expect(refusalFor("2026-12-01T10:00:00.001Z")).toBe("none");
  expect(refusalFor("2026-12-01T10:00:00.000Z")).toBe(
    'Expected expiry after retention\n  at ["expiresAt"]'
  );
});
