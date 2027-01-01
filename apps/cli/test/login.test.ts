import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { PublicOutput } from "../src/command/contract";
import { installationOutput } from "../src/command/installation";
import { formatCommandFailure, formatOutput, runCommand } from "../src/command/operations";
import { CliFailure, SavedGrant, isCliFailure } from "../src/credential/contract";
import { type LoginDependencies, PollingDelayed } from "../src/login/contract";
import { failureReason } from "./canonical/canonical.test-fixture";
import { makeLoginFixture, privateProof } from "./login/login.test-fixture";
import { firstBearer, grantLifetimeMilliseconds, savedLogin } from "./support/pat";

const loginFlags = [
  "login",
  "--recipient",
  "Mi agente",
  "--scopes",
  "read,write",
  "--lifetime",
  "7",
];

const approvalUrl = "https://app.fidyapp.com/connect/cli?cliCode=BCDF-GHJK";

const failure = (reason: CliFailure["reason"]): CliFailure =>
  new CliFailure({ reason, cause: Option.none() });

const pending = (pollingIntervalSeconds: number): ReturnType<typeof claimReply> =>
  claimReply({ status: "pending_approval", pollingIntervalSeconds });

const claimReply = (
  reply: Effect.Success<ReturnType<LoginDependencies["pairing"]["claim"]>>
): ReturnType<LoginDependencies["pairing"]["claim"]> => Effect.succeed(reply);

type Terminal = Readonly<{
  events: Array<string>;
  output: () => string;
  run: (args: ReadonlyArray<string>) => Effect.Effect<void, CliFailure>;
}>;

const makeTerminal = (
  dependencies: LoginDependencies,
  {
    json = true,
    answers = [],
  }: Partial<Readonly<{ json: boolean; answers: ReadonlyArray<string> }>> = {}
): Terminal => {
  const events: Array<string> = [];
  const lines = [...answers];
  let output = "";

  return {
    events,
    output: () => output,
    run: (args) =>
      runCommand(
        args,
        {
          ...dependencies,
          store: {
            ...dependencies.store,
            save: (login) =>
              Effect.sync(() => events.push("save")).pipe(
                Effect.andThen(dependencies.store.save(login))
              ),
          },
          pairing: {
            ...dependencies.pairing,
            start: (request) =>
              Effect.sync(() =>
                events.push(
                  `start ${request.recipientLabel} ${request.scopes.join()} ${request.lifetimeDays}`
                )
              ).pipe(Effect.andThen(dependencies.pairing.start(request))),
          },
          readLine: () =>
            Effect.sync(() => {
              events.push("prompt");

              return lines.shift() ?? "";
            }),
          emit: (event) =>
            formatOutput(event, json).pipe(
              Effect.tap((text) =>
                Effect.sync(() => {
                  events.push(
                    "retryAfterSeconds" in event ? `wait ${event.retryAfterSeconds}` : event._tag
                  );
                  output += text;
                })
              ),
              Effect.asVoid,
              Effect.orDie
            ),
        },
        (url) => Effect.sync(() => events.push(`open ${url}`))
      ),
  };
};

const failuresOf = (exit: Exit.Exit<unknown, unknown>): ReadonlyArray<string> =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) && isCliFailure(reason.error) ? [reason.error.reason] : []
      )
    : [];

const expectNoSecrets = (text: string): void => {
  expect(text).not.toContain(privateProof);
  expect(text).not.toContain(firstBearer);
};

const requested = "start Mi agente read,write 7";

