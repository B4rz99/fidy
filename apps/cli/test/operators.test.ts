import { BunServices } from "@effect/platform-bun";
import { expect, it, layer } from "@effect/vitest";
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Redacted,
  Result,
  Schema,
  Terminal,
} from "effect";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { type Reviewer, runSampleReview } from "../src/sample-review/operations";
import {
  RecoveryFailure,
  RecoveryInput,
  type RecoveryOperator,
  type RecoveryOutcome,
} from "../src/support-recovery/contract";
import { runSupportRecovery } from "../src/support-recovery/operations";
import { makeRecoveryOperator, recoverySubmitter } from "../src/support-recovery/runtime";
import {
  type Reply,
  adapterDetail,
  failureReason,
  jsonReply,
  makeSource,
  makeWire,
} from "./canonical/canonical.test-fixture";
import { refusingSpawner } from "./support/processes";

const assertion = "access-header.access-payload.access-signature";

const pairingCode = "BCDF-GHJK";

const recoveryCode = "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2";

const operatorUrl = "https://api.fidyapp.com/internal/support-recovery";

const expectNoProof = (text: string): void => {
  for (const secret of [assertion, pairingCode, recoveryCode]) expect(text).not.toContain(secret);
};

type Desk = Readonly<{
  steps: Array<string>;
  output: () => string;
  proofs: ReadonlyArray<Redacted.Redacted<string>>;
  run: (args?: ReadonlyArray<string>) => Effect.Effect<boolean>;
}>;

const makeDesk = (overrides: Partial<RecoveryOperator> = {}): Desk => {
  const steps: Array<string> = [];
  const proofs = [Redacted.make(assertion), Redacted.make(recoveryCode)] as const;
  let output = "";

  const step = <A>(name: string, value: A): Effect.Effect<A> =>
    Effect.sync(() => {
      steps.push(name);

      return value;
    });

  return {
    steps,
    proofs,
    output: () => output,
    run: (args = ["support-recovery"]) =>
      runSupportRecovery(args, {
        interactive: true,
        authenticate: step("authenticate", proofs[0]),
        readPairing: step("pairing", pairingCode),
        readCode: step("code", proofs[1]),
        submit: (input, access) =>
          step(
            `submit ${input.pairingCode} ${Redacted.value(input.backupRecoveryCode)} ${Redacted.value(access)}`,
            "approved" as const
          ),
        write: (text) =>
          Effect.sync(() => {
            output += text;
          }),
        ...overrides,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, refusingSpawner)),
  };
};

it.effect("refuses arguments and piped input before authenticating, without echoing them", () =>
  Effect.gen(function* () {
    const interactive = makeDesk();
    const piped = makeDesk({ interactive: false });

    const failed = [
      yield* interactive.run(["support-recovery", recoveryCode]),
      yield* interactive.run(["support-recovery", "--json"]),
      yield* interactive.run([]),
      yield* piped.run(),
    ];

    expect(failed).toEqual([true, true, true, true]);
    expect([...interactive.steps, ...piped.steps]).toEqual([]);
    expect(interactive.output()).toBe(piped.output().repeat(3));
    expect(piped.output()).toMatch(/^Usa fidy support-recovery sin argumentos/u);
    expectNoProof(interactive.output());
  })
);

it.effect("sends the User of an approved recovery back to the same browser", () =>
  Effect.gen(function* () {
    const desk = makeDesk();
    expect(yield* desk.run()).toBe(false);
    expect(desk.steps).toEqual([
      "authenticate",
      "pairing",
      "code",
      `submit ${pairingCode} ${recoveryCode} ${assertion}`,
    ]);
    expect(desk.output()).toMatch(
      /Recuperación aprobada\. Vuelve de inmediato al mismo navegador[^\n]*\n$/u
    );
    expectNoProof(desk.output());
    expect(
      desk.proofs.map((proof) => Result.isFailure(Result.try(() => Redacted.value(proof))))
    ).toEqual([true, true]);
  })
);

