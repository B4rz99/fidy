import { expect, it } from "vitest";
import { Exit, Schema } from "effect";
import { operationCatalog } from "~/api";
import { getAtomicBatchCallSchema } from "./declarations";

const candidateEmail = "ana@example.com";

const cases = [
  {
    operation: "memory.remember",
    input: { payload: { text: "Pays rent on Fridays" } },
    eligible: true,
    admitted: true,
  },
  {
    operation: "emailAuthentication.requestEmailReplacement",
    input: { payload: { candidateEmail } },
    eligible: false,
    admitted: false,
  },
  {
    operation: "emailAuthentication.completeEmailReplacement",
    input: { payload: { candidateEmail, combinedCode: "ABCD-EFGH-JKLM-NPQR-STUV-WXYZ" } },
    eligible: false,
    admitted: false,
  },
  {
    operation: "ingestion.submitForExtraction",
    input: {
      payload: {
        idempotencyKey: "10000000-0000-4000-8000-000000000001",
        reference: {
          stagingId: "20000000-0000-4000-8000-000000000002",
          byteLength: 1,
          sha256: "0".repeat(64),
        },
      },
    },
    eligible: true,
    admitted: false,
  },
];

it.each(cases)(
  "admits a valid $operation call to an atomic batch: $admitted, with catalog eligibility $eligible",
  ({ operation, input, eligible, admitted }) => {
    const target = operationCatalog.byId.get(operation);
    const callId = "5a0f8a2e-3c3e-4d53-b8d5-2f6c2f1f7f10";

    expect(target).toMatchObject({ atomicBatchEligible: eligible, policy: { kind: "mutation" } });
    expect(
      [
        Schema.decodeUnknownExit(target?.input ?? Schema.Never)(input),
        Schema.decodeUnknownExit(getAtomicBatchCallSchema())({ callId, operation, input }),
      ].map(Exit.isSuccess)
    ).toEqual([true, admitted]);
  }
);
