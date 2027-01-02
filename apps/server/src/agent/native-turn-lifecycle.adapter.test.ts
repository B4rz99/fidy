import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Fiber, Queue, Schema } from "effect";
import { expect } from "vitest";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { native, settledRows } from "~/test-support/user-store.test-fixture";
import {
  type FixtureCall,
  alice,
  bob,
  hostedTurns,
  turnInstant,
} from "./in-process-turn.test-fixture";
import { journey } from "./turn-journey.test-fixture";

type Turns = Effect.Success<ReturnType<typeof hostedTurns>>;

const dayMs = 86_400_000;

const idleSessionMs = 3_600_000;

const deliveryWindowMs = 120_000;

const executionWindowMs = 135_000;

const heldReadMs = 25_000;

const unknown = "22460000-0000-4000-8000-000000000099";

const Json = Schema.fromJsonString(Schema.Json);

const json = Schema.encodeSync(Json);

const body = (response: Response): Effect.Effect<Schema.Json> =>
  native(() => response.text()).pipe(Effect.flatMap(Schema.decodeEffect(Json)), Effect.orDie);

const answered = (work: Effect.Effect<Response>): Effect.Effect<Schema.Json> =>
  work.pipe(
    Effect.flatMap((response) =>
      Effect.map(body(response), (reply) => ({ status: response.status, body: reply }))
    )
  );

const entries = ({ exec }: Turns): ReadonlyArray<unknown> =>
  exec("SELECT json_extract(entry_json,'$._tag') AS tag FROM hosted_transcript ORDER BY sequence");

const tags = (...names: ReadonlyArray<string>): ReadonlyArray<unknown> =>
  names.map((tag) => ({ tag }));

const states = ({ exec }: Turns): ReadonlyArray<unknown> =>
  exec("SELECT state,answer,receipt_value,receipt_digest FROM hosted_turns ORDER BY rowid");

const unanswered = { answer: null, receipt_value: null, receipt_digest: null };

const withdraw = Effect.fn(function* (turns: Turns) {
  const consent = yield* turns.send({ path: "/web/consent", method: "GET" });

  const { decisionReference } = yield* body(consent).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ decisionReference: Schema.String }))),
    Effect.orDie
  );

  const withdrawn = yield* turns.send(
    { path: "/web/consent/withdraw", method: "POST" },
    { confirm: true, decisionReference }
  );

  expect(withdrawn.status).toBe(200);
});

const AcceptedTurn = Schema.Struct({ turnId: Schema.String });

const LastSequence = Schema.Tuple([Schema.Struct({ last: Schema.Int })]);

const ToolMessages = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
});

const receivedResults = Effect.fn(function* ({ modelRequests }: Turns) {
  const { messages } = yield* Effect.fromNullishOr(modelRequests.at(-1)).pipe(
    Effect.flatMap((request) => native(() => request.text())),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ToolMessages)))
  );

  return yield* Schema.decodeUnknownEffect(Schema.Array(Json))(
    messages.filter(({ role }) => role === "tool").map(({ content }) => content)
  );
}, Effect.orDie);

const outcomes = ({ exec }: Turns): ReadonlyArray<unknown> =>
  exec("SELECT outcome FROM hosted_tool_calls ORDER BY rowid");

const succeeded = { outcome: "Succeeded" };

const failed = { outcome: "CanonicalOperationFailed" };

const published = Effect.fn(function* (turns: Turns, paths: ReadonlyArray<string>) {
  return yield* Effect.forEach(paths, (path) =>
    turns.send({ path, method: "GET" }).pipe(Effect.flatMap(body))
  );
});

const query = (name: string, input: Schema.Json = {}): FixtureCall => ({
  name,
  arguments: input,
});

