import { it } from "@effect/vitest";
import { Data, Effect, Exit, Option, Schema } from "effect";
import { expect } from "vitest";
import {
  RecoveryAlarmClear,
  RecoveryAlarmUnavailable,
  makeUserRecoveryAlarm,
} from "./recovery-alarm";

type Native = "get" | "set" | "delete";

type Held = Readonly<{ reached: Promise<void>; settle: () => void }>;

type FakeAlarm = Readonly<{
  alarm: ReturnType<typeof makeUserRecoveryAlarm>;
  journal: ReadonlyArray<string>;
  due: () => Option.Option<number>;
  hold: (native: Native) => Held;
  refuse: (native: Native) => void;
}>;

const openAlarm = (keepsAlarm = false): FakeAlarm => {
  const journal: Array<string> = [];
  const gates = new Map<Native, () => Promise<void>>();
  let due = Option.none<number>();

  const run = <A>(native: Native, apply: () => A): Promise<A> => {
    const gate = gates.get(native) ?? ((): Promise<void> => Promise.resolve());
    gates.delete(native);

    return gate().then(apply);
  };

  return {
    alarm: makeUserRecoveryAlarm({
      getAlarm: () => {
        journal.push("get");

        return run("get", () => Option.getOrNull(due));
      },
      setAlarm: (instant) => {
        journal.push(`set ${Number(instant)}`);

        return run("set", (): void => {
          due = Option.some(Number(instant));
          journal.push(`stored ${Number(instant)}`);
        });
      },
      deleteAlarm: () => {
        journal.push("delete");

        return run("delete", (): void => {
          if (!keepsAlarm) due = Option.none();
        });
      },
    }),
    journal,
    due: () => due,
    hold: (native): Held => {
      const arrival = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      gates.set(native, () => {
        arrival.resolve();

        return release.promise;
      });

      return { reached: arrival.promise, settle: release.resolve };
    },
    refuse: (native): void => {
      gates.set(native, () => Promise.reject(new Error("native storage failed")));
    },
  };
};

class UnexpectedRejection extends Data.TaggedError("UnexpectedRejection") {}

const isUnavailable = Schema.is(Schema.instanceOf(RecoveryAlarmUnavailable));

const exitOf = <A>(
  work: Promise<A>
): Effect.Effect<Exit.Exit<A, RecoveryAlarmUnavailable | UnexpectedRejection>> =>
  Effect.tryPromise({
    try: () => work,
    catch: (cause) => (isUnavailable(cause) ? cause : new UnexpectedRejection()),
  }).pipe(Effect.exit);

const settled = <A>(work: Promise<A>): Effect.Effect<A> =>
  Effect.tryPromise(() => work).pipe(Effect.orDie);

const unavailable = Exit.fail(new RecoveryAlarmUnavailable());

it.live("keeps the earliest due time of concurrent schedules", () =>
  Effect.gen(function* () {
    const { alarm, journal, due } = openAlarm();

    yield* settled(Promise.all([300, 100, 200, 100, 99].map((dueAt) => alarm.schedule(dueAt))));

    expect(journal.filter((entry) => entry.startsWith("set"))).toStrictEqual([
      "set 300",
      "set 100",
      "set 99",
    ]);
    expect(due()).toStrictEqual(Option.some(99));
  })
);

it.live("fails only the schedule whose native write is rejected", () =>
  Effect.gen(function* () {
    const { alarm, due, refuse } = openAlarm();
    refuse("set");
    const refused = alarm.schedule(100);
    const next = alarm.schedule(200);

    expect(yield* exitOf(refused)).toStrictEqual(unavailable);
    expect(yield* exitOf(next)).toStrictEqual(Exit.void);
    expect(due()).toStrictEqual(Option.some(200));
  })
);

it.live("writes no alarm for a suspended, queued or later schedule once retired", () =>
  Effect.gen(function* () {
    const { alarm, journal, due, hold } = openAlarm();
    const read = hold("get");
    const suspended = alarm.schedule(100);
    const queued = alarm.schedule(90);
    yield* settled(read.reached);
    const cleared = alarm.retireAndClear();
    const later = alarm.schedule(80);
    read.settle();

    yield* settled(Promise.all([suspended, queued, later]));
    expect(yield* settled(cleared)).toStrictEqual(RecoveryAlarmClear.AlarmAbsent());
    expect(journal).toStrictEqual(["get", "delete", "get"]);
    expect(due()).toStrictEqual(Option.none());
  })
);

it.live("finishes a write in flight before deleting the alarm", () =>
  Effect.gen(function* () {
    const { alarm, journal, due, hold } = openAlarm();
    const write = hold("set");
    const scheduled = alarm.schedule(100);
    yield* settled(write.reached);
    const cleared = alarm.retireAndClear();
    write.settle();

    yield* settled(scheduled);
    expect(yield* settled(cleared)).toStrictEqual(RecoveryAlarmClear.AlarmAbsent());
    expect(journal).toStrictEqual(["get", "set 100", "stored 100", "delete", "get"]);
    expect(due()).toStrictEqual(Option.none());
  })
);

it.live("reports a clear as unconfirmed when an alarm remains after the deletion", () =>
  Effect.gen(function* () {
    const { alarm, journal } = openAlarm(true);
    yield* settled(alarm.schedule(100));

    expect(yield* settled(alarm.retireAndClear())).toStrictEqual(
      RecoveryAlarmClear.ClearUnconfirmed()
    );
    expect(journal.slice(-2)).toStrictEqual(["delete", "get"]);
  })
);

it.live("stays retired through a failed deletion and a failed verification", () =>
  Effect.gen(function* () {
    const { alarm, journal, due, refuse } = openAlarm();
    yield* settled(alarm.schedule(100));
    refuse("delete");

    expect(yield* exitOf(alarm.retireAndClear())).toStrictEqual(unavailable);
    yield* settled(alarm.schedule(50));
    expect(due()).toStrictEqual(Option.some(100));

    refuse("get");
    expect(yield* exitOf(alarm.retireAndClear())).toStrictEqual(unavailable);
    yield* settled(alarm.schedule(50));

    expect(yield* settled(alarm.retireAndClear())).toStrictEqual(RecoveryAlarmClear.AlarmAbsent());
    yield* settled(alarm.schedule(50));
    expect(journal).toStrictEqual([
      "get",
      "set 100",
      "stored 100",
      "delete",
      "delete",
      "get",
      "delete",
      "get",
    ]);
    expect(due()).toStrictEqual(Option.none());
  })
);

it.live("runs repeated retirements one after another", () =>
  Effect.gen(function* () {
    const { alarm, journal, hold } = openAlarm();
    const verification = hold("get");
    const first = alarm.retireAndClear();
    const second = alarm.retireAndClear();
    yield* settled(verification.reached);
    expect(journal).toStrictEqual(["delete", "get"]);
    verification.settle();

    expect(yield* settled(Promise.all([first, second]))).toStrictEqual([
      RecoveryAlarmClear.AlarmAbsent(),
      RecoveryAlarmClear.AlarmAbsent(),
    ]);
    expect(journal).toStrictEqual(["delete", "get", "delete", "get"]);
  })
);
