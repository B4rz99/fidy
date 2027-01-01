import { Database } from "bun:sqlite";
import { BunServices } from "@effect/platform-bun";
import { it, layer } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Option } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { caseDeadlines, completionReviewDate } from "./calendar";
import {
  type CaseCommand,
  type HandoffWithdrawal,
  RegisterFailure,
  type RequestKind,
  type TitularCase,
} from "./contract";
import { applyCaseCommand } from "./operations";
import { runCaseRegister } from "./runtime";

type Kind = typeof RequestKind.Type;

type Step = (current: Readonly<{ caseId: string; revision: number }>) => CaseCommand;

type EvidenceAction = Exclude<
  Extract<CaseCommand, { evidenceRef: string }>["action"],
  "ReferErasure"
>;

const main = Bun.fileURLToPath(new URL("./main.ts", import.meta.url));

const uuid = (hex: string): string =>
  `00000000-0000-4000-8000-${hex.padStart("000000000000".length, "0")}`;

const caseId = uuid("ca5e");

const scopeRef = uuid("5c");

const verificationRef = uuid("1d");

const withdrawalRef = uuid("3d");

const instant = (iso: string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const receivedAtMs = instant("2026-10-09T15:00:00Z");

const laterMs = instant("2026-10-10T02:00:00Z");

const receive = (kind: Kind): Extract<CaseCommand, { action: "Receive" }> => ({
  action: "Receive",
  commandId: uuid("c0"),
  caseId,
  ownerRef: uuid("a0"),
  requestRef: uuid("b0"),
  scopeRef,
  requester: "NonUser",
  kind,
  receivedAtMs,
});

const record =
  (action: EvidenceAction, evidenceRef = uuid("e0")): Step =>
  (current) => ({
    action,
    commandId: uuid(`c${current.revision + 1}`),
    caseId: current.caseId,
    revision: current.revision,
    evidenceRef,
  });

const verify = record("RecordVerification", verificationRef);

const withdraw = record("RecordWithdrawal", withdrawalRef);

const refer =
  (withdrawal: typeof HandoffWithdrawal.Type): Step =>
  ({ revision }) => ({
    action: "ReferErasure",
    commandId: uuid(`c${revision + 1}`),
    caseId,
    revision,
    evidenceRef: uuid("ef"),
    withdrawal,
  });

const extend =
  (responseDate: string): Step =>
  ({ revision }) => ({
    action: "Extend",
    commandId: uuid(`c${revision + 1}`),
    caseId,
    revision,
    notificationRef: uuid("f1"),
    reasonRef: uuid("f2"),
    responseDate,
  });

const recordedWithdrawal = { status: "Recorded", reference: withdrawalRef } as const;

const play = Effect.fnUntraced(function* (kind: Kind, steps: ReadonlyArray<Step>) {
  const received = yield* applyCaseCommand({
    command: receive(kind),
    previous: Option.none(),
    atMs: receivedAtMs,
  });

  return yield* Effect.reduce(
    steps,
    () => received,
    (current: TitularCase, step) =>
      applyCaseCommand({ command: step(current), previous: Option.some(current), atMs: laterMs })
  );
});

const refused = RegisterFailure.make({ reason: "InvalidTransition" });

it.each([
  {
    kind: "Access",
    receivedDate: "2026-10-09",
    response: "2026-10-21",
    maximumExtension: "2026-10-27",
    completion: null,
    transfer: "2026-10-13",
    claimAnnotation: null,
  },
  {
    kind: "Complaint",
    receivedDate: "2026-10-09",
    response: "2026-10-28",
    maximumExtension: "2026-11-07",
    completion: "2026-10-16",
    transfer: "2026-10-13",
    claimAnnotation: "2026-10-13",
  },
  {
    kind: "Access",
    receivedDate: "2027-12-20",
    response: "2027-12-31",
    maximumExtension: null,
    completion: null,
    transfer: "2027-12-22",
    claimAnnotation: null,
  },
  {
    kind: "Access",
    receivedDate: "2027-12-21",
    response: null,
    maximumExtension: null,
    completion: null,
    transfer: "2027-12-23",
    claimAnnotation: null,
  },
] as const)("counts the targets of $kind received on $receivedDate", (row) => {
  expect(caseDeadlines(row)).toEqual({
    response: Option.fromNullishOr(row.response),
    maximumExtension: Option.fromNullishOr(row.maximumExtension),
    completion: Option.fromNullishOr(row.completion),
    transfer: Option.fromNullishOr(row.transfer),
    claimAnnotation: Option.fromNullishOr(row.claimAnnotation),
  });
});

it.effect("keeps receipt, targets and review date through completion and annotation", () =>
  Effect.gen(function* () {
    const requested = yield* play("Complaint", [record("RequestCompletion")]);

    const annotated = yield* play("Complaint", [
      record("RequestCompletion"),
      record("RecordCompletion"),
      record("RecordClaimAnnotation"),
    ]);

    expect(completionReviewDate(requested)).toEqual(Option.some("2026-12-09"));
    expect(completionReviewDate(annotated)).toEqual(Option.some("2026-12-09"));
    expect(annotated).toEqual({
      ...requested,
      revision: 3,
      completed: Option.some({ evidenceRef: uuid("e0"), completedAtMs: laterMs }),
      claimAnnotation: Option.some({ evidenceRef: uuid("e0"), annotatedAtMs: laterMs }),
    });
    expect(annotated.receivedAtMs).toBe(receivedAtMs);
    expect(caseDeadlines(annotated).response).toEqual(Option.some("2026-10-28"));
  })
);

it.effect("records evidence, authority, scope and withdrawal in an erasure referral", () =>
  Effect.gen(function* () {
    const referred = yield* play("Erasure", [verify, withdraw, refer(recordedWithdrawal)]);

    expect(referred.erasureHandoff).toEqual(
      Option.some({
        evidenceRef: uuid("ef"),
        authorityRef: verificationRef,
        scopeRef,
        withdrawal: recordedWithdrawal,
      })
    );
  })
);

it.effect("extends once up to the maximum date and keeps the response target", () =>
  Effect.gen(function* () {
    const extended = yield* play("Access", [extend("2026-10-27")]);

    expect(extended.extension).toEqual(
      Option.some({
        notificationRef: uuid("f1"),
        reasonRef: uuid("f2"),
        responseDate: "2026-10-27",
      })
    );
    expect(caseDeadlines(extended).response).toEqual(Option.some("2026-10-21"));
  })
);

it.effect.each<
  Readonly<{ name: string; kind: Kind; before: ReadonlyArray<Step>; refusedStep: Step }>
>([
  {
    name: "a second completion request",
    kind: "Complaint",
    before: [record("RequestCompletion")],
    refusedStep: record("RequestCompletion"),
  },
  {
    name: "an owner result before verification",
    kind: "Complaint",
    before: [],
    refusedStep: record("RecordOwnerResult"),
  },
  {
    name: "a response without an owner result",
    kind: "Complaint",
    before: [verify],
    refusedStep: record("PrepareResponse"),
  },
  {
    name: "a referral before verification",
    kind: "Erasure",
    before: [],
    refusedStep: refer({ status: "NotRequested" }),
  },
  {
    name: "a referral naming another withdrawal",
    kind: "Erasure",
    before: [verify, withdraw],
    refusedStep: refer({ status: "Recorded", reference: uuid("4d") }),
  },
  {
    name: "a referral denying the recorded withdrawal",
    kind: "Erasure",
    before: [verify, withdraw],
    refusedStep: refer({ status: "NotRequested" }),
  },
  {
    name: "a withdrawal after the referral",
    kind: "Erasure",
    before: [verify, withdraw, refer(recordedWithdrawal)],
    refusedStep: withdraw,
  },
  {
    name: "a verification after the referral",
    kind: "Erasure",
    before: [verify, withdraw, refer(recordedWithdrawal)],
    refusedStep: verify,
  },
  {
    name: "an extension past the maximum date",
    kind: "Access",
    before: [],
    refusedStep: extend("2026-10-28"),
  },
  {
    name: "a second extension",
    kind: "Access",
    before: [extend("2026-10-26")],
    refusedStep: extend("2026-10-27"),
  },
])("refuses $name", ({ kind, before, refusedStep }) =>
  Effect.gen(function* () {
    const current = yield* play(kind, before);

    const failure = yield* Effect.flip(
      applyCaseCommand({
        command: refusedStep(current),
        previous: Option.some(current),
        atMs: laterMs,
      })
    );

    expect(failure).toStrictEqual(refused);
  })
);

const privateDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "fidy-titular-" }));
});

