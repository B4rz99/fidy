import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { SourceAttestationKind } from "./model.pure";

it("knows the five kinds of SourceAttestation", () => {
  const kinds = [
    "receipt-photo",
    "connection-movement",
    "manual",
    "statement-line",
    "notification-email",
  ];

  expect([...kinds, "photo"].filter(Schema.is(SourceAttestationKind))).toEqual(kinds);
});