const localRefusals: ReadonlyArray<
  readonly [string, Partial<RecoveryOperator>, ReadonlyArray<string>, string]
> = [
  [
    "an invalid pairing code",
    { readPairing: Effect.succeed("ABCD-1234") },
    ["authenticate"],
    "Usa fidy support-recovery sin argumentos",
  ],
  [
    "an incomplete recovery code",
    { readCode: Effect.succeed(Redacted.make(recoveryCode.slice(0, -1))) },
    ["authenticate", "pairing"],
    "Usa fidy support-recovery sin argumentos",
  ],
  [
    "a cancelled entry",
    {
      readCode: Effect.fail(new RecoveryFailure({ reason: "Cancelled", cause: Option.none() })),
    },
    ["authenticate", "pairing"],
    "Entrada cancelada. No se envió una solicitud",
  ],
  [
    "an unavailable operator login",
    {
      authenticate: Effect.fail(
        new RecoveryFailure({ reason: "AccessUnavailable", cause: Option.none() })
      ),
    },
    [],
    "No se pudo autenticar al operador",
  ],
];

it.effect.each(localRefusals)("submits nothing after %s", ([, overrides, steps, message]) =>
  Effect.gen(function* () {
    const desk = makeDesk(overrides);
    expect(yield* desk.run()).toBe(true);
    expect(desk.steps).toEqual(steps);
    expect(desk.output()).toContain(message);
    expectNoProof(desk.output());
  })
);

it.effect("exits as failed and explains every recovery that is not approved", () =>
  Effect.gen(function* () {
    const explain = Effect.fn(function* (outcome: RecoveryOutcome) {
      const desk = makeDesk({ submit: () => Effect.succeed(outcome) });

      return [yield* desk.run(), desk.output()];
    });

    expect(
      yield* Effect.forEach(["not_approved", "unavailable", "uncertain"] as const, explain)
    ).toEqual([
      [true, expect.stringContaining("No pudimos aprobar la recuperación.")],
      [true, expect.stringContaining("No se tomó una decisión de recuperación.")],
      [true, expect.stringContaining("No repitas la solicitud.")],
    ]);
  })
);

it.effect("warns after an interrupted submission that the server may have approved", () =>
  Effect.gen(function* () {
    const submitting = Deferred.makeUnsafe<void>();

    const desk = makeDesk({
      submit: () => Deferred.succeed(submitting, undefined).pipe(Effect.andThen(Effect.never)),
    });

    const fiber = yield* Effect.forkChild(desk.run());
    yield* Deferred.await(submitting);
    yield* Fiber.interrupt(fiber);
    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
    expect(desk.output()).toMatch(/puede haber aprobado y consumido el código\. No repitas/u);
    expect(desk.output()).not.toContain("No se envió");
    expectNoProof(desk.output());
  })
);

const submission = Schema.decodeSync(RecoveryInput)({
  pairingCode,
  backupRecoveryCode: recoveryCode,
});

type Submission = Readonly<{
  sent: ReturnType<typeof makeWire>["sent"];
  submit: ReturnType<RecoveryOperator["submit"]>;
}>;

const submitTo = (reply: Reply): Submission => {
  const wire = makeWire(reply);

  const submit = Effect.flatMap(HttpClient.HttpClient, (client) =>
    recoverySubmitter(client)(submission, Redacted.make(assertion))
  ).pipe(Effect.provideContext(wire.context));

  return { sent: wire.sent, submit };
};

const statusReply = (body: unknown, status: number): Reply => jsonReply({ body, status });

const approved = '{"status":"approved"}';

