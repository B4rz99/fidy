import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  type Call,
  type LocalUser,
  type Reply,
  type StoredRow,
  createdId,
  groceries,
  instant,
  openCore,
  otherCategory,
  requestOf,
  transactionId,
} from "./local-core.test-fixture";

const shared = openCore().pipe(Effect.cached, Effect.runSync);

const opened = Effect.gen(function* () {
  const core = yield* shared;
  const user = yield* core.user();

  return { core, user, agent: yield* core.agent(user, "read", "write") };
});

const proves = (
  behavior: string,
  journey: (scene: Effect.Success<typeof opened>) => Effect.fn.Return<void>
): void => {
  it.live(behavior, () => opened.pipe(Effect.flatMap(Effect.fnUntraced(journey))));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: instant });
});

afterEach(() => {
  vi.useRealTimers();
});

const minuteMs = 60_000;

const hourMs = 3_600_000;

const dayMs = 86_400_000;

const iso = (milliseconds: number): string => DateTime.formatIso(DateTime.makeUnsafe(milliseconds));

type Facts = Readonly<Record<string, Schema.Json>>;

const movement = {
  money: { amount: "45000.25", currency: "COP" },
  counterparty: "Cafetería",
  direction: "outflow",
  categoryId: groceries,
  occurredAt: iso(instant - hourMs),
} satisfies Facts;

const capture = (retryKey: string, facts: Facts = {}): Call => ({
  path: "/transactions",
  method: "POST",
  retryKey,
  body: { ...movement, ...facts },
});

type Pair = readonly [string, string];

const reconcile = (action: "link" | "unlink", pair: Pair, retryKey: string = action): Call => ({
  path: `/transactions/${action}`,
  method: "POST",
  retryKey,
  body: { firstTransactionId: pair[0], secondTransactionId: pair[1] },
});

const correct = (id: string, changes: Facts, retryKey = "correct"): Call => ({
  path: `/transactions/${id}`,
  method: "PUT",
  retryKey,
  body: { expectedRevision: 0, changes },
});

const list = { path: "/transactions" };

const query = (parameters: Readonly<Record<string, string>>): Call => ({
  path: `/transactions?${new URLSearchParams(parameters).toString()}`,
});

type Answer = Pick<Reply, "status" | "body">;

const refused = (status: number, error: Facts, ...next: ReadonlyArray<Schema.Json>): Answer => ({
  status,
  body: { error, next },
});

const invalid = (message: string): Answer =>
  refused(400, { code: "validation_failed", message, fields: [] });

const unavailable = refused(503, {
  code: "unavailable",
  message: "The operation is unavailable. Retry later.",
});

const unauthenticated = refused(401, {
  code: "unauthenticated",
  message: "Present a currently authorized credential and retry.",
});

const answered = (status: number, data: Schema.Json, next: Schema.Json = []): Answer => ({
  status,
  body: { data, next },
});

const alreadyBound = invalid("The retry key is already bound to different operation inputs.");

const answerOf = ({ status, body }: Reply): Answer => ({ status, body });

const statusOf = ({ status }: Reply): number => status;

const wireOf = ({ status, text }: Reply): Pick<Reply, "status" | "text"> => ({ status, text });

const times = <A>(count: number, value: A): ReadonlyArray<A> =>
  Array.from({ length: count }, () => value);

const allowanceOf = ({ headers }: Reply): ReadonlyArray<string> =>
  ["allowance", "limit", "remaining"].map(
    (name) => headers.get(`fidy-canonical-${name}`) ?? "absent"
  );

const free = (remaining: number): ReadonlyArray<string> => ["canonical_call", "50", `${remaining}`];

const uncapped = ["canonical_call", "uncapped", "uncapped"];

const noAllowance = times(3, "absent");

const Listed = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) });

const idsOf = ({ body }: Reply): ReadonlyArray<string> =>
  Schema.decodeUnknownSync(Listed)(body).data.map(({ id }) => id);

type StoredRows = ReadonlyArray<StoredRow>;

const ledger = (user: LocalUser): StoredRows =>
  user.rows(`SELECT (SELECT count(*) FROM transactions) AS transactions,
    (SELECT count(*) FROM source_attestations) AS attestations,
    (SELECT count(*) FROM commercial_allowance_consumptions) AS charges,
    (SELECT count(*) FROM canonical_request_receipts) AS receipts`);

const captured = (count: number, others: StoredRow = {}): StoredRows => [
  { transactions: count, attestations: count, charges: count, receipts: count, ...others },
];

const buckets = (user: LocalUser): StoredRows =>
  user.rows("SELECT subject FROM canonical_request_buckets");

const called = (operation: string, outcome: string, recordType = "credential_call"): StoredRow => ({
  record_type: recordType,
  operation: `transactions.${operation}`,
  outcome,
});

const between = <A>(
  before: () => void,
  work: Effect.Effect<A>,
  after: () => void
): Effect.Effect<A> =>
  Effect.sync(before).pipe(Effect.andThen(work), Effect.ensuring(Effect.sync(after)));

