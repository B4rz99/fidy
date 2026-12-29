import type { BrowserClipboard } from "@/browser/clipboard";
import { createSensitiveClipboard } from "@/browser/sensitive-clipboard";
import { it } from "@effect/vitest";
import { Effect, Exit, Option, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

type Step = "read" | "write" | "written";

type Hold = Readonly<{ open: Effect.Effect<void>; deny: Effect.Effect<void> }>;

const promisesDrained: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const immediate = setImmediate(() => resume(Effect.void));

  return Effect.sync(() => clearImmediate(immediate));
});

const settling = (act: () => void): Effect.Effect<void> =>
  Effect.andThen(Effect.sync(act), promisesDrained);

const passes = (duration: Parameters<typeof TestClock.adjust>[0]): Effect.Effect<void> =>
  Effect.andThen(TestClock.adjust(duration), promisesDrained);

type NativeClipboard = Readonly<{
  clipboard: BrowserClipboard;
  calls: Array<string>;
  text: () => string;
  userCopies: (text: string) => void;
  hold: (step: Step) => Hold;
}>;

const nativeClipboard = (): NativeClipboard => {
  let text = "";
  const calls: Array<string> = [];
  const holds: Array<Readonly<{ step: Step; gate: Promise<void> }>> = [];

  const pass = (step: Step): Promise<void> => {
    const index = holds.findIndex((held) => held.step === step);
    const [held] = index === -1 ? [] : holds.splice(index, 1);

    return held === undefined ? Promise.resolve() : held.gate;
  };

  return {
    clipboard: {
      readText: (): Promise<string> => {
        calls.push("read");

        return pass("read").then(() => text);
      },
      writeText: (value): Promise<void> => {
        calls.push(`write ${value}`);

        return pass("write").then(() => {
          text = value;

          return pass("written");
        });
      },
    },
    calls,
    text: () => text,
    userCopies: (value): void => {
      text = value;
    },
    hold: (step): Hold => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      promise.catch(() => undefined);
      holds.push({ step, gate: promise });

      return { open: settling(resolve), deny: settling(() => reject(new Error("denied"))) };
    },
  };
};

const openDesk = Effect.fnUntraced(function* ({
  access = true,
}: Partial<Readonly<{ access: boolean }>> = {}) {
  const { clipboard, ...native } = nativeClipboard();
  const scope = yield* Effect.flatMap(Effect.scope, Scope.fork);
  const available = access ? Option.some(clipboard) : Option.none();
  const copied: Array<string> = [];
  let expired = 0;

  const sensitive = yield* createSensitiveClipboard(available, "10 minutes").pipe(
    Scope.provide(scope)
  );

  return {
    ...native,
    copied,
    expired: (): number => expired,
    copy: (value: string): Effect.Effect<Readonly<{ release: Effect.Effect<void> }>> =>
      Effect.gen(function* () {
        const { release } = sensitive.copy(value, () => copied.push(value));
        yield* promisesDrained;

        return { release: settling(release) };
      }),
    reveal: Effect.sync(() =>
      sensitive.reveal(() => {
        expired += 1;
      })
    ),
    clearsAfter: (milliseconds: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const text = native.text();
        yield* passes(milliseconds - 1);

        expect(native.text()).toBe(text);

        yield* passes(1);

        expect(native.text()).toBe("");
      }),
    close: Effect.andThen(Scope.close(scope, Exit.void), promisesDrained),
  };
});

const lifetime = 600_000;

it.effect("clears a copy when its own lifetime ends unless the User copied since", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    yield* desk.copy("first");
    yield* desk.clearsAfter(lifetime);

    expect(desk.calls).toStrictEqual(["write first", "read", "write "]);

    yield* desk.copy("second");
    yield* passes("5 minutes");
    yield* desk.copy("third");
    yield* passes(lifetime - 1);

    expect(desk.text()).toBe("third");

    desk.userCopies("shopping list");
    yield* passes(1);

    expect(desk.text()).toBe("shopping list");
    expect(desk.copied).toStrictEqual(["first", "second", "third"]);
  })
);

it.effect(
  "clears the copy, cancels a reveal expiry and ignores new use once its scope closes",
  () =>
    Effect.gen(function* () {
      const desk = yield* openDesk();
      yield* desk.reveal;
      yield* desk.copy("secret");
      yield* desk.close;
      yield* desk.reveal;
      const { release } = yield* desk.copy("late");
      yield* release;
      yield* passes(lifetime);

      expect(desk.calls).toStrictEqual(["write secret", "read", "write "]);
      expect(desk.copied).toStrictEqual(["secret"]);
      expect(desk.expired()).toBe(0);
    })
);

