import { Equal, Schema } from "effect";

const operation = Schema.Struct({
  id: Schema.String,
  method: Schema.String,
  route: Schema.String,
  httpFields: Schema.Array(Schema.String),
  atomicBatchEligible: Schema.Boolean,
  policy: Schema.Json,
});

const replaySeed = 2834;

const passed = Schema.is(Schema.Struct({ status: Schema.Literal("passed") }));

const evidence = Schema.Struct({
  title: Schema.String,
  status: Schema.String,
  meta: Schema.Struct({
    calls: Schema.Array(Schema.String),
    historyTrace: Schema.Array(Schema.String).pipe(Schema.optionalKey),
    actors: Schema.Finite,
    checks: Schema.Finite,
    replaySeed: Schema.optionalKey(Schema.Int),
    inventory: operation.pipe(Schema.Array, Schema.optionalKey),
  }),
});

const report = Schema.Struct({
  testResults: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      assertionResults: Schema.Array(Schema.Unknown),
    })
  ),
});

const controlCase = Schema.Struct({
  title: Schema.String,
  checks: Schema.Int,
  statuses: Schema.Array(Schema.Int),
  trace: Schema.Array(Schema.String).pipe(Schema.optionalKey),
  actors: Schema.optionalKey(Schema.Int),
  runs: Schema.optionalKey(Schema.Int),
});

type Case = typeof controlCase.Type;

const requirement = Schema.Struct({
  name: Schema.String,
  property: Schema.String,
  method: Schema.String,
  path: Schema.String,
  fields: Schema.Array(Schema.String),
  confirmation: Schema.optionalKey(Schema.Literals(["hosted-only", "required"])),
  cases: Schema.Array(controlCase),
});

export type Requirement = typeof requirement.Type;

const capability = Schema.TaggedStruct("Operation", { capability: Schema.String });

const access = Schema.TaggedStruct("UserOwnedAgentScoped", { scope: capability });

const ok = 200;

const created = 201;

const invalid = 400;

const forbidden = 403;

const missing = 404;

const unavailable = 503;

const history = "answers a PAT and the hosted agent with the same private history";

const writeCases = (action: string): ReadonlyArray<Case> => [
  {
    title: "commits owned corrections",
    checks: 23,
    statuses: action === "update" ? [forbidden, ok] : [ok],
  },
  {
    title: "rejects foreign " + action + " without",
    checks: 14,
    statuses: [missing, missing, missing],
  },
];

export const requirements: ReadonlyArray<Requirement> = [
  {
    name: "listTransactions",
    property: "PILOT-01",
    method: "GET",
    path: "",
    fields: ["query"],
    cases: [
      {
        title: history,
        checks: 14,
        actors: 2,
        trace: ["0 pat /transactions list primary"],
        statuses: [ok],
      },
    ],
  },
  {
    name: "getTransaction",
    property: "PILOT-01",
    method: "GET",
    path: "/:id",
    fields: ["params"],
    cases: [
      {
        title: "hides foreign and malformed",
        checks: 13,
        statuses: [ok, missing, missing, missing, missing],
      },
    ],
  },
  {
    name: "createTransaction",
    property: "PILOT-02",
    method: "POST",
    path: "",
    fields: ["payload"],
    cases: [
      {
        title: "isolates two owners sharing retry key",
        checks: 14,
        actors: 2,
        runs: 2,
        statuses: [created, created, created, created, invalid, invalid],
      },
      {
        title: "rolls back a whole capture",
        checks: 15,
        statuses: [unavailable, created, unavailable, created],
      },
    ],
  },
  {
    name: "updateTransaction",
    property: "PILOT-02",
    method: "PUT",
    path: "/:id",
    fields: ["params", "payload"],
    confirmation: "hosted-only",
    cases: writeCases("update"),
  },
  {
    name: "updateTransactions",
    property: "PILOT-02",
    method: "POST",
    path: "/corrections",
    fields: ["payload"],
    confirmation: "hosted-only",
    cases: writeCases("bulk"),
  },
  {
    name: "deleteTransaction",
    property: "PILOT-02",
    method: "DELETE",
    path: "/:id",
    fields: ["params"],
    confirmation: "required",
    cases: writeCases("delete"),
  },
  {
    name: "linkTransactions",
    property: "PILOT-02",
    method: "POST",
    path: "/link",
    fields: ["payload"],
    cases: writeCases("link"),
  },
  {
    name: "unlinkTransactions",
    property: "PILOT-02",
    method: "POST",
    path: "/unlink",
    fields: ["payload"],
    cases: writeCases("unlink"),
  },
  {
    name: "summarizeTransactions",
    property: "PILOT-03",
    method: "GET",
    path: "/totals",
    fields: ["query"],
    cases: [{ title: "isolates query totals", checks: 11, actors: 2, statuses: [ok, ok, ok] }],
  },
  {
    name: "searchTransactions",
    property: "PILOT-04",
    method: "GET",
    path: "/search",
    fields: ["query"],
    cases: [
      {
        title: history,
        checks: 14,
        actors: 2,
        trace: [
          "0 pat /transactions/search shared matches",
          "0 pat /transactions/search first continued",
          "0 browser /transactions/search page second",
          "1 browser /transactions/search page peer",
          "0 pat /transactions/search exclusive empty",
          "1 browser /transactions/search exclusive marker",
        ],
        statuses: [ok, ok, ok, ok, ok, ok],
      },
    ],
  },
  {
    name: "listSourceAttestations",
    property: "PILOT-05",
    method: "GET",
    path: "/:id/source-attestations",
    fields: ["params"],
    cases: [
      {
        title: "keeps retained sources",
        checks: 18,
        actors: 2,
        statuses: [ok, ok, ok, ok, ok, missing, missing, ok, ok, missing, missing],
      },
    ],
  },
];

