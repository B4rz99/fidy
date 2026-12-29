import { Result, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ErasureCustodyEvidence, ErasureOperatorReceipt, ErasureRequest } from "./model.pure";

const reference = "20000000-0000-4000-8000-000000000001";

const refused = (schema: Schema.ConstraintDecoder<unknown>, value: unknown): boolean =>
  Result.isFailure(Schema.decodeUnknownResult(schema)(value));

const evidence = { reference, custodian: "Resend", evidenceRef: reference };

describe("erasure contracts", () => {
  it("admits only an explicitly confirmed request", () => {
    expect(Schema.decodeSync(ErasureRequest)({ confirm: true })).toEqual({ confirm: true });
    expect(refused(ErasureRequest, { confirm: false })).toBe(true);
  });

  it.each([
    ["Draining", "admitted-work"],
    ["Draining", "connection-suppression"],
    ["Sealing", "continue"],
    ["Erasing", "continue"],
    ["ExternalPending", "provider-evidence"],
    ["Complete", "none"],
  ])("round-trips an operator receipt that is %s with next step %s", (state, next) => {
    const receipt = {
      reference,
      state,
      next,
      completed: ["transactions", "memory", "consent"],
      custodians: [
        { custodian: "Cloudflare", status: "Accepted" },
        { custodian: "Resend", status: "Unresolved", reason: "retention-conflict" },
      ],
      recoveryUntilMs: null,
    };

    const decoded = Schema.decodeUnknownSync(ErasureOperatorReceipt)(receipt);
    expect(Schema.encodeSync(ErasureOperatorReceipt)(decoded)).toEqual(receipt);
  });

  it.each([
    { status: "Accepted" },
    { status: "Verified" },
    { status: "NotApplicable" },
    { status: "Unresolved", reason: "capability-unverified" },
    { status: "Unresolved", reason: "retention-conflict" },
    { status: "Unresolved", reason: "request-declined" },
  ])("round-trips custody evidence with outcome %j", (outcome) => {
    const decoded = Schema.decodeUnknownSync(ErasureCustodyEvidence)({ ...evidence, outcome });
    expect(Schema.encodeSync(ErasureCustodyEvidence)(decoded)).toEqual({ ...evidence, outcome });
  });

  it.each([
    { custodian: "Dropbox", outcome: { status: "Accepted" } },
    { outcome: { status: "Pending" } },
    { outcome: { status: "Unresolved", reason: "attempts-exhausted" } },
  ])("refuses custody evidence with %j", (change) => {
    expect(refused(ErasureCustodyEvidence, { ...evidence, ...change })).toBe(true);
  });
});