it.effect.each([
  [loginFlags, false, [], [], [`open ${approvalUrl}`]],
  [[...loginFlags, "--no-browser"], true, [], [], []],
  [
    ["login", "--no-browser"],
    true,
    ["Mi agente", "read,write", "7"],
    ["prompt", "prompt", "prompt"],
    [],
  ],
] as const)(
  "login as %j saves the grant before reporting it, without secrets",
  ([args, json, answers, prompts, browser]) =>
    Effect.gen(function* () {
      const fixture = makeLoginFixture();
      const terminal = makeTerminal(fixture.dependencies, { json, answers });
      const fiber = yield* Effect.forkChild(terminal.run(args));
      yield* TestClock.adjust(4999);
      const approving = [...prompts, requested, "ApprovalRequired", ...browser];
      expect(terminal.events).toEqual(approving);
      expect(fixture.claimedAt).toEqual([]);
      yield* TestClock.adjust(1);
      yield* Fiber.join(fiber);

      expect(terminal.events).toEqual([...approving, "save", "LoggedIn"]);
      expect(fixture.claimedAt).toEqual([5000]);
      expect(fixture.saved.map(({ bearer }) => Redacted.value(bearer))).toEqual([firstBearer]);
      expect(fixture.saved[0]?.grant).toEqual(savedLogin().grant);
      expect(terminal.output()).toContain(`"approvalUrl":"${approvalUrl}"`);
      expect(terminal.output()).toContain('"publicCode":"BCDF-GHJK"');
      expect(terminal.output().includes("Acceso guardado")).toBe(!json);
      expectNoSecrets(terminal.output());
    })
);

it.effect("refuses malformed commands before any prompt, output, pairing or save", () =>
  Effect.gen(function* () {
    const fixture = makeLoginFixture();
    const terminal = makeTerminal(fixture.dependencies);

    const malformed = [
      [],
      ["unknown"],
      ["status", "extra"],
      ["logout", "extra"],
      ["login", "--no-browser", "--no-browser"],
      [...loginFlags, "--no-browser", "--no-browser"],
      loginFlags.slice(0, 5),
      [...loginFlags, "extra"],
      loginFlags.with(1, "--name"),
      loginFlags.with(3, "--scope"),
      loginFlags.with(5, "--days"),
      loginFlags.with(4, "read,admin"),
      loginFlags.with(6, "8"),
    ];

    const reasons = yield* Effect.forEach(malformed, (args) =>
      terminal.run(args).pipe(Effect.exit, Effect.map(failureReason))
    );

    expect(reasons).toStrictEqual(malformed.map(() => Option.some("InvalidInput")));
    expect(terminal.events).toEqual([]);
  })
);

it.effect("never polls faster than the longest advertised slowdown", () =>
  Effect.gen(function* () {
    const slowdown = (retryAfterSeconds: number): Effect.Effect<never, PollingDelayed> =>
      Effect.fail(new PollingDelayed({ retryAfterSeconds }));

    const fixture = makeLoginFixture({
      claims: [slowdown(3), slowdown(12), slowdown(4), pending(7)],
    });

    const terminal = makeTerminal(fixture.dependencies);
    const fiber = yield* Effect.forkChild(terminal.run(loginFlags));
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(fiber);
    expect(fixture.claimedAt).toEqual([5000, 10_000, 22_000, 34_000, 41_000]);
    expect(terminal.events.filter((event) => event.startsWith("wait"))).toEqual([
      "wait 5",
      "wait 12",
      "wait 12",
    ]);
  })
);

it.effect("claims every interval while approval is pending and stops at the exact expiry", () =>
  Effect.gen(function* () {
    const fixture = makeLoginFixture({ claims: Array.from({ length: 200 }, () => pending(5)) });
    const fiber = yield* Effect.forkChild(makeTerminal(fixture.dependencies).run(loginFlags));
    yield* TestClock.adjust(599_999);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(failuresOf(yield* Fiber.await(fiber))).toEqual(["Expired"]);
    expect([fixture.claimedAt.length, fixture.claimedAt.at(-1)]).toEqual([119, 595_000]);
    expect(fixture.saved).toEqual([]);
  })
);

it.effect.each([
  [
    "a lost claim response",
    { claims: [Effect.fail(failure("ClaimAmbiguous"))] },
    5000,
    "ClaimAmbiguous",
  ],
  [
    "a claim without a response in 15 seconds",
    { claims: [Effect.never] },
    20_000,
    "ClaimAmbiguous",
  ],
  [
    "a claim that outlives the pairing",
    { claims: [Effect.never], expiresAt: "1970-01-01T00:00:12.000Z" },
    12_000,
    "ClaimAmbiguous",
  ],
  [
    "a remote expiry in the year 9999 with a huge interval",
    { claims: [pending(1_000_000_000)], expiresAt: "9999-12-31T23:59:59.999Z" },
    615_000,
    "ClaimAmbiguous",
  ],
  ["a refused claim", { claims: [Effect.fail(failure("PairingInvalid"))] }, 5000, "PairingInvalid"],
] as const)("ends after %s with one claim and nothing saved", ([, options, endsAt, reason]) =>
  Effect.gen(function* () {
    const fixture = makeLoginFixture(options);
    const fiber = yield* Effect.forkChild(makeTerminal(fixture.dependencies).run(loginFlags));
    yield* TestClock.adjust(endsAt - 1);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(failuresOf(yield* Fiber.await(fiber))).toEqual([reason]);
    yield* TestClock.adjust("1 hour");
    expect([fixture.claimedAt, fixture.saved]).toEqual([[5000], []]);
  })
);

