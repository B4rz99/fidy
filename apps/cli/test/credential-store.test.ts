import { BunFileSystem } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Redacted,
  Schema,
} from "effect";
import { CliFailure, type CredentialStore, type NativeSecrets } from "../src/credential/contract";
import { openCredentialStore } from "../src/credential/runtime";
import { firstBearer, savedLogin, secondBearer } from "./support/pat";

const files = Context.get(
  BunFileSystem.layer.pipe(Layer.build, Effect.scoped, Effect.runSync),
  FileSystem.FileSystem
);

const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const unavailable = (): CliFailure =>
  new CliFailure({ reason: "StorageUnavailable", cause: Option.none() });

type NativeStore = Readonly<{
  values: Map<string, string>;
  accesses: Array<string>;
  secrets: NativeSecrets;
}>;

const makeNative = (): NativeStore => {
  const values = new Map<string, string>();
  const accesses: Array<string> = [];

  return {
    values,
    accesses,
    secrets: {
      get: (name) =>
        Effect.sync(() => {
          accesses.push(`get ${name}`);

          return Option.map(Option.fromUndefinedOr(values.get(name)), Redacted.make);
        }),
      set: (name, value) =>
        Effect.sync(() => {
          accesses.push(`set ${name}`);
          values.set(name, Redacted.value(value));
        }),
      delete: (name) =>
        Effect.sync(() => {
          accesses.push(`delete ${name}`);
          values.delete(name);
        }),
    },
  };
};

type Home = Readonly<{
  root: string;
  directory: string;
  metadata: string;
  native: NativeStore;
  open: (
    secrets?: NativeSecrets,
    filesystem?: FileSystem.FileSystem
  ) => Effect.Effect<
    Readonly<{ store: CredentialStore; verifyStorage: Effect.Effect<void, CliFailure> }>
  >;
}>;

const makeHome = Effect.gen(function* () {
  const root = yield* files.makeTempDirectoryScoped();
  const directory = `${root}/.fidy/cli`;
  const native = makeNative();

  const home: Home = {
    root,
    directory,
    metadata: `${directory}/grant.json`,
    native,
    open: (secrets = native.secrets, filesystem = files) =>
      openCredentialStore(directory, secrets).pipe(
        Effect.provideService(FileSystem.FileSystem, filesystem)
      ),
  };

  return home;
});

const treeOf = Effect.fn(function* (root: string) {
  const names = yield* files.readDirectory(root, { recursive: true });

  return yield* Effect.forEach(names.toSorted(), (name) =>
    Effect.all([
      Effect.succeed(name),
      files
        .stat(`${root}/${name}`)
        .pipe(Effect.map(({ type, mode, ino, size }) => ({ type, mode, ino, size }))),
      files.readLink(`${root}/${name}`).pipe(Effect.option),
    ])
  );
});

const inspected = Effect.fn(function* (path: string) {
  const { mode } = yield* files.stat(path);

  return mode & 0o777;
});

const reasonOf = <A>(work: Effect.Effect<A, CliFailure>): Effect.Effect<string> =>
  work.pipe(Effect.match({ onFailure: (failure) => failure.reason, onSuccess: () => "succeeded" }));

const denied = PlatformError.badArgument({
  module: "FileSystem",
  method: "open",
});

const first = savedLogin();

const second = savedLogin({ bearer: secondBearer });

const grantText =
  '{"origin":"https://api.fidyapp.com","pat":{"_tag":"PAT","id":"01900000-0000-4000-8000-000000000001","shortId":"abcd1234","lastUsedAt":null,"revokedAt":null,"createdAt":"1970-01-01T00:00:00.000Z","recipientLabel":"Mi agente","scopes":["read"],"lifetimeDays":7,"expiresAt":"1970-01-08T00:00:00.000Z"}}';

