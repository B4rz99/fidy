import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterEach, beforeEach, vi } from "vitest";
import {
  type Call,
  type Child,
  type Credentials,
  type Fault,
  type Fields,
  type LocalUser,
  type RefusalFacts,
  type Reply,
  type StoredRow,
  at,
  attestations,
  batchOperation,
  bearerOf,
  bodies,
  callId,
  calls,
  cop,
  corrections,
  createdId,
  decisions,
  effectiveSource,
  expected,
  facts,
  faults,
  groceries,
  hour,
  ids,
  instant,
  invalid,
  memories,
  messages,
  openCore,
  otherCategory,
  projection,
  requestOf,
  retainMemory,
  retainRules,
  rules,
  stored,
  transactionId,
  transactions,
  withdrawConsent,
} from "./local-core.test-fixture";

const { record, succeeded, failed, childRefusal, continued, sessionAudit, patAudit, decision } =
  expected;

const {
  invalidInput,
  invalidQuery,
  missing,
  unavailable,
  unauthenticated,
  scopeMissing,
  consentWithdrawn,
} = bodies;

const { stale, pairPolicy, alreadyLinked, notLinked } = messages;

const { userDecisions, abandonProjection } = stored;

const { during, lostAudit } = faults;

const { read, list, query, search, alone, batch, batchOf, numberedCalls } = calls;

const sharedCore = openCore().pipe(Effect.cached, Effect.runSync);

const openUser = Effect.gen(function* () {
  const { stores, user } = yield* sharedCore;
  const opened = yield* user();
  yield* Effect.tryPromise(() =>
    stores.getByName(opened.id).fetch("https://object.internal/")
  ).pipe(Effect.orDie);

  return opened;
});

const openAgent = (
  user: LocalUser,
  ...scopes: ReadonlyArray<"read" | "write">
): ReturnType<Effect.Success<typeof sharedCore>["agent"]> =>
  sharedCore.pipe(Effect.flatMap((core) => core.agent(user, ...scopes)));

const send = (credentials: Readonly<Record<string, string>>, call: Call): Effect.Effect<Reply> =>
  sharedCore.pipe(Effect.flatMap((core) => core.send(requestOf({ ...call, credentials }))));

const purchase = {
  money: cop("18900.5"),
  direction: "outflow",
  categoryId: groceries,
  occurredAt: at(-hour),
};

const answer = ({ status, body }: Reply): readonly [status: number, body: Schema.Json] => [
  status,
  body,
];

type Outcome = Readonly<{
  status: number;
  body: Schema.Json;
  audits: ReadonlyArray<StoredRow>;
}>;

const audited = Effect.fnUntraced(function* (user: LocalUser, work: Effect.Effect<Reply>) {
  const known = user.audits().length;
  const { status, body, headers } = yield* work;
  expect(headers.get("cache-control")).toBe("no-store");

  return { status, body, audits: user.audits().slice(known) } satisfies Outcome;
});

const each = <A>(
  values: ReadonlyArray<A>,
  check: (value: A) => Effect.Effect<void>
): Effect.Effect<void> => Effect.forEach(values, check, { discard: true });

const accepts = Effect.fnUntraced(function* (
  user: LocalUser,
  work: Effect.Effect<Reply>,
  ...audits: ReadonlyArray<StoredRow>
) {
  const outcome = yield* audited(user, work);
  expect([outcome.status, outcome.audits]).toStrictEqual([200, audits]);

  return outcome.body;
});

const refused = Effect.fnUntraced(function* (
  user: LocalUser,
  work: Effect.Effect<Reply>,
  ignored: ReadonlyArray<string> = []
) {
  const before = user.state("audit_entries", ...ignored);
  const outcome = yield* audited(user, work);
  expect(user.state("audit_entries", ...ignored)).toStrictEqual(before);

  return outcome;
});

const refuses = Effect.fnUntraced(function* (
  user: LocalUser,
  work: Effect.Effect<Reply>,
  [status, body, audits]: readonly [number, Schema.Json, ReadonlyArray<StoredRow>]
) {
  expect(yield* refused(user, work)).toStrictEqual({ status, body, audits });
});

const answers = Effect.fnUntraced(function* (
  work: Effect.Effect<Reply>,
  status: number,
  body: Schema.Json
) {
  expect(answer(yield* work)).toStrictEqual([status, body]);
});

const shows = (user: Pick<LocalUser, "call">, call: Call, data: Schema.Json): Effect.Effect<void> =>
  answers(user.call(call), 200, succeeded(data));

const succeeds = Effect.fnUntraced(function* (work: Effect.Effect<Reply>) {
  const reply = yield* work;
  expect([200, 201]).toContain(reply.status);

  return reply;
});

type Refusal = readonly [child: Child, status: 400 | 404, body: Schema.Json];

const refusesEach = (user: LocalUser, refusals: ReadonlyArray<Refusal>): Effect.Effect<void> =>
  each(
    refusals,
    Effect.fnUntraced(function* ([child, status, body]) {
      const outcome = status === 404 ? "not_found" : "validation_failed";
      const audits = [sessionAudit(child.operation, outcome)];

      expect([child, yield* refused(user, run(user, child))]).toStrictEqual([
        child,
        { status, body, audits },
      ]);
    })
  );

const misreads = (
  user: LocalUser,
  call: Call,
  [operation, body]: readonly [operation: string, body: Schema.Json]
): Effect.Effect<void> =>
  refuses(user, user.call(call), [400, body, [sessionAudit(operation, "validation_failed")]]);

const lacksScope = (
  user: LocalUser,
  work: Effect.Effect<Reply>,
  ...operations: ReadonlyArray<string>
): Effect.Effect<void> =>
  refuses(user, work, [403, scopeMissing, operations.map((id) => patAudit(id, "rejected"))]);

const leavesNothing = Effect.fnUntraced(function* (user: LocalUser, work: Effect.Effect<Reply>) {
  const before = user.state();
  const reply = yield* work;
  expect(answer(reply)).toStrictEqual([503, unavailable]);
  expect(user.state()).toStrictEqual(before);
  expect(user.rows("SELECT * FROM canonical_request_buckets")).toStrictEqual([]);
});

const recordsOf = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Schema.Json) }));

const listed = Effect.fnUntraced(function* (user: LocalUser, call: Call = list) {
  const reply = yield* user.call(call);

  return recordsOf(reply.body).data;
});

const identitiesOf = Schema.decodeUnknownSync(
  Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })
);

const found = Effect.fnUntraced(function* (user: LocalUser, call: Call) {
  const reply = yield* user.call(call);

  return identitiesOf(reply.body).data.map(({ id }) => id);
});

const run = (user: Readonly<Pick<LocalUser, "call">>, child: Child): Effect.Effect<Reply> =>
  user.call(alone(child));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: instant });
});

afterEach(() => {
  vi.useRealTimers();
});

it.live("captures exact Money with one manual SourceAttestation and one Audit", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.rows("UPDATE users SET time_zone='America/Lima'");

    const payload = {
      ...purchase,
      money: cop("9007199254740993.15"),
      counterparty: "Tienda Ñandú",
      notes: "Mercado de la semana",
    };

    const reply = yield* run(user, transactions.capture(payload));
    const id = createdId(reply);
    const captured = { ...payload, id, createdAt: at(0), revision: 0 };

    expect(answer(reply)).toStrictEqual([201, succeeded(captured)]);
    expect(user.audits()).toStrictEqual([sessionAudit("transactions.createTransaction")]);
    expect(
      user.rows(
        "SELECT user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms FROM source_attestations"
      )
    ).toStrictEqual([
      {
        user_id: user.id,
        transaction_id: id,
        kind: "manual",
        service_market: "CO",
        locale: "es-CO",
        time_zone: "America/Lima",
        interpretation_revision: "manual-v1",
        created_at_ms: instant,
      },
    ]);
    yield* shows(user, list, [captured]);
  })
);

it.live("explains a captured Transaction through its Correction, link and deletion", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const sources = (id: string): Call => ({ path: `/transactions/${id}/source-attestations` });
    user.rows("UPDATE users SET time_zone='America/Lima'");

    const first = createdId(yield* run(user, transactions.capture(purchase)));
    vi.setSystemTime(instant + 1);
    user.rows("UPDATE users SET time_zone='America/Bogota'");
    const second = createdId(yield* run(user, transactions.capture(purchase)));

    const captured = (transactionId: string, timeZone: string, offset: number): Schema.Json => ({
      id: String(
        user.rows("SELECT id FROM source_attestations WHERE transaction_id=?", transactionId)[0]?.id
      ),
      transactionId,
      kind: "manual",
      serviceMarket: "CO",
      locale: "es-CO",
      timeZone,
      interpretationRevision: "manual-v1",
      createdAt: at(offset),
    });

    const [original, other] = [
      captured(first, "America/Lima", 0),
      captured(second, "America/Bogota", 1),
    ];

    const linked = first < second ? [original, other] : [other, original];

    yield* shows(user, sources(first), [original]);

    yield* succeeds(run(user, transactions.correct(first, 0, { notes: "corregida" })));
    yield* shows(user, sources(first), [original]);

    yield* succeeds(run(user, transactions.link(first, second)));
    yield* shows(user, sources(first), linked);
    yield* shows(user, sources(second), linked);

    yield* succeeds(run(user, transactions.unlink(first, second)));
    yield* shows(user, sources(second), [other]);

    yield* succeeds(run(user, transactions.remove(first)));
    yield* shows(user, sources(first), [original]);
  })
);