const aborts = (write: string): string => `${write} BEGIN SELECT RAISE(ABORT,'fault'); END`;

const skips = (write: string): string => `${write} BEGIN SELECT RAISE(IGNORE); END`;

const withFault = <A>(user: LocalUser, fault: string, work: Effect.Effect<A>): Effect.Effect<A> =>
  between(
    () => {
      user.rows(`CREATE TRIGGER fault BEFORE ${fault}`);
    },
    work,
    () => {
      user.rows("DROP TRIGGER fault");
    }
  );

type Intercept = Effect.Success<typeof shared>["interceptDirectory"];

const duringOutage = <A>(intercept: Intercept, work: Effect.Effect<A>): Effect.Effect<A> =>
  between(
    () => intercept(() => Promise.resolve(new Response(null, { status: 503 }))),
    work,
    () => intercept((request, forward) => forward(request))
  );

const recordConsent = (user: LocalUser, decision: "withdrawal" | "renewal"): void => {
  user.rows(
    "INSERT INTO consent_history(id,user_id,record_type,withdrawal_id,occurred_at_ms) VALUES(?1,?2,'processing_'||?1,'withdrawal',?3)",
    decision,
    user.id,
    instant
  );
};

proves("answers 503 while the registry or the Directory is away", function* ({ core }) {
  const [alice, bob] = [yield* core.user(), yield* core.user()];
  const registry = core.maintenance.getByName("core-maintenance-v1").storage.sql;

  const registered = (): StoredRows =>
    registry
      .exec(
        "SELECT user_id FROM lifetime_registry WHERE user_id IN (?,?) ORDER BY user_id",
        alice.id,
        bob.id
      )
      .toArray();

  const unconfirmed = yield* withFault(
    alice,
    aborts("UPDATE OF lifetime_registered ON users"),
    alice.call(list)
  );

  expect(answerOf(unconfirmed)).toStrictEqual(unavailable);
  expect(registered()).toStrictEqual([{ user_id: alice.id }]);
  expect(alice.audits()).toStrictEqual([]);
  expect((yield* alice.call(list)).status).toBe(200);

  const agent = yield* core.agent(bob, "read");
  const reads = Effect.all([alice.call(list), bob.call(list), agent.call(list)]);

  const outages = [
    ...(yield* duringOutage(core.interceptMaintenance, reads)),
    ...(yield* duringOutage(core.interceptDirectory, reads)),
  ];

  expect(outages.map(answerOf)).toStrictEqual(times(6, unavailable));
  expect([alice.audits().length, bob.audits().length]).toStrictEqual([1, 0]);
  expect((yield* reads).map(statusOf)).toStrictEqual([200, 200, 200]);
  expect(registered()).toStrictEqual([{ user_id: alice.id }, { user_id: bob.id }]);
});

proves("replays a completed mutation without a second effect", function* ({ user, agent }) {
  const captures = [capture("first"), capture("second", { notes: "Second record" })] as const;
  const first = yield* agent.call(captures[0]);
  vi.setSystemTime(instant + 1);
  const second = yield* agent.call(captures[1]);
  const pair = [createdId(first), createdId(second)] as const;

  const changes = [
    reconcile("link", pair),
    reconcile("unlink", pair),
    correct(pair[0], { notes: "Corrected" }),
  ];

  const originals = [first, second, ...(yield* Effect.forEach(changes, agent.call))];
  const record = { id: pair[0], ...movement, createdAt: iso(instant), revision: 0 };
  const other = { ...record, id: pair[1], notes: "Second record", createdAt: iso(instant + 1) };

  const presentation = { kind: "independent" };
  const [low, high] = record.id < other.id ? [record, other] : [other, record];

  expect(originals.map(answerOf)).toStrictEqual([
    answered(201, record),
    answered(201, other),
    answered(200, { ...record, notes: other.notes, presentation: { kind: "visible-member" } }),
    answered(200, {
      firstTransaction: { ...low, presentation },
      secondTransaction: { ...high, presentation },
    }),
    answered(200, { ...record, notes: "Corrected", revision: 1 }),
  ]);
  expect(originals.map(allowanceOf)).toStrictEqual([49, 48, 47, 46, 45].map(free));

  const before = user.state("audit_entries", "pats");
  vi.setSystemTime(instant + minuteMs);
  const replays = yield* Effect.forEach([...captures, ...changes], agent.call);

  expect(replays.map(wireOf)).toStrictEqual(originals.map(wireOf));
  expect(replays.map(allowanceOf)).toStrictEqual(times(5, free(45)));
  expect(user.state("audit_entries", "pats")).toStrictEqual(before);
  expect(user.audits().slice(5)).toStrictEqual(user.audits().slice(0, 5));
  expect(user.audits()).toHaveLength(10);
});