it.effect("submits one recovery and trusts only a reply whose status and body agree", () =>
  Effect.gen(function* () {
    const { sent, submit } = submitTo(jsonReply({ body: approved.padEnd(1024) }));
    expect(yield* submit).toBe("approved");
    expect(sent.map(({ method, url, body }) => [method, url, body])).toEqual([
      [
        "POST",
        operatorUrl,
        `{"pairingCode":"${pairingCode}","backupRecoveryCode":"${recoveryCode}"}`,
      ],
    ]);
    expect(sent[0]?.headers.get("cf-access-token")).toBe(assertion);
    expect(sent[0]?.headers.has("authorization")).toBe(false);

    const replies: ReadonlyArray<readonly [Reply, string]> = [
      [statusReply({ status: "not_approved" }, 400), "not_approved"],
      [statusReply({ status: "unauthorized" }, 401), "unavailable"],
      [statusReply({ status: "limited" }, 429), "unavailable"],
      [statusReply({ status: "unavailable" }, 503), "unavailable"],
      [statusReply("{", 200), "uncertain"],
      [statusReply({ status: "approved" }, 400), "uncertain"],
      [statusReply({ status: "not_approved" }, 200), "uncertain"],
      [statusReply({ status: "limited" }, 503), "uncertain"],
      [statusReply({ status: "approved" }, 201), "uncertain"],
      [statusReply({ status: "approved" }, 302), "uncertain"],
      [statusReply(approved.padEnd(1025), 200), "uncertain"],
      [(): Promise<Response> => Promise.reject(new Error(adapterDetail)), "uncertain"],
    ];

    const outcomes = yield* Effect.forEach(replies, ([reply]) => {
      const attempt = submitTo(reply);

      return attempt.submit.pipe(Effect.map((outcome) => [outcome, attempt.sent.length]));
    });

    expect(outcomes).toEqual(replies.map(([, outcome]) => [outcome, 1]));
  })
);

it.effect("releases a held response at 15 seconds and on interruption", () =>
  Effect.gen(function* () {
    const hold = Effect.fn(function* () {
      const source = makeSource({ end: "hold" });
      const { submit } = submitTo(() => new Response(source.stream));
      const fiber = yield* Effect.forkChild(submit);
      yield* Deferred.await(source.waiting);

      return { source, fiber };
    });

    const late = yield* hold();
    yield* TestClock.adjust(14_999);
    expect(late.fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(late.fiber)).toBe("uncertain");

    const interrupted = yield* hold();
    yield* Fiber.interrupt(interrupted.fiber);
    expect(Exit.hasInterrupts(yield* Fiber.await(interrupted.fiber))).toBe(true);

    expect(
      [late, interrupted].map(({ source }) => [source.cancels(), source.stream.locked])
    ).toEqual([
      [1, false],
      [1, false],
    ]);
  })
);

const press = (name: string, modifiers: Partial<Terminal.Key> = {}): Terminal.UserInput => ({
  input: Option.none(),
  key: { name, ctrl: false, meta: false, shift: false, ...modifiers },
});

const type = (text: string): Terminal.UserInput => ({ ...press(text), input: Option.some(text) });

const enter = press("return");

const enterCode = Effect.fn(function* (
  field: "readCode" | "readPairing",
  events: ReadonlyArray<Terminal.UserInput>
) {
  let output = "";
  let held = 0;

  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die("unexpected size"),
    readLine: Effect.die("unexpected line"),
    display: () => Effect.die("unexpected display"),
    readInput: Effect.acquireRelease(
      Effect.gen(function* () {
        held += 1;
        const queue = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
        yield* Queue.offerAll(queue, events);
        yield* Queue.end(queue);

        return queue;
      }),
      () =>
        Effect.sync(() => {
          held -= 1;
        })
    ),
  });

  const wire = makeWire(jsonReply());

  const operator = yield* HttpClient.HttpClient.pipe(
    Effect.flatMap((client) =>
      makeRecoveryOperator(client, {
        interactive: true,
        write: (text) =>
          Effect.sync(() => {
            output += text;
          }),
      })
    ),
    Effect.provideContext(wire.context),
    Effect.provideService(Terminal.Terminal, terminal)
  );

  const entry =
    field === "readCode"
      ? operator.readCode.pipe(Effect.map(Redacted.value))
      : operator.readPairing;

  const entered = yield* entry.pipe(
    Effect.match({ onFailure: (failure) => failure.reason, onSuccess: (text) => text })
  );

  return { entered, output, held };
});

