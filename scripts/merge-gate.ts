#!/usr/bin/env bun

import { BunRuntime } from "@effect/platform-bun";
import { Data, Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  selectChecks,
  selectMobileChecks,
  selectNativeChecks,
  selectNativeHarness,
} from "./ci-changes";

type CiStep = Readonly<{ name: string; conclusion: Option.Option<string> }>;

export type CiJob = Readonly<{ name: string; conclusion: string; steps: ReadonlyArray<CiStep> }>;

type Plan = ReturnType<typeof selectChecks>;

type Group = Readonly<{ names: ReadonlyArray<string>; selected: boolean }>;

class MergeGateFailure extends Data.TaggedError("MergeGateFailure")<{
  readonly reason: string;
}> {}

const okStatus = 200;

const redirectStatus = 300;

const pageLimit = 100;

const alwaysSuccessful = ["Select affected checks", "Workspace Gate", "Secrets"] as const;

const failedConclusions = new Set([
  "action_required",
  "cancelled",
  "failure",
  "startup_failure",
  "timed_out",
]);

const jobMatches = (job: CiJob, name: string): boolean =>
  job.name === name || job.name.startsWith(name + " (") || job.name.startsWith(name + " / ");

type Selection = Readonly<{
  plan: Plan;
  native: boolean;
  nativeHarness: boolean;
  mobile: boolean;
}>;

const nativePackageJob = "Package CLI native conformance";

export const publishedCliStep = "Skip native stores for the published CLI";

const candidatePlanJob = "Plan CLI candidates";

export const publishedCandidatesStep = "Skip CLI candidates for the published CLI";

const recordedStep = (
  jobs: ReadonlyArray<CiJob>,
  marker: Readonly<{ job: string; step: string }>
): boolean =>
  jobs.some(
    (job) =>
      job.name === marker.job &&
      job.conclusion === "success" &&
      job.steps.some(
        (step) => step.name === marker.step && Option.contains(step.conclusion, "success")
      )
  );

export const isolationStep = "Verify executed Transaction isolation evidence";

const adapterGroups = (selected: boolean): ReadonlyArray<Group> =>
  selected
    ? [1, 2, 3, 4].map((index) => ({ names: [`Cloudflare adapters (${index}/4)`], selected }))
    : [{ names: ["Cloudflare adapters"], selected }];

const selectedGroups = (
  { plan, native, nativeHarness, mobile }: Selection,
  jobs: ReadonlyArray<CiJob>
): ReadonlyArray<Group> => [
  { names: ["Builds"], selected: plan.builds },
  { names: ["Unit and artifact tests"], selected: plan.unit },
  ...adapterGroups(plan["cloudflare-adapters"]),
  { names: ["Cloudflare infrastructure tests"], selected: plan["cloudflare-infra"] },
  { names: ["SAST"], selected: plan["security-sast"] },
  { names: ["SCA"], selected: plan["security-sca"] },
  { names: [nativePackageJob], selected: native },
  {
    names: ["CLI native store"],
    selected:
      native &&
      (nativeHarness || !recordedStep(jobs, { job: nativePackageJob, step: publishedCliStep })),
  },
  { names: [candidatePlanJob], selected: native },
  {
    names: ["Package CLI candidate"],
    selected:
      native &&
      (nativeHarness ||
        !recordedStep(jobs, { job: candidatePlanJob, step: publishedCandidatesStep })),
  },
  { names: ["Android emulator"], selected: mobile },
];

const groupReasons = (group: Group, jobs: ReadonlyArray<CiJob>): ReadonlyArray<string> => {
  const present = jobs.filter((job) => group.names.some((name) => jobMatches(job, name)));

  if (!group.selected) {
    return present.flatMap((job) =>
      job.conclusion === "skipped" ? [] : [`${job.name} was not selected but ran`]
    );
  }

  if (present.length === 0) {
    return [`${group.names[0]} was selected but did not report`];
  }

  const firstShard = "Cloudflare adapters (1/4)";

  if (
    group.names.includes(firstShard) &&
    present.every((job) => job.conclusion === "success") &&
    !recordedStep(present, { job: firstShard, step: isolationStep })
  ) {
    return ["PILOT-06 missing successful Transaction isolation check"];
  }

  return present.flatMap((job) =>
    job.conclusion === "success" ? [] : [`${job.name} concluded ${job.conclusion}`]
  );
};

const alwaysReasons = (jobs: ReadonlyArray<CiJob>): ReadonlyArray<string> =>
  alwaysSuccessful.flatMap((name) => {
    const job = jobs.find((entry) => entry.name === name);

    if (job === undefined) {
      return [`${name} did not report`];
    }

    return job.conclusion === "success" ? [] : [`${name} concluded ${job.conclusion}`];
  });

export type MergeGateVerdict = Readonly<{
  passed: boolean;
  reasons: ReadonlyArray<string>;
}>;