it.effect("answers a Turn, keeps one receipt until delivery and retains its Transcript", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const admission = yield* turns.post("", { text: "¿Qué recuerdas?" });
    const accepted = yield* body(admission);

    expect(admission.status).toBe(202);
    expect([accepted]).toEqual(
      turns.exec("SELECT id AS turnId,'processing' AS status FROM hosted_turns")
    );

    yield* turns.runAlarm;
    const { turnId } = yield* Schema.decodeUnknownEffect(AcceptedTurn)(accepted);
    const proposal = yield* turns.proposal(turnId);

    expect(proposal).toMatchObject({ turnId, text: "Listo." });
    expect(proposal.receipt).toMatch(/^[a-f0-9]{64}$/u);
    expect(proposal.confirmation).toBeUndefined();
    expect(yield* turns.proposal(turnId)).toEqual(proposal);
    expect(yield* answered(turns.deliver(turnId, proposal.receipt))).toEqual({
      status: 200,
      body: { status: "completed" },
    });
    expect(
      turns.exec(
        "SELECT json_extract(entry_json,'$._tag') AS tag,json_extract(entry_json,'$.text') AS text,json_extract(entry_json,'$.operation') AS operation FROM hosted_transcript ORDER BY sequence"
      )
    ).toEqual([
      { tag: "UserTranscriptEntry", text: "¿Qué recuerdas?", operation: null },
      { tag: "CanonicalToolCallEntry", text: null, operation: "memory.recall" },
      { tag: "CanonicalToolResultEntry", text: null, operation: "memory.recall" },
      { tag: "AssistantTranscriptEntry", text: "Listo.", operation: null },
    ]);
  })
);

const lengthenTranscript =
  "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<80) INSERT INTO hosted_transcript(session_id,turn_id,entry_json) SELECT session_id,turn_id,json_set(entry_json,'$.id',printf('22460000-0000-4000-8000-%012d',value)) FROM hosted_transcript,n WHERE sequence=1";

it.effect("compacts and settles a later Turn while the reminder tables are unavailable", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.converse("Primera pregunta.");
    turns.exec(lengthenTranscript);
    turns.exec("UPDATE hosted_agent_sessions SET compacted_text='Resumen viejo.'");
    turns.exec("ALTER TABLE reminder_schedules RENAME TO unavailable_schedules");
    turns.exec("ALTER TABLE reminder_deliveries RENAME TO unavailable_deliveries");
    const { turnId, receipt } = yield* turns.answer("Segunda pregunta.");

    expect((yield* turns.deliver(turnId, receipt)).status).toBe(200);
    expect(turns.exec("SELECT compacted_text FROM hosted_agent_sessions")).toEqual([
      { compacted_text: "Resumen anterior." },
    ]);
    expect(entries(turns)).toEqual(tags("UserTranscriptEntry", "AssistantTranscriptEntry"));
  })
);

it.effect("fails the tool of a Turn whose Processing Consent was withdrawn meanwhile", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns({ held: true });
    yield* turns.modelCalls([
      query("memory__remember", { payload: { text: "Prefiero pagar los viernes" } }),
    ]);
    const turnId = yield* turns.start();
    const running = yield* Effect.forkChild(turns.runAlarm);
    yield* turns.inferenceStarted;
    yield* withdraw(turns);
    yield* turns.control("release");
    yield* Fiber.join(running);
    const { text, receipt } = yield* turns.proposal(turnId);

    expect(text).toBe("Listo.");
    expect(yield* receivedResults(turns)).toEqual([{ error: { code: "consent_required" } }]);
    expect(turns.exec("SELECT text FROM memories")).toEqual([]);
    expect((yield* turns.deliver(turnId, receipt)).status).toBe(200);
    expect(yield* answered(turns.post("", { text: "¿Y ahora?" }))).toEqual({
      status: 403,
      body: { status: "user_action_required" },
    });
  })
);

const evidence = json({
  supportingTransactionIds: [1, 2, 3].map((index) => `22460000-0000-4000-8000-00000000060${index}`),
  latestTransactionId: "22460000-0000-4000-8000-000000000603",
  detectorRevision: "monthly-v1",
  evaluatedFactRevision: 1,
});