it.effect("does not claim or save after an interruption while waiting for approval", () =>
  Effect.gen(function* () {
    const fixture = makeLoginFixture();
    const fiber = yield* Effect.forkChild(makeTerminal(fixture.dependencies).run(loginFlags));
    yield* TestClock.adjust(4999);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    yield* TestClock.adjust("1 minute");
    expect([Exit.hasInterrupts(exit), failuresOf(exit)]).toEqual([true, ["Cancelled"]]);
    expect([fixture.claimedAt, fixture.saved]).toEqual([[], []]);
  })
);

const reportsOf = (exit: Exit.Exit<unknown, unknown>): ReadonlyArray<string> => {
  const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty;
  const reports = [false, true].map((json) => formatCommandFailure({ cause, json }));
  expect(reports.map((report) => report.interrupted)).toEqual([true, true]);

  return reports.map((report) => report.message);
};

it.effect("reports an interrupted claim once as ambiguous and how to recover", () =>
  Effect.gen(function* () {
    const claiming = Deferred.makeUnsafe<void>();

    const fixture = makeLoginFixture({
      claims: [Deferred.succeed(claiming, undefined).pipe(Effect.andThen(Effect.never))],
    });

    const terminal = makeTerminal(fixture.dependencies);
    const fiber = yield* Effect.forkChild(terminal.run(loginFlags));
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(claiming);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    yield* TestClock.adjust("1 minute");

    expect([Exit.hasInterrupts(exit), failuresOf(exit)]).toEqual([true, ["ClaimAmbiguous"]]);
    expect([fixture.claimedAt, fixture.saved]).toEqual([[5000], []]);
    expect(terminal.events).not.toContain("LoggedIn");
    const [human = "", json = ""] = reportsOf(exit);
    expect(human).toMatch(/revoca el permiso.*inicia una nueva vinculación/u);
    expect(json).toContain('{"code":"ClaimAmbiguous","message":"No se puede confirmar');
    expectNoSecrets(human + json + terminal.output());
  })
);

it.effect("finishes an interrupted save, reports it as unconfirmed and keeps the login", () =>
  Effect.gen(function* () {
    const saving = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const fixture = makeLoginFixture();
    const { store } = fixture.dependencies;

    const terminal = makeTerminal({
      ...fixture.dependencies,
      store: {
        ...store,
        save: (login) =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(store.save(login))
          ),
      },
    });

    const fiber = yield* Effect.forkChild(terminal.run(loginFlags));
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(saving);

    const interruption = yield* Fiber.interrupt(fiber).pipe(
      Effect.forkChild({ startImmediately: true })
    );

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interruption);
    const exit = yield* Fiber.await(fiber);

    expect([Exit.hasInterrupts(exit), failuresOf(exit)]).toEqual([true, ["LoginSaveInterrupted"]]);
    expect(fixture.saved).toHaveLength(1);
    expect(terminal.events.at(-1)).toBe("save");
    const [human = "", json = ""] = reportsOf(exit);
    expect(human).toMatch(/puede haberse guardado.*fidy status/u);
    expect(json).toContain('{"code":"LoginSaveInterrupted","message":"Proceso interrumpido');
    yield* terminal.run(["status"]);
    expect(terminal.output()).toContain('"availability":"available"');
    expectNoSecrets(human + json + terminal.output());
  })
);