const failsWith = (reason: RegisterFailure["reason"]): RegisterFailure =>
  RegisterFailure.make({ reason });

const submit = (directory: string, request: unknown): ReturnType<typeof runCaseRegister> =>
  runCaseRegister({ directory, request }).pipe(
    Effect.mapError(({ reason }) => RegisterFailure.make({ reason }))
  );

const openCase = Effect.fnUntraced(function* (kind: Kind) {
  const directory = `${yield* privateDirectory}/register`;
  yield* TestClock.setTime(receivedAtMs);

  const apply = (command: CaseCommand): ReturnType<typeof submit> =>
    submit(directory, { operation: "Apply", command });

  const receipt = yield* apply(receive(kind));

  return {
    directory,
    receipt,
    apply,
    read: submit(directory, { operation: "Read", caseId }),
  };
});

const mainRequest = {
  operation: "Apply",
  command: { ...receive("Access"), receivedAtMs: 1 },
};

const validInput = JSON.stringify(mainRequest);

const unknownField = JSON.stringify({ ...mainRequest, extra: 1 });

const runMain = (
  directory: string,
  input: string
): Effect.Effect<Readonly<{ exitCode: number; stdout: string; stderr: string }>> =>
  Effect.tryPromise(() => {
    const child = Bun.spawn([process.execPath, main, directory], {
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });

    return Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
  }).pipe(Effect.orDie);

