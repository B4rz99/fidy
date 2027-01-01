import { BunServices } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { expect } from "vitest";

const fakeBun = `#!/bin/bash
printf '%s\\n' "$*" >"$EVIDENCE/prerequisite"
exit "$PREREQUISITE_STATUS"
`;

const fakeWrangler = `#!/bin/bash
tell() {
  exec 3<>"/dev/tcp/127.0.0.1/$OPENAI_CONFORMANCE_PORT"
  printf 'GET /%s HTTP/1.1\\r\\nHost: worker\\r\\nConnection: close\\r\\n\\r\\n' "$1" >&3
  cat <&3 >/dev/null
}
trap 'tell stopping; tell settled; exit 0' TERM
printf '%s\\n' "$@" >"$EVIDENCE/worker"
cat "$(dirname "$3")/.dev.vars" >"$EVIDENCE/secrets"
head -c 100000 /dev/zero >&2
tell started
sleep infinity &
wait
`;

const recordingCurl = (curl: string): string => `#!/bin/bash
printf '%s\\n' "$*" >>"$EVIDENCE/curl"
args=("$@")
if [[ -n "$STALLED" && "\${!#}" == *"$STALLED" ]]; then
  ${curl} --silent --output /dev/null "http://127.0.0.1:$OPENAI_CONFORMANCE_PORT/worker-started"
  for index in "\${!args[@]}"; do
    if [[ "\${args[index]}" == --max-time ]]; then args[index + 1]=0.2; fi
  done
fi
exec ${curl} "\${args[@]}"
`;

class Checkout extends Context.Service<Checkout, Readonly<{ root: string }>>()(
  "@fidy/cloudflare-infra/openai-conformance-script.test/Checkout"
) {
  static readonly layer = Layer.effect(
    Checkout,
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* files.makeTempDirectoryScoped();

      yield* Effect.forEach(
        ["infra/cloudflare/scripts/check-openai-conformance.sh", "scripts/cli-release/command.py"],
        Effect.fnUntraced(function* (file) {
          yield* files.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
          yield* files.copyFile(path.join("../..", file), path.join(root, file));
        })
      );
      yield* files.makeDirectory(path.join(root, "bin"));
      yield* Effect.forEach(
        Object.entries({
          bun: fakeBun,
          wrangler: fakeWrangler,
          curl: recordingCurl(Bun.which("curl") ?? "curl"),
        }),
        ([name, content]) =>
          files.writeFileString(path.join(root, "bin", name), content, { mode: 0o755 })
      );

      return Checkout.of({ root });
    })
  ).pipe(Layer.provideMerge(BunServices.layer));
}

const revision = "openai-gpt-6-luna-v1";

const conforming = `{"modelApprovalRevision":"${revision}","outcome":"conforming"}`;

const refusal = (fields: Readonly<Record<string, string>>): string =>
  JSON.stringify({
    modelApprovalRevision: revision,
    outcome: "non_conforming",
    check: "canonical_query",
    category: "ProviderQuotaExceeded",
    ...fields,
  });

const neverEnding = (): ReadableStream<string> =>
  new ReadableStream({ start: (controller) => controller.enqueue("{") });

const noArguments: ReadonlyArray<string> = [];

const answered = {
  args: noArguments,
  stalled: "",
  timeout: "180",
  prerequisiteStatus: 0,
  status: 200,
  report: conforming,
  partial: false,
};

type Run = typeof answered;

