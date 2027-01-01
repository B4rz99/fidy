import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { selectChecks } from "./ci-changes";
import {
  type CiJob,
  evaluateMergeGate,
  isolationStep,
  needsOwnerReview,
  ownerApproved,
  publishedCandidatesStep,
  publishedCliStep,
} from "./merge-gate";

type Selection = Omit<Parameters<typeof evaluateMergeGate>[0], "jobs">;

const nothing: Selection = {
  plan: selectChecks([]),
  native: false,
  nativeHarness: false,
  mobile: false,
};

const job = (
  name: string,
  conclusion = "success",
  steps: CiJob["steps"] = name === "Cloudflare adapters (1/4)"
    ? [{ name: isolationStep, conclusion: Option.some("success") }]
    : []
): CiJob => ({
  name,
  conclusion,
  steps,
});

const always = [job("Select affected checks"), job("Workspace Gate"), job("Secrets")];

const reasonsFor = (
  selection: Partial<Selection>,
  jobs: ReadonlyArray<CiJob>
): ReadonlyArray<string> => {
  const { passed, reasons } = evaluateMergeGate({
    ...nothing,
    ...selection,
    jobs: [...always, ...jobs],
  });

  expect(passed).toBe(reasons.length === 0);

  return reasons;
};

it("always requires the plan, the Workspace Gate and the secret scan", () => {
  expect(evaluateMergeGate({ ...nothing, jobs: always })).toStrictEqual({
    passed: true,
    reasons: [],
  });
  expect(evaluateMergeGate({ ...nothing, jobs: [] })).toStrictEqual({
    passed: false,
    reasons: [
      "Select affected checks did not report",
      "Workspace Gate did not report",
      "Secrets did not report",
    ],
  });
  expect(
    evaluateMergeGate({
      ...nothing,
      jobs: [
        job("Select affected checks", "failure"),
        job("Workspace Gate", "cancelled"),
        job("Secrets", "skipped"),
      ],
    })
  ).toStrictEqual({
    passed: false,
    reasons: [
      "Select affected checks concluded failure",
      "Workspace Gate concluded cancelled",
      "Secrets concluded skipped",
    ],
  });
});

const checkJobs = [
  "Builds",
  "Unit and artifact tests",
  "Cloudflare adapters (1/4)",
  "Cloudflare adapters (2/4)",
  "Cloudflare adapters (3/4)",
  "Cloudflare adapters (4/4)",
  "Cloudflare infrastructure tests",
  "SAST",
  "SCA",
];

const everyCheck: Partial<Selection> = { plan: selectChecks(["bun.lock"]) };

it("requires every selected job to succeed", () => {
  expect(
    reasonsFor(
      everyCheck,
      checkJobs.map((name) => job(name))
    )
  ).toStrictEqual([]);
  expect(reasonsFor(everyCheck, [])).toStrictEqual(
    checkJobs.map((name) => `${name} was selected but did not report`)
  );
  expect(
    reasonsFor(everyCheck, [
      job("Builds", "failure"),
      job("Unit and artifact tests", "cancelled"),
      job("Cloudflare adapters (1/4)", "skipped"),
      ...checkJobs.slice(3).map((name) => job(name)),
    ])
  ).toStrictEqual([
    "Builds concluded failure",
    "Unit and artifact tests concluded cancelled",
    "Cloudflare adapters (1/4) concluded skipped",
  ]);
});

it("lets an unselected job only be skipped", () => {
  expect(
    reasonsFor(
      {},
      checkJobs.map((name) => job(name, "skipped"))
    )
  ).toStrictEqual([]);
  expect(
    reasonsFor(
      {},
      checkJobs.map((name) => job(name))
    )
  ).toStrictEqual(checkJobs.map((name) => `${name} was not selected but ran`));
});

it("rejects a missing adapter shard even if another shard reports twice", () => {
  const missing = "Cloudflare adapters (2/4)";
  const jobs = checkJobs.map((name) => job(name === missing ? "Cloudflare adapters (1/4)" : name));
  expect(reasonsFor(everyCheck, jobs)).toStrictEqual([
    missing + " was selected but did not report",
  ]);
  expect(
    reasonsFor(
      everyCheck,
      checkJobs.map((name) => job(name, name === missing ? "failure" : "success"))
    )
  ).toStrictEqual([missing + " concluded failure"]);
});

it("requires the execution evidence step even when the shard is green", () => {
  expect(
    reasonsFor(
      everyCheck,
      checkJobs.map((name) => job(name, "success", []))
    )
  ).toStrictEqual(["PILOT-06 missing successful Transaction isolation check"]);
});

const emulator = "Android emulator / Development client";

it.each<readonly [boolean, CiJob, ReadonlyArray<string>]>([
  [true, job(emulator), []],
  [true, job(emulator, "skipped"), [`${emulator} concluded skipped`]],
  [true, job("Android emulator cache"), ["Android emulator was selected but did not report"]],
  [false, job(emulator, "skipped"), []],
  [false, job(emulator), [`${emulator} was not selected but ran`]],
  [false, job("Android emulator cache"), []],
])("with mobile inputs changed %s and %o, gives %o", (mobile, reported, reasons) => {
  expect(reasonsFor({ mobile }, [reported])).toStrictEqual(reasons);
});

const conformance = "Package CLI native conformance";

const candidatePlan = "Plan CLI candidates";

const recorded = (name: string, step: string): CiJob =>
  job(name, "success", [{ name: step, conclusion: Option.some("success") }]);