proves("binds a retry key to one User, operation and input", function* ({ core, user, agent }) {
  const bob = yield* core.user();
  const other = yield* core.agent(bob, "write");
  const first = yield* agent.call(capture("shared"));
  const pair = [createdId(first), createdId(yield* agent.call(capture("second")))] as const;
  const foreign = yield* other.call(capture("shared", { notes: "Bob" }));
  yield* agent.call(reconcile("link", pair, "pair"));
  const before = user.state("audit_entries");

  const conflicts = yield* Effect.forEach(
    [
      capture("shared", { money: { amount: "45000.26", currency: "COP" } }),
      capture("shared", { notes: "Bob" }),
      correct(pair[0], { notes: "Bob" }, "shared"),
      reconcile("unlink", pair, "pair"),
    ],
    agent.call
  );

  expect(conflicts.map(answerOf)).toStrictEqual(times(4, alreadyBound));
  expect(user.state("audit_entries")).toStrictEqual(before);
  expect(user.audits().slice(3)).toStrictEqual([
    called("createTransaction", "rejected"),
    called("createTransaction", "rejected"),
    called("updateTransaction", "rejected"),
    called("unlinkTransactions", "rejected"),
  ]);

  const reordered = yield* agent.call({
    ...capture("shared"),
    body: Object.fromEntries(Object.entries(movement).toReversed()),
  });

  expect(wireOf(reordered)).toStrictEqual(wireOf(first));
  expect(foreign.status).toBe(201);
  expect(createdId(foreign)).not.toBe(createdId(first));
  expect(ledger(user)).toStrictEqual(captured(2, { charges: 3, receipts: 3 }));
  expect(ledger(bob)).toStrictEqual(captured(1));
});

proves("binds each key of a call sequence to its first outcome", function* ({ user, agent }) {
  const inputs: ReadonlyArray<Facts> = [
    {},
    { notes: "Other input" },
    { occurredAt: iso(instant + dayMs) },
  ];

  const steps = [1, 2, 3].flatMap((seed) =>
    Array.from({ length: 10 }, (_, index) => {
      const roll = (seed * 7 + index * index * 11) % 97;

      return { key: `sequence-${seed}-${roll % 3}`, input: Math.floor(roll / 3) % 3 };
    })
  );

  const replies = yield* Effect.forEach(steps, ({ key, input }) =>
    agent.call(capture(key, inputs[input]))
  );

  const answers = replies.map(answerOf);
  const firsts = steps.map(({ key }) => steps.findIndex((step) => step.key === key));

  const expected = steps.map(({ input }, index) => {
    const first = firsts[index] ?? index;

    if (first === index) return { ...answers[index], status: input === 2 ? 400 : 201 };

    return steps[first]?.input === input ? answers[first] : alreadyBound;
  });

  const bound = steps.filter((_, index) => firsts[index] === index);
  const retained = bound.filter(({ input }) => input !== 2).length;

  expect(answers).toStrictEqual(expected);
  expect(ledger(user)).toStrictEqual(
    captured(retained, { charges: bound.length, receipts: bound.length })
  );
});

proves("replays a stored body until 24 hours or revocation", function* ({ user, agent }) {
  const first = yield* agent.call(capture("daily"));
  user.evict();
  vi.setSystemTime(instant + dayMs - 1);
  const replayed = yield* agent.call(capture("daily"));

  expect(wireOf(replayed)).toStrictEqual(wireOf(first));
  expect([first, replayed].map(allowanceOf)).toStrictEqual([free(49), free(49)]);
  expect(ledger(user)).toStrictEqual(captured(1));
  expect(user.audits()).toStrictEqual(times(2, called("createTransaction", "accepted")));

  vi.setSystemTime(instant + dayMs);
  const renewed = yield* agent.call(capture("daily"));

  expect(renewed.status).toBe(201);
  expect(createdId(renewed)).not.toBe(createdId(first));
  expect(ledger(user)).toStrictEqual(captured(2, { receipts: 1 }));
  expect(user.rows("SELECT accepted_at_ms FROM canonical_request_receipts")).toStrictEqual([
    { accepted_at_ms: instant + dayMs },
  ]);

  expect(() =>
    user.rows("UPDATE canonical_request_receipts SET operation='pats.createManualPAT'")
  ).toThrow(/CHECK constraint failed/u);
  user.rows("UPDATE canonical_request_receipts SET body=NULL");
  const before = user.state("audit_entries");

  expect(answerOf(yield* agent.call(capture("daily")))).toStrictEqual(
    invalid("This completed operation cannot replay its one-time result.")
  );
  expect(user.state("audit_entries")).toStrictEqual(before);
  user.rows("UPDATE pats SET revoked_at_ms=?", instant);
  const revoked = { ...capture("daily"), headers: { "cf-connecting-ip": "192.0.2.90" } };
  expect(answerOf(yield* agent.call(revoked))).toStrictEqual(unauthenticated);
  expect(user.audits()).toHaveLength(4);
});