const runCheck = Effect.fnUntraced(function* (options: Partial<Run>) {
  const run: Run = { ...answered, ...options };
  const { root } = yield* Checkout;
  const files = yield* FileSystem.FileSystem;
  const evidence = yield* files.makeTempDirectoryScoped();
  const temporary = yield* files.makeTempDirectoryScoped();
  const started = Promise.withResolvers<void>();
  const requests: Array<string> = [];

  const answer = (method: string, path: string): Promise<Response> => {
    if (path !== "/worker-started") requests.push(`${method} ${path}`);

    if (path === run.stalled) {
      return run.partial ? Promise.resolve(new Response(neverEnding())) : Promise.race([]);
    }

    return path === "/conformance"
      ? Promise.resolve(new Response(run.report, { status: run.status }))
      : Promise.resolve(new Response());
  };

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        fetch: (request) => {
          const { pathname } = new URL(request.url);

          if (pathname === "/started") started.resolve();

          return ["/", "/worker-started"].includes(pathname)
            ? started.promise.then(() => answer(request.method, pathname))
            : answer(request.method, pathname);
        },
      })
    ),
    (running) => Effect.tryPromise(() => running.stop(true)).pipe(Effect.orDie)
  );

  const script = yield* ChildProcess.make(
    "bash",
    ["scripts/check-openai-conformance.sh", ...run.args],
    {
      cwd: `${root}/infra/cloudflare`,
      extendEnv: true,
      env: {
        PATH: `${root}/bin:${Bun.env.PATH}`,
        TMPDIR: temporary,
        EVIDENCE: evidence,
        STALLED: run.stalled,
        PREREQUISITE_STATUS: String(run.prerequisiteStatus),
        OPENAI_API_KEY: "conformance-secret",
        HOSTED_AI_MODEL: "candidate-model",
        OPENAI_CONFORMANCE_PORT: String(server.port),
        OPENAI_CONFORMANCE_TIMEOUT_SECONDS: run.timeout,
      },
      forceKillAfter: "1 second",
    }
  );

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      script.stdout.pipe(Stream.decodeText(), Stream.mkString),
      script.stderr.pipe(Stream.decodeText(), Stream.mkString),
      script.exitCode,
    ],
    { concurrency: 3 }
  );

  const recorded = (name: string): Effect.Effect<string> =>
    files.readFileString(`${evidence}/${name}`).pipe(Effect.orElseSucceed(() => ""));

  return {
    outcome: { exitCode: Number(exitCode), stdout, stderr },
    requests: [...requests],
    leftovers: yield* files.readDirectory(temporary),
    prerequisite: yield* recorded("prerequisite"),
    worker: yield* recorded("worker"),
    secrets: yield* recorded("secrets"),
    limits: Array.from(
      (yield* recorded("curl")).matchAll(/--(connect-timeout|max-time|max-filesize) (\S+)/gu),
      ([, name, value]) => `${name} ${value}`
    ),
  };
}, Effect.scoped);

const requested = ["GET /started", "GET /", "POST /conformance", "GET /stopping", "GET /settled"];

const passed = { exitCode: 0, stdout: "OpenAI model conformance passed.\n", stderr: "" };

const failed = (diagnostic: string): typeof passed => ({
  exitCode: 1,
  stdout: "",
  stderr: `OpenAI conformance failed: ${diagnostic}\n`,
});

const deferred = (check: string): typeof passed => ({
  exitCode: 0,
  stdout: "",
  stderr: `::warning::OpenAI live conformance deferred: check=${check} category=ProviderQuotaExceeded. Model behavior remains unverified; deterministic checks passed.\n`,
});

const unexpected = failed("check=internal category=UnexpectedFailure");

const quotaFailure = failed("check=canonical_query category=ProviderQuotaExceeded");

const words = (text: string): ReadonlyArray<string> => text.trim().split(/\s+/u);

const liveChecks = words(`
  canonical_query canonical_mutation canonical_mutation_money canonical_mutation_time
  canonical_correction canonical_deletion canonical_date_only
  canonical_recurring_lifecycle canonical_recurring_read invalid_output_recovery
  structured_es_co conversational_es_co
`);

const categories = words(`
  InvalidAuthority CapacityExceeded ActiveRequestCapacityExceeded InvalidOutput
  ProviderUnavailable ProviderQuotaExceeded StructuredOutputExceeded
  StructuredOutputTimedOut UnexpectedFailure
`);

const privateText = "private provider text";

const flag = { args: ["--allow-quota-deferral"], status: 503 };

type Decision = readonly [title: string, options: Partial<Run>, outcome: typeof passed];

const decisions: ReadonlyArray<Decision> = [
  ["conforming under the flag", { args: flag.args }, passed],
  ["conforming with a failed status", { status: 500 }, unexpected],
  ["conforming with other fields", { report: `{"note":"x",${conforming.slice(1)}` }, unexpected],
  ["conforming with trailing output", { report: `${conforming}"${privateText}"` }, unexpected],
  ...[...liveChecks, "configuration", "internal"].map((check, index): Decision => {
    const category = categories[index % categories.length] ?? "";

    return [
      `failed ${check}`,
      { status: 503, report: refusal({ check, category, detail: privateText }) },
      failed(`check=${check} category=${category}`),
    ];
  }),
  ["unknown check", { report: refusal({ check: privateText }) }, unexpected],
  ["unknown category", { report: refusal({ category: privateText }) }, unexpected],
  ["another outcome", { report: refusal({ outcome: privateText }) }, unexpected],
  ["another revision", { report: refusal({ modelApprovalRevision: "v2" }) }, unexpected],
  ["no report object", { report: `"${privateText}"` }, unexpected],
  ["trailing refusal", { report: `${refusal({})}${refusal({})}` }, unexpected],
  ["quota without the flag", { status: 503, report: refusal({}) }, quotaFailure],
  ...liveChecks.map((check): Decision => [
    `deferred ${check}`,
    { ...flag, report: refusal({ check }) },
    deferred(check),
  ]),
  ...["configuration", "internal"].map((check): Decision => [
    `quota in ${check}`,
    { ...flag, report: refusal({ check }) },
    failed(`check=${check} category=ProviderQuotaExceeded`),
  ]),
  ["quota with status 500", { ...flag, status: 500, report: refusal({}) }, quotaFailure],
  [
    "another category under the flag",
    { ...flag, report: refusal({ category: "ProviderUnavailable" }) },
    failed("check=canonical_query category=ProviderUnavailable"),
  ],
  [
    "another revision under the flag",
    { ...flag, report: refusal({ modelApprovalRevision: "v2" }) },
    unexpected,
  ],
  [
    "another outcome under the flag",
    { ...flag, report: refusal({ outcome: "conforming" }) },
    unexpected,
  ],
  ["trailing output under the flag", { ...flag, report: `${refusal({})}{}` }, unexpected],
];