it.effect("reads a hidden recovery code without writing it and always frees the terminal", () =>
  Effect.gen(function* () {
    const typed = recoveryCode.split("").map(type);

    const entries: ReadonlyArray<readonly [ReadonlyArray<Terminal.UserInput>, string]> = [
      [[...typed, enter], recoveryCode],
      [[type(recoveryCode), press("enter")], recoveryCode],
      [[type("ABX"), press("backspace"), press("left"), type("C"), enter], "ABC"],
      [[...typed, press("c", { ctrl: true }), enter], "Cancelled"],
      [[press("x", { meta: true }), enter], "Cancelled"],
      [typed, "Cancelled"],
      [[...typed, type("A"), enter], "InvalidInput"],
      [[type("abc"), enter], "InvalidInput"],
    ];

    expect(yield* Effect.forEach(entries, ([events]) => enterCode("readCode", events))).toEqual(
      entries.map(([, entered]) => ({
        entered,
        output: "Código de recuperación (oculto): \n",
        held: 0,
      }))
    );

    const references = yield* Effect.forEach([pairingCode, `${pairingCode}L`], (reference) =>
      enterCode("readPairing", [type(reference), enter])
    );

    expect(references.map(({ entered }) => entered)).toEqual([pairingCode, "InvalidInput"]);
  })
);

layer(BunServices.layer)("operator authentication", (it) => {
  const authenticate = Effect.fn(function* (script: string) {
    const commands: Array<ReadonlyArray<unknown>> = [];
    const children: Array<ChildProcessSpawner.ChildProcessHandle> = [];
    const spawned = Deferred.makeUnsafe<void>();
    const native = yield* ChildProcessSpawner.ChildProcessSpawner;

    const stub = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("unexpected pipe");
        commands.push([command.command, ...command.args]);

        const child = yield* native.spawn(
          ChildProcess.make("/bin/sh", ["-c", script, ...command.args], command.options)
        );

        children.push(child);
        yield* Deferred.succeed(spawned, undefined);

        return child;
      })
    );

    let output = "";

    const operator = yield* HttpClient.HttpClient.pipe(
      Effect.flatMap((client) =>
        makeRecoveryOperator(client, {
          interactive: true,
          write: (text) =>
            Effect.sync(() => {
              output += text;
            }),
        })
      ),
      Effect.provideContext(makeWire(jsonReply()).context)
    );

    const fiber = yield* operator.authenticate.pipe(
      Effect.match({ onFailure: (failure) => failure.reason, onSuccess: Redacted.value }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub),
      Effect.forkChild
    );

    const settle = Effect.gen(function* () {
      const outcome = yield* Fiber.join(fiber);
      const running = yield* Effect.forEach(children, (child) => child.isRunning);

      return { outcome, commands, output, running };
    });

    return { spawned, settle };
  });

  const login = ["cloudflared", "access", "login", "--quiet", operatorUrl];

  const token = ["cloudflared", "access", "token", "--app", operatorUrl];

  const longest = `${"a".repeat(8188)}.b.c`;

  const printing = (command: string): string => `[ "$1" = login ] || ${command}`;

  it.effect.each([
    ["the printed assertion", printing(`echo ${assertion}`), assertion, 2],
    ["an assertion of 8192 bytes", printing(`printf %s ${longest}`), longest, 2],
    ["one byte more", printing(`printf %s a${longest}`), "AccessUnavailable", 2],
    ["malformed output", printing(`echo Bearer ${assertion}`), "AccessUnavailable", 2],
    ["endless output", printing("while :; do echo aaaaaaaa; done"), "AccessUnavailable", 2],
    ["a failed token command", printing(`{ echo ${assertion}; exit 3; }`), "AccessUnavailable", 2],
    ["a failed login", `echo ${assertion}; exit 1`, "AccessUnavailable", 1],
  ] as const)("ends with %s and leaves no child running", ([, script, expected, children]) =>
    Effect.gen(function* () {
      const { settle } = yield* authenticate(script);
      expect(yield* settle).toEqual({
        outcome: expected,
        commands: [login, token].slice(0, children),
        output: "",
        running: Array.from({ length: children }, () => false),
      });
    })
  );

  it.effect("gives up a login that is not completed in three minutes", () =>
    Effect.gen(function* () {
      const { spawned, settle } = yield* authenticate("exec sleep 600");
      yield* Deferred.await(spawned);
      yield* TestClock.adjust("3 minutes");
      expect(yield* settle).toMatchObject({ outcome: "AccessUnavailable", running: [false] });
    })
  );
});