const seedFinances = Effect.fn(function* (turns: Turns) {
  const post = (path: string, input?: Schema.Json): Effect.Effect<Response> =>
    turns.send({ path, method: "POST" }, input);

  const writes = [
    yield* post("/budgets", {
      categoryId: "10000000-0000-4000-8000-000000000016",
      cap: { amount: "430000", currency: "COP" },
      month: "2020-01",
    }),
    yield* post("/dashboard/initialize"),
    yield* post("/transactions", {
      money: { amount: "18500", currency: "COP" },
      direction: "outflow",
      counterparty: "Taxi Libre",
      occurredAt: "2026-12-08T15:00:00.000Z",
    }),
  ];

  expect(writes.map(({ status }) => status)).toEqual([201, 200, 201]);

  for (const position of Array.from({ length: 33 }, (_, index) => 10 + index)) {
    const id = "22460000-0000-4000-8000-0000000005" + position;
    turns.exec(
      "INSERT INTO recurring_series(user_id,id,currency,counterparty_key,series_json,evidence_json,reference_json,valid) VALUES(?,?,'COP',?,?,?,'{}',1)",
      alice.user,
      id,
      "servicio " + position,
      json({
        id,
        counterparty: "Servicio " + position,
        money: { amount: String(1000 * position), currency: "COP" },
        cadence: { kind: "monthly" },
        firstOccurredAt: "2026-09-10T15:00:00.000Z",
        lastOccurredAt: "2026-11-10T15:00:00.000Z",
        confirmedAt: "2026-11-11T15:00:00.000Z",
        announcement: { kind: "eligible" },
      }),
      evidence
    );
  }

  turns.exec(
    "INSERT INTO recurring_evaluation_records(kind,id,group_key,user_id,revision,phase,cursor_id,evaluated_revision,evaluated_at_ms,first_captured_at_ms,time_zone) SELECT 'progress','progress','',user_id,fact_revision,'complete','',fact_revision,?,first_captured_at_ms,time_zone FROM transaction_projection_state",
    turnInstant
  );
  turns.exec("DELETE FROM canonical_request_buckets");
});

const RecurringPage = Schema.Struct({
  data: Schema.Struct({
    series: Schema.Array(Schema.Json),
    evaluation: Schema.Json,
    cursor: Schema.String,
  }),
});

it.effect("gives the model the financial answers their owners publish", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* seedFinances(turns);
    yield* turns.modelCalls([
      query("budgets__listBudgets"),
      query("budgets__getBudgetStatus", { query: { timeZone: "America/Bogota" } }),
      query("dashboard__listDashboardCatalog"),
      query("dashboard__getDashboard"),
      query("dashboard__getDashboardView"),
      query("recurring__listRecurringSeries", { query: {} }),
      query("recurringPlans__getRecurringWorkspace", { query: { month: "2026-12" } }),
      query("budgets__getBudget", { params: { id: unknown } }),
    ]);
    yield* turns.converse();
    const received = yield* receivedResults(turns);
    turns.exec("DELETE FROM canonical_request_buckets");

    expect(received).toEqual(
      yield* published(turns, [
        "/budgets",
        "/budget-status?timeZone=America/Bogota",
        "/dashboard/catalog",
        "/dashboard",
        "/dashboard/view",
        "/recurring-series",
        "/recurring-plans?month=2026-12",
        "/budgets/" + unknown,
      ])
    );
    expect(received.at(-1)).toMatchObject({ error: { code: "not_found" } });
    expect(outcomes(turns)).toEqual([...Array.from({ length: 7 }, () => succeeded), failed]);

    const { data } = yield* Schema.decodeUnknownEffect(RecurringPage)(received[5]);

    expect(data.series).toHaveLength(32);
    expect(data.evaluation).toEqual({ kind: "current", asOf: "2026-12-10T15:00:00.000Z" });
  })
);