it.live("shows SourceAttestations only under a live credential, read scope and Consent", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const captured = createdId(yield* run(user, transactions.capture(purchase)));
    const operation = "transactions.listSourceAttestations";
    const sources: Call = { path: `/transactions/${captured}/source-attestations` };
    vi.setSystemTime(instant - 7 * 24 * hour);
    const expired = yield* openAgent(user, "read");
    vi.setSystemTime(instant);
    const reader = yield* openAgent(user, "read");
    const writer = yield* openAgent(user, "write");

    yield* accepts(user, reader.call(sources), patAudit(operation));
    yield* lacksScope(user, writer.call(sources), operation);
    yield* refuses(user, expired.call(sources), [401, unauthenticated, []]);
    user.rows("UPDATE web_sessions SET revoked_at_ms=?", instant);
    yield* refuses(user, user.call(sources), [401, unauthenticated, []]);
    withdrawConsent(user);
    yield* refuses(user, reader.call(sources), [403, consentWithdrawn, []]);
  })
);

it.live("refuses a capture without leaving more than its refusal Audit", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const capture = (payload: Fields): Call => alone(transactions.capture(payload));
    const operation = "transactions.createTransaction";

    yield* refuses(
      user,
      user.call({ ...capture(purchase), headers: { origin: "https://foreign.example" } }),
      [403, { status: "forbidden_origin" }, []]
    );
    yield* misreads(user, capture({ ...purchase, money: cop("1e4") }), [operation, invalidInput]);
    yield* refuses(user, user.call(capture({ ...purchase, categoryId: transactionId(1) })), [
      404,
      failed("not_found", "The Category does not exist; correct categoryId and retry."),
      [sessionAudit(operation, "not_found")],
    ]);

    yield* during(user, lostAudit(operation), leavesNothing(user, user.call(capture(purchase))));
    const recovered = yield* user.call(capture(purchase));
    expect(recovered.status).toBe(201);
    expect(facts(user).map(({ id }) => id)).toStrictEqual([createdId(recovered)]);
    expect(user.rows("SELECT transaction_id FROM source_attestations")).toStrictEqual([
      { transaction_id: createdId(recovered) },
    ]);
  })
);

it.live("keeps one User's Transactions out of another User's reach", () =>
  Effect.gen(function* () {
    const owner = yield* openUser;
    const stranger = yield* openUser;
    owner.retain({ id: transactionId(1), notes: "secreto" }, { id: transactionId(2) });
    owner.attest({ transaction: transactionId(1) });
    stranger.retain({ id: transactionId(3), notes: "propio" });
    const before = owner.state();

    yield* refuses(stranger, stranger.call(read(1)), [
      404,
      missing,
      [sessionAudit("transactions.getTransaction", "not_found")],
    ]);
    yield* refusesEach(stranger, [
      [transactions.correct(1, 0, { notes: "ajeno" }), 404, missing],
      [transactions.remove(1), 404, missing],
      [transactions.link(3, 1), 404, missing],
    ]);

    expect(yield* listed(stranger)).toStrictEqual([record(3, { notes: "propio" })]);
    expect(yield* listed(stranger, search({ q: "secreto" }))).toStrictEqual([]);
    expect(owner.state()).toStrictEqual(before);
    expect(yield* listed(owner, search({ q: "secreto" }))).toStrictEqual([
      record(1, { notes: "secreto" }),
    ]);
  })
);

it.live("audits unreadable reads and refuses unproven callers without an Audit", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    user.retain({ id: transactionId(1) });

    yield* each([transactionId(2), "not-an-id"], (id) =>
      refuses(user, user.call({ path: `/transactions/${id}` }), [
        404,
        missing,
        [sessionAudit("transactions.getTransaction", "not_found")],
      ])
    );
    yield* misreads(user, query("/transactions", { sort: "amount" }), [
      "transactions.listTransactions",
      invalidQuery,
    ]);

    const authorization = `Bearer ${bearerOf(user)}`;
    const before = [user.state(), other.state()];

    const borrowed: ReadonlyArray<Credentials> = [
      { authorization },
      {},
      { ...other.credentials, authorization },
    ];

    const unproven = yield* Effect.forEach(borrowed, (credentials) => send(credentials, list));

    user.rows("UPDATE web_sessions SET revoked_at_ms=?", instant);

    const revoked = yield* Effect.forEach(
      [list, read(1), alone(transactions.capture(purchase))],
      user.call
    );

    user.rows("UPDATE web_sessions SET revoked_at_ms=NULL");

    expect(unproven.map(answer)).toStrictEqual([
      [401, unauthenticated],
      [401, unauthenticated],
      [401, failed("unauthenticated", "Present a valid credential and retry.")],
    ]);
    expect(revoked.map(answer)).toStrictEqual(
      Array.from({ length: 3 }, () => [401, unauthenticated])
    );
    expect([user.state(), other.state()]).toStrictEqual(before);
  })
);

it.live("decides pairs only under a live credential with write scope", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      { id: transactionId(1), notes: "arriendo de marzo" },
      { id: transactionId(2), notes: "pago arriendo" }
    );
    vi.setSystemTime(instant - 7 * 24 * hour);
    const expired = yield* openAgent(user, "read", "write");
    vi.setSystemTime(instant - 7 * 24 * hour + 1);
    const lastMoment = yield* openAgent(user, "read", "write");
    vi.setSystemTime(instant);
    const reader = yield* openAgent(user, "read");
    const revoked = yield* openAgent(user, "read", "write");
    const writer = yield* openAgent(user, "write");
    const link = alone(transactions.link(1, 2));
    const unlink = alone(transactions.unlink(1, 2));

    yield* lacksScope(user, reader.call(link), "transactions.linkTransactions");

    yield* accepts(user, writer.call(link), patAudit("transactions.linkTransactions"));
    const effective = [200, succeeded([record(1, { notes: "arriendo de marzo" })])];
    expect(answer(yield* reader.call(list))).toStrictEqual(effective);
    expect(answer(yield* reader.call(search({ q: "arriendo" })))).toStrictEqual(effective);
    user.rows("UPDATE pats SET revoked_at_ms=? WHERE id=?", instant, revoked.patId);

    yield* each([revoked, expired], (agent) =>
      refuses(user, agent.call(unlink), [401, unauthenticated, []])
    );

    yield* accepts(user, lastMoment.call(unlink), patAudit("transactions.unlinkTransactions"));
    user.rows("UPDATE web_sessions SET revoked_at_ms=?", instant);
    yield* refuses(user, user.call(link), [401, unauthenticated, []]);
    withdrawConsent(user);
    yield* refuses(user, writer.call(link), [403, consentWithdrawn, []]);
    expect(decisions(user).map(({ state }) => state)).toStrictEqual(["keep-separate"]);
  })
);

it.live("bounds a history page to 100 records or the requested limit", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const indexes = Array.from({ length: 101 }, (_, index) => index + 1);
    user.retain(
      ...indexes.map((index) => ({
        id: transactionId(index),
        occurredAt: instant - 200 + index,
        notes: "fila",
      }))
    );
    const newestFirst = ids(...indexes.toReversed());

    expect(yield* found(user, list)).toStrictEqual(newestFirst.slice(0, 100));
    expect(yield* found(user, search({ q: "fila" }))).toStrictEqual(newestFirst.slice(0, 100));
    expect(yield* found(user, query("/transactions", { limit: "1" }))).toStrictEqual(
      newestFirst.slice(0, 1)
    );
    expect(yield* found(user, query("/transactions", { limit: "100" }))).toStrictEqual(
      newestFirst.slice(0, 100)
    );
    yield* each(["0", "101", "1.5", "diez"], (limit) =>
      misreads(user, query("/transactions", { limit }), [
        "transactions.listTransactions",
        invalidQuery,
      ])
    );
  })
);

it.live("continues a filtered page across tied instants without losing or repeating records", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    const occurredAt = instant - 5 * hour;
    const createdAt = instant - 3 * hour;
    const matching = { notes: "taxi", occurredAt, createdAt };
    user.retain(
      { ...matching, id: transactionId(2) },
      { ...matching, id: transactionId(1) },
      { ...matching, id: transactionId(3), createdAt: createdAt + 1 },
      { ...matching, id: transactionId(4), occurredAt: occurredAt - 1, createdAt: createdAt + 2 },
      { ...matching, id: transactionId(5), occurredAt: occurredAt + 1, createdAt: createdAt - 1 },
      { ...matching, id: transactionId(6), createdAt: createdAt - 1 },
      { ...matching, id: transactionId(11), direction: "inflow" },
      { ...matching, id: transactionId(12), currency: "USD" },
      { ...matching, id: transactionId(13), amount: "45000.01" },
      { ...matching, id: transactionId(14), categoryId: groceries },
      { ...matching, id: transactionId(15), occurredAt: occurredAt - 2 },
      { ...matching, id: transactionId(16), occurredAt: occurredAt + 2 }
    );
    other.retain({ ...matching, id: transactionId(20) }, { ...matching, id: transactionId(21) });

    const filters = {
      direction: "outflow",
      from: at(-5 * hour - 1),
      to: at(-5 * hour + 2),
      currency: "COP",
      amount: "45000",
      categoryId: otherCategory,
    };

    const records = [
      record(5, { notes: "taxi", occurredAt: at(-5 * hour + 1), createdAt: at(-3 * hour - 1) }),
      record(3, { notes: "taxi", occurredAt: at(-5 * hour), createdAt: at(-3 * hour + 1) }),
      record(2, { notes: "taxi", occurredAt: at(-5 * hour), createdAt: at(-3 * hour) }),
      record(1, { notes: "taxi", occurredAt: at(-5 * hour), createdAt: at(-3 * hour) }),
      record(6, { notes: "taxi", occurredAt: at(-5 * hour), createdAt: at(-3 * hour - 1) }),
      record(4, { notes: "taxi", occurredAt: at(-5 * hour - 1), createdAt: at(-3 * hour + 2) }),
    ];

    yield* each(
      [
        ["transactions.listTransactions", "/transactions", filters],
        ["transactions.searchTransactions", "/transactions/search", { ...filters, q: "taxi" }],
      ] as const,
      Effect.fnUntraced(function* ([operation, path, values]) {
        const afterThree = {
          ...values,
          limit: "3",
          cursor: `${at(-5 * hour)}|${at(-3 * hour)}|${transactionId(2)}|12`,
        };

        const afterFour = {
          ...values,
          limit: "1",
          cursor: `${at(-5 * hour)}|${at(-3 * hour)}|${transactionId(1)}|12`,
        };

        yield* answers(
          user.call(query(path, { ...values, limit: "3" })),
          200,
          succeeded(records.slice(0, 3), continued(operation, afterThree))
        );
        yield* shows(user, query(path, afterThree), records.slice(3));
        yield* answers(
          user.call(query(path, { ...afterThree, limit: "1" })),
          200,
          succeeded(records.slice(3, 4), continued(operation, afterFour))
        );
        yield* shows(user, query(path, { ...afterFour, limit: "2" }), records.slice(4));
      })
    );
  })
);