proves("charges an admitted refusal but no invalid call", function* ({ core, user, agent }) {
  const keyed = yield* Effect.forEach(["", "two words", "k.1", "k".repeat(129)], (key) =>
    agent.call(capture(key))
  );

  const priced = yield* Effect.forEach(["1e4", "0", "-5", "1.234"], (amount) =>
    agent.call(capture("valid-key", { money: { amount, currency: "COP" } }))
  );

  expect(keyed.map(answerOf)).toStrictEqual(times(4, invalid("Invalid canonical retry key.")));
  expect(priced.map(answerOf)).toStrictEqual(
    times(4, invalid("Invalid canonical operation input."))
  );
  expect([...keyed, ...priced].map(allowanceOf)).toStrictEqual(times(8, free(50)));
  expect(ledger(user)).toStrictEqual(captured(0));

  const other = yield* core.agent(user, "write");
  const future = capture("k".repeat(128), { occurredAt: iso(instant + 1) });
  const replies = [yield* agent.call(future), yield* other.call(future)];

  expect(replies.map(answerOf)).toStrictEqual(
    times(2, invalid("A Transaction cannot occur in the future."))
  );
  expect(replies.map(allowanceOf)).toStrictEqual(times(2, free(49)));
  expect(ledger(user)).toStrictEqual(captured(0, { charges: 1, receipts: 1 }));
  expect(user.audits()).toStrictEqual(times(10, called("createTransaction", "rejected")));

  const present = yield* agent.call(capture("present", { occurredAt: iso(instant) }));
  expect(present.status).toBe(201);
});

proves("stops new calls at the Free allowance, not replays", function* ({ user, agent }) {
  const march = Date.parse("2026-03-01T05:00:00.000Z");
  const february = Date.parse("2026-02-01T05:00:00.000Z");

  user.rows(
    `INSERT INTO commercial_allowance_consumptions(user_id,allowance,identity,period_start_ms,accepted_at_ms,units)
    WITH RECURSIVE used(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM used WHERE n<100)
    SELECT ?,CASE n WHEN 100 THEN 'hosted_history_turn' ELSE 'canonical_call' END,'used-'||n,
      CASE WHEN n BETWEEN 50 AND 99 THEN ? ELSE ? END,?,1 FROM used`,
    user.id,
    february,
    march,
    march
  );

  const last = yield* agent.call(capture("last"));
  expect([last.status, allowanceOf(last)]).toStrictEqual([201, free(0)]);
  const before = user.state("audit_entries");

  expect(answerOf(yield* agent.call(capture("over")))).toStrictEqual(
    refused(
      429,
      {
        code: "quota_exhausted",
        message: "Your Free canonical-call allowance is exhausted.",
        allowance: "canonical_call",
        resetsAt: "2026-04-01T05:00:00.000Z",
      },
      {
        destination: "https://app.fidyapp.com/upgrade",
        reason:
          "Pro access removes this Free allowance; send the User to this destination to subscribe.",
      }
    )
  );
  expect(user.state("audit_entries")).toStrictEqual(before);

  const replayed = yield* agent.call(capture("last"));
  expect(wireOf(replayed)).toStrictEqual(wireOf(last));
  expect(allowanceOf(replayed)).toStrictEqual(free(0));

  user.rows(
    "INSERT INTO pro_grant_events(user_id,action,operator,occurred_at_ms) VALUES(?,'grant','support',?)",
    user.id,
    instant
  );

  const pro = yield* agent.call(capture("over"));
  expect([pro.status, allowanceOf(pro)]).toStrictEqual([201, uncapped]);
  expect(
    user.rows(
      "SELECT allowance,period_start_ms,units FROM commercial_allowance_consumptions WHERE accepted_at_ms=? ORDER BY units",
      instant
    )
  ).toStrictEqual(
    [0, 1].map((units) => ({ allowance: "canonical_call", period_start_ms: march, units }))
  );
});

proves("rechecks scope and Consent before replaying a receipt", function* ({ user, agent }) {
  const first = yield* agent.call(capture("authority"));
  const before = ledger(user);
  user.rows(`UPDATE pats SET scopes_json='["read"]'`);

  expect(answerOf(yield* agent.call(capture("authority")))).toStrictEqual(
    refused(403, {
      code: "scope_missing",
      message: "This credential lacks the required operation scope.",
    })
  );

  user.rows(`UPDATE pats SET scopes_json='["read","write"]'`);
  recordConsent(user, "withdrawal");
  const withdrawn = yield* agent.call(capture("authority"));

  expect(answerOf(withdrawn)).toStrictEqual(
    refused(403, {
      code: "user_action_required",
      message: "Return to Fidy to review your withdrawn Consent.",
    })
  );
  expect(allowanceOf(withdrawn)).toStrictEqual(noAllowance);
  expect(ledger(user)).toStrictEqual(before);
  expect(user.audits()).toStrictEqual([
    called("createTransaction", "accepted"),
    called("createTransaction", "rejected"),
  ]);

  recordConsent(user, "renewal");
  vi.setSystemTime(instant + dayMs);
  const renewed = yield* agent.call(capture("authority"));

  expect(renewed.status).toBe(201);
  expect(createdId(renewed)).not.toBe(createdId(first));
  expect(ledger(user)).toStrictEqual(captured(2, { receipts: 1 }));
});