it.effect("splits a login between private metadata and the native store", () =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const { store, verifyStorage } = yield* home.open();
    yield* verifyStorage;
    expect([home.native.values.size, yield* store.load]).toStrictEqual([0, Option.none()]);
    yield* store.save(first);

    expect(decodeJson(yield* files.readFileString(home.metadata))).toEqual(decodeJson(grantText));
    expect([...home.native.values]).toEqual([["login", firstBearer]]);
    expect(yield* files.readDirectory(home.directory)).toEqual(["grant.json"]);

    const modes = yield* Effect.forEach([home.directory, home.metadata], inspected);

    expect(modes).toEqual([0o700, 0o600]);

    const { store: reopened } = yield* home.open();
    const loaded = Option.getOrThrow(yield* reopened.load);
    expect(loaded.grant).toEqual(first.grant);
    expect(Redacted.value(loaded.bearer)).toBe(firstBearer);

    expect(yield* reasonOf(reopened.save(second))).toBe("AlreadyLoggedIn");
    expect(home.native.values.get("login")).toBe(firstBearer);

    yield* reopened.clear;
    expect(yield* store.load).toStrictEqual(Option.none());
    expect([home.native.values.size, yield* files.readDirectory(home.directory)]).toEqual([0, []]);
    yield* store.save(second);
    expect(home.native.values.get("login")).toBe(secondBearer);
  })
);

type Tampering = (home: Home) => Effect.Effect<void, PlatformError.PlatformError>;

const linkInstead =
  (field: "directory" | "metadata"): Tampering =>
  ({ root, [field]: path }) =>
    files
      .rename(path, `${root}/target`)
      .pipe(Effect.andThen(files.symlink(`${root}/target`, path)));

const permit =
  (field: "directory" | "metadata", mode: number): Tampering =>
  (home) =>
    files.chmod(home[field], mode);

const rewrite =
  (text: string): Tampering =>
  ({ metadata }) =>
    files.writeFileString(metadata, text);

const directoryInstead: Tampering = ({ metadata }) =>
  files.remove(metadata).pipe(Effect.andThen(files.makeDirectory(metadata, { mode: 0o700 })));

const tamperings: ReadonlyArray<readonly [string, CliFailure["reason"], Tampering]> = [
  ["a symbolic link as directory", "StorageUnavailable", linkInstead("directory")],
  ["a directory readable by the group", "StorageUnavailable", permit("directory", 0o740)],
  ["a directory writable by others", "StorageUnavailable", permit("directory", 0o702)],
  ["a symbolic link as metadata", "StorageInconsistent", linkInstead("metadata")],
  ["a directory as metadata", "StorageInconsistent", directoryInstead],
  ["metadata readable by the group", "StorageInconsistent", permit("metadata", 0o640)],
  ["metadata executable by others", "StorageInconsistent", permit("metadata", 0o601)],
  [
    "metadata of another origin",
    "StorageInconsistent",
    rewrite(grantText.replace("api.fidyapp.com", "api.evil.example")),
  ],
  [
    "metadata with an unknown field",
    "StorageInconsistent",
    rewrite(grantText.replace("{", '{"extra":1,')),
  ],
  ["oversized metadata", "StorageInconsistent", rewrite(grantText.padEnd(16_385))],
];

it.effect("refuses tampered storage without native access, replacement or a leftover lock", () =>
  Effect.gen(function* () {
    const outcomes = yield* Effect.forEach(
      tamperings,
      Effect.fn(function* ([title, , tamper]) {
        const home = yield* makeHome;
        const { store } = yield* home.open();
        yield* store.save(first);
        yield* tamper(home);
        const before = yield* treeOf(home.root);
        home.native.accesses.length = 0;
        const reasons = [yield* reasonOf(store.load), yield* reasonOf(store.save(second))];
        expect(yield* treeOf(home.root), title).toEqual(before);

        return [title, ...reasons, home.native.accesses];
      })
    );

    expect(outcomes).toEqual(tamperings.map(([title, reason]) => [title, reason, reason, []]));
  })
);