it.live("restarts an old cursor after a correction moves a record across it", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const operation = "transactions.listTransactions";
    const occurrence = (index: number): number => -10 * hour + index * 1000;
    user.retain(
      ...[1, 2, 3, 4].map((index) => ({
        id: transactionId(index),
        occurredAt: instant + occurrence(index),
      }))
    );

    const cursor = (index: number, offset: number, revision: number): string =>
      `${at(offset)}|${at(-hour)}|${transactionId(index)}|${revision}`;

    const page = (value: string): Call => query("/transactions", { limit: "2", cursor: value });

    const original = (index: number): Schema.Json =>
      record(index, { occurredAt: at(occurrence(index)) });

    const move = (offset: number, revision: number): Call =>
      alone(transactions.correct(1, revision, { occurredAt: at(offset) }));

    yield* succeeds(user.call(move(-hour, 0)));
    const ahead = [record(1, { occurredAt: at(-hour), revision: 1 }), original(4)];
    const afterAhead = cursor(4, occurrence(4), 5);
    yield* answers(user.call(page(cursor(3, occurrence(3), 4))), 200, {
      restarted: true,
      data: ahead,
      next: continued(operation, { limit: "2", cursor: afterAhead }),
    });
    yield* shows(user, page(afterAhead), [original(3), original(2)]);

    yield* succeeds(user.call(move(occurrence(1) + 1, 1)));
    const afterBehind = cursor(3, occurrence(3), 6);
    yield* answers(user.call(page(afterAhead)), 200, {
      restarted: true,
      data: [original(4), original(3)],
      next: continued(operation, { limit: "2", cursor: afterBehind }),
    });
    yield* shows(user, page(afterBehind), [
      original(2),
      record(1, { occurredAt: at(occurrence(1) + 1), revision: 2 }),
    ]);
  })
);

it.live("matches Counterparty and notes literally, ignoring case and Spanish accents", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      { id: transactionId(1), counterparty: "Árbol Édén Ínti Óleo Úrsula Güiro Ñame" },
      { id: transactionId(2), notes: "ARBOL eden inti oleo ursula guiro name" },
      { id: transactionId(3), notes: "árbol édén ínti óleo úrsula ÜÑÁÉÍÓÚ" },
      { id: transactionId(4), notes: "100% real" },
      { id: transactionId(5), notes: "100 real" },
      { id: transactionId(6), counterparty: "a_b" },
      { id: transactionId(7), counterparty: "axb" }
    );

    yield* each(
      [
        ["arbol eden inti oleo ursula guiro name", [2, 1]],
        ["ÁRBOL ÉDÉN ÍNTI ÓLEO ÚRSULA GÜIRO ÑAME", [2, 1]],
        ["árbol édén ínti óleo úrsula", [3, 2, 1]],
        ["unaeiou", [3]],
        ["0% r", [4]],
        ["  100 REAL ", [5]],
        ["a_b", [6]],
        ["%%", []],
        ["20000000", []],
      ] as const,
      Effect.fnUntraced(function* ([text, expected]) {
        expect([text, yield* found(user, search({ q: text }))]).toStrictEqual([
          text,
          ids(...expected),
        ]);
      })
    );
  })
);

it.live("accepts a search at its size limits and refuses a malformed one uncached", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const accented = "ñ".repeat(80);
    user.retain({ id: transactionId(1), notes: accented }, { id: transactionId(2), notes: "té" });

    const padded = (length: number): Call => {
      const { path } = search({ q: accented, amount: "45000.0" });

      return { path: path.padEnd(length - "https://api.fidyapp.com".length, "0") };
    };

    expect(yield* found(user, search({ q: accented }))).toStrictEqual(ids(1));
    expect(yield* found(user, search({ q: "te" }))).toStrictEqual(ids(2));
    expect(yield* found(user, padded(2048))).toStrictEqual(ids(1));

    yield* each(
      [
        search({ q: "ñ" }),
        search({ q: " n " }),
        search({ q: `${accented}n` }),
        search({}),
        padded(2051),
        { path: "/transactions/search?q=te&q=te" },
        search({ q: "te", cursor: "ayer" }),
        search({ q: "te", cursor: `2026-13-45T00:00:00.000Z|${at(0)}|${transactionId(1)}|1` }),
        { path: "/transactions/search?q=te%E0%A4%A" },
      ],
      (call) => misreads(user, call, ["transactions.searchTransactions", invalidQuery])
    );
  })
);

it.live("combines every search filter behind 500 newer records", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const from = instant - 100 * hour;
    const until = from + hour;
    const target = { notes: "gimnasio", amount: "45000.5", occurredAt: from };
    user.retain(
      ...Array.from({ length: 500 }, (_, index) => ({
        id: transactionId(1000 + index),
        amount: "45000.5",
        notes: "gimnasio",
        occurredAt: instant - index,
      })),
      { ...target, id: transactionId(1) },
      { ...target, id: transactionId(2), occurredAt: until - 1 },
      { ...target, id: transactionId(3), occurredAt: until },
      { ...target, id: transactionId(4), occurredAt: from - 1 },
      { ...target, id: transactionId(5), currency: "USD" },
      { ...target, id: transactionId(6), direction: "inflow" },
      { ...target, id: transactionId(7), amount: "45000.51" },
      { ...target, id: transactionId(8), notes: "mercado" }
    );

    const filtered = (amount: string): Call =>
      search({
        q: "gimnasio",
        currency: "COP",
        direction: "outflow",
        amount,
        from: at(from - instant),
        to: at(until - instant),
      });

    expect(yield* found(user, filtered("45000.5"))).toStrictEqual(ids(2, 1));
    expect(yield* found(user, filtered("45000.500"))).toStrictEqual(ids(2, 1));
    yield* shows(user, filtered("45001"), []);
    yield* answers(user.call(filtered("4.50005e4")), 400, invalidQuery);
  })
);

const visibleMember = { presentation: { kind: "visible-member" } };

const independent = { presentation: { kind: "independent" } };

type SuppressedMember = Readonly<{
  presentation: Readonly<{ kind: "suppressed-member"; requestedId: string }>;
}>;

const suppressed = (index: number): SuppressedMember => ({
  presentation: { kind: "suppressed-member", requestedId: transactionId(index) },
});

it.live("shows one effective Transaction under the earliest-created id of a linked pair", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      { id: transactionId(1), notes: "extracto", createdAt: instant - hour + 1 },
      { id: transactionId(2), notes: "recibo", occurredAt: instant - 3 * hour },
      { id: transactionId(3), notes: "tercero", occurredAt: instant - 4 * hour },
      { id: transactionId(4), notes: "cuarto", occurredAt: instant - 5 * hour }
    );
    user.attest({ transaction: transactionId(1) });
    user.attest({ transaction: transactionId(2), kind: "statement-line" });
    user.attest({ transaction: transactionId(2), kind: "manual" });
    user.attest({ transaction: transactionId(2), kind: "manual" });
    const retained = [facts(user), attestations(user)];
    const first = record(1, { notes: "extracto", createdAt: at(-hour + 1) });
    const second = { notes: "recibo", occurredAt: at(-3 * hour) };
    const fourthFacts = { notes: "cuarto", occurredAt: at(-5 * hour) };
    const thirdFacts = { notes: "tercero", occurredAt: at(-4 * hour) };

    const linked = yield* audited(user, run(user, transactions.link(1, 2)));

    vi.setSystemTime(instant + 1);

    const reversed = yield* run(user, transactions.link(4, 3));

    expect(linked).toStrictEqual({
      status: 200,
      body: succeeded(record(2, { ...second, ...visibleMember })),
      audits: [sessionAudit("transactions.linkTransactions")],
    });
    expect(answer(reversed)).toStrictEqual([
      200,
      succeeded(record(3, { ...thirdFacts, ...visibleMember })),
    ]);
    expect(yield* listed(user)).toStrictEqual([record(2, second), record(3, thirdFacts)]);
    expect(yield* found(user, search({ q: "recibo" }))).toStrictEqual(ids(2));
    expect(yield* found(user, search({ q: "extracto" }))).toStrictEqual([]);

    const inspection = {
      reconciliation: {
        kind: "linked",
        firstTransaction: first,
        secondTransaction: record(2, second),
      },
      sources: [
        { transactionId: transactionId(1), kinds: ["manual"] },
        { transactionId: transactionId(2), kinds: ["manual", "statement-line"] },
      ],
    };

    yield* shows(user, read(1), record(2, { ...second, ...inspection, ...suppressed(1) }));
    yield* shows(user, read(2), record(2, { ...second, ...inspection, ...visibleMember }));
    yield* shows(
      user,
      read(4),
      record(3, {
        ...thirdFacts,
        ...suppressed(4),
        reconciliation: {
          kind: "linked",
          firstTransaction: record(3, thirdFacts),
          secondTransaction: record(4, fourthFacts),
        },
        sources: [3, 4].map((index) => ({ transactionId: transactionId(index), kinds: [] })),
      })
    );
    expect([facts(user), attestations(user)]).toStrictEqual(retained);
    expect(decisions(user)).toStrictEqual([
      decision([1, 2], [2], instant),
      decision([3, 4], [3], instant + 1),
    ]);
  })
);