export const evaluateMergeGate = (
  input: Selection & Readonly<{ jobs: ReadonlyArray<CiJob> }>
): MergeGateVerdict => {
  const reasons = [
    ...alwaysReasons(input.jobs),
    ...selectedGroups(input, input.jobs).flatMap((group) => groupReasons(group, input.jobs)),
    ...input.jobs.flatMap((job) =>
      failedConclusions.has(job.conclusion) ? [`${job.name} concluded ${job.conclusion}`] : []
    ),
  ];

  return { passed: reasons.length === 0, reasons: [...new Set(reasons)] };
};

const Pull = Schema.Struct({
  user: Schema.Struct({ id: Schema.Int }),
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ sha: Schema.String }),
});

const JobsPage = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      conclusion: Schema.String,
      steps: Schema.Array(
        Schema.Struct({ name: Schema.String, conclusion: Schema.OptionFromNullOr(Schema.String) })
      ),
    })
  ),
});

const StatusBody = Schema.Struct({
  context: Schema.String,
  description: Schema.String,
  state: Schema.Literals(["success", "failure"]),
});

const failure = (reason: string): MergeGateFailure => new MergeGateFailure({ reason });

const required = (name: string): string => {
  const value = Bun.env[name];

  if (value === undefined || value.length === 0) throw failure(`${name} is required`);

  return value;
};

const api = (path: string): string => "https://api.github.com" + path;

const authorized = (
  request: HttpClientRequest.HttpClientRequest
): HttpClientRequest.HttpClientRequest =>
  request.pipe(
    HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
    HttpClientRequest.setHeader("authorization", `Bearer ${required("GH_TOKEN")}`),
    HttpClientRequest.setHeader("x-github-api-version", "2022-11-28")
  );

const readText = (path: string): Effect.Effect<string, MergeGateFailure, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;

    const response = yield* client
      .execute(authorized(HttpClientRequest.get(api(path))))
      .pipe(Effect.mapError((cause) => failure(String(cause))));

    if (response.status < okStatus || response.status >= redirectStatus) {
      return yield* failure(`GitHub API ${path} returned ${response.status}`);
    }

    return yield* response.text.pipe(Effect.mapError((cause) => failure(String(cause))));
  });

const report = (input: {
  readonly repository: string;
  readonly head: string;
  readonly state: "success" | "failure";
  readonly description: string;
}): Effect.Effect<void, MergeGateFailure, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (!/^[0-9a-f]{40}$/u.test(input.head)) {
      return;
    }

    const client = yield* HttpClient.HttpClient;

    const body = yield* Schema.encodeEffect(Schema.fromJsonString(StatusBody))({
      context: "Required Checks",
      description: input.description,
      state: input.state,
    }).pipe(Effect.mapError((cause) => failure(String(cause))));

    const response = yield* client
      .execute(
        authorized(
          HttpClientRequest.post(api(`/repos/${input.repository}/statuses/${input.head}`)).pipe(
            HttpClientRequest.bodyText(body, "application/json")
          )
        )
      )
      .pipe(Effect.mapError((cause) => failure(String(cause))));

    if (response.status < okStatus || response.status >= redirectStatus) {
      return yield* failure(`the status update returned ${response.status}`);
    }
  });

const changedPaths = (
  pullNumber: string,
  base: string,
  head: string
): Effect.Effect<ReadonlyArray<string>, MergeGateFailure> =>
  Effect.try({
    try: () => {
      const fetched = Bun.spawnSync([
        "git",
        "fetch",
        "--no-tags",
        "origin",
        `+refs/pull/${pullNumber}/head:refs/remotes/pull/head`,
      ]);

      if (fetched.exitCode !== 0) throw new Error("cannot fetch the pull request commits");

      const fetchedHead = Bun.spawnSync(["git", "rev-parse", "refs/remotes/pull/head"]);

      if (
        fetchedHead.exitCode !== 0 ||
        new TextDecoder().decode(fetchedHead.stdout).trim() !== head
      ) {
        throw new Error("Pull request head changed during review");
      }

      const diff = Bun.spawnSync([
        "git",
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        `${base}...refs/remotes/pull/head`,
      ]);

      if (diff.exitCode !== 0) throw new Error("cannot determine the pull request diff");

      return new TextDecoder().decode(diff.stdout).split("\0").filter(Boolean);
    },
    catch: (cause) => failure(String(cause)),
  });

const ownerId = 124634329;

const Review = Schema.Struct({
  user: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
  state: Schema.String,
  commit_id: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
});

export const ownerApproved = (
  input: Readonly<{ reviews: ReadonlyArray<typeof Review.Type>; head: string; author: number }>
): boolean => {
  const review = input.reviews.findLast(
    (item) => item.user?.id === ownerId && item.state !== "PENDING"
  );

  if (review === undefined || review.commit_id !== input.head) return false;

  if (input.author !== ownerId) return review.state === "APPROVED";

  return review.state === "COMMENTED" && review.body?.trim() === "Aprobado " + input.head;
};