const userId = "50000000-0000-4000-8000-000000000001";

const candidateId = "50000000-0000-4000-8000-000000000002";

const sampleId = "50000000-0000-4000-8000-000000000003";

const digest = "0123456789abcdef".repeat(4);

const candidate = { candidateId, revision: 3, digest };

const preview = {
  status: "preview",
  ...candidate,
  artifact: {
    serviceMarket: "CO",
    sourceFormat: "notification-email",
    sourceProvider: "cloudflare-email",
    parserRevision: "cloudflare-mime-v1",
    anonymizationRevision: "structural-tags-v1",
    structure: { table: 1, tr: 2, td: 3, p: 4, span: 5, div: 6 },
  },
} as const;

type Command = Parameters<Reviewer["submit"]>[0];

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

type SampleReply = Effect.Success<ReturnType<Reviewer["submit"]>>;

const review = Effect.fn(function* ({
  mode,
  replies,
  answers,
}: Readonly<{
  mode: ReadonlyArray<string>;
  replies: ReadonlyArray<SampleReply>;
  answers: ReadonlyArray<string>;
}>) {
  const pending = { replies: [...replies], answers: [...answers] };
  const events: Array<string | Command> = [];

  const exit = yield* runSampleReview(["sample-review", ...mode], {
    interactive: true,
    authenticate: Effect.sync(() => Redacted.make(assertion)),
    read: () => Effect.sync(() => pending.answers.shift() ?? ""),
    write: (message) => Effect.sync(() => events.push(message)),
    submit: (command, access) =>
      Effect.sync(() => {
        expect(Redacted.value(access)).toBe(assertion);
        events.push(command);

        return pending.replies.shift() ?? { status: "empty" };
      }),
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, refusingSpawner),
    Effect.exit
  );

  expect(encodeJson(events)).not.toContain(assertion);

  return {
    events,
    reason: exit.pipe(
      failureReason,
      Option.getOrElse(() => "succeeded")
    ),
  };
});

it.effect("shows the sample artifact before deciding on exactly that candidate", () =>
  Effect.gen(function* () {
    const decide = (decision: string, reply: SampleReply): ReturnType<typeof review> =>
      review({ mode: ["review"], replies: [preview, reply], answers: [userId, decision] });

    const approval = yield* decide("APROBAR", { status: "published", sampleId });
    expect(approval.events).toEqual([
      { action: "preview", userId },
      expect.stringMatching(
        new RegExp(
          `${candidateId} · revisión 3\nSHA-256 ${digest}\n[^]*"table": 1,[^]*"div": 6`,
          "u"
        )
      ),
      { action: "approve", userId, ...candidate },
      `Muestra publicada: ${sampleId}\n`,
    ]);

    const outcomes = [
      yield* decide("RECHAZAR", { status: "rejected" }),
      yield* decide("RECHAZAR", { status: "approved", sampleId }),
      yield* decide("APROBAR", { status: "rejected" }),
      yield* decide("", { status: "rejected" }),
      yield* decide("aprobar", { status: "published", sampleId }),
    ].map(({ events, reason }) => [reason, ...events.slice(2)]);

    expect(outcomes).toEqual([
      ["succeeded", { action: "reject", userId, ...candidate }, "Candidato rechazado.\n"],
      ["MutationAmbiguous", { action: "reject", userId, ...candidate }],
      ["MutationAmbiguous", { action: "approve", userId, ...candidate }],
      ["succeeded"],
      ["InvalidInput"],
    ]);
  })
);