it.live("refuses to link ineligible, linked or deleted members", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      { id: transactionId(1) },
      { id: transactionId(2) },
      { id: transactionId(3) },
      { id: transactionId(4), currency: "USD" },
      { id: transactionId(5), amount: "45000.01" },
      { id: transactionId(6), direction: "inflow" },
      { id: transactionId(7) }
    );
    yield* succeeds(run(user, transactions.remove(7)));
    const linking = transactions.link(1, 2);
    const same = invalid("A Transaction pair needs two different Transaction ids.");

    yield* refusesEach(user, [
      [transactions.link(3, 4), 400, invalid(pairPolicy)],
      [transactions.link(3, 5), 400, invalid(pairPolicy)],
      [transactions.link(3, 6), 400, invalid(pairPolicy)],
      [transactions.link(3, 3), 400, same],
      [transactions.link(3, 7), 404, missing],
      [transactions.link(7, 3), 404, missing],
    ]);
    expect(decisions(user)).toStrictEqual([]);

    yield* succeeds(run(user, linking));
    vi.setSystemTime(instant + 1);
    yield* refusesEach(user, [
      [linking, 400, invalid(alreadyLinked)],
      [transactions.link(2, 1), 400, invalid(alreadyLinked)],
      [transactions.link(1, 3), 400, invalid(alreadyLinked)],
      [transactions.link(3, 2), 400, invalid(alreadyLinked)],
    ]);
    expect(decisions(user)).toStrictEqual([decision([1, 2], [1], instant)]);
    expect(() =>
      user.rows("UPDATE transactions SET deleted_at_ms=NULL WHERE id=?", transactionId(7))
    ).toThrow("transaction_deleted");
  })
);

it.live("restores both originals on unlink and links the pair again", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      { id: transactionId(1), notes: "uno", createdAt: instant - hour + 5 },
      { id: transactionId(2), notes: "dos", occurredAt: instant - 3 * hour }
    );
    user.attest({ transaction: transactionId(1), kind: "statement-line" });
    const correction = transactions.correct(1, 0, { notes: "uno corregido" });
    yield* succeeds(run(user, correction));
    const link = alone(transactions.link(1, 2));
    const unlink = alone(transactions.unlink(2, 1));

    const originals = [
      { notes: "uno corregido", createdAt: at(-hour + 5), revision: 1 },
      { notes: "dos", occurredAt: at(-3 * hour) },
    ] as const;

    yield* succeeds(user.call(link));
    expect(yield* found(user, list)).toStrictEqual(ids(2));
    vi.setSystemTime(instant + 1);
    expect(
      yield* accepts(user, user.call(unlink), sessionAudit("transactions.unlinkTransactions"))
    ).toStrictEqual(
      succeeded({
        firstTransaction: record(1, { ...originals[0], ...independent }),
        secondTransaction: record(2, { ...originals[1], ...independent }),
      })
    );
    expect(yield* listed(user)).toStrictEqual([record(1, originals[0]), record(2, originals[1])]);
    yield* shows(
      user,
      read(1),
      record(1, {
        ...originals[0],
        ...independent,
        reconciliation: { kind: "independent" },
        sources: [{ transactionId: transactionId(1), kinds: ["statement-line"] }],
      })
    );
    expect(decisions(user)).toStrictEqual([decision([1, 2], [], instant + 1)]);
    expect(user.rows("SELECT * FROM reconciled_transactions")).toStrictEqual([]);

    vi.setSystemTime(instant + 2);
    yield* misreads(user, unlink, ["transactions.unlinkTransactions", invalid(notLinked)]);
    yield* succeeds(user.call(link));
    expect(decisions(user)).toStrictEqual([decision([1, 2], [2], instant + 2)]);
    expect(yield* found(user, list)).toStrictEqual(ids(2));
  })
);

it.live("leaves a pair undecided when a retained member's Money is unreadable", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(...[1, 2, 3, 4].map((index) => ({ id: transactionId(index) })));

    const pairs = [alone(transactions.link(1, 2)), alone(transactions.unlink(3, 4))];

    const linked = yield* run(user, transactions.link(3, 4));
    expect(linked.status).toBe(200);

    yield* Effect.forEach(
      [
        ["currency", "pesos", "COP"],
        ["amount", "mucho", "45000"],
      ] as const,
      Effect.fnUntraced(function* ([column, unreadable, readable]) {
        const damage = (value: string, ...damaged: ReadonlyArray<number>): void => {
          user.rows(
            `UPDATE transactions SET ${column}=? WHERE id IN (?,?)`,
            value,
            ...ids(...damaged)
          );
        };

        damage(unreadable, 1, 3);
        yield* Effect.forEach(pairs, (call) => leavesNothing(user, user.call(call)));
        damage(readable, 1, 3);
        damage(unreadable, 2, 4);
        yield* each(pairs, (call) => leavesNothing(user, user.call(call)));
        damage(readable, 2, 4);
      })
    );
    expect((yield* Effect.forEach(pairs, user.call)).map(({ status }) => status)).toStrictEqual([
      200, 200,
    ]);
  })
);

it.live("applies a hidden member's correction to the effective Transaction", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain({ id: transactionId(1), notes: "visible" }, { id: transactionId(2) });
    yield* run(user, transactions.link(1, 2));

    const changes = {
      money: { amount: "12.5", currency: "USD" },
      occurredAt: at(-6 * hour),
      categoryId: groceries,
      counterparty: "Panadería",
    };

    const effective = { ...changes, notes: "visible" };
    const correct = alone(transactions.correct(2, 0, changes));

    yield* shows(user, correct, record(1, { ...effective, revision: 1 }));
    expect(yield* listed(user)).toStrictEqual([record(1, effective)]);

    const inspection = {
      ...effective,
      reconciliation: {
        kind: "linked",
        firstTransaction: record(1, { notes: "visible" }),
        secondTransaction: record(2, { ...changes, revision: 1 }),
      },
      sources: [1, 2].map((index) => ({ transactionId: transactionId(index), kinds: [] })),
    };

    yield* shows(user, read(1), record(1, { ...inspection, ...visibleMember }));
    yield* shows(user, read(2), record(1, { ...inspection, ...suppressed(2), revision: 1 }));
    yield* misreads(user, correct, ["transactions.updateTransaction", invalid(stale)]);

    const noted = alone(transactions.correct(1, 0, { notes: "Desayuno" }));
    yield* shows(user, noted, record(1, { ...changes, notes: "Desayuno", revision: 1 }));
  })
);

it.live("takes each group of facts from the member the User decided last", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      {
        id: transactionId(1),
        counterparty: "Uno",
        notes: "nota uno",
        userDecisions: { notes: true },
      },
      {
        id: transactionId(2),
        counterparty: "Dos",
        notes: "nota dos",
        categoryId: groceries,
        createdAt: instant - hour + 1,
        occurredAt: instant - 3 * hour,
        userDecisions: { counterparty: true, notes: true },
      }
    );
    user.attest({ transaction: transactionId(1) });
    user.attest({ transaction: transactionId(2) });
    const sources = attestations(user);
    yield* run(user, transactions.link(1, 2));

    const effective = new Map<string, Schema.Json>([
      ["counterparty", "Dos"],
      ["notes", "nota dos"],
    ]);

    const revisions = { 1: 0, 2: 0 };

    const shown = Effect.fnUntraced(function* () {
      expect(yield* listed(user)).toStrictEqual([
        record(1, { ...Object.fromEntries(effective), revision: revisions[1] }),
      ]);
      expect(projection(user)).toStrictEqual(effectiveSource(user));
    });

    yield* shown();

    const changesAt = (step: number): ReadonlyArray<Fields> => [
      { money: cop(String(step)), direction: step % 2 === 0 ? "inflow" : "outflow" },
      { occurredAt: at(-4 * hour + step) },
      { categoryId: step % 2 === 0 ? groceries : otherCategory },
      { counterparty: `Tienda ${step}` },
      { notes: `nota ${step}` },
    ];

    const steps = [
      { member: 2, after: 0, wins: true },
      { member: 1, after: 1, wins: true },
      { member: 2, after: 1, wins: true },
      { member: 1, after: 1, wins: false },
      { member: 1, after: 2, wins: true },
      { member: 2, after: 3, wins: true },
    ] as const;

    yield* each(
      steps.flatMap((step, index) => changesAt(index + 2).map((changes) => ({ ...step, changes }))),
      Effect.fnUntraced(function* ({ member, wins, after, changes }) {
        vi.setSystemTime(instant + after);
        const correction = transactions.correct(member, revisions[member], changes);
        yield* succeeds(run(user, correction));
        revisions[member] += 1;

        if (wins) Object.entries(changes).forEach(([field, value]) => effective.set(field, value));
        yield* shown();
      })
    );

    yield* run(user, transactions.unlink(1, 2));
    expect(projection(user)).toStrictEqual(effectiveSource(user));
    expect(projection(user).map(({ id, notes, revision }) => [id, notes, revision])).toStrictEqual([
      [transactionId(1), "nota 6", 15],
      [transactionId(2), "nota 7", 15],
    ]);
    expect(attestations(user)).toStrictEqual(sources);
  })
);