const contract = (rule: Requirement): typeof operation.Type => {
  const read = rule.method === "GET";

  return {
    id: "transactions." + rule.name,
    method: rule.method,
    route: "/transactions" + rule.path,
    httpFields: rule.fields,
    atomicBatchEligible: true,
    policy: {
      access: access.make({ scope: capability.make({ capability: read ? "read" : "write" }) }),
      requiredTier: "free",
      agentConfirmation: rule.confirmation ?? "not-required",
      kind: read ? "query" : "mutation",
      webSessionCarriers: "browser-and-app",
    },
  };
};

const covers = (test: typeof evidence.Type, control: Case, route: string): boolean => {
  const { calls, actors, checks } = test.meta;

  if (test.status !== "passed" || checks < control.checks || actors < (control.actors ?? 1)) {
    return false;
  }

  if (control.trace !== undefined) {
    const path = route.split(" ")[1];
    const trace = test.meta.historyTrace?.filter((item) => item.split(" ")[2] === path);

    if (!Equal.equals(trace, control.trace)) return false;
  }

  const actual = calls.filter((call) => call.startsWith(route + " ")).toSorted();

  return Equal.equals(actual, control.statuses.map((status) => route + " " + status).toSorted());
};

export const isolationGate =
  (rules: ReadonlyArray<Requirement>) =>
  (input: unknown): ReadonlyArray<string> => {
    const suites = Schema.decodeUnknownSync(report)(input).testResults.filter(({ name }) =>
      name
        .replaceAll("\\", "/")
        .endsWith("/src/transactions/native-history-channels.adapter.test.ts")
    );

    const [suite] = suites;

    if (suite === undefined || suites.length !== 1) {
      return ["PILOT-06 missing or duplicate isolation suite"];
    }

    const tests = Schema.decodeUnknownSync(Schema.Array(evidence))(
      suite.assertionResults.filter(passed)
    );

    const inventories = tests.filter(
      (test) => test.status === "passed" && test.meta.inventory !== undefined
    );

    const inventory = inventories[0]?.meta.inventory;

    if (inventory === undefined || inventories.length !== 1) {
      return ["PILOT-06 missing or duplicate assembled inventory"];
    }

    if (inventories[0]?.meta.replaySeed !== replaySeed) {
      return ["PILOT-06 missing or changed replay seed"];
    }

    const expected = rules.map(contract);

    const unknown = inventory
      .filter(({ id }) => !expected.some((item) => item.id === id))
      .map(({ id }) => "PILOT-06 unclassified " + id);

    const failures = rules.flatMap((rule) => {
      const target = contract(rule);
      const label = rule.property + " " + target.id;
      const matches = inventory.filter(({ id }) => id === target.id);

      if (!Equal.equals(matches, [target])) {
        return [label + " missing, duplicated or contract changed"];
      }

      if (rule.cases.length === 0) return [label + " missing controls"];

      return rule.cases.flatMap((control) => {
        const group = tests.filter(({ title }) => title.startsWith(control.title));
        const route = target.method + " " + target.route;

        return group.length === (control.runs ?? 1) &&
          group.every((test) => covers(test, control, route))
          ? []
          : [label + " missing or weakened " + control.title];
      });
    });

    return [...unknown, ...failures];
  };

if (import.meta.main) {
  const path = Bun.argv[2];

  if (path === undefined) throw new Error("Expected a Vitest JSON report");
  const failures = isolationGate(requirements)(await Bun.file(path).json());

  if (failures.length > 0) {
    throw new Error(["PILOT-06 replay seed " + replaySeed, ...failures].join("\n"));
  }

  for (const rule of requirements) {
    process.stdout.write(
      rule.property + " transactions." + rule.name + " passed (suite seed " + replaySeed + ")\n"
    );
  }
}