proves("meters no browser call and no User in a TrialPeriod", function* ({ core }) {
  const [trial, other] = [yield* core.user(), yield* core.user()];
  trial.rows(
    "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
    instant,
    instant + 7 * dayMs
  );

  const replies = yield* Effect.forEach([trial, other], (user) =>
    Effect.forEach([capture("browser"), list], user.call)
  );

  expect(replies.map((each) => each.map(statusOf))).toStrictEqual(times(2, [201, 200]));
  expect(replies.map((each) => each.map(allowanceOf))).toStrictEqual([
    [uncapped, uncapped],
    [free(50), free(50)],
  ]);
  expect([trial, other].map(ledger)).toStrictEqual(
    times(2, captured(1, { charges: 0, receipts: 0 }))
  );
});

proves("leaves nothing of a mutation when any of its writes is lost", function* ({ user, agent }) {
  const pair = [transactionId(1), transactionId(2)] as const;
  user.retain({ id: pair[0] }, { id: pair[1] });
  yield* user.call(list);
  const audited = "INSERT ON audit_entries WHEN NEW.record_type='credential_call'";

  const writes = [
    "INSERT ON transactions",
    "INSERT ON transaction_projection_leaf",
    "INSERT ON transaction_projection_bucket",
    "INSERT ON transaction_projection_digit",
    "INSERT ON source_attestations",
    "INSERT ON commercial_allowance_consumptions",
    "INSERT ON audit_entries WHEN NEW.record_type='request_admission'",
    audited,
    "UPDATE ON pats",
    "INSERT ON canonical_request_receipts",
  ];

  const future = capture("future", { occurredAt: iso(instant + 1) });

  const cases = [
    ...writes.map((write) => ({
      fault: aborts(write),
      call: capture(write.replace(/\W/gu, "-")),
      status: 201,
    })),
    { fault: skips(audited), call: reconcile("link", pair), status: 200 },
    { fault: skips("INSERT ON canonical_request_receipts"), call: future, status: 400 },
  ];

  yield* Effect.forEach(
    cases,
    Effect.fnUntraced(function* ({ fault, call, status }) {
      const before = user.state();
      const failed = yield* withFault(user, fault, agent.call(call));

      expect([fault, answerOf(failed), allowanceOf(failed)]).toStrictEqual([
        fault,
        unavailable,
        noAllowance,
      ]);
      expect(user.state()).toStrictEqual(before);
      expect(buckets(user)).toStrictEqual([]);
      expect((yield* agent.call(call)).status).toBe(status);
    })
  );

  expect(ledger(user)).toStrictEqual([
    { transactions: 12, attestations: 10, charges: 12, receipts: 12 },
  ]);
});

proves("answers a read only with readable Money and a stored Audit", function* ({ user }) {
  user.retain({ id: transactionId(1) });

  const failed = yield* Effect.forEach([aborts, skips], (fault) =>
    withFault(user, fault("INSERT ON audit_entries"), user.call(list)).pipe(
      Effect.map((reply) => [answerOf(reply), user.audits(), buckets(user)])
    )
  );

  expect(failed).toStrictEqual(times(2, [unavailable, [], []]));
  user.evict();
  const recovered = yield* user.call(list);
  expect([recovered.status, idsOf(recovered)]).toStrictEqual([200, [transactionId(1)]]);

  user.rows("UPDATE transaction_projection_leaf SET amount='unreadable'");
  expect(answerOf(yield* user.call(list))).toStrictEqual(unavailable);
  expect(user.audits()).toHaveLength(1);
});

proves("prefers a mounted session, throttles unknown bearers", function* ({ core, user, agent }) {
  const stranger = yield* core.user();
  const authorization = `Bearer ${agent.token}`;
  const binding = { "fidy-session-binding": stranger.session };
  const misbound = { ...capture("mixed"), headers: { authorization, ...binding } };

  expect(answerOf(yield* user.call(misbound))).toStrictEqual(unauthenticated);
  expect(user.audits()).toStrictEqual([]);

  const mixed = yield* user.call({ ...capture("mixed"), headers: { authorization } });
  expect(mixed.status).toBe(201);
  expect(user.audits()).toStrictEqual([called("createTransaction", "success", "session_call")]);
  expect(ledger(user)).toStrictEqual(captured(1, { charges: 0, receipts: 0 }));

  const unknown = (source: string): Effect.Effect<Reply> =>
    core.send(
      requestOf({
        ...list,
        credentials: { authorization: "Bearer opaque", "cf-connecting-ip": source },
      })
    );

  const attempts = yield* Effect.replicateEffect(unknown("192.0.2.77"), 11);
  expect(attempts.map(statusOf)).toStrictEqual([...times(10, 401), 429]);
  expect(answerOf(yield* unknown("192.0.2.78"))).toStrictEqual(unauthenticated);
});