const shownBy = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Struct({
      id: Schema.String,
      money: Schema.Json,
      notes: Schema.String,
      revision: Schema.Int,
    }),
  })
);

const correctInOrder = Effect.fnUntraced(function* (
  user: LocalUser,
  order: ReadonlyArray<number>,
  index: number
) {
  const pair = [index * 2 + 1, index * 2 + 2] as const;
  const visible = index % 4 < 2 ? 0 : 1;
  const money = cop(String(index + 1));
  const revisions: [number, number] = [0, 0];
  yield* succeeds(
    run(user, index % 2 === 0 ? transactions.link(...pair) : transactions.link(pair[1], pair[0]))
  );

  const correct = Effect.fnUntraced(function* (member: number, changes: Fields) {
    const position = member === 0 ? 0 : 1;
    yield* succeeds(run(user, transactions.correct(pair[position], revisions[position], changes)));
    revisions[position] += 1;
  });

  yield* correct(index % 8 < 4 ? 0 : 1, { money });

  yield* Effect.forEach(
    order,
    Effect.fnUntraced(function* (member, step) {
      vi.setSystemTime(instant + step);
      const notes = `orden ${index} paso ${step}`;
      yield* correct(member, { notes });
      const shown = yield* Effect.forEach(pair, (id) => user.call(read(id)));

      expect(shown.map(({ body }) => shownBy(body).data)).toStrictEqual(
        revisions.map((revision) => ({ id: transactionId(pair[visible]), money, notes, revision }))
      );
    }),
    { discard: true }
  );

  return {
    id: transactionId(pair[visible]),
    amount: String(index + 1),
    notes: `orden ${index} paso 3`,
    revision: revisions[visible],
  };
});

it.live("keeps corrected Money and own revisions for every order of notes corrections", () =>
  Effect.gen(function* () {
    const user = yield* openUser;

    const orders = Array.from({ length: 16 }, (_, order) =>
      [0, 1, 2, 3].map((bit) => Math.floor(order / 2 ** bit) % 2)
    );

    user.retain(
      ...orders.flatMap((_, order) => [
        { id: transactionId(order * 2 + 1), createdAt: instant - hour + (order % 4 < 2 ? 0 : 1) },
        { id: transactionId(order * 2 + 2) },
      ]),
      { id: transactionId(99), notes: "tercero", occurredAt: instant - 9 * hour }
    );

    const effective = yield* Effect.forEach(orders, (order, index) =>
      correctInOrder(user, order, index)
    );

    expect(
      projection(user).map(({ id, amount, notes, revision }) => ({ id, amount, notes, revision }))
    ).toStrictEqual([
      ...effective,
      { id: transactionId(99), amount: "45000", notes: "tercero", revision: 0 },
    ]);
    expect(projection(user)).toStrictEqual(effectiveSource(user));
  })
);

it.live("changes only the supplied facts and keeps every earlier User decision", () =>
  Effect.gen(function* () {
    const user = yield* openUser;

    const uncategorized = { money: cop("18900.5"), direction: "outflow", occurredAt: at(-hour) };
    const texts = { counterparty: "Éxito", notes: "mercado" };
    const reply = yield* run(user, transactions.capture({ ...uncategorized, ...texts }));
    const id = createdId(reply);
    const captured = { ...uncategorized, id, createdAt: at(0) };

    const decided = {
      money: true,
      direction: true,
      occurredAt: true,
      counterparty: true,
      notes: true,
    };

    expect(userDecisions(user, id)).toStrictEqual(decided);
    vi.setSystemTime(instant + 1000);

    const correct = Effect.fnUntraced(function* (revision: number, changes: Fields) {
      const outcome = yield* audited(user, run(user, transactions.correct(id, revision, changes)));

      expect(outcome.audits).toStrictEqual([sessionAudit("transactions.updateTransaction")]);

      return [outcome.status, outcome.body];
    });

    const first = {
      ...captured,
      categoryId: otherCategory,
      counterparty: "Éxito",
      notes: "mercado de marzo",
      revision: 1,
    };

    expect(yield* correct(0, { notes: "mercado de marzo" })).toStrictEqual([200, succeeded(first)]);
    expect(yield* listed(user)).toStrictEqual([first]);

    const recategorized = { ...captured, categoryId: groceries };
    expect(yield* correct(1, { counterparty: null, categoryId: groceries })).toStrictEqual([
      200,
      succeeded({ ...recategorized, notes: "mercado de marzo", revision: 2 }),
    ]);
    const bare = { ...recategorized, revision: 3 };
    expect(yield* correct(2, { notes: null })).toStrictEqual([200, succeeded(bare)]);
    expect(yield* listed(user)).toStrictEqual([bare]);
    expect(userDecisions(user, id)).toStrictEqual({ ...decided, categoryId: true });
  })
);

const fieldsOf = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

it.live("records before and after facts for every combination of corrected fields", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain({ id: transactionId(1) });

    const correctable = (step: number): ReadonlyArray<readonly [string, Schema.Json]> => [
      ["money", { amount: String(step), currency: step % 3 === 0 ? "USD" : "COP" }],
      ["direction", step % 5 < 2 ? "inflow" : "outflow"],
      ["categoryId", step % 7 < 3 ? groceries : otherCategory],
      ["occurredAt", at(-20 * hour + step)],
      ["counterparty", `Tienda ${step}`],
      ["notes", `nota ${step}`],
    ];

    const combinations = Array.from({ length: 63 }, (_, index) =>
      Object.fromEntries(
        correctable(index + 1).filter((_field, bit) => Math.floor((index + 1) / 2 ** bit) % 2 === 1)
      )
    );

    let current = fieldsOf(record(1));

    const expected = yield* Effect.forEach(
      combinations,
      Effect.fnUntraced(function* (changes, revision) {
        const before = current;
        current = { ...before, ...changes, revision: revision + 1 };
        vi.setSystemTime(instant + revision);
        const reply = yield* run(user, transactions.correct(1, revision, changes));
        expect(answer(reply)).toStrictEqual([200, succeeded(current)]);

        return {
          transaction_id: transactionId(1),
          previous_revision: revision,
          changed_fields: Object.keys(changes).toSorted(),
          before_facts: before,
          after_facts: current,
          corrected_at_ms: instant + revision,
        };
      })
    );

    expect(
      corrections(user).map((stored) => ({
        ...stored,
        changed_fields: stored.changed_fields.toSorted(),
      }))
    ).toStrictEqual(expected);
    expect(yield* listed(user)).toStrictEqual([current]);

    const cleared = { money: cop("64"), counterparty: null, notes: null };
    yield* succeeds(run(user, transactions.correct(1, 63, cleared)));
    const last = corrections(user).at(-1);
    const kept = { categoryId: groceries, occurredAt: at(-20 * hour + 63), revision: 64 };
    expect(last?.changed_fields.toSorted()).toStrictEqual(["counterparty", "money", "notes"]);
    expect(last?.after_facts).toStrictEqual(record(1, { ...kept, money: cop("64") }));
  })
);

it.live("refuses a stale, empty, misaddressed or future correction", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain({ id: transactionId(1) }, { id: transactionId(2) });
    const operation = "transactions.updateTransaction";
    const future = transactions.correct(2, 0, { occurredAt: at(1) });

    const unchanged = invalid(
      "The correction must change at least one fact and cannot occur in the future."
    );

    yield* shows(
      user,
      alone(transactions.correct(1, 0, { occurredAt: at(0) })),
      record(1, { occurredAt: at(0), revision: 1 })
    );
    yield* refusesEach(user, [
      [transactions.correct(1, 0, { notes: "tarde" }), 400, invalid(stale)],
      [transactions.correct(1, 2, { notes: "temprano" }), 400, invalid(stale)],
      [transactions.correct(1, 1, {}), 400, unchanged],
      [future, 400, unchanged],
      [transactions.correct("not-an-id", 0, { notes: "nada" }), 404, missing],
      [transactions.correct(9, 0, { notes: "nada" }), 404, missing],
    ]);
    const authorization = `Bearer ${bearerOf(user)}`;
    const borrowed = alone(transactions.correct(1, 1, { notes: "ajeno" }));
    yield* refuses(user, send({ authorization }, borrowed), [401, unauthenticated, []]);

    vi.setSystemTime(instant + 1);
    yield* shows(user, alone(future), record(2, { occurredAt: at(1), revision: 1 }));
    const again = transactions.correct(2, 1, { notes: "sin constancia" });
    yield* during(user, lostAudit(operation), leavesNothing(user, run(user, again)));
    yield* succeeds(run(user, again));
    expect(corrections(user)).toHaveLength(3);
  })
);