it.effect("reports no copy without clipboard access but still expires a reveal once", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk({ access: false });
    yield* desk.reveal;
    yield* desk.copy("secret");
    yield* passes(lifetime - 1);

    expect(desk.expired()).toBe(0);

    yield* passes(1);
    yield* passes(lifetime);

    expect([desk.expired(), desk.copied]).toStrictEqual([1, []]);
  })
);

it.effect(
  "clears identical copies only when the latest is released, however late others read",
  () =>
    Effect.gen(function* () {
      const desk = yield* openDesk();
      const first = yield* desk.copy("secret");
      const reading = desk.hold("read");
      yield* first.release;
      const second = yield* desk.copy("secret");
      yield* reading.open;

      expect(desk.text()).toBe("secret");
      expect(desk.calls).toStrictEqual(["write secret", "read", "write secret"]);

      const third = yield* desk.copy("secret");
      yield* second.release;

      expect(desk.text()).toBe("secret");

      yield* third.release;

      expect(desk.text()).toBe("");
    })
);

it.effect("ends with the latest copy when older writes finish after it", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    const first = desk.hold("write");
    const second = desk.hold("write");
    yield* desk.copy("first");
    yield* desk.copy("second");
    yield* passes("1 minute");
    yield* desk.copy("third");
    yield* passes("1 minute");
    yield* second.open;

    expect(desk.text()).toBe("third");

    yield* first.open;

    expect(desk.text()).toBe("third");
    expect(desk.copied).toStrictEqual(["third"]);

    yield* desk.clearsAfter(lifetime - 60_000);
  })
);

it.effect("clears a write that finishes after its release but not what the User copied", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    const writing = desk.hold("write");
    const { release } = yield* desk.copy("secret");
    yield* release;
    yield* writing.open;

    expect(desk.calls).toStrictEqual(["write secret", "read", "read", "write "]);
    expect(desk.text()).toBe("");

    const finishing = desk.hold("written");
    yield* desk.copy("secret");
    yield* desk.close;
    desk.userCopies("shopping list");
    yield* finishing.open;

    expect(desk.text()).toBe("shopping list");
    expect(desk.copied).toStrictEqual([]);
  })
);

it.effect("expires a reveal at its own deadline together with the copy made meanwhile", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    yield* desk.reveal;
    yield* passes(400_000);
    yield* desk.copy("secret");
    yield* desk.clearsAfter(200_000);

    expect(desk.expired()).toBe(1);
  })
);

it.effect.each([
  { denied: "read" as const, calls: ["write secret", "read"] },
  { denied: "write" as const, calls: ["write secret", "read", "write "] },
])("does not try to clear again after its cleanup $denied is denied", ({ denied, calls }) =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    const { release } = yield* desk.copy("secret");
    yield* desk.hold(denied).deny;
    yield* release;
    yield* release;
    yield* passes(lifetime);

    expect(desk.text()).toBe("secret");
    expect(desk.calls).toStrictEqual(calls);
  })
);

it.effect("clears the earlier copy when its replacement is rejected and reports the next", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    yield* desk.copy("first");
    yield* desk.hold("write").open;
    yield* desk.hold("write").deny;
    yield* desk.copy("second");

    expect(desk.calls.slice(0, 4)).toStrictEqual(["write first", "read", "write ", "write second"]);
    expect([desk.text(), desk.copied]).toStrictEqual(["", ["first"]]);

    yield* desk.copy("third");

    expect([desk.text(), desk.copied]).toStrictEqual(["third", ["first", "third"]]);
  })
);

it.effect("does not clear a later identical copy when a replacement reads late", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    yield* desk.copy("first");
    const reading = desk.hold("read");
    yield* desk.copy("second");
    yield* desk.copy("first");
    yield* reading.open;

    expect(desk.text()).toBe("first");
    expect(desk.calls.slice(2)).toStrictEqual(["read", "write ", "write first"]);
    expect(desk.copied).toStrictEqual(["first", "first"]);
  })
);

it.effect("restores the latest copy after a late clearing write and keeps its deadline", () =>
  Effect.gen(function* () {
    const desk = yield* openDesk();
    yield* desk.copy("first");
    const clearing = desk.hold("write");
    yield* desk.copy("second");
    yield* desk.copy("third");
    yield* passes("4 minutes");
    yield* clearing.open;

    expect([desk.text(), desk.copied]).toStrictEqual(["third", ["first", "third"]]);

    yield* desk.clearsAfter(360_000);
  })
);
