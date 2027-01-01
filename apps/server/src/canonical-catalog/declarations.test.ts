import { expect, it } from "vitest";
import { Exit, Option, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { FidyApi, operationCatalog } from "~/api";
import { getCanonicalOperationInput } from "~/canonical-operations/operations";
import {
  browserOperationPolicy,
  freshWebSessionOnly,
  userOwnedAgentCapability,
} from "~/canonical-policy/declarations";
import { atomicBatchChildOperations, getAtomicBatchCallSchema } from "~/operations/declarations";
import { makeOperationCatalog } from "./declarations";

const closeReport = HttpApiEndpoint.post("closeReport", "/reports", {
  success: Schema.String,
}).annotateMerge(
  browserOperationPolicy({
    access: freshWebSessionOnly,
    requiredTier: "pro",
    agentConfirmation: "required",
    kind: "mutation",
  })
);

const reports = HttpApiGroup.make("reports").annotate(OpenApi.Description, "Monthly reports.");

const catalogInput = (id: string): Schema.Codec<unknown, Schema.Json> =>
  Option.fromUndefinedOr(operationCatalog.byId.get(id)).pipe(Option.getOrThrow).input;

const batchChild = (operation: string, input: unknown): Exit.Exit<unknown, unknown> =>
  Schema.decodeUnknownExit(getAtomicBatchCallSchema())({
    callId: "7b1e4c52-08a4-4f0e-8f6b-5f0f5f3b9c11",
    operation,
    input,
  });

it("describes an operation by its group and carries its policy in the catalog and OpenAPI", () => {
  const api = HttpApi.make("probe").add(reports.add(closeReport));

  expect(makeOperationCatalog(api).byId.get("reports.closeReport")).toMatchObject({
    description: "Monthly reports.",
    policy: {
      access: freshWebSessionOnly,
      requiredTier: "pro",
      agentConfirmation: "required",
      kind: "mutation",
      webSessionCarriers: "browser",
    },
  });
  expect(OpenApi.fromApi(api).paths["/reports"]?.post).toMatchObject({
    "x-fidy-access": { type: "fresh-web-session-only" },
    "x-fidy-required-tier": "pro",
    "x-fidy-agent-confirmation": "required",
    "x-fidy-operation-kind": "mutation",
    "x-fidy-web-session-carriers": "browser",
  });
});

it("refuses an operation whose identifier is not qualified by its group", () => {
  const renamed = closeReport.annotate(OpenApi.Identifier, "reports.finishReport");

  expect(() => makeOperationCatalog(HttpApi.make("probe").add(reports.add(renamed)))).toThrow(
    "reports.closeReport"
  );
});

it("publishes in OpenAPI the patterns that decoding enforces", () => {
  expect(OpenApi.fromApi(FidyApi).components.schemas).toMatchObject({
    CanonicalOperationId: { pattern: String.raw`^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$` },
    Money: { properties: { amount: { pattern: String.raw`^(?:0|[1-9]\d*)(?:\.\d+)?$` } } },
    TokenBearer: { pattern: "^fin_[a-z0-9]{8}_[A-Za-z0-9_-]{32,}$" },
    TokenShortId: { pattern: "^[a-z0-9]{8}$" },
  });
});

it("decodes the absent filters of a needs-review list to none", () => {
  const input = getCanonicalOperationInput("ingestion.listNeedsReviewItems");

  expect(Schema.decodeSync(input)({ query: {} })).toStrictEqual({
    query: { offset: Option.none(), limit: Option.none(), status: Option.none() },
  });
});

it("takes a search text of 2 to 80 UTF-16 units", () => {
  const input = getCanonicalOperationInput("transactions.searchTransactions");

  expect(
    ["a", "😀", "a".repeat(80), "a".repeat(81)].map((text) =>
      Exit.isSuccess(Schema.decodeExit(input)({ query: { q: text } }))
    )
  ).toEqual([false, true, true, false]);
});

it.each([
  ["3f0c2f4e-6d5b-4a43-9a53-0d6f0c1b2a39", true],
  ["not-a-transaction", false],
])("agrees on Transaction ID %s in typed, catalog and batch input: %s", (id, accepted) => {
  const operation = "transactions.updateTransaction";
  const input = { params: { id }, payload: { expectedRevision: 0, changes: {} } };

  expect(
    [
      Schema.decodeExit(getCanonicalOperationInput(operation))(input),
      Schema.decodeExit(catalogInput(operation))(input),
      batchChild(operation, input),
    ].map(Exit.isSuccess)
  ).toEqual([accepted, accepted, accepted]);
});

it("trims a remembered text in typed input and in a batch child", () => {
  const input = { payload: { text: "  Pays rent on Fridays \n" } };
  const trimmed = { payload: { text: "Pays rent on Fridays" } };

  expect(Schema.decodeSync(getCanonicalOperationInput("memory.remember"))(input)).toStrictEqual(
    trimmed
  );
  expect(batchChild("memory.remember", input)).toMatchObject({ value: { input: trimmed } });
});

it("lets read alone change nothing but which Notices were seen", () => {
  const reads = operationCatalog.operations.filter(({ policy }) =>
    Option.contains(userOwnedAgentCapability(policy.access), "read")
  );

  const children = new Set(atomicBatchChildOperations(operationCatalog));

  const seen = reads.filter(({ id }) => id === "notices.markNoticesSeen");

  expect(reads.filter(({ policy }) => policy.kind !== "query")).toEqual(seen);
  expect(reads.filter((operation) => children.has(operation))).toEqual(seen);
});