it.live("refuses direct changes to corrections, User decisions and decided facts", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const capture = { ...purchase, counterparty: "Éxito", notes: "mercado" };
    const id = createdId(yield* run(user, transactions.capture(capture)));
    yield* run(user, transactions.correct(id, 0, { notes: "corregido" }));
    const before = user.state();

    expect(() => user.rows("UPDATE transaction_corrections SET after_facts=before_facts")).toThrow(
      "correction_append_only"
    );
    [
      "user_decisions='{}'",
      "user_decisions=json_remove(user_decisions,'$.notes')",
      "amount='1'",
      "currency='USD'",
      "direction='inflow'",
      "occurred_at_ms=occurred_at_ms-1",
      `category_id='${otherCategory}'`,
      "counterparty=NULL",
      "notes='directo'",
      "notes='directo',revision=revision+1",
      "revision=revision+1",
      "revision=0",
    ].forEach((change) => {
      expect(() => user.rows(`UPDATE transactions SET ${change}`), change).toThrow(
        "transaction_user_decision"
      );
    });
    expect(user.state()).toStrictEqual(before);
  })
);

it.live("corrects 500 Transactions in one save and beside another child in a batch", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const operation = "transactions.updateTransactions";
    const members = Array.from({ length: 500 }, (_, index) => index + 1);
    user.retain(...[...members, 501].map((index) => ({ id: transactionId(index) })));

    const group = transactions.correctAll(
      members.map((index) => [index, 0]),
      { notes: "viaje", categoryId: groceries }
    );

    const corrected = (revision: number, notes: string): ReadonlyArray<Schema.Json> =>
      members.map((index) => record(index, { revision, notes, categoryId: groceries }));

    const retained = (): ReadonlyArray<StoredRow> =>
      user.rows(
        "SELECT notes,revision,count(*) AS members FROM transactions GROUP BY 1,2 ORDER BY 3"
      );

    expect(yield* accepts(user, run(user, group), sessionAudit(operation))).toStrictEqual(
      succeeded({ updated: 500 })
    );
    expect(corrections(user).map(({ after_facts }) => after_facts)).toStrictEqual(
      corrected(1, "viaje")
    );
    expect(retained()).toStrictEqual([
      { notes: null, revision: 0, members: 1 },
      { notes: "viaje", revision: 1, members: 500 },
    ]);

    const again = transactions.correctAll(
      members.map((index) => [index, 1]),
      { notes: "regreso" }
    );

    yield* accepts(
      user,
      user.call(batch(again, memories.remember("viajo en marzo"))),
      sessionAudit(operation),
      sessionAudit("memory.remember"),
      sessionAudit("operations.executeAtomicBatch")
    );
    expect(retained()).toStrictEqual([
      { notes: null, revision: 0, members: 1 },
      { notes: "regreso", revision: 2, members: 500 },
    ]);
    expect(user.rows("SELECT text FROM memories")).toStrictEqual([{ text: "viajo en marzo" }]);
  })
);

it.live("changes no member of a group correction that cannot apply to all", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    user.retain(...[1, 2, 3].map((index) => ({ id: transactionId(index) })));
    other.retain({ id: transactionId(4) });
    yield* succeeds(run(user, transactions.remove(3)));
    const operation = "transactions.updateTransactions";

    const group = (...members: ReadonlyArray<readonly [index: number, revision: number]>): Child =>
      transactions.correctAll(members, { notes: "grupo" });

    const crowd = (length: number): Child =>
      group(...Array.from({ length }, (_, index) => [1000 + index, 0] as const));

    const valid = group([1, 0], [2, 0]);

    yield* refusesEach(user, [
      [group([1, 0], [4, 0]), 404, missing],
      [group([1, 0], [9, 0]), 404, missing],
      [group([1, 0], [3, 0]), 404, missing],
      [group([1, 0], [1, 0]), 400, invalidInput],
      [group([1, 0], [2, 1]), 400, invalid(stale)],
      [crowd(4097), 400, invalidInput],
      [crowd(4096), 404, missing],
    ]);
    const reader = yield* openAgent(user, "read");
    yield* lacksScope(user, run(reader, valid), operation);

    const silentRow = {
      write: "UPDATE ON transactions",
      when: `OLD.id='${transactionId(2)}'`,
      raise: "IGNORE",
    };

    yield* each([lostAudit(operation), silentRow], (fault) =>
      during(user, fault, leavesNothing(user, run(user, valid)))
    );
    yield* shows(user, alone(valid), { updated: 2 });
  })
);

it.live("deletes an unlinked Transaction for good and keeps its SourceAttestation", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(...[1, 2, 3].map((index) => ({ id: transactionId(index) })));
    user.attest({ transaction: transactionId(1) });
    const sources = attestations(user);
    const operation = "transactions.deleteTransaction";
    const outage = { ...lostAudit(operation), raise: "ABORT,'audit offline'" };
    const reader = yield* openAgent(user, "read");
    const revoked = yield* openAgent(user, "read", "write");
    user.rows("UPDATE pats SET revoked_at_ms=? WHERE id=?", instant, revoked.patId);
    yield* succeeds(run(user, transactions.link(2, 3)));

    const linked = invalid(
      "Unlink the Transaction pair before deleting either original Transaction."
    );

    yield* refusesEach(user, [
      [transactions.remove(2), 400, linked],
      [transactions.remove(3), 400, linked],
    ]);
    yield* during(user, outage, leavesNothing(user, run(user, transactions.remove(1))));
    yield* lacksScope(user, run(reader, transactions.remove(1)), operation);
    yield* refuses(user, run(revoked, transactions.remove(1)), [401, unauthenticated, []]);
    expect(yield* found(user, list)).toStrictEqual(ids(2, 1));

    expect(
      yield* accepts(user, run(user, transactions.remove(1)), sessionAudit(operation))
    ).toStrictEqual(succeeded(transactionId(1)));
    yield* answers(user.call(read(1)), 404, missing);
    yield* refusesEach(user, [[transactions.remove(1), 404, missing]]);
    expect(yield* found(user, list)).toStrictEqual(ids(2));
    expect(effectiveSource(user).map(({ id }) => id)).toStrictEqual(ids(2));
    expect(projection(user)).toStrictEqual(effectiveSource(user));
    expect(attestations(user)).toStrictEqual(sources);
  })
);

it.live("reads a linked member alike whatever the state of the projection", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain(
      ...[1, 2, 3, 4].map((index) => ({ id: transactionId(index), notes: `nota ${index}` })),
      { id: transactionId(9), notes: "sola" }
    );
    user.attest({ transaction: transactionId(3) });
    user.attest({ transaction: transactionId(9) });
    yield* succeeds(run(user, transactions.link(1, 2)));
    yield* succeeds(run(user, transactions.link(3, 4)));
    yield* succeeds(run(user, transactions.correct(4, 0, { notes: "corregida" })));
    const calls = [read(3), read(4), read(9), search({ q: "corregida" })];
    const ready = yield* Effect.forEach(calls, user.call);

    expect(
      ready.map(({ status, text }) => (status === 200 ? text.includes("corregida") : status))
    ).toStrictEqual([true, true, false, true]);
    yield* each(
      ["dirty", "clearing", "rebuilding"],
      Effect.fnUntraced(function* (readiness) {
        abandonProjection(user, readiness);
        const shown = yield* Effect.forEach(calls, user.call);
        expect([readiness, shown.map(answer)]).toStrictEqual([readiness, ready.map(answer)]);
      })
    );
  })
);

const share = (categoryId: string, sum: Schema.Json, part: number): Schema.Json => ({
  categoryId,
  sum,
  share: part,
});

it.live("totals a period exactly in the User's time zone from either source", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    other.rows("UPDATE users SET time_zone='Asia/Tokyo'");
    const [march, april] = [Date.parse("2026-03-01T05:00:00Z"), Date.parse("2026-04-01T05:00:00Z")];
    const ahead = 14 * hour;
    const usd = { currency: "USD", direction: "inflow" } as const;
    user.retain(
      { id: transactionId(1), amount: "24999.9", occurredAt: march, categoryId: groceries },
      { id: transactionId(2), amount: "0.1", occurredAt: april - 1, categoryId: groceries },
      { id: transactionId(3), amount: "75000" },
      { id: transactionId(4), amount: "7", occurredAt: march - 1 },
      { id: transactionId(5), amount: "9", occurredAt: april },
      { ...usd, id: transactionId(6), amount: "9007199254740993.15" },
      { ...usd, id: transactionId(7), amount: "0.1" }
    );
    other.retain(
      { id: transactionId(8), amount: "1", occurredAt: march - ahead - 1 },
      { id: transactionId(9), amount: "2", occurredAt: march - ahead },
      { id: transactionId(10), amount: "4", occurredAt: april - ahead - 1 },
      { id: transactionId(11), amount: "8", occurredAt: april - ahead }
    );
    const exact = { amount: "9007199254740993.25", currency: "USD" };

    const shares = [share(otherCategory, cop("75000"), 0.75), share(groceries, cop("25000"), 0.25)];

    const requested = "this-month";
    const month = query("/transactions/totals", { period: requested });
    const none = { sum: cop("0"), categories: [] };

    const bogota = {
      from: "2026-03-01T05:00:00.000Z",
      toExclusive: "2026-04-01T05:00:00.000Z",
      timeZone: "America/Bogota",
    };

    const tokyo = {
      from: "2026-02-28T15:00:00.000Z",
      toExclusive: "2026-03-31T15:00:00.000Z",
      timeZone: "Asia/Tokyo",
    };

    const reads = Effect.gen(function* () {
      yield* shows(user, month, {
        period: { requested, ...bogota },
        currencies: [
          { currency: "COP", outflow: { sum: cop("100000"), categories: shares }, inflow: none },
          {
            currency: "USD",
            outflow: { sum: { amount: "0", currency: "USD" }, categories: [] },
            inflow: { sum: exact, categories: [share(otherCategory, exact, 1)] },
          },
        ],
      });
      const spent = { sum: cop("6"), categories: [share(otherCategory, cop("6"), 1)] };
      yield* shows(other, month, {
        period: { requested, ...tokyo },
        currencies: [{ currency: "COP", outflow: spent, inflow: none }],
      });
    });

    yield* reads;
    [user, other].forEach((owner) => abandonProjection(owner, "dirty"));
    yield* reads;
  })
);