it.effect("suggests each onboarding step's next operation to the hosted agent", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.modelCalls([
      query("onboarding__getOnboarding", { query: {} }),
      query("transactions__createTransaction", {
        payload: {
          money: { amount: "25000", currency: "COP" },
          direction: "outflow",
          occurredAt: "2026-12-08T15:00:00.000Z",
        },
      }),
      query("onboarding__getOnboarding", { query: {} }),
    ]);
    yield* turns.converse();
    const received = yield* receivedResults(turns);

    expect([received[0], received[2]]).toMatchObject([
      {
        data: { step: "first-expense" },
        next: [{ tool: "transactions.createTransaction" }],
      },
      { data: { step: "email-capture" }, next: [{ tool: "ingestion.getEmailForwarding" }] },
    ]);
  })
);

it.effect("gives the model the account answers their owners publish and audits its PAT reads", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.exec(
      "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
      turnInstant - 8 * dayMs,
      turnInstant - dayMs
    );
    yield* turns.modelCalls([
      query("subscription__getSubscriptionStatus"),
      query("subscription__getUpgradeUrl"),
      query("subscription__listSubscriptionOffers"),
      query("ingestion__getEmailForwarding"),
      query("ingestion__getReviewWorkspace", { query: {} }),
      query("ingestion__getReviewItem", { params: { id: unknown } }),
      query("insights__getRecurringDigestReport", { params: { id: unknown } }),
      query("pats__listPATs"),
      query("pats__getPATActivity", { params: { shortId: "abcd1234" } }),
    ]);
    const { turnId } = yield* turns.converse();
    const received = yield* receivedResults(turns);

    expect(
      turns.exec("SELECT operation,outcome FROM audit_entries WHERE hosted_turn_id=?", turnId)
    ).toEqual([
      { operation: "pats.listPATs", outcome: "accepted" },
      { operation: "pats.getPATActivity", outcome: "rejected" },
    ]);

    turns.exec("DELETE FROM canonical_request_buckets");
    expect(received).toEqual(
      yield* published(turns, [
        "/subscription/status",
        "/subscription/upgrade-url",
        "/subscription/offers",
        "/ingestion/email-forwarding",
        "/ingestion/review-workspace",
        "/ingestion/review-workspace/" + unknown,
        "/insights/recurring/" + unknown,
        "/pats",
        "/pats/abcd1234/activity",
      ])
    );
    expect(outcomes(turns)).toEqual([
      ...Array.from({ length: 5 }, () => succeeded),
      failed,
      failed,
      succeeded,
      failed,
    ]);
    expect(received[1]).toMatchObject({ data: { url: "https://app.fidyapp.com/upgrade" } });
    expect([received[5], received[6], received[8]]).toMatchObject(
      ["not_found", "not_found", "not_found"].map((code) => ({ error: { code } }))
    );
  })
);

const sandboxProfile = json({
  contract: "bancolombia-sandbox-consent-2026-10-27",
  userId: alice.user,
  admission: { startsAt: "2026-12-10T14:59:00.000Z", expiresAt: "2026-12-10T15:10:00.000Z" },
  financialId: "",
  accountOwner: { SchemeName: "CC", Identification: "fixture" },
  intent: {
    permissions: ["ReadAccountsBasic", "ReadTransactionsDetail"],
    historyPolicy: "bank-default",
    expiryPolicy: "bank-default",
  },
});

it.effect("answers a connection with its browser link, without another provider round", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns({
      deployment: { BANCOLOMBIA_SANDBOX_CONSENT_PROFILE: sandboxProfile },
    });

    yield* turns.control("connect");
    const { text } = yield* turns.converse("Conecta mi banco.");

    expect(
      turns.exec(
        "SELECT json_extract(entry_json,'$.outcome.output.data[0].id') AS id,json_extract(entry_json,'$.outcome.output.data[0].availability') AS availability FROM hosted_transcript WHERE json_extract(entry_json,'$._tag')='CanonicalToolResultEntry' ORDER BY sequence LIMIT 1"
      )
    ).toEqual([{ id: "bancolombia", availability: "available" }]);
    expect([{ text }]).toEqual(
      turns.exec(
        "SELECT 'Para autorizar la conexión, abre https://app.fidyapp.com/connections/continue?attempt='||public_reference AS text FROM connection_attempts"
      )
    );
    expect(turns.modelRequests).toHaveLength(1);
  })
);