export const needsOwnerReview = (
  input: Readonly<{ paths: ReadonlyArray<string>; rules: string }>
): boolean => {
  const entries = input.rules
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

  if (!entries.includes("/.github/CODEOWNERS @B4rz99")) {
    throw failure("Missing verification owners");
  }

  return entries.some((entry) => {
    const [pattern, login, extra] = entry.split(/\s+/u);

    if (
      pattern === undefined ||
      !/^\/[a-zA-Z0-9_.*/-]+$/u.test(pattern) ||
      login !== "@B4rz99" ||
      extra !== undefined
    ) {
      throw failure("Unsupported verification owner rule");
    }

    const path = pattern.slice(1);
    const matcher = new Bun.Glob(path.endsWith("/") ? path + "**" : path);

    return input.paths.some((file) => matcher.match(file));
  });
};

const checkOwner = Effect.fn(function* (
  input: Readonly<{
    repository: string;
    pullNumber: string;
    paths: ReadonlyArray<string>;
    head: string;
    author: number;
  }>
) {
  const rules = yield* Effect.tryPromise({
    try: () => Bun.file(".github/CODEOWNERS").text(),
    catch: () => failure("Cannot read trusted CODEOWNERS"),
  });

  if (!needsOwnerReview({ rules, paths: input.paths })) return true;

  const text = yield* readText(
    `/repos/${input.repository}/pulls/${input.pullNumber}/reviews?per_page=100`
  );

  const reviews = yield* Schema.decodeEffect(Review.pipe(Schema.Array, Schema.fromJsonString))(
    text
  ).pipe(Effect.mapError((cause) => failure(String(cause))));

  if (reviews.length === pageLimit) return yield* failure("Too many reviews to verify");

  return ownerApproved({ reviews, head: input.head, author: input.author });
});

const readPlan = (
  repository: string,
  pullNumber: string,
  head: string
): Effect.Effect<
  Selection & Readonly<{ approved: boolean }>,
  MergeGateFailure,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const pull = yield* readText(`/repos/${repository}/pulls/${pullNumber}`);

    const base = yield* Schema.decodeEffect(Schema.fromJsonString(Pull))(pull).pipe(
      Effect.mapError((cause) => failure(String(cause)))
    );

    if (base.head.sha !== head) return yield* failure("The reviewed commit is no longer current");
    const paths = yield* changedPaths(pullNumber, base.base.sha, head);

    const approved = yield* checkOwner({
      repository,
      pullNumber,
      paths,
      head,
      author: base.user.id,
    });

    return {
      approved,
      native: selectNativeChecks(paths),
      nativeHarness: selectNativeHarness(paths),
      mobile: selectMobileChecks(paths),
      plan: selectChecks(paths),
    };
  });

const readJobs = (
  repository: string,
  runId: string
): Effect.Effect<ReadonlyArray<CiJob>, MergeGateFailure, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const text = yield* readText(
      `/repos/${repository}/actions/runs/${runId}/jobs?per_page=100&page=1&filter=latest`
    );

    const page = yield* Schema.decodeEffect(Schema.fromJsonString(JobsPage))(text).pipe(
      Effect.mapError((cause) => failure(String(cause)))
    );

    if (page.jobs.length === pageLimit) {
      return yield* failure("the run reports too many jobs");
    }

    return page.jobs;
  });

const coordinates = Effect.gen(function* () {
  const head = Bun.env.HEAD_SHA ?? "";
  const pullNumber = Bun.env.PR_NUMBER ?? "";

  if (!/^[0-9a-f]{40}$/u.test(head)) {
    return yield* failure("HEAD_SHA is unavailable");
  }

  if (!/^\d+$/u.test(pullNumber)) {
    return yield* failure("PR_NUMBER is unavailable");
  }

  return { head, pullNumber };
});

const run = Effect.gen(function* () {
  const repository = required("REPOSITORY");
  const runId = required("RUN_ID");
  const { head, pullNumber } = yield* coordinates;

  const selection = yield* readPlan(repository, pullNumber, head);
  const jobs = yield* readJobs(repository, runId);
  const checks = evaluateMergeGate({ ...selection, jobs });

  const verdict = selection.approved
    ? checks
    : {
        passed: false,
        reasons: [
          ...checks.reasons,
          "Owner review required for this commit. Re-run Merge Gate after review.",
        ],
      };

  yield* report({
    repository,
    head,
    state: verdict.passed ? "success" : "failure",
    description: verdict.passed
      ? "Selected checks passed"
      : (verdict.reasons[0] ?? "Merge gate failed"),
  });

  yield* Effect.sync(() => {
    if (verdict.passed) {
      process.stdout.write("Merge gate passed.\n");

      return;
    }

    process.stderr.write(verdict.reasons.join("\n") + "\n");
    process.exitCode = 1;
  });
});

const entry = run.pipe(
  Effect.catch((error) =>
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        process.stderr.write(error.reason + "\n");
        process.exitCode = 1;
      });

      const repository = Bun.env.REPOSITORY ?? "";

      if (repository.length === 0) {
        return;
      }

      yield* report({
        repository,
        head: Bun.env.HEAD_SHA ?? "",
        state: "failure",
        description: "Merge gate could not verify the run",
      }).pipe(Effect.ignore);
    })
  )
);

if (import.meta.main) BunRuntime.runMain(entry.pipe(Effect.provide(FetchHttpClient.layer)));
