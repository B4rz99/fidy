import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { ProviderMessageEvidence } from "./model.pure";

const decode = Schema.decodeUnknownSync(ProviderMessageEvidence);

const evidence = {
  channel: "whatsapp",
  provider: "kapso",
  providerMessageId: "m".repeat(256),
};

it("keeps channel, provider and message ID unchanged", () => {
  expect(decode(evidence)).toEqual(evidence);
});

it.each(["channel", "provider", "providerMessageId"])(
  "rejects a blank, untrimmed or overlong %s",
  (field) => {
    for (const value of ["", " ", " a", "a ", "m".repeat(257)]) {
      expect(() => decode({ ...evidence, [field]: value })).toThrow(`at ["${field}"]`);
    }
  }
);