it.effect("admits nothing without the provider's configuration", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns({ without: ["HOSTED_AI_MODEL"] });

    expect(yield* answered(turns.post("", { text: "Hola" }))).toEqual({
      status: 503,
      body: { status: "unavailable" },
    });
    expect({ turns: states(turns), entries: entries(turns) }).toEqual({ turns: [], entries: [] });
  })
);

it.effect("refuses a User without Consent, quota or WebSession and leaves no trace", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.converse();

    const past = (count: number, instant: number): void => {
      turns.exec(
        "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<?) INSERT INTO hosted_turns(id,user_id,session_id,browser_id,start_ms,deadline_ms,request_text,state,terminal_ms) SELECT ?||value,user_id,session_id,browser_id,?,?,'Hola','completed',? FROM (SELECT * FROM hosted_turns LIMIT 1),n",
        count,
        "past-" + instant + "-",
        instant,
        instant,
        instant
      );
    };

    const today = Date.parse("2026-12-10T00:00:00-05:00");
    past(8, today);
    past(5, today - 1);
    yield* turns.converse("Décima pregunta del día.");

    const retained = Effect.sync(() => ({
      turns: turns.exec("SELECT count(*) AS count FROM hosted_turns"),
      entries: entries(turns).length,
      foreign: turns.execFor(bob)("SELECT id FROM hosted_turns"),
      calls: turns.modelRequests.length,
    }));

    const before = yield* retained;
    const ask = turns.post("", { text: "Otra pregunta" });

    expect(yield* answered(ask)).toEqual({ status: 429, body: { status: "capacity_exceeded" } });
    expect(yield* answered(turns.post("", { text: "Hola" }, bob))).toEqual({
      status: 403,
      body: { status: "user_action_required" },
    });
    yield* withdraw(turns);
    expect(yield* answered(ask)).toEqual({
      status: 403,
      body: { status: "user_action_required" },
    });
    yield* turns.advance(idleSessionMs);
    expect((yield* ask).status).toBe(401);
    expect(yield* retained).toEqual(before);
  })
);

it.effect("fails a Turn whose model output is malformed twice", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.control("malformed");
    yield* turns.start();
    yield* turns.runAlarm;

    expect(turns.modelRequests).toHaveLength(2);
    expect(states(turns)).toEqual([{ state: "failed", ...unanswered }]);
    expect(entries(turns)).toEqual(tags("UserTranscriptEntry", "FailedTurnTranscriptEntry"));
  })
);

it.effect("accepts a receipt until its deadline and interrupts the Turn from then on", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const punctual = yield* turns.answer();
    yield* turns.advance(deliveryWindowMs - 1);

    expect((yield* turns.deliver(punctual.turnId, punctual.receipt)).status).toBe(200);

    turns.exec("DELETE FROM hosted_transcript");
    const late = yield* turns.answer();
    yield* turns.advance(deliveryWindowMs);

    expect((yield* turns.deliver(late.turnId, late.receipt)).status).toBe(401);
    expect(states(turns)[1]).toEqual({ state: "interrupted", ...unanswered });
    expect(entries(turns)).toEqual(tags("UserTranscriptEntry", "InterruptedTurnTranscriptEntry"));
  })
);

it.effect("keeps a Turn proposed when anyone but its own live WebSession sends its receipt", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.grantConsent(bob);
    const { turnId, receipt } = yield* turns.answer();
    const wrong = yield* turns.deliver(turnId, "0".repeat(64));
    const foreign = yield* turns.post("/delivery", { turnId, receipt }, bob);
    turns.exec(
      "INSERT INTO web_sessions SELECT ?,'other-pairing',user_id,zeroblob(32),created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms,NULL FROM web_sessions",
      bob.session
    );
    turns.exec("UPDATE hosted_turns SET browser_id=?", bob.session);
    const elsewhere = yield* turns.deliver(turnId, receipt);
    turns.exec("UPDATE hosted_turns SET browser_id=?", alice.session);
    turns.exec("UPDATE web_sessions SET revoked_at_ms=?", turnInstant);
    const revoked = yield* turns.deliver(turnId, receipt);

    expect([wrong, foreign, elsewhere, revoked].map(({ status }) => status)).toEqual([
      401, 401, 401, 401,
    ]);
    expect(turns.exec("SELECT state,receipt_value FROM hosted_turns")).toEqual([
      { state: "proposed", receipt_value: receipt },
    ]);
    expect(entries(turns)).toEqual(
      tags("UserTranscriptEntry", "CanonicalToolCallEntry", "CanonicalToolResultEntry")
    );
  })
);

