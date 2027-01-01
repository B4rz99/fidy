import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { validationRejection } from "~/canonical-admission/canonical-admission-contract";
import { UserId } from "~/identity/model.pure";
import { inProcessStore } from "~/user-store/in-process-store.test-fixture";
import { readSeries, recoverSeries, repairSeriesAlarm } from "~/recurring/internal/sqlite-series";
import { RecurringSeriesPage } from "./model.pure";

const user = UserId.make("10000000-0000-4000-8000-000000000001");

const category = "10000000-0000-4000-8000-000000000016";

const hour = 3_600_000;

const week = 604_800_000;

const checkpoint = 5_000;

const ms = (iso: string): number => DateTime.makeUnsafe(iso).epochMilliseconds;

const captured = ms("2026-04-01T12:00:00Z");

const evaluated = captured + hour;

type Store = Effect.Success<typeof openStore>;

type Charge = Readonly<{
  id: string;
  amount: string;
  currency: string;
  counterparty: string;
  at: number;
}>;

const chargeId = (index: number): string =>
  `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const charge = (index: number, fields: Partial<Omit<Charge, "id">>): Charge => ({
  id: chargeId(index),
  amount: "100",
  currency: "COP",
  counterparty: "Netflix",
  at: ms("2026-01-05T15:00:00Z"),
  ...fields,
});

const monthly = (first: number, fields: Partial<Omit<Charge, "id" | "at">>, day = "05"): Charge[] =>
  ["01", "02", "03"].map((month, index) =>
    charge(first + index, { ...fields, at: ms(`2026-${month}-${day}T15:00:00Z`) })
  );

const capture = (store: Store, charges: ReadonlyArray<Charge>): void => {
  store.exec(
    `INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,occurred_at_ms,created_at_ms)
     SELECT json_extract(value,'$.id'),?,json_extract(value,'$.amount'),json_extract(value,'$.currency'),'outflow',
       nullif(json_extract(value,'$.counterparty'),''),?,json_extract(value,'$.at'),? FROM json_each(?)`,
    user,
    category,
    captured,
    JSON.stringify(charges)
  );
};

const project = (store: Store, id: string): void => {
  store.exec(
    "UPDATE transaction_projection_state SET fact_revision=fact_revision+1 WHERE user_id=?",
    user
  );
  store.exec("DELETE FROM transaction_projection_leaf WHERE id=?", id);
  store.exec(
    `INSERT INTO transaction_projection_leaf(user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision)
     SELECT user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision
     FROM transaction_effective_source WHERE id=?`,
    id
  );
};

const correct = (store: Store, { id, amount, counterparty, at }: Charge): void => {
  store.exec(
    `INSERT INTO transaction_corrections(id,user_id,transaction_id,previous_revision,changed_fields,before_facts,after_facts,corrected_at_ms)
     SELECT id||':'||revision,user_id,id,revision,'["money","counterparty","occurredAt"]','{}','{}',1 FROM transactions WHERE id=?`,
    id
  );
  store.exec(
    "UPDATE transactions SET amount=?,counterparty=?,occurred_at_ms=?,revision=revision+1 WHERE id=?",
    amount,
    counterparty,
    at,
    id
  );
  project(store, id);
};

const remove = (store: Store, index: number): void => {
  store.exec("UPDATE transactions SET deleted_at_ms=1 WHERE id=?", chargeId(index));
  project(store, chargeId(index));
};

const openStore = Effect.gen(function* () {
  const store = yield* inProcessStore;
  store.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,lifetime_registered) VALUES (?,'CO','es-CO','America/Bogota',0,1)",
    user
  );
  store.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',0)",
    user
  );
  store.exec("INSERT INTO categories VALUES (?,'Otros',1)", category);

  return { ...store, services: yield* Layer.build(store.layer) };
});

const alarm = Effect.fn(function* (store: Store, at: number, owns: () => boolean = () => true) {
  yield* TestClock.setTime(at);
  yield* Effect.tryPromise(() => store.alarm.storage.deleteAlarm());

  return yield* recoverSeries(at, store.alarm.storage, owns).pipe(
    Effect.provideContext(store.services)
  );
});

const alarms = Effect.fn(function* (store: Store, from: number) {
  return yield* Effect.forEach([0, 1, 2, 3, 4], (step) =>
    alarm(store, from + step * checkpoint).pipe(
      Effect.andThen(read(store)),
      Effect.map(({ evaluation }) => evaluation.kind)
    )
  );
});

const read = Effect.fn(function* (store: Store, cursor: Option.Option<string> = Option.none()) {
  const { body } = yield* readSeries(cursor, user).pipe(Effect.provideContext(store.services));

  return yield* Schema.decodeEffect(Schema.toCodecJson(RecurringSeriesPage))(body.data);
});

const readAll = Effect.fn(function* (store: Store) {
  const pages = [yield* read(store)];
  let cursor = pages[0]?.cursor ?? Option.none();

  while (Option.isSome(cursor) && pages.length < 5) {
    const page = yield* read(store, cursor);
    pages.push(page);
    cursor = page.cursor;
  }

  return pages;
});

type Page = typeof RecurringSeriesPage.Type;

const names = ({ series }: Page): ReadonlyArray<string> =>
  series.map((entry) => `${entry.money.currency} ${entry.counterparty}`);

const current = (at: number): Page["evaluation"] => ({
  kind: "current",
  asOf: DateTime.makeUnsafe(at),
});

const updating = { kind: "updating" };

const progress = (store: Store): ReadonlyArray<object> =>
  store.exec(
    "SELECT phase,revision,evaluated_revision FROM recurring_evaluation_records WHERE kind='progress'"
  );

const confirmations = (store: Store): ReadonlyArray<object> =>
  store.exec(
    "SELECT id,confirmation_id,confirmed_at_ms,confirmation_sequence FROM recurring_series ORDER BY id"
  );

it.effect("follows a pattern through capture, correction, restoration and deletion", () =>
  Effect.gen(function* () {
    const store = yield* openStore;

    const [first, second, third] = [
      charge(1, { amount: "50000" }),
      charge(2, { amount: "51000", at: ms("2026-02-06T15:00:00Z") }),
      charge(3, { amount: "52500", at: ms("2026-03-04T15:00:00Z") }),
    ];

    capture(store, [first, second, third]);
    capture(
      store,
      monthly(11, { counterparty: "Gimnasio", amount: "20.50", currency: "USD" }, "20")
    );
    capture(store, monthly(21, { counterparty: "Panadería" }).slice(0, 2));

    expect(yield* alarm(store, evaluated - 1)).toStrictEqual({ attempted: 0, failed: 0 });
    expect(store.alarm.scheduled()).toStrictEqual(Option.some(evaluated));
    expect((yield* read(store)).evaluation).toStrictEqual({ kind: "not-evaluated" });

    yield* alarm(store, evaluated);
    const published = yield* read(store);
    const confirmed = confirmations(store);
    expect(names(published)).toStrictEqual(["COP Netflix", "USD Gimnasio"]);
    expect(confirmed).toHaveLength(2);
    expect(published.evaluation).toStrictEqual(current(evaluated));
    expect(
      yield* Schema.encodeEffect(Schema.toCodecJson(RecurringSeriesPage))(published)
    ).toMatchObject({
      series: [
        {
          money: { amount: "52500", currency: "COP" },
          firstOccurredAt: "2026-01-05T15:00:00.000Z",
          lastOccurredAt: "2026-03-04T15:00:00.000Z",
          confirmedAt: "2026-04-01T13:00:00.000Z",
          announcement: { kind: "suppressed", reason: "backfill" },
        },
        { money: { amount: "20.5", currency: "USD" } },
      ],
    });

    correct(store, { ...second, counterparty: "Otro comercio" });
    expect(yield* read(store)).toStrictEqual({ ...published, evaluation: updating });
    expect((yield* alarm(store, evaluated + week - 1)).attempted).toBe(0);
    expect(store.alarm.scheduled()).toStrictEqual(Option.some(evaluated + week));

    const without = { ...published, series: published.series.slice(1) };
    yield* alarm(store, evaluated + week);
    expect(yield* read(store)).toStrictEqual({ ...without, evaluation: current(evaluated + week) });

    correct(store, second);
    yield* alarm(store, evaluated + 2 * week);
    expect(yield* read(store)).toStrictEqual({
      ...published,
      evaluation: current(evaluated + 2 * week),
    });

    remove(store, 3);
    yield* alarm(store, evaluated + 3 * week);
    expect(yield* read(store)).toStrictEqual({
      ...without,
      evaluation: current(evaluated + 3 * week),
    });
    expect(confirmations(store)).toStrictEqual(confirmed);
  })
);

it.effect("publishes and pages 128 patterns, and withholds the evaluation of a 129th", () =>
  Effect.gen(function* () {
    const store = yield* openStore;

    const pattern = (index: number): Charge[] =>
      monthly(index * 3, {
        currency: index % 2 === 0 ? "COP" : "USD",
        counterparty: `Comercio ${String(Math.floor(index / 2)).padStart(2, "0")}`,
      });

    const indexes = Array.from({ length: 128 }, (_, index) => index);
    capture(store, indexes.flatMap(pattern));

    const kinds = yield* alarms(store, evaluated);
    expect([kinds.at(0), kinds.at(-1)]).toStrictEqual(["updating", "current"]);

    const patterns = ["COP", "USD"].flatMap((currency) =>
      indexes.slice(0, 64).map((index) => `${currency} Comercio ${String(index).padStart(2, "0")}`)
    );

    const pages = yield* readAll(store);
    expect(pages.map(({ series }) => series.length)).toStrictEqual([32, 32, 32, 32]);
    expect(pages.flatMap(names)).toStrictEqual(patterns);

    capture(store, pattern(128));
    expect((yield* alarms(store, evaluated + 2 * week)).at(-1)).toBe("updating");
    expect(progress(store)).toMatchObject([{ phase: "complete", revision: 387 }]);
    expect((yield* readAll(store)).flatMap(names)).toStrictEqual(patterns);

    remove(store, 128 * 3);
    expect((yield* alarms(store, evaluated + 4 * week)).at(-1)).toBe("current");
    expect(yield* Effect.flip(read(store, pages[0]?.cursor))).toStrictEqual(
      validationRejection("Invalid recurring-series cursor.")
    );
  })
);

it.effect("starts again when facts change between the alarms of a long evaluation", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    capture(store, monthly(1, {}));
    yield* alarm(store, evaluated);
    const published = yield* read(store);
    expect(progress(store)).toStrictEqual([
      { phase: "complete", revision: 3, evaluated_revision: 3 },
    ]);

    const at = ms("2026-03-20T15:00:00Z");
    capture(
      store,
      Array.from({ length: 2_400 }, (_, index) => charge(1_000 + index, { counterparty: "", at }))
    );
    yield* alarm(store, evaluated + week);
    expect(progress(store)).toStrictEqual([
      { phase: "scan", revision: 2_403, evaluated_revision: 3 },
    ]);
    expect(store.alarm.scheduled()).toStrictEqual(Option.some(evaluated + week + checkpoint));

    capture(store, monthly(11, { counterparty: "Gimnasio" }));
    yield* alarm(store, evaluated + week + checkpoint);
    expect(progress(store)).toStrictEqual([
      { phase: "scan", revision: 2_406, evaluated_revision: 3 },
    ]);
    expect(yield* read(store)).toStrictEqual({ ...published, evaluation: updating });

    const finished = evaluated + week + 2 * checkpoint;
    yield* alarm(store, finished);
    const next = yield* read(store);
    expect(names(next)).toStrictEqual(["COP Gimnasio", "COP Netflix"]);
    expect(next.series[1]).toStrictEqual(published.series[0]);
    expect(next.evaluation).toStrictEqual(current(finished));
  })
);

it.effect("withholds an evaluation that cannot tell which published series continues", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const small = charge(2, { amount: "100", at: ms("2026-02-05T15:00:00Z") });
    const large = charge(12, { amount: "200", at: ms("2026-02-20T15:00:00Z") });
    capture(store, [...monthly(1, { amount: "100" }), ...monthly(11, { amount: "200" }, "20")]);
    yield* alarm(store, evaluated);
    const published = yield* read(store);
    expect(published.series).toHaveLength(2);
    const original = confirmations(store);

    correct(store, { ...large, id: small.id });
    correct(store, { ...small, id: large.id });
    expect(yield* alarm(store, evaluated + week)).toMatchObject({ failed: 0 });
    expect(progress(store)).toStrictEqual([
      { phase: "complete", revision: 8, evaluated_revision: 6 },
    ]);
    expect(yield* read(store)).toStrictEqual({ ...published, evaluation: updating });
    expect(yield* alarm(store, evaluated + week + 1)).toMatchObject({ failed: 0 });
    expect(yield* read(store)).toStrictEqual({ ...published, evaluation: updating });
    expect(confirmations(store)).toEqual(original);

    correct(store, small);
    correct(store, large);
    yield* alarm(store, evaluated + 2 * week);
    expect(confirmations(store)).toEqual(original);
    expect(yield* read(store)).toStrictEqual({
      ...published,
      evaluation: current(evaluated + 2 * week),
    });
  })
);

it.effect("evaluates 512 charges of one Counterparty and withholds at 513", () =>
  Effect.gen(function* () {
    const store = yield* openStore;

    const other = (index: number): Charge =>
      charge(100 + index, { amount: "7", at: ms("2026-01-10T15:00:00Z") + index });

    capture(store, monthly(1, {}));
    capture(
      store,
      Array.from({ length: 509 }, (_, index) => other(index))
    );
    yield* alarm(store, evaluated);
    const published = yield* read(store);
    expect(names(published)).toStrictEqual(["COP Netflix"]);
    expect(published.evaluation).toStrictEqual(current(evaluated));

    capture(store, [other(509)]);
    yield* alarm(store, evaluated + week);
    expect(progress(store)).toMatchObject([{ phase: "complete", revision: 513 }]);
    expect(yield* read(store)).toStrictEqual({ ...published, evaluation: updating });
  })
);

it.effect("stops when Consent is withdrawn during an alarm and resumes after renewal", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    capture(store, monthly(1, {}));
    let steps = 0;

    const interrupted = yield* alarm(store, evaluated, () => {
      steps += 1;

      if (steps === 2) {
        store.exec(
          "INSERT INTO consent_history(id,user_id,record_type,grant_record_id,occurred_at_ms) VALUES('pause',?,'processing_withdrawal','grant',?)",
          user,
          evaluated
        );
      }

      return true;
    });

    const repair = Effect.gen(function* () {
      yield* Effect.tryPromise(() => store.alarm.storage.deleteAlarm());

      return yield* repairSeriesAlarm(evaluated + hour, store.alarm.storage, () => true).pipe(
        Effect.provideContext(store.services)
      );
    });

    expect(interrupted).toStrictEqual({ attempted: 2, failed: 0 });
    expect(yield* read(store)).toMatchObject({ series: [], evaluation: updating });
    expect(yield* repair).toBe(false);

    store.exec(
      "INSERT INTO consent_history(id,user_id,record_type,withdrawal_id,occurred_at_ms) VALUES('renewal',?,'processing_renewal','pause',?)",
      user,
      evaluated + 1
    );
    expect(yield* repair).toBe(true);
    expect(store.alarm.scheduled()).toStrictEqual(Option.some(evaluated + hour));
    yield* alarm(store, evaluated + hour);
    const resumed = yield* read(store);
    expect(names(resumed)).toStrictEqual(["COP Netflix"]);
    expect(resumed.evaluation).toStrictEqual(current(evaluated + hour));
  })
);