proves("refuses a wrong, misrouted or revoked credential", function* ({ core, user, agent }) {
  const stranger = yield* core.user();
  const users = [user, stranger];
  yield* Effect.forEach(users, (each) => each.call(list));
  stranger.rows("DELETE FROM canonical_request_buckets");

  const route = (owner: string): void => {
    user.owner.routes("UPDATE pat_routes SET user_id=? WHERE pat_id=?", owner, agent.patId);
    user.owner.routes(
      "UPDATE session_routes SET user_id=? WHERE session_id=?",
      owner,
      user.session
    );
  };

  const refuses = Effect.fnUntraced(function* (work: Effect.Effect<Reply>) {
    const before = users.map((each) => each.state());
    const reply = yield* work;
    expect(answerOf(reply)).toStrictEqual(unauthenticated);
    expect(allowanceOf(reply)).toStrictEqual(noAllowance);
    expect(users.map((each) => each.state())).toStrictEqual(before);
    expect(users.map(buckets)).toStrictEqual([[], []]);
  });

  const authorization = `Bearer ${agent.token.slice(0, -1)}y`;
  yield* refuses(agent.call({ ...capture("wrong"), headers: { authorization } }));
  yield* refuses(user.call({ ...list, headers: { "fidy-session-binding": stranger.session } }));
  route(stranger.id);
  yield* refuses(agent.call(capture("misrouted")));
  yield* refuses(user.call(list));
  route(user.id);
  recordConsent(user, "withdrawal");
  yield* refuses(user.call(list));
  recordConsent(user, "renewal");
  expect((yield* agent.call(capture("routed"))).status).toBe(201);
  expect((yield* user.call(list)).status).toBe(200);
  user.rows("UPDATE web_sessions SET revoked_at_ms=?", instant);
  yield* refuses(user.call(list));
});

proves("limits a User's burst and an idle session", function* ({ core, user }) {
  const read = Effect.suspend(() =>
    core.send(requestOf({ ...list, credentials: user.credentials }))
  );

  const burst = yield* Effect.replicateEffect(read, 10);
  const limited = yield* read;

  expect(burst.map(statusOf)).toStrictEqual(times(10, 200));
  expect(answerOf(limited)).toStrictEqual(
    refused(429, {
      code: "rate_limited",
      message: "Too many concurrent or recent requests. Retry later.",
      retryAfterSeconds: 1,
    })
  );
  expect(limited.headers.get("retry-after")).toBe("1");
  expect(user.audits()).toHaveLength(10);
  vi.setSystemTime(instant + hourMs - 1);
  expect((yield* user.call(list)).status).toBe(200);
  vi.setSystemTime(instant + hourMs);
  expect(answerOf(yield* user.call(list))).toStrictEqual(unauthenticated);
});

const retained = (index: number, facts: Facts = {}): Schema.Json => ({
  id: transactionId(index),
  money: { amount: "45000", currency: "COP" },
  direction: "outflow",
  categoryId: otherCategory,
  occurredAt: iso(instant - 2 * hourMs),
  createdAt: iso(instant - hourMs),
  revision: 0,
  ...facts,
});

proves("pages the browser history newest first", function* ({ user }) {
  const occurredAt = instant - 5 * hourMs;
  const createdAt = instant - 3 * hourMs;
  const amount = "9007199254740993.15";
  user.retain(
    { id: transactionId(3), occurredAt, createdAt },
    { id: transactionId(1), occurredAt: occurredAt - 1, createdAt: createdAt + 5 },
    { id: transactionId(9), occurredAt, createdAt: createdAt - 1 },
    { id: transactionId(2), occurredAt: occurredAt + 1, createdAt: createdAt - 9, amount },
    { id: transactionId(5), occurredAt, createdAt }
  );

  const record = (index: number, occurred: number, created: number): Schema.Json =>
    retained(index, {
      occurredAt: iso(occurredAt + occurred),
      createdAt: iso(createdAt + created),
      money: { amount: index === 2 ? amount : "45000", currency: "COP" },
    });

  const cursors = [
    `${iso(occurredAt)}|${iso(createdAt)}|${transactionId(5)}|5`,
    `${iso(occurredAt)}|${iso(createdAt - 1)}|${transactionId(9)}|5`,
  ];

  const pages = yield* Effect.forEach([{}, ...cursors.map((cursor) => ({ cursor }))], (position) =>
    user.call(query({ limit: "2", ...position }))
  );

  const [second, third] = cursors.map((cursor) => [
    {
      tool: "transactions.listTransactions",
      hint: "Continue browsing the next page of your FinancialRecord.",
      args: { query: { limit: "2", cursor } },
    },
  ]);

  expect(pages.map(answerOf)).toStrictEqual([
    answered(200, [record(2, 1, -9), record(5, 0, 0)], second),
    answered(200, [record(3, 0, 0), record(9, 0, -1)], third),
    answered(200, [record(1, -1, 5)]),
  ]);

  const complete = yield* user.call(query({ limit: "5" }));
  expect(idsOf(complete)).toStrictEqual([2, 5, 3, 9, 1].map(transactionId));
  expect(complete.body).toHaveProperty("next", []);
  const unmatched = yield* user.call(query({ currency: "USD" }));
  expect(answerOf(unmatched)).toStrictEqual(answered(200, []));
  expect(
    user.rows("SELECT record_type,user_id,session_id,operation,outcome FROM audit_entries")
  ).toStrictEqual(
    times(5, {
      ...called("listTransactions", "success", "session_call"),
      user_id: user.id,
      session_id: user.session,
    })
  );
});

