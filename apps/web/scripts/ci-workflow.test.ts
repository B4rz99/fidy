import { it } from "@effect/vitest";
import { type Cause, Effect } from "effect";
import { expect } from "vitest";

const workflow = (name: string): Effect.Effect<string, Cause.UnknownError> =>
  Effect.tryPromise(() =>
    Bun.file(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url)).text()
  );

const env: unknown = expect.objectContaining({
  PR_NUMBER: "${{ github.event.workflow_run.pull_requests[0].number }}",
});

const evaluation: unknown = expect.objectContaining({ run: "bun scripts/merge-gate.ts", env });

const steps: unknown = expect.arrayContaining([evaluation]);

it.effect("evaluates the merge gate for the PR of every completed Checks run", () =>
  Effect.gen(function* () {
    const gate = Bun.YAML.parse(yield* workflow("merge-gate"));

    expect(gate).toMatchObject({
      on: { workflow_run: { workflows: ["Checks"], types: ["completed"] } },
      permissions: { statuses: "write" },
      jobs: {
        "required-checks": { steps },
      },
    });
  })
);

it.effect("pins every external Action in the Checks workflow to a commit", () =>
  Effect.gen(function* () {
    const actions = Array.from(
      (yield* workflow("ci")).matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gmu),
      ([, action]) => action
    ).filter((action) => action?.startsWith("./") === false);

    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter((action) => !/@[0-9a-f]{40}$/u.test(action ?? ""))).toStrictEqual([]);
  })
);