it.effect("releases nothing when the native bearer and the metadata do not match", () =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const { store } = yield* home.open();
    home.native.values.set("login", firstBearer);
    expect(yield* reasonOf(store.load)).toBe("StorageInconsistent");
    home.native.values.clear();
    yield* store.save(first);

    const reasons = yield* Effect.forEach(
      [Option.some(secondBearer), Option.some("malformed"), Option.none()],
      (bearer) => {
        home.native.values.clear();
        Option.map(bearer, (value) => home.native.values.set("login", value));

        return reasonOf(store.load);
      }
    );

    expect(reasons).toEqual(Array.from({ length: 3 }, () => "StorageInconsistent"));
  })
);

it.effect("does not read a partial save as logged out, and recovers after a clear", () =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const { native } = home;

    const { store: reporting } = yield* home.open({
      ...native.secrets,
      set: (name, value) =>
        native.secrets.set(name, value).pipe(Effect.andThen(Effect.fail(unavailable()))),
    });

    expect(yield* reasonOf(reporting.save(first))).toBe("StorageUnavailable");
    expect(yield* files.readDirectory(home.directory)).toEqual([]);
    expect(yield* reasonOf(reporting.load)).toBe("StorageInconsistent");
    yield* reporting.clear;
    expect(yield* reporting.load).toStrictEqual(Option.none());

    const { store: unwritable } = yield* home.open(native.secrets, {
      ...files,
      open: (path, options) =>
        options?.flag === "wx" ? Effect.fail(denied) : files.open(path, options),
    });

    expect(yield* reasonOf(unwritable.save(first))).toBe("StorageUnavailable");
    expect(yield* reasonOf(unwritable.load)).toBe("StorageInconsistent");

    const { store } = yield* home.open();
    expect(yield* reasonOf(store.save(second))).toBe("StorageInconsistent");
    expect(native.values.get("login")).toBe(firstBearer);
    yield* store.clear;
    yield* store.save(first);
    expect(yield* reasonOf(store.save(second))).toBe("AlreadyLoggedIn");
    expect(native.values.get("login")).toBe(firstBearer);
  })
);

it.effect("refuses a competing save while one is in flight and finishes the first", () =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const { native } = home;
    const writing = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();

    const { store } = yield* home.open({
      ...native.secrets,
      set: (name, value) =>
        native.secrets
          .set(name, value)
          .pipe(
            Effect.andThen(Deferred.succeed(writing, undefined)),
            Effect.andThen(Deferred.await(release))
          ),
    });

    const saving = yield* Effect.forkChild(store.save(first));
    yield* Deferred.await(writing);

    const interruption = yield* Fiber.interrupt(saving).pipe(
      Effect.forkChild({ startImmediately: true })
    );

    native.accesses.length = 0;
    const { store: competing } = yield* home.open();
    expect(yield* reasonOf(competing.save(second))).toBe("StorageUnavailable");
    expect([native.accesses, native.values.get("login")]).toEqual([[], firstBearer]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interruption);
    expect(Option.map(yield* competing.load, ({ grant }) => grant)).toEqual(
      Option.some(first.grant)
    );
  })
);

it.effect("verifies native storage with a probe that it always removes", () =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const { native } = home;

    const broken: ReadonlyArray<Partial<NativeSecrets>> = [
      { set: () => Effect.fail(unavailable()) },
      { get: () => Effect.succeedNone },
      { get: () => Effect.succeedSome(Redacted.make("other")) },
      { delete: () => Effect.fail(unavailable()) },
    ];

    const reasons = yield* Effect.forEach(broken, (fault) =>
      home
        .open({ ...native.secrets, ...fault })
        .pipe(Effect.flatMap(({ verifyStorage }) => reasonOf(verifyStorage)))
    );

    expect(reasons).toEqual(broken.map(() => "StorageUnavailable"));
    native.accesses.length = 0;
    const { verifyStorage } = yield* home.open();
    expect(yield* Effect.exit(verifyStorage)).toStrictEqual(Exit.void);
    expect(native.accesses.at(-1)).toMatch(/^delete /u);
    expect([native.values.size, yield* files.readDirectory(home.directory)]).toEqual([0, []]);
  })
);