const observeTimers = (observed: (delay: number) => void): (() => void) => {
  const schedule = globalThis.setTimeout.bind(globalThis);
  Object.assign(globalThis, {
    setTimeout: (run: () => void, delay: number) => {
      observed(delay);

      return schedule(run, delay);
    },
  });

  return () => {
    Object.assign(globalThis, { setTimeout: schedule });
  };
};

const heldReads = Effect.gen(function* () {
  const reads = yield* Queue.unbounded<number>();
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      observeTimers((delay) => {
        if (delay === heldReadMs) Queue.offerUnsafe(reads, delay);
      })
    ),
    (restore) => Effect.sync(restore)
  );

  return reads;
});

it.effect("holds a progress read for 25 seconds or until the Turn settles", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns({ held: true });
    const turnId = yield* turns.start();
    const running = yield* Effect.forkChild(turns.runAlarm);
    yield* turns.inferenceStarted;
    const reads = yield* heldReads;
    const progress = answered(turns.post("/progress", { turnId }));
    const unsettled = yield* Effect.forkChild(progress);
    yield* Queue.take(reads);
    yield* turns.advance(heldReadMs - 1);

    expect(unsettled.pollUnsafe()).toBeUndefined();

    yield* turns.advance(1);

    expect(yield* Fiber.join(unsettled)).toEqual({
      status: 202,
      body: { status: "processing", turnId },
    });

    const settling = yield* Effect.forkChild(progress);
    yield* Queue.take(reads);
    yield* turns.control("release");
    yield* Fiber.join(running);

    expect(yield* Fiber.join(settling)).toMatchObject({
      status: 202,
      body: { turnId, text: "Listo." },
    });
  })
);

it.effect("interrupts a Turn once when its alarm was lost and its deadline passed", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.start();
    yield* native(() => turns.user.storage.deleteAlarm());
    yield* turns.advance(executionWindowMs);

    const checked = Effect.gen(function* () {
      yield* native(() => turns.user.fetch(ownerCheckUrl, { method: "POST" }));
      const due = yield* native(() => turns.user.storage.getAlarm());

      if (due !== null && due <= turnInstant + executionWindowMs) yield* turns.runAlarm;
    });

    yield* checked;
    yield* checked;
    yield* checked;

    expect(states(turns)).toEqual([{ state: "interrupted", ...unanswered }]);
    expect(entries(turns)).toEqual(tags("UserTranscriptEntry", "InterruptedTurnTranscriptEntry"));
    expect(turns.modelRequests).toHaveLength(0);
  })
);

const fixture = (path: string): string => "https://fixture.invalid/" + path;

type Journey = Effect.Success<ReturnType<typeof journey>>;

