import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { expect, it } from "vitest";
import { makeOperationCatalog } from "../apps/server/src/canonical-catalog/declarations";
import {
  operationPolicy,
  userOwnedAgentScoped,
} from "../apps/server/src/canonical-policy/declarations";
import { type Requirement, isolationGate, requirements } from "./transaction-isolation";

const endpoint = HttpApiEndpoint.get("inspectProbe", "/transactions/probe/:id", {
  params: Schema.Struct({ id: Schema.String }),
  success: Schema.String,
})
  .annotate(OpenApi.Description, "Read an owned synthetic record.")
  .annotateMerge(
    operationPolicy({
      access: userOwnedAgentScoped("read"),
      requiredTier: "free",
      agentConfirmation: "not-required",
      kind: "query",
    })
  );

const api = HttpApi.make("probe").add(HttpApiGroup.make("transactions").add(endpoint));

const inventory = makeOperationCatalog(api).operations;

const rule: Requirement = {
  name: "inspectProbe",
  property: "PILOT-06",
  method: "GET",
  path: "/probe/:id",
  fields: ["params"],
  cases: [{ title: "probe", checks: 2, actors: 2, statuses: [200, 404] }],
};

type FixtureReport = {
  testResults: ReadonlyArray<{ name: string; assertionResults: ReadonlyArray<unknown> }>;
};

const report = (
  cases: ReadonlyArray<unknown>,
  operations: ReadonlyArray<unknown> = inventory
): FixtureReport => ({
  testResults: [
    {
      name: "/src/transactions/native-history-channels.adapter.test.ts",
      assertionResults: [
        {
          title: "inventory",
          status: "passed",
          meta: { replaySeed: 2834, inventory: operations, calls: [], actors: 0, checks: 1 },
        },
        ...cases,
      ],
    },
  ],
});

const exercise = (): ReadonlyArray<string> => {
  const records = new Map([["mine", "alice"]]);

  return ["alice", "bob"].map((actor) => {
    const result =
      records.get("mine") === actor ? new Response("mine") : new Response(null, { status: 404 });

    expect(result.status).toBe(actor === "alice" ? 200 : 404);

    return [endpoint.method, endpoint.path, result.status].join(" ");
  });
};

it("requires executed owned and foreign controls for a new assembled Transaction operation", () => {
  const missing = report([]);
  expect(isolationGate([])(missing)).toEqual(["PILOT-06 unclassified transactions.inspectProbe"]);
  expect(isolationGate([rule])(missing)).toHaveLength(1);
  const calls = exercise();
  const meta = { calls, checks: calls.length, actors: 2 };
  const result = { title: "probe", status: "passed", meta };

  const verify = (test: unknown): ReadonlyArray<string> => isolationGate([rule])(report([test]));

  expect(verify(result)).toEqual([]);
  expect(verify({ ...result, status: "skipped" })).toHaveLength(1);
  expect(verify({ ...result, meta: { ...meta, calls: calls.slice(0, 1) } })).toHaveLength(1);
  expect(verify({ ...result, meta: { ...meta, checks: 1 } })).toHaveLength(1);
  expect(verify({ ...result, meta: { ...meta, actors: 1 } })).toHaveLength(1);
});

it("rejects removals, renames, policy drift and duplicate identities independently of counts", () => {
  const [item] = inventory;

  const failure = (items: ReadonlyArray<unknown>): ReadonlyArray<string> =>
    isolationGate([rule])(report([], items));

  expect(failure([])).toContain(
    "PILOT-06 transactions.inspectProbe missing, duplicated or contract changed"
  );
  expect(failure([{ ...item, id: "transactions.renamed" }])).toHaveLength(2);
  expect(
    failure([{ ...item, policy: { ...item?.policy, agentConfirmation: "required" } }])
  ).toContain("PILOT-06 transactions.inspectProbe missing, duplicated or contract changed");
  expect(failure([...inventory, ...inventory])).toContain(
    "PILOT-06 transactions.inspectProbe missing, duplicated or contract changed"
  );
  expect(isolationGate([rule])({ testResults: [] })).toHaveLength(1);
});

it("rejects wrong subjects and foreign matches with identical search statuses and assertion counts", () => {
  const search = requirements.filter(({ name }) => name === "searchTransactions");

  const operations = inventory.map((item) => ({
    ...item,
    id: "transactions.searchTransactions",
    route: "/transactions/search",
    httpFields: ["query"],
  }));

  const verify = (exclusive: string): ReadonlyArray<string> =>
    isolationGate(search)(
      report(
        [
          {
            title: "answers a PAT and the hosted agent with the same private history",
            status: "passed",
            meta: {
              checks: 14,
              actors: 2,
              calls: Array.from({ length: 6 }, () => "GET /transactions/search 200"),
              historyTrace: [
                "0 pat /transactions/search shared matches",
                "0 pat /transactions/search first continued",
                "0 browser /transactions/search page second",
                "1 browser /transactions/search page peer",
                exclusive,
                "1 browser /transactions/search exclusive marker",
              ],
            },
          },
        ],
        operations
      )
    );

  expect(verify("0 pat /transactions/search exclusive empty")).toEqual([]);

  for (const altered of [
    "1 browser /transactions/search exclusive marker",
    "1 pat /transactions/search exclusive empty",
    "0 browser /transactions/search exclusive empty",
    "0 pat /transactions/search exclusive marker",
    "0 pat /transactions/search exclusive unexpected",
    "0 pat /transactions/search shared empty",
  ]) {
    expect(verify(altered)).toEqual([
      "PILOT-04 transactions.searchTransactions missing or weakened answers a PAT and the hosted agent with the same private history",
    ]);
  }
});