const decide = Effect.fnUntraced(function* ([title, options]: Decision) {
  const { outcome, requests, leftovers } = yield* runCheck(options);

  return { title, outcome, requests, leftovers };
});

const stalls = ["/", "/conformance"].flatMap((stalled) =>
  [false, true].map((partial) => ({ stalled, partial, timeout: "1" }))
);

layer(Checkout.layer)("OpenAI conformance script", (it) => {
  it.effect("runs one bounded conformance request against a Worker it configures and stops", () =>
    Effect.gen(function* () {
      const run = yield* runCheck({ timeout: "" });

      expect(run).toMatchObject({
        outcome: passed,
        requests: requested,
        leftovers: [],
        prerequisite: "run --cwd ../../apps/server test:hosted-inference\n",
        secrets: 'OPENAI_API_KEY="conformance-secret"\n',
        limits: [
          "connect-timeout 2",
          "max-time 10",
          "connect-timeout 5",
          "max-time 180",
          "max-filesize 1048576",
        ],
      });
      expect(run.worker).toContain("--ip\n127.0.0.1\n");
      expect(run.worker).toContain("--var\nHOSTED_AI_MODEL:candidate-model\n");
    })
  );

  it.effect("decides every report without repeating provider content", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(decisions, decide, { concurrency: 4 });

      expect(results).toEqual(
        decisions.map(([title, , outcome]) => ({
          title,
          outcome,
          requests: requested,
          leftovers: [],
        }))
      );
    })
  );

  it.effect("ends a stalled readiness or conformance request at its limit", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(stalls, runCheck, { concurrency: 4 });

      const readiness = {
        outcome: {
          exitCode: 1,
          stdout: "",
          stderr: "OpenAI conformance readiness request timed out.\n",
        },
        requests: requested.filter((request) => request !== "POST /conformance"),
        limits: ["connect-timeout 2", "max-time 10"],
        leftovers: [],
      };

      const conformance = {
        outcome: { exitCode: 1, stdout: "", stderr: "OpenAI conformance request failed.\n" },
        requests: requested,
        limits: [...readiness.limits, "connect-timeout 5", "max-time 1", "max-filesize 1048576"],
        leftovers: [],
      };

      expect(results).toMatchObject([readiness, readiness, conformance, conformance]);
    })
  );

  it.effect("starts no Worker after a failed prerequisite or a refused invocation", () =>
    Effect.gen(function* () {
      const refusals = [
        ...["0", "181", "9999", "1.5", "-1", "soon"].map((timeout) => ({
          options: { timeout },
          stderr: "OpenAI conformance timeout must be an integer from 1 to 180 seconds.\n",
        })),
        ...[["--allow-quota"], ["--allow-quota-deferral", "extra"]].map((args) => ({
          options: { args },
          stderr: "Usage: check-openai-conformance.sh [--allow-quota-deferral]\n",
        })),
      ];

      const untouched = { requests: [], leftovers: [], worker: "", limits: [] };

      expect(
        yield* Effect.forEach(refusals, ({ options }) => runCheck(options), { concurrency: 4 })
      ).toMatchObject(
        refusals.map(({ stderr }) => ({
          ...untouched,
          outcome: { exitCode: 1, stdout: "", stderr },
          prerequisite: "",
        }))
      );
      expect(yield* runCheck({ prerequisiteStatus: 7 })).toMatchObject({
        ...untouched,
        outcome: { exitCode: 7, stdout: "", stderr: "" },
      });
    })
  );
});