const publishedCli = recorded(conformance, publishedCliStep);

const publishedCandidates = recorded(candidatePlan, publishedCandidatesStep);

describe.each([
  {
    recorder: publishedCli,
    step: publishedCliStep,
    dependents: ["CLI native store (macos)", "CLI native store (windows)"],
    others: [publishedCandidates, job("Package CLI candidate (linux)", "skipped")],
  },
  {
    recorder: publishedCandidates,
    step: publishedCandidatesStep,
    dependents: ["Package CLI candidate (macos)", "Package CLI candidate (windows)"],
    others: [publishedCli, job("CLI native store (linux)", "skipped")],
  },
])("$recorder.name", ({ recorder, step, dependents, others }) => {
  const reasons = (
    record: CiJob,
    conclusion: string,
    selection: Partial<Selection> = {}
  ): ReadonlyArray<string> =>
    reasonsFor({ native: true, ...selection }, [
      ...others,
      record,
      ...dependents.map((name) => job(name, conclusion)),
    ]);

  const concluded = (conclusion: string): ReadonlyArray<string> =>
    dependents.map((name) => `${name} concluded ${conclusion}`);

  it("requires its dependents to be skipped once it recorded the published CLI", () => {
    expect(reasons(recorder, "skipped")).toStrictEqual([]);
    expect(reasons(recorder, "success")).toStrictEqual(
      dependents.map((name) => `${name} was not selected but ran`)
    );
  });

  it.each<readonly [string, CiJob["steps"]]>([
    ["a skipped step", [{ name: step, conclusion: Option.some("skipped") }]],
    ["an unfinished step", [{ name: step, conclusion: Option.none() }]],
    ["no step", []],
  ])("requires its dependents to succeed after %s", (_, steps) => {
    expect(reasons({ ...recorder, steps }, "success")).toStrictEqual([]);
    expect(reasons({ ...recorder, steps }, "skipped")).toStrictEqual(concluded("skipped"));
    expect(reasons({ ...recorder, steps }, "failure")).toStrictEqual(concluded("failure"));
  });

  it("does not trust the record of a failed job", () => {
    expect(reasons({ ...recorder, conclusion: "failure" }, "skipped")).toStrictEqual([
      `${recorder.name} concluded failure`,
      ...concluded("skipped"),
    ]);
  });

  it("requires its dependents again when the native harness changed", () => {
    const other = others.map(({ name }) => name).find((name) => name.endsWith("(linux)"));
    const harness = reasons(recorder, "skipped", { nativeHarness: true });
    expect(harness.toSorted()).toStrictEqual(
      [...concluded("skipped"), `${other} concluded skipped`].toSorted()
    );
  });
});

it("reports native jobs that are missing, and ones that ran unselected", () => {
  expect(reasonsFor({ native: true }, [])).toStrictEqual(
    [conformance, "CLI native store", candidatePlan, "Package CLI candidate"].map(
      (name) => `${name} was selected but did not report`
    )
  );
  expect(reasonsFor({}, [publishedCli, publishedCandidates])).toStrictEqual([
    `${conformance} was not selected but ran`,
    `${candidatePlan} was not selected but ran`,
  ]);
});

const rules = await Bun.file(".github/CODEOWNERS").text();

it("requires owner review for verification files including the ownership and enforcement rules", () => {
  for (const file of [
    ".github/CODEOWNERS",
    ".github/workflows/merge-gate.yml",
    "scripts/merge-gate.ts",
    "scripts/transaction-isolation.test.ts",
    "apps/server/src/transactions/native-history-channels.adapter.test.ts",
    "apps/server/src/agent/user-store.adapter.test.ts",
    "apps/server/src/transactions/formal/Isolation.tla",
    "tools/formal/check.sh",
  ]) {
    expect(needsOwnerReview({ paths: ["README.md", file], rules })).toBe(true);
  }

  expect(
    needsOwnerReview({ paths: ["README.md", "apps/server/src/transactions/runtime.ts"], rules })
  ).toBe(false);
  expect(() => needsOwnerReview({ paths: [], rules: "" })).toThrow();
});

it("requires the owner's explicit review on the exact head including self-authored PRs", () => {
  const owner = 124634329;
  const head = "a".repeat(40);
  const approval = { user: { id: owner }, state: "APPROVED", body: "", commit_id: head };
  const own = { ...approval, state: "COMMENTED", body: "Aprobado " + head };
  const other = { author: 1, head, reviews: [approval] };
  expect(ownerApproved(other)).toBe(true);
  expect(ownerApproved({ ...other, reviews: [] })).toBe(false);
  expect(ownerApproved({ ...other, head: "b".repeat(40) })).toBe(false);
  expect(ownerApproved({ ...other, reviews: [{ ...approval, user: { id: 1 } }] })).toBe(false);
  expect(
    ownerApproved({ ...other, reviews: [approval, { ...approval, state: "CHANGES_REQUESTED" }] })
  ).toBe(false);
  expect(ownerApproved({ ...other, reviews: [{ ...approval, state: "DISMISSED" }] })).toBe(false);
  expect(ownerApproved({ ...other, author: owner })).toBe(false);
  expect(ownerApproved({ ...other, author: owner, reviews: [own] })).toBe(true);
  expect(ownerApproved({ ...other, author: owner, reviews: [{ ...own, body: "Aprobado" }] })).toBe(
    false
  );
});