proves("answers a browser and a read PAT with the same pages", function* ({ user, agent }) {
  const matching = { direction: "inflow", counterparty: "Café Luz" } as const;
  user.retain(
    { id: transactionId(1), ...matching },
    { id: transactionId(2), ...matching, direction: "outflow" },
    { id: transactionId(3), ...matching, occurredAt: instant - hourMs },
    { id: transactionId(4), ...matching, currency: "USD" }
  );

  const replies = yield* Effect.forEach(
    ["/transactions?", "/transactions/search?q=cafe&"],
    (path) => {
      const call = { path: `${path}direction=inflow&currency=COP&limit=1` };

      return Effect.all([user.call(call), agent.call(call)]);
    }
  );

  expect(replies.map(([, pat]) => wireOf(pat))).toStrictEqual(
    replies.map(([browser]) => wireOf(browser))
  );
  expect(replies.map(([browser]) => idsOf(browser))).toStrictEqual(times(2, [transactionId(3)]));
  expect(replies.map(([, pat]) => pat.body)).toMatchObject([
    { next: [{ tool: "transactions.listTransactions" }] },
    { next: [{ tool: "transactions.searchTransactions" }] },
  ]);
});

proves("filters a linked pair whatever the projection's state", function* ({ user }) {
  const occurredAt = instant - 4 * hourMs;
  const createdAt = instant - 2 * hourMs;
  user.retain(
    { id: transactionId(1), createdAt },
    { id: transactionId(2) },
    { id: transactionId(3) }
  );
  yield* user.call(reconcile("link", [transactionId(1), transactionId(2)]));

  const facts = {
    money: { amount: "12.5", currency: "USD" },
    direction: "inflow",
    counterparty: "Éxito",
    occurredAt: iso(occurredAt),
  };

  yield* user.call(correct(transactionId(2), facts));

  const filters = {
    currency: "USD",
    direction: "inflow",
    counterparty: "Éxito",
    from: iso(occurredAt),
    to: iso(occurredAt + 1),
    limit: "1",
  };

  const variants = [
    {},
    { currency: "COP" },
    { direction: "outflow" },
    { counterparty: "Exito" },
    { from: iso(occurredAt + 1), to: iso(occurredAt + 2) },
    { from: iso(occurredAt - 1), to: iso(occurredAt) },
  ];

  const pages = yield* Effect.forEach(
    [
      "SELECT 1",
      "UPDATE transaction_projection_state SET readiness='rebuilding'",
      "DELETE FROM transaction_projection_leaf",
      "DELETE FROM transaction_projection_state",
    ],
    (statement) => {
      user.rows(statement);

      return Effect.forEach(variants, (variant) => user.call(query({ ...filters, ...variant })));
    }
  );

  const effective = retained(1, { ...facts, createdAt: iso(createdAt) });

  expect(pages.map((page) => page.map(answerOf))).toStrictEqual(
    times(4, [answered(200, [effective]), ...times(5, answered(200, []))])
  );

  const limits = ["0", "101", "1.5", "one", "1&limit=1"];

  const refusals = yield* Effect.forEach(limits, (limit) =>
    user.call({ path: `/transactions?limit=${limit}` })
  );

  expect(refusals.map(answerOf)).toStrictEqual(times(5, invalid("Transaction unavailable.")));
});

proves("steps the fact revision and keeps imported evidence", function* ({ core, user }) {
  const stranger = yield* core.user();
  const pair = [transactionId(1), transactionId(2)] as const;

  const revision = (): number =>
    Number(
      user.rows("SELECT fact_revision FROM transaction_projection_state")[0]?.["fact_revision"]
    );

  user.retain({ id: pair[0] }, { id: pair[1] });
  expect(revision()).toBe(2);
  user.rows(
    `INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms)
    VALUES('imported',?,?,'statement-line','CO','es-CO','America/Bogota','statement-v7',?)`,
    user.id,
    pair[1],
    instant
  );
  const evidence = user.rows("SELECT * FROM source_attestations");
  const before = revision();

  expect(answerOf(yield* stranger.call(reconcile("link", pair)))).toStrictEqual(
    refused(404, { code: "not_found", message: "Transaction unavailable." })
  );

  const steps = yield* Effect.forEach(
    [reconcile("link", pair), correct(pair[0], { notes: "Corrected" }), reconcile("unlink", pair)],
    (call) => user.call(call).pipe(Effect.map(({ status }) => [status, revision()]))
  );

  expect(steps).toStrictEqual([1, 2, 3].map((step) => [200, before + step]));
  expect(user.rows("SELECT * FROM source_attestations")).toStrictEqual(evidence);
  yield* user.call(capture("captured"));
  expect(revision()).toBeGreaterThan(before + 3);
});

