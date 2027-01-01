import { expect, it } from "vitest";
import { BigDecimal, DateTime, Option, Result, Schema } from "effect";
import { OpenApi } from "effect/http-api";
import { FidyApi } from "~/api";
import {
  OperationAccessCaller,
  type OperationPolicyValue,
  userOwnedAgentScoped,
  webOrHosted,
} from "~/canonical-policy/declarations";
import type { SuggestedOperation } from "~/public-http/declarations";
import {
  type SuggestedOperationCandidate,
  canCallOperation,
  checkpointSuggestedOperations,
  freePatCaller,
  suggestOperation,
} from "./operations";

const agent = freePatCaller(["read", "write"]);

const checkpoint = (
  candidates: ReadonlyArray<SuggestedOperationCandidate>,
  caller = agent
): ReadonlyArray<SuggestedOperation> => checkpointSuggestedOperations({ candidates, caller });

const recall = (hint = "Read what the User asked to keep."): SuggestedOperationCandidate =>
  suggestOperation({ tool: "memory.recall", hint });

const capture = (
  payload: Option.Option.Value<
    Extract<SuggestedOperationCandidate, { tool: "transactions.createTransaction" }>["args"]
  >["payload"]
): SuggestedOperationCandidate =>
  suggestOperation({
    tool: "transactions.createTransaction",
    args: Option.some({ payload }),
    hint: "Record the movement.",
  });

const captureOf = (pesos: bigint): SuggestedOperationCandidate =>
  capture({
    money: { amount: BigDecimal.make(pesos, 0), currency: "COP" },
    counterparty: Option.none(),
    direction: "outflow",
    categoryId: Option.none(),
    notes: Option.none(),
    occurredAt: DateTime.makeUnsafe("2026-03-04T05:06:07Z"),
  });

const Published = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Record(
      Schema.String,
      Schema.Struct({
        operationId: Schema.String,
        "x-fidy-access": Schema.Struct({
          scope: Schema.optionalKey(Schema.Struct({ evaluation: Schema.String })),
        }),
      })
    )
  ),
  components: Schema.Struct({
    schemas: Schema.StructWithRest(
      Schema.Struct({
        SuggestedOperation: Schema.Struct({
          anyOf: Schema.Array(
            Schema.Struct({
              properties: Schema.Struct({
                tool: Schema.Struct({ enum: Schema.Array(Schema.String) }),
                args: Schema.optionalKey(Schema.Json),
              }),
            })
          ),
        }),
      }),
      [Schema.Record(Schema.String, Schema.Json)]
    ),
  }),
});

it("publishes one suggestion with partial arguments for each operation of one agent capability", () => {
  const { paths, components } = FidyApi.pipe(OpenApi.fromApi, Schema.decodeUnknownSync(Published));
  const members = components.schemas.SuggestedOperation.anyOf.map(({ properties }) => properties);

  const suggestible = Object.values(paths)
    .flatMap((methods) => Object.values(methods))
    .filter((operation) => operation["x-fidy-access"].scope?.evaluation === "operation");

  expect(members.flatMap(({ tool }) => tool.enum).toSorted()).toEqual(
    suggestible.map(({ operationId }) => operationId).toSorted()
  );
  expect(
    members.find(({ tool }) => tool.enum.includes("transactions.createTransaction"))
  ).toMatchObject({
    args: { properties: { payload: { $ref: "#/components/schemas/CreateTransactionInput" } } },
  });
  expect(components.schemas.CreateTransactionInput).toHaveProperty("properties.money");
  expect(components.schemas.CreateTransactionInput).not.toHaveProperty("required");
});

it("accepts complete arguments and partial ones whose checks cannot run yet", () => {
  const candidates = [captureOf(1n), capture({ money: { currency: "COP" } })];

  expect(checkpoint(candidates)).toStrictEqual(candidates);
});

it.each([
  ["complete arguments that break a check", captureOf(0n)],
  ["an unknown tool", Object.assign(recall(), { tool: "memory.unknown" })],
  [
    "a value that the target refuses",
    Object.assign(capture({}), { args: Option.some({ payload: { direction: "sideways" } }) }),
  ],
  [
    "an argument that the target does not have",
    Object.assign(capture({}), { args: Option.some({ payload: { amount: 1 } }) }),
  ],
  ["arguments for an operation without input", Object.assign(recall(), { args: Option.some({}) })],
])("rejects %s", (_, candidate) => {
  expect(() => checkpoint([candidate])).toThrow();
});

it("takes one sentence of at most 140 characters as a hint", () => {
  const hints = [
    `${"a".repeat(139)}.`,
    "Check fees, e.g. transfers, before v1.2 ships.",
    `${"a".repeat(140)}.`,
    "Check the fees. Then pay.",
  ];

  expect(
    hints.map((hint) => Result.isSuccess(Result.try(() => checkpoint([recall(hint)]))))
  ).toEqual([true, true, false, false]);
});

it("limits suggestions to three after removing those the caller cannot call", () => {
  const callable = [recall("First."), recall("Second."), recall("Third.")];
  const reader = freePatCaller(["read"]);

  expect(checkpoint([captureOf(1n), ...callable], reader)).toStrictEqual(callable);
  expect(() => checkpoint([recall("Zeroth."), ...callable], reader)).toThrow();
});

it("allows an operation only to a caller with both its access and its AccessTier", () => {
  const web: OperationPolicyValue = {
    access: webOrHosted,
    requiredTier: "free",
    agentConfirmation: "not-required",
    kind: "query",
    webSessionCarriers: "browser-and-app",
  };

  const pro: OperationPolicyValue = {
    ...web,
    access: userOwnedAgentScoped("read"),
    requiredTier: "pro",
  };

  const session = OperationAccessCaller.WebSession({ fresh: false, carrier: "browser" });

  const cases = [
    { policy: web, caller: agent, callable: false },
    { policy: web, caller: { accessCaller: session, tier: "pro" }, callable: true },
    { policy: pro, caller: agent, callable: false },
    { policy: pro, caller: { ...agent, tier: "pro" }, callable: true },
  ] as const;

  expect(
    cases.map(({ policy, caller }) => [
      canCallOperation(policy, caller),
      canCallOperation(caller)(policy),
    ])
  ).toEqual(cases.map(({ callable }) => [callable, callable]));
});