it.live("refuses totals without a known period, read scope or credentials", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const operation = "transactions.summarizeTransactions";
    const writer = yield* openAgent(user, "write");
    const month = query("/transactions/totals", { period: "this-month" });

    yield* each(["?period=this-year", "?period=", ""], (suffix) =>
      misreads(user, { path: `/transactions/totals${suffix}` }, [operation, invalidInput])
    );
    yield* lacksScope(user, writer.call(month), operation);
    yield* refuses(user, send({}, month), [401, unauthenticated, []]);
  })
);

const absent = ["not_found", "Transaction unavailable."] as const;

const rejected = (message: string): readonly [string, string] => ["validation_failed", message];

const rejectedRule = (message: string): RefusalFacts => [
  ...rejected(message),
  {
    tool: "categories.listKeywordRules",
    hint: "List keyword rules to choose one you can change.",
  },
];

const sameTarget = rejected("Two children address the same retained target.");

const sameCallId = rejected("Each child needs its own callId.");

const unreadableChild = rejected("Invalid canonical child input.");

const ineligibleChild = rejected("Each child must identify one eligible mutation and its inputs.");

type ChildRefusal = readonly [children: ReadonlyArray<Child>, index: number, error: RefusalFacts];

const refusesBatches = (
  user: LocalUser,
  refusals: ReadonlyArray<ChildRefusal>
): Effect.Effect<void> =>
  each(
    refusals,
    Effect.fnUntraced(function* ([children, index, error]) {
      const operation = children[index]?.operation ?? "";
      const outcome = error[0] === "not_found" ? "not_found" : "validation_failed";
      yield* refuses(user, user.call(batch(...children)), [
        400,
        childRefusal(index, operation, error),
        [sessionAudit(operation, outcome), sessionAudit(batchOperation, "validation_failed")],
      ]);
    })
  );

const resultsOf = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          callId: Schema.String,
          operation: Schema.String,
          output: Schema.Struct({ data: Schema.Json, next: Schema.Array(Schema.Json) }),
        })
      ),
    }),
    next: Schema.Array(Schema.Json),
  })
);

const commits = Effect.fnUntraced(function* (user: LocalUser, ...children: ReadonlyArray<Child>) {
  const { status, body, audits } = yield* audited(user, user.call(batch(...children)));
  expect(status).toBe(200);
  const { data, next } = resultsOf(body);
  const operations = children.map(({ operation }) => operation);
  expect(next).toStrictEqual([]);
  expect(data.results.map(({ callId: id, operation }) => [id, operation])).toStrictEqual(
    operations.map((operation, index) => [callId(index + 1), operation])
  );
  expect(audits).toStrictEqual(
    [...operations, batchOperation].map((operation) => sessionAudit(operation))
  );

  return data.results.map(({ output }) => output.data);
});

it.live("commits children of several owners in order and answers what the lists show", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    user.retain({ id: transactionId(1) });
    retainRules(user, "cafe", "taxi");
    const memory = retainMemory(user);
    const before = other.state();
    vi.setSystemTime(instant + 1);

    const outputs = yield* commits(
      user,
      transactions.capture({ ...purchase, notes: "primera" }),
      memories.remember("viajo en abril"),
      rules.create("Éxito"),
      transactions.correct(1, 0, { notes: "corregida" })
    );

    expect(outputs[3]).toStrictEqual(record(1, { notes: "corregida", revision: 1 }));
    expect(yield* listed(user)).toStrictEqual([outputs[0], outputs[3]]);
    expect(outputs[0]).toMatchObject({ ...purchase, notes: "primera", createdAt: at(1) });
    expect((yield* listed(user, { path: "/memories" })).at(-1)).toStrictEqual(outputs[1]);
    expect((yield* listed(user, { path: "/category-keyword-rules" })).at(-1)).toStrictEqual(
      outputs[2]
    );

    const [updated, removed, forgotten, captured] = yield* commits(
      user,
      rules.update(transactionId(700), "Café Quindío"),
      rules.remove(transactionId(701)),
      memories.forget(memory),
      transactions.capture({ ...purchase, notes: "segunda" })
    );

    const [first, ...kept] = yield* listed(user, { path: "/category-keyword-rules" });
    expect(updated).toStrictEqual({
      id: transactionId(700),
      keyword: "cafe quindio",
      categoryId: groceries,
      createdAt: at(-hour),
      updatedAt: at(1),
    });
    expect([first, kept]).toStrictEqual([updated, [outputs[2]]]);
    expect([removed, forgotten]).toStrictEqual([transactionId(701), memory]);
    expect(yield* listed(user, { path: "/memories" })).toStrictEqual([outputs[1]]);
    expect(yield* listed(user)).toContainEqual(captured);
    expect(other.state()).toStrictEqual(before);
  })
);

it.live("rejects a whole batch at the child whose premise no longer holds", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    user.retain(...[1, 2, 3, 4, 5, 6, 7, 8].map((index) => ({ id: transactionId(index) })));
    other.retain({ id: transactionId(9) });
    yield* succeeds(run(user, transactions.correct(1, 0, { notes: "ganadora" })));
    yield* succeeds(run(user, transactions.link(2, 3)));
    yield* succeeds(run(user, transactions.correct(4, 0, { money: cop("45000.01") })));
    yield* succeeds(run(user, transactions.link(7, 8)));
    yield* succeeds(run(user, transactions.unlink(7, 8)));
    const earlier = [transactions.capture(purchase), memories.remember("no queda")];
    const late = transactions.correct(1, 0, { notes: "tarde" });
    const observed = transactions.correct(5, 0, { notes: "una vez" });
    const unknown = { ...purchase, categoryId: transactionId(1) };
    const noCategory = "The Category does not exist; correct categoryId and retry.";
    const nothing = { notes: "nada" };

    yield* refusesBatches(user, [
      [[...earlier, late], 2, rejected(stale)],
      [[observed, ...earlier, observed], 3, sameTarget],
      [[...earlier, transactions.correct(9, 0, nothing)], 2, absent],
      [[...earlier, transactions.correct(10, 0, nothing)], 2, absent],
      [[...earlier, transactions.capture(unknown)], 2, ["not_found", noCategory]],
      [[...earlier, transactions.remove(10)], 2, absent],
      [[...earlier, transactions.link(5, 2)], 2, rejected(alreadyLinked)],
      [[...earlier, transactions.link(4, 5)], 2, rejected(pairPolicy)],
      [[...earlier, transactions.unlink(7, 8)], 2, rejected(notLinked)],
      [[transactions.link(5, 2), late], 0, rejected(alreadyLinked)],
      [[late, transactions.link(5, 2)], 0, rejected(stale)],
    ]);
  })
);

it.live("decides pairs and refuses ids alike alone and in a batch", () =>
  Effect.gen(function* () {
    const [single, batched] = yield* Effect.all([openUser, openUser]);
    [single, batched].forEach((user) =>
      user.retain({ id: transactionId(1), notes: "uno" }, { id: transactionId(2), notes: "dos" })
    );

    yield* each(
      [transactions.link(2, 1), transactions.unlink(2, 1)],
      Effect.fnUntraced(function* (child) {
        const [output] = yield* commits(batched, child);
        yield* shows(single, alone(child), output ?? null);
        expect(decisions(batched)).toHaveLength(1);
        expect(decisions(batched)).toStrictEqual(decisions(single));
      })
    );

    const nothing = { notes: "nada" };

    const observed = transactions.correct(1, 3, nothing);
    const gone = [transactions.correct(9, 0, nothing), transactions.remove(9)];
    yield* refusesBatches(batched, [
      ...gone.map((child) => [[child], 0, absent] as const),
      [[observed], 0, rejected(stale)],
    ]);
    yield* refusesEach(single, [
      ...gone.map((child) => [child, 404, missing] as const),
      [observed, 400, invalid(stale)],
    ]);
    yield* each(
      [transactions.correct("not-an-id", 0, nothing), transactions.remove("not-an-id")],
      Effect.fnUntraced(function* (child) {
        const audits = [sessionAudit(child.operation, "not_found")];
        const error = ["not_found", "The requested record is unavailable."] as const;
        const refusal = childRefusal(0, child.operation, error);
        yield* refuses(single, run(single, child), [404, missing, audits]);
        yield* refuses(batched, batched.call(batch(child)), [400, refusal, audits]);
      })
    );
  })
);