it.effect(
  "does not pair without usable storage or over a saved login, and reports a lost save",
  () =>
    Effect.gen(function* () {
      const { dependencies } = makeLoginFixture();

      const unusable = makeTerminal({
        ...dependencies,
        verifyStorage: Effect.fail(failure("StorageUnavailable")),
      });

      const occupied = makeTerminal({
        ...dependencies,
        store: { ...dependencies.store, load: Effect.succeedSome(savedLogin()) },
      });

      const reasons = yield* Effect.forEach([unusable, occupied], (terminal) =>
        terminal.run(loginFlags).pipe(Effect.exit, Effect.map(failuresOf))
      );

      expect(reasons).toEqual([["StorageUnavailable"], ["AlreadyLoggedIn"]]);
      expect([...unusable.events, ...occupied.events]).toEqual([]);

      const fixture = makeLoginFixture();

      const unsaved = makeTerminal({
        ...fixture.dependencies,
        store: {
          ...fixture.dependencies.store,
          save: () => Effect.fail(failure("StorageUnavailable")),
        },
      });

      const fiber = yield* Effect.forkChild(unsaved.run(loginFlags));
      yield* TestClock.adjust("1 minute");
      expect(failuresOf(yield* Fiber.await(fiber))).toEqual(["ClaimStorageFailed"]);
      expect(fixture.claimedAt).toEqual([5000]);
      expect(unsaved.events.at(-1)).toBe("save");
    })
);

it.effect("reports a login as expired from its exact expiration and escapes its label", () =>
  Effect.gen(function* () {
    const recipientLabel = "Mi\u001b[31m \u007f \u009b \u2028 ‮ ⁩ agente";
    const fixture = makeLoginFixture();
    fixture.saved.push(savedLogin({ recipientLabel }));

    const [readable, machine] = [false, true].map((json) =>
      makeTerminal(fixture.dependencies, { json })
    );

    if (readable === undefined || machine === undefined) return yield* Effect.die("no terminal");

    yield* TestClock.setTime(grantLifetimeMilliseconds - 1);
    yield* machine.run(["status"]);
    expect(machine.output()).toContain('"availability":"available"');
    yield* TestClock.setTime(grantLifetimeMilliseconds);

    yield* Effect.forEach(
      [readable, machine],
      Effect.fn(function* (terminal) {
        yield* terminal.run(["status"]);
        expect(terminal.output()).toContain('"availability":"expired"');
        expect(terminal.output()).toContain(
          "Mi\\u001b[31m \\u007f \\u009b \\u2028 \\u202e \\u2069 agente"
        );
        expectNoSecrets(terminal.output());
      })
    );

    expect(readable.output()).toMatch(/^Estado local; no verifica autorización/u);
  })
);

it.effect("logs out locally and says that the PAT was not revoked", () =>
  Effect.gen(function* () {
    const fixture = makeLoginFixture();
    fixture.saved.push(savedLogin());
    const terminal = makeTerminal(fixture.dependencies, { json: false });
    yield* terminal.run(["logout"]);
    expect(terminal.output()).toMatch(/El PAT NO fue revocado; revócalo en https:\/\//u);
    yield* terminal.run(["status"]);
    expect(terminal.output()).toMatch(/\{"_tag":"LocalStatus","availability":"absent"\}\n$/u);
  })
);

it("publishes a grant exactly with the statuses that have one", () => {
  const accepts = Schema.decodeUnknownOption(
    PublicOutput.pipe(Schema.toCodecJson, Schema.fromJsonString),
    {
      onExcessProperty: "error",
    }
  );

  const grant = Schema.encodeSync(SavedGrant.pipe(Schema.toCodecJson, Schema.fromJsonString))(
    savedLogin().grant
  );

  const statuses = ["absent", "available", "expired"].flatMap((availability) => [
    `{"_tag":"LocalStatus","availability":"${availability}"}`,
    `{"_tag":"LocalStatus","availability":"${availability}","grant":${grant}}`,
  ]);

  expect(statuses.map((status) => Option.isSome(accepts(status)))).toEqual([
    true,
    false,
    false,
    true,
    false,
    true,
  ]);
});

it("answers only a lone installation option and leaves the rest to the program", () => {
  const help = installationOutput(["--help"]);
  expect(Option.getOrThrow(help)).toContain("https://fidyapp.com/install.sh");
  expect(installationOutput(["--version"])).toStrictEqual(Option.some("fidy 0.1.0\n"));

  const deferred = [[], ["login"], ["--help", "--json"], ["login", "--help"], ["--version", "x"]];
  expect(deferred.map(installationOutput)).toStrictEqual(deferred.map(() => Option.none()));
});