layer(BunServices.layer)((it) => {
  it.effect("stores a received request privately and returns its first receipt again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { apply, directory, read, receipt } = yield* openCase("Complaint");

      expect(receipt.case).toMatchObject({
        requester: "NonUser",
        receivedAtMs,
        receivedDate: "2026-10-09",
        delivery: { status: "NotPrepared" },
      });
      expect((yield* fs.stat(`${directory}/register.sqlite`)).mode & 0o777).toBe(0o600);

      yield* TestClock.setTime(laterMs);
      expect(yield* apply(receive("Complaint"))).toEqual(receipt);
      expect(yield* Effect.flip(apply(receive("Access")))).toStrictEqual(failsWith("Conflict"));
      expect(yield* read).toEqual(receipt);
    })
  );

  it.effect("keeps an uncertain delivery until a confirmed response is recorded", () =>
    Effect.gen(function* () {
      const { apply, read, receipt } = yield* openCase("Complaint");

      const early = record("PrepareResponse")({ caseId, revision: 0 });
      expect(yield* Effect.flip(apply(early))).toStrictEqual(refused);
      expect(yield* read).toEqual(receipt);

      const uncertain = yield* Effect.reduce(
        [
          verify,
          record("RecordOwnerResult"),
          record("PrepareResponse", uuid("9a")),
          record("DeliveryUncertain", uuid("9b")),
        ],
        () => receipt,
        (current, step) => apply(step(current.case))
      );

      expect(uncertain.case.delivery).toEqual({
        status: "Uncertain",
        responseRef: uuid("9a"),
        evidenceRef: uuid("9b"),
      });

      const stale = { ...record("RecordResponse")({ caseId, revision: 3 }), commandId: uuid("dd") };
      expect(yield* Effect.flip(apply(stale))).toStrictEqual(failsWith("Conflict"));
      expect(yield* read).toEqual(uncertain);

      const confirmed = yield* apply(record("RecordResponse", uuid("9c"))(uncertain.case));
      expect(confirmed.case.delivery).toEqual({
        status: "Confirmed",
        responseRef: uuid("9a"),
        evidenceRef: uuid("9c"),
      });
    })
  );

  it.effect("repeats the receipt of an erasure referral and never reports a deletion", () =>
    Effect.gen(function* () {
      const { apply, receipt, read } = yield* openCase("Erasure");
      const verified = yield* apply(verify(receipt.case));
      const command = refer({ status: "NotRequested" })(verified.case);
      const referred = yield* apply(command);

      expect(yield* apply(command)).toEqual(referred);
      expect(yield* read).toEqual(referred);
      expect([receipt, verified, referred].map(({ deletion }) => deletion)).toEqual([
        "not-performed",
        "not-performed",
        "not-performed",
      ]);
    })
  );

  it.effect(
    "rolls a case back when its history fails and applies the command once afterwards",
    () =>
      Effect.gen(function* () {
        const { apply, directory, read, receipt } = yield* openCase("Complaint");

        const execute = (sql: string): Effect.Effect<void> =>
          Effect.sync(() => {
            const db = new Database(`${directory}/register.sqlite`);
            db.exec(sql);
            db.close();
          });

        const command = verify(receipt.case);

        yield* execute(
          "CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'full'); END"
        );
        expect(yield* Effect.flip(apply(command))).toStrictEqual(failsWith("Unavailable"));
        expect(yield* read).toEqual(receipt);

        yield* execute("DROP TRIGGER refuse");
        const applied = yield* apply(command);
        expect(applied.case.revision).toBe(1);
        expect(yield* apply(command)).toEqual(applied);
        expect(yield* read).toEqual(applied);
      })
  );

  it.effect("refuses personal fields and unsafe storage without touching a register", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* privateDirectory;
      const request = { operation: "Apply", command: receive("Access") };
      yield* TestClock.setTime(receivedAtMs);

      yield* Effect.forEach(["personal", "readable", "symlink", "hardlink"], (name) =>
        fs.makeDirectory(`${root}/${name}`, { mode: 0o700 })
      );
      yield* fs.chmod(`${root}/readable`, 0o755);
      yield* fs.writeFileString(`${root}/target`, "", { mode: 0o600 });
      yield* fs.writeFileString(`${root}/shared`, "", { mode: 0o600 });
      yield* fs.symlink(`${root}/target`, `${root}/symlink/register.sqlite`);
      yield* fs.link(`${root}/shared`, `${root}/hardlink/register.sqlite`);

      const personal = { ...request, command: { ...request.command, email: "ana@example.com" } };

      expect([
        yield* Effect.flip(submit(`${root}/personal`, personal)),
        yield* Effect.flip(submit(`${root}/readable`, request)),
        yield* Effect.flip(submit(`${root}/symlink`, request)),
        yield* Effect.flip(submit(`${root}/hardlink`, request)),
      ]).toStrictEqual([
        failsWith("InvalidInput"),
        failsWith("UnsafeStorage"),
        failsWith("UnsafeStorage"),
        failsWith("UnsafeStorage"),
      ]);
      expect([
        yield* fs.readDirectory(`${root}/personal`),
        yield* fs.readDirectory(`${root}/readable`),
        yield* fs.readFileString(`${root}/target`),
        yield* fs.readFileString(`${root}/shared`),
      ]).toEqual([[], [], "", ""]);
    })
  );

  it.effect("accepts 4096 bytes on stdin and refuses longer input and unknown fields", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* privateDirectory;

      const [accepted, ...rejected] = yield* Effect.all(
        [
          runMain(`${root}/accepted`, validInput.padEnd(4096)),
          runMain(`${root}/oversized`, validInput.padEnd(4097)),
          runMain(`${root}/unknown`, unknownField),
        ],
        { concurrency: 3 }
      );

      const invalid = { exitCode: 1, stdout: "", stderr: '{"error":"InvalidInput"}\n' };
      expect({ exitCode: accepted.exitCode, stderr: accepted.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(rejected).toEqual([invalid, invalid]);
      expect(yield* fs.readDirectory(root)).toEqual(["accepted"]);
    })
  );
});