proves("keeps the first attested time zone of the earliest capture", function* ({ user }) {
  const zone = (): StoredRow[string] =>
    user.rows("SELECT time_zone FROM transaction_projection_state")[0]?.["time_zone"] ?? "absent";

  const attest = (index: number, created: number, timeZone: string): StoredRow[string] => {
    user.retain({ id: transactionId(index), createdAt: instant - hourMs + created });
    user.attest({ transaction: transactionId(index), timeZone });

    return zone();
  };

  expect(attest(4, 0, "America/Lima")).toBe("America/Lima");
  user.attest({ transaction: transactionId(4), timeZone: "America/Quito" });
  expect(zone()).toBe("America/Lima");
  expect(attest(2, 1, "America/Caracas")).toBe("America/Lima");
  expect(attest(6, 0, "America/La_Paz")).toBe("America/Lima");
  expect(attest(3, 0, "America/Santiago")).toBe("America/Santiago");
  expect(attest(8, -1, "America/Montevideo")).toBe("America/Montevideo");

  const path = `/transactions/${transactionId(8)}`;
  expect((yield* user.call({ path, method: "DELETE" })).status).toBe(200);
  expect(zone()).toBe("America/Montevideo");
});

const privacy = (cursor: Schema.Json = null): Call => ({
  path: "/web/privacy/transactions",
  method: "POST",
  body: { cursor },
});

proves("pages the privacy history of a User without Consent", function* ({ core, user }) {
  const stranger = yield* core.user();
  stranger.retain({ id: transactionId(900) });
  user.retain(...Array.from({ length: 102 }, (_, index) => ({ id: transactionId(index + 1) })));
  recordConsent(user, "withdrawal");

  const cursor = {
    revision: "102",
    occurredAt: iso(instant - 2 * hourMs),
    createdAt: iso(instant - hourMs),
    id: transactionId(3),
  };

  const foreign = { ...cursor, revision: "1", id: transactionId(900) };

  const replies = yield* Effect.forEach([null, cursor, foreign], (position) =>
    user.call(privacy(position))
  );

  const newest = Array.from({ length: 100 }, (_, index) => retained(102 - index));

  const audits = user.rows(
    "SELECT id,record_type,session_id,operation,outcome FROM audit_entries ORDER BY rowid"
  );

  expect(replies.map(statusOf)).toStrictEqual([200, 200, 200]);
  expect(replies.map(({ body }) => body)).toMatchObject([
    { reference: audits[0]?.["id"], scope: "transactions", data: newest, next: cursor },
    { reference: audits[1]?.["id"], data: [retained(2), retained(1)], next: null },
    { reference: audits[2]?.["id"], data: newest, next: cursor, restarted: true },
  ]);
  expect(replies.slice(0, 2).some(({ text }) => text.includes("restarted"))).toBe(false);
  expect(audits).toHaveLength(3);
  expect(audits).toStrictEqual(
    audits.map(({ id }) => ({
      id,
      record_type: "session_call",
      session_id: user.session,
      operation: "privacy.transactions",
      outcome: "success",
    }))
  );
});

proves("answers privacy pages only to the User's fresh session", function* ({ core, user }) {
  const stranger = yield* core.user();
  yield* user.call(list);
  const before = user.state();
  const store = core.stores.getByName(user.id);

  const direct = (headers: Readonly<Record<string, string>>): Effect.Effect<number> =>
    Effect.tryPromise(() =>
      store.fetch(requestOf({ ...privacy(), headers, credentials: user.credentials }))
    ).pipe(
      Effect.map(({ status }) => status),
      Effect.orDie
    );

  const refusals: ReadonlyArray<Readonly<Record<string, string>>> = [
    { "fidy-session-binding": stranger.session },
    { origin: "https://foreign.example" },
    { authorization: `Bearer ${"s".repeat(43)}` },
  ];

  expect(yield* Effect.forEach(refusals, direct)).toStrictEqual([401, 403, 401]);

  const unaudited = yield* withFault(user, aborts("INSERT ON audit_entries"), user.call(privacy()));

  expect(answerOf(unaudited)).toStrictEqual(unavailable);
  expect(user.state()).toStrictEqual(before);
  vi.setSystemTime(instant + 10 * minuteMs - 1);
  expect((yield* user.call(privacy())).status).toBe(200);
  vi.setSystemTime(instant + 10 * minuteMs);
  expect(answerOf(yield* user.call(privacy()))).toStrictEqual(unauthenticated);
});