it.live("answers an opaque 503 and leaves nothing when any write of a batch is lost", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.retain({ id: transactionId(1) });

    const mixed = batch(
      transactions.capture(purchase),
      transactions.correct(1, 0, { notes: "perdida" }),
      rules.create("perdida")
    );

    const aborting = (table: string, message: string): Fault => ({
      write: `INSERT ON ${table}`,
      when: "1",
      raise: `ABORT,'${message}'`,
    });

    yield* each(
      [
        lostAudit("transactions.createTransaction"),
        lostAudit("transactions.updateTransaction"),
        lostAudit("categories.createKeywordRule"),
        lostAudit(batchOperation),
        aborting("source_attestations", "disk I/O error"),
        aborting("transaction_corrections", "transaction_user_decision"),
        aborting("keyword_rules", "keyword_rule_capacity"),
        aborting("canonical_request_buckets", "bucket offline"),
      ],
      (fault) => during(user, fault, leavesNothing(user, user.call(mixed)))
    );
    yield* succeeds(user.call(mixed));
  })
);

it.live("refuses children that collide on a callId, record or keyword at the later one", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    retainRules(user, "cafe");
    const memory = retainMemory(user);
    const rule = transactionId(700);
    const capture = transactions.capture(purchase);

    const duplicate =
      "You already have an equivalent keyword rule. Edit the existing rule instead of creating an ambiguous duplicate.";

    yield* refusesBatches(user, [
      [[rules.update(rule, "te"), capture, rules.remove(rule)], 2, sameTarget],
      [[memories.revise(memory, "gasto"), capture, memories.forget(memory)], 2, sameTarget],
      [[capture, rules.create("Panadería"), rules.create("PANADERIA")], 2, sameTarget],
      [[rules.remove(rule), capture, rules.create("CAFÉ")], 2, rejectedRule(duplicate)],
    ]);
    yield* each([capture, memories.remember("otra")], (later) =>
      refuses(
        user,
        user.call(batchOf([capture, later].map((child) => ({ callId: callId(1), ...child })))),
        [
          400,
          childRefusal(1, later.operation, sameCallId),
          [sessionAudit(later.operation, "validation_failed")],
        ]
      )
    );

    user.rows(
      "CREATE TRIGGER vanishing_memory AFTER INSERT ON transactions BEGIN DELETE FROM memories; END"
    );
    const vanished = "No current Memory with that identifier belongs to you.";
    yield* refusesBatches(user, [
      [[capture, memories.revise(memory, "gasto")], 1, ["not_found", vanished]],
    ]);
  })
);

it.live("counts the keyword rules a batch deletes and creates against capacity", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    retainRules(user, ...Array.from({ length: 99 }, (_, index) => `regla ${index}`));

    const full =
      "A User may retain at most 100 keyword rules. Edit or delete an existing rule before creating another.";

    const swap = [rules.remove(transactionId(700)), rules.create("uno"), rules.create("dos")];
    const others = [transactions.capture(purchase), memories.remember("no queda")];

    yield* refusesBatches(user, [
      [[...others, ...swap, rules.create("tres")], 5, rejectedRule(full)],
      [[...others, rules.create("uno"), rules.create("dos")], 3, rejectedRule(full)],
    ]);
    yield* commits(user, ...swap);
    yield* refusesBatches(user, [
      [[rules.create("tres"), rules.remove(transactionId(701))], 0, rejectedRule(full)],
    ]);
    yield* commits(user, rules.remove(transactionId(701)), rules.create("tres"));
    expect(user.rows("SELECT count(*) AS rules FROM keyword_rules")).toStrictEqual([
      { rules: 100 },
    ]);
  })
);

it.live("attributes a malformed child and audits an unreadable envelope once", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const capture = transactions.capture(purchase);
    const unpriced = transactions.capture({ direction: "outflow", occurredAt: at(0) });
    const listing = { operation: "transactions.listTransactions", input: { query: {} } };
    const unknown = { operation: "transactions.imagine", input: {} };
    const captures = Array.from({ length: 13 }, () => capture);

    yield* each(
      [
        [batch(capture, unpriced), unpriced, unreadableChild],
        [batch(capture, listing), listing, ineligibleChild],
        [batchOf([...numberedCalls([capture]), { ...capture }]), capture, ineligibleChild],
      ] as const,
      ([call, { operation }, error]) =>
        misreads(user, call, [operation, childRefusal(1, operation, error)])
    );
    const envelope = invalid("Invalid atomic batch input.");
    const unknownChild = invalid("Unknown canonical child operation.");
    yield* each(
      [
        [{ ...batchOf([]), body: {} }, envelope],
        [batchOf([]), envelope],
        [batch(...captures), envelope],
        [batchOf([{ operation: unknown.operation }]), unknownChild],
        [batch(capture, unknown), unknownChild],
      ] as const,
      ([call, body]) => misreads(user, call, [batchOperation, body])
    );
    expect(
      user.rows(
        "SELECT DISTINCT user_id,session_id,pat_id,refusal_reason,occurred_at_ms FROM audit_entries"
      )
    ).toStrictEqual([
      {
        user_id: user.id,
        session_id: user.session,
        pat_id: null,
        refusal_reason: null,
        occurred_at_ms: instant,
      },
    ]);
    yield* commits(user, ...captures.slice(1));
  })
);

it.live("holds a PAT's batch to its scopes and records each committed child", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const reader = yield* openAgent(user, "read");
    const writer = yield* openAgent(user, "read", "write");
    const capture = transactions.capture(purchase);

    const grant = {
      operation: "pats.createManualPAT",
      input: {
        payload: {
          requestId: transactionId(500),
          grant: {
            recipientLabel: "otro",
            scopes: ["read"],
            lifetimeDays: 7,
            reviewExpiresAt: at(hour),
          },
        },
      },
    };

    const ineligible: ReadonlyArray<Child> = [
      { operation: "transactions.listTransactions", input: { query: {} } },
      { operation: batchOperation, input: { payload: { calls: numberedCalls([capture]) } } },
    ];

    yield* each(ineligible, (child) =>
      refuses(user, writer.call(batch(capture, child)), [
        400,
        childRefusal(1, child.operation, ineligibleChild),
        [patAudit(child.operation, "rejected")],
      ])
    );
    yield* refuses(user, writer.call(batch(capture, grant)), [
      400,
      childRefusal(1, grant.operation, [
        "scope_missing",
        "This caller cannot invoke the child operation.",
      ]),
      [patAudit(grant.operation, "rejected")],
    ]);
    yield* lacksScope(
      user,
      reader.call(batch(capture, memories.remember("no queda"))),
      capture.operation,
      batchOperation
    );
    yield* refuses(user, reader.call(batchOf([])), [
      400,
      invalid("Invalid atomic batch input."),
      [patAudit(batchOperation, "rejected")],
    ]);

    vi.setSystemTime(instant + 1);

    yield* accepts(
      user,
      writer.call(batch(capture, memories.remember("queda"), rules.create("cafe"))),
      patAudit("transactions.createTransaction"),
      patAudit("memory.remember"),
      patAudit("categories.createKeywordRule"),
      patAudit(batchOperation)
    );
    expect(user.rows("SELECT id,last_used_at_ms FROM pats ORDER BY id")).toStrictEqual([
      { id: reader.patId, last_used_at_ms: null },
      { id: writer.patId, last_used_at_ms: instant + 1 },
    ]);
  })
);

it.live("hides another User's Transaction from a PAT alone and in a batch", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const other = yield* openUser;
    user.retain({ id: transactionId(1) });
    other.retain({ id: transactionId(2), notes: "secreto" });
    const agent = yield* openAgent(user, "read", "write");
    const before = other.state();
    const foreign = transactions.correct(2, 0, { notes: "ajeno" });
    const own = transactions.correct(1, 0, { notes: "propio" });
    const charged = ["commercial_allowance_consumptions"];

    yield* each(
      [
        [read(2), 404, missing, ["transactions.getTransaction"]],
        [alone(foreign), 404, missing, [foreign.operation]],
        [
          batch(own, foreign),
          400,
          childRefusal(1, foreign.operation, absent),
          [foreign.operation, batchOperation],
        ],
      ] as const,
      Effect.fnUntraced(function* ([call, status, body, operations]) {
        expect(yield* refused(user, agent.call(call), charged)).toStrictEqual({
          status,
          body,
          audits: operations.map((operation) => patAudit(operation, "rejected")),
        });
      })
    );
    expect(user.rows("SELECT units FROM commercial_allowance_consumptions")).toStrictEqual([
      { units: 1 },
      { units: 1 },
      { units: 1 },
    ]);
    expect(other.state()).toStrictEqual(before);
  })
);

it.live("writes nothing for a batch without live authority or the app origin", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    const writer = yield* openAgent(user, "write");
    const revoked = yield* openAgent(user, "write");
    const capture = batch(transactions.capture(purchase));
    const { origin: _origin, ...withoutOrigin } = user.credentials;
    user.rows("UPDATE pats SET revoked_at_ms=? WHERE id=?", instant, revoked.patId);

    const unauthorized = (work: Effect.Effect<Reply>): Effect.Effect<void> =>
      refuses(user, work, [401, unauthenticated, []]);

    yield* refuses(user, send(withoutOrigin, capture), [403, { status: "forbidden_origin" }, []]);
    yield* each([capture, batchOf([])], (call) =>
      Effect.all([unauthorized(revoked.call(call)), unauthorized(send({}, call))], {
        discard: true,
      })
    );
    user.rows("UPDATE web_sessions SET revoked_at_ms=?", instant);
    yield* unauthorized(user.call(capture));
    user.rows("UPDATE web_sessions SET revoked_at_ms=NULL");
    withdrawConsent(user);
    yield* unauthorized(user.call(capture));
    yield* refuses(user, writer.call(capture), [403, consentWithdrawn, []]);
  })
);