const disconnected = Effect.fn(function* (
  { provider, user }: Journey,
  path: "admission" | "progress",
  input: Schema.Json
) {
  const signal = (owner: typeof user, name: string): Effect.Effect<unknown> =>
    native(() => owner.fetch(fixture(name)));

  yield* signal(user, "pause-" + path);

  const abandoned = yield* Effect.forkChild(
    native(() => provider.fetch(fixture("browser-" + path), { method: "POST", body: json(input) }))
  );

  yield* signal(user, "arrived");
  yield* signal(provider, "disconnect-browser");
  yield* signal(user, "disconnected");
  yield* signal(user, "resume");
  yield* signal(user, "resumed");

  expect((yield* Fiber.join(abandoned)).status).toBe(499);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("serves its User during a held Turn, then commits the confirmation it proposed", () =>
    Effect.gen(function* () {
      const { db, post, provider, start, proposal, now } = yield* journey();
      yield* native(() => provider.fetch(fixture("forget")));
      yield* native(() =>
        db.exec(
          "INSERT INTO memories(id,user_id,text,created_at_ms,updated_at_ms) VALUES('22460000-0000-4000-8000-000000000020',?,'Pago el día 5',?,?)",
          alice.user,
          now,
          now
        )
      );
      const turnId = yield* start();
      yield* native(() => provider.fetch(fixture("inference-held")));

      const during = {
        history: (yield* native(() => db.browser(0))).status,
        second: (yield* post("", { text: "Otra" })).status,
        foreign: (yield* post("/progress", { turnId }, bob)).status,
      };

      expect(during).toEqual({ history: 200, second: 409, foreign: 401 });

      yield* native(() => provider.fetch(fixture("release")));
      const review = yield* proposal(turnId);

      expect((yield* post("/delivery", { turnId, receipt: review.receipt })).status).toBe(200);

      const confirming = yield* post("", { text: review.confirmation?.command }).pipe(
        Effect.flatMap(body),
        Effect.flatMap(Schema.decodeUnknownEffect(AcceptedTurn))
      );

      expect((yield* proposal(confirming.turnId)).text).toBe(
        "Se confirmó y completó la operación."
      );
      expect(yield* native(() => db.exec("SELECT id FROM memories"))).toEqual([]);
    })
  );

  test.effect("commits a Compaction when the User store's own alarm runs the Turn", () =>
    Effect.gen(function* () {
      const { db, post, provider, user, start, proposal } = yield* journey();
      yield* native(() => provider.fetch(fixture("release")));
      const turnId = yield* start();
      const { receipt } = yield* proposal(turnId);
      yield* post("/delivery", { turnId, receipt });
      yield* native(() => db.exec(lengthenTranscript));

      const [{ last }] = yield* settledRows(
        user,
        "SELECT max(sequence) AS last FROM hosted_transcript"
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(LastSequence)));

      yield* proposal(yield* start());

      expect(
        yield* native(() =>
          db.exec(
            "SELECT compacted_text AS text,compacted_through AS through,(SELECT used FROM hosted_compaction_budgets) AS used,(SELECT min(sequence) FROM hosted_transcript) AS first FROM hosted_agent_sessions"
          )
        )
      ).toEqual([{ text: "Resumen anterior.", through: last, used: 1, first: last + 1 }]);
    })
  );

  test.effect("admits nothing when the browser disconnects before its User's transaction", () =>
    Effect.gen(function* () {
      const turns = yield* journey();
      yield* disconnected(turns, "admission", { text: "Consulta el saldo." });
      const provider = yield* native(() => turns.provider.fetch(fixture("waiting")));

      expect({ turns: yield* turns.state, entries: yield* turns.entries }).toEqual({
        turns: [],
        entries: [],
      });
      expect(yield* native(() => provider.json())).toEqual({ waiting: false, rounds: 0 });
    })
  );

  test.effect("acknowledges nothing when the browser aborts its progress poll", () =>
    Effect.gen(function* () {
      const turns = yield* journey();
      yield* native(() => turns.provider.fetch(fixture("release")));
      const turnId = yield* turns.start();
      yield* settledRows(turns.user, "SELECT 1 FROM hosted_turns WHERE state='proposed'");
      yield* disconnected(turns, "progress", { turnId });

      expect(yield* turns.state).toMatchObject([{ state: "proposed", receipt_value: null }]);

      yield* native(() => turns.db.exec("UPDATE hosted_turns SET deadline_ms=start_ms"));

      expect((yield* turns.post("/progress", { turnId })).status).toBe(503);
      expect(yield* turns.entries).toEqual(
        tags(
          "UserTranscriptEntry",
          "CanonicalToolCallEntry",
          "CanonicalToolResultEntry",
          "InterruptedTurnTranscriptEntry"
        )
      );
    })
  );
});
