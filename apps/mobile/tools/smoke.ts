#!/usr/bin/env bun

import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Path, type PlatformError, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { appIds } from "../app.config";

const Platform = Schema.Literals(["ios", "android"]);

type Platform = typeof Platform.Type;

const Part = Schema.Literals(["session", "ledger", "unlock"]);

type Part = typeof Part.Type;

const devServer = "http%3A%2F%2F127.0.0.1%3A8081";

type SmokeServices = ChildProcessSpawner.ChildProcessSpawner | Path.Path;

class SmokeFailure extends Schema.TaggedError<SmokeFailure, { readonly brand: unique symbol }>()(
  "SmokeFailure",
  { step: Schema.String }
) {}

const step = Effect.fn("smokeStep")(function* (
  name: string,
  command: string,
  args: ReadonlyArray<string>
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd: path.resolve(import.meta.dirname, ".."),
      extendEnv: true,
      stdout: "inherit",
      stderr: "inherit",
      forceKillAfter: "5 seconds",
    })
  );

  if ((yield* child.exitCode) !== 0) return yield* SmokeFailure.make({ step: name });
}, Effect.scoped);

type Command = readonly [command: string, ...args: ReadonlyArray<string>];

type PhoneSensor = Readonly<{
  forget: ReadonlyArray<Command>;
  enroll: ReadonlyArray<Command>;
  mismatch: ReadonlyArray<Command>;
  match: ReadonlyArray<Command>;
}>;

const notify = (...args: ReadonlyArray<string>): Command => [
  "xcrun",
  "simctl",
  "spawn",
  "booted",
  "notifyutil",
  ...args,
];

const enrollment = (state: "0" | "1"): ReadonlyArray<Command> => [
  notify("-s", "com.apple.BiometricKit.enrollmentChanged", state),
  notify("-p", "com.apple.BiometricKit.enrollmentChanged"),
];

const devicePin = "1111";

const touch = (finger: "1" | "2"): ReadonlyArray<Command> => [
  ["adb", "emu", "finger", "touch", finger],
  ["adb", "emu", "finger", "remove"],
];

const touchUntilEnrolled: Command = [
  "sh",
  "-c",
  [
    "for touch in $(seq 20); do",
    `adb shell dumpsys fingerprint | grep -qE '"count":[1-9]' && exit 0;`,
    "adb emu finger touch 1 && adb emu finger remove;",
    "done; exit 1",
  ].join(" "),
];

const flowRun = (
  platform: Platform,
  variables: ReadonlyArray<string>,
  flow: string
): ReadonlyArray<string> => [
  "test",
  "--platform",
  platform,
  ...variables.flatMap((variable) => ["-e", variable]),
  "--test-output-dir",
  "test-results/maestro",
  flow,
];

const systemSettings = (flow: string): Command => [
  "maestro",
  ...flowRun("android", [`PIN=${devicePin}`], flow),
];

const sensors: Readonly<Record<Platform, PhoneSensor>> = {
  ios: {
    forget: [["xcrun", "simctl", "keychain", "booted", "reset"], ...enrollment("0")],
    enroll: enrollment("1"),
    mismatch: [notify("-p", "com.apple.BiometricKit_Sim.pearl.nomatch")],
    match: [notify("-p", "com.apple.BiometricKit_Sim.pearl.match")],
  },
  android: {
    forget: [["adb", "shell", `locksettings clear --old ${devicePin} || true`]],
    enroll: [
      ["adb", "shell", "svc", "power", "stayon", "true"],
      ["adb", "shell", "locksettings", "set-pin", devicePin],
      ["adb", "shell", "am", "start", "-a", "android.settings.FINGERPRINT_ENROLL"],
      systemSettings("maestro/fingerprint-start.yaml"),
      touchUntilEnrolled,
      ["adb", "shell", "am", "force-stop", "com.android.settings"],
      ["adb", "shell", "am", "start", "-n", `${appIds.android}/.MainActivity`],
    ],
    mismatch: touch("2"),
    match: touch("1"),
  },
};

const app = (args: ReadonlyArray<string>): ReadonlyArray<string> => ["cli/main.ts", ...args];

const seeded = Effect.forEach(
  ["--ledger", "--notices"],
  (data) => step(`seed ${data}`, process.execPath, app(["seed", "--as", "alice", data, "full"])),
  { discard: true }
);

const smoke = Effect.fn("smoke")(function* (platform: Platform, parts: ReadonlyArray<Part>) {
  const appId = appIds[platform];

  const maestro = (flow: string): ReadonlyArray<string> =>
    flowRun(platform, [`APP_ID=${appId}`, `DEV_SERVER=${devServer}`], flow);

  const sense = (
    answer: keyof PhoneSensor
  ): Effect.Effect<void, SmokeFailure | PlatformError.PlatformError, SmokeServices> =>
    Effect.forEach(sensors[platform][answer], ([command, ...args]) =>
      step(`sensor ${answer}`, command, args)
    ).pipe(Effect.asVoid);

  const logout = step("logout", process.execPath, app(["--remote", "logout"]));

  const session = Effect.gen(function* () {
    yield* step("session", "maestro", maestro("maestro/session.yaml"));
    yield* step("state", process.execPath, app(["--remote", "state"]));
    yield* step("open Ajustes", process.execPath, app(["--remote", "open", "ajustes"]));
    yield* step("leave Ajustes", process.execPath, app(["--remote", "open", "inicio"]));
    yield* step("review", "maestro", maestro("maestro/review.yaml"));
    yield* logout;
    yield* step("WhatsApp login", "maestro", maestro("maestro/login-whatsapp.yaml"));
    yield* logout;
    yield* step("signup", "maestro", maestro("maestro/signup.yaml"));
    yield* logout;
  });

  const ledger = Effect.gen(function* () {
    yield* step("ledger", "maestro", maestro("maestro/ledger.yaml"));
    yield* step("upload sources", "maestro", maestro("maestro/upload-sources.yaml"));
    yield* step(
      "upload a statement",
      process.execPath,
      app(["--remote", "upload", "statement", "--file", "maestro/extracto.csv"])
    );
    yield* step("upload recorded", "maestro", maestro("maestro/upload-recorded.yaml"));
    yield* logout;
  });

  const unlock = Effect.gen(function* () {
    if (platform === "android") yield* step("start", "maestro", maestro("maestro/start.yaml"));

    yield* sense("enroll");
    yield* step("unlock offer", "maestro", maestro("maestro/unlock-offer.yaml"));
    yield* sense("match");
    yield* step("unlock setting", "maestro", maestro("maestro/unlock-reopen.yaml"));
    yield* step("locked state", process.execPath, app(["--remote", "state"]));
    yield* sense("mismatch");
    yield* step("locked", "maestro", maestro("maestro/unlock-locked.yaml"));
    yield* sense("match");
    yield* step("unlocked", "maestro", maestro("maestro/unlock-opened.yaml"));
    yield* logout;
    yield* sense("forget");
    yield* step("login", "maestro", maestro("maestro/login.yaml"));
    yield* step("account", "maestro", maestro("maestro/account.yaml"));
  });

  yield* sense("forget");
  yield* seeded;

  if (platform === "ios") {
    yield* step("launch", "maestro", maestro("maestro/launch.yaml"));
    yield* logout;
  }

  const flows = { session, ledger, unlock };

  yield* Effect.forEach(parts, (part) => flows[part], { discard: true });
});

const requested = Effect.all([
  Schema.decodeUnknownEffect(Platform)(Bun.argv[2] ?? "ios"),
  Bun.argv[3] === undefined
    ? Effect.succeed(Part.literals)
    : Effect.map(Schema.decodeUnknownEffect(Part)(Bun.argv[3]), (part) => [part]),
]);

requested.pipe(
  Effect.flatMap(([platform, parts]) => smoke(platform, parts)),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
);
