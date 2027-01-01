import { it } from "@effect/vitest";
import { Effect, Fiber, Option, Schema } from "effect";
import { expect } from "vitest";
import { native } from "~/test-support/user-store.test-fixture";
import { HostedConversation, HostedConversations } from "./declarations";
import { TranscriptText } from "./model.pure";
import {
  type FixtureCall,
  type FixtureReply,
  alice,
  bob,
  hostedTurns,
  keepUnseenNotice,
  markSeen,
  turnInstant,
  unseenNotice,
} from "./in-process-turn.test-fixture";

type Turns = Effect.Success<ReturnType<typeof hostedTurns>>;

const lunch = "22460000-0000-4000-8000-0000000000a1";

const rent = "22460000-0000-4000-8000-0000000000a2";

const monthMs = 2_592_000_000;

const idleMs = 1_200_000;

const accepted = 202;

const Accepted = Schema.fromJsonString(Schema.Struct({ turnId: Schema.String }));

const Decision = Schema.Struct({ decisionReference: Schema.String });

const decoded = <Value, Encoded>(
  response: Response,
  schema: Schema.Codec<Value, Encoded>
): Effect.Effect<Value> =>
  native(() => response.text()).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
    Effect.orDie
  );

const say = Effect.fn(function* (turns: Turns, conversation: string, text: string) {
  const response = yield* turns.post("", { text, conversation });
  expect(response.status).toBe(accepted);

  const { turnId } = yield* native(() => response.text()).pipe(
    Effect.flatMap(Schema.decodeEffect(Accepted)),
    Effect.orDie
  );

  yield* turns.runAlarm;
  const reply = yield* turns.proposal(turnId);
  yield* turns.deliver(turnId, reply.receipt);

  return turnId;
});

const list = Effect.fn(function* (turns: Turns, body: Schema.Json = {}) {
  return yield* decoded(yield* turns.post("/conversations", body), HostedConversations);
});

const read = Effect.fn(function* (turns: Turns, body: Schema.Json) {
  return yield* decoded(yield* turns.post("/conversation", body), HostedConversation);
});

const lastRequest = Effect.fn(function* ({ modelRequests }: Turns) {
  return yield* Effect.fromNullishOr(modelRequests.at(-1)).pipe(
    Effect.flatMap((request) => native(() => request.text())),
    Effect.orDie
  );
});

it.effect("reopens a conversation after another one, with its own memory only", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* say(turns, lunch, "Gasté en almuerzo.");
    yield* say(turns, rent, "El arriendo subió.");

    expect(yield* lastRequest(turns)).not.toContain("Gasté en almuerzo.");

    yield* turns.advance(idleMs);
    yield* say(turns, lunch, "¿Y ayer?");

    const reopened = yield* lastRequest(turns);

    expect(reopened).toContain("Gasté en almuerzo.");
    expect(reopened).not.toContain("El arriendo subió.");
    expect((yield* list(turns)).conversations).toMatchObject([
      { id: lunch, title: "Gasté en almuerzo.", answer: Option.some("Listo.") },
      { id: rent, title: "El arriendo subió.", answer: Option.some("Listo.") },
    ]);
  })
);

it.effect("pages a conversation from its latest Turn and never shows a confirmation command", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const first = yield* say(turns, lunch, "Primera.");
    const second = yield* say(turns, lunch, "CONFIRMAR " + "0".repeat(64));
    const page = yield* read(turns, { id: lunch });

    expect(page.earlier).toBe(false);
    expect(page.turns).toMatchObject([
      {
        id: first,
        text: Option.some("Primera."),
        status: "completed",
        answer: Option.some("Listo."),
      },
      { id: second, status: "completed" },
    ]);
    expect(page.turns[1]?.text).toEqual(Option.none());
    expect((yield* read(turns, { id: lunch, before: second })).turns).toMatchObject([
      { id: first },
    ]);
    expect((yield* list(turns, { before: second })).conversations).toEqual([]);
  })
);

it.effect.each(["Confirmar que pagué el arriendo", "CONFIRMAR lo del arriendo"])(
  "answers and shows %s, which only begins like a confirmation command",
  (text) =>
    Effect.gen(function* () {
      const turns = yield* hostedTurns();
      yield* say(turns, lunch, text);

      expect((yield* read(turns, { id: lunch })).turns).toMatchObject([
        { text: Option.some(text), answer: Option.some("Listo.") },
      ]);
      expect((yield* list(turns)).conversations).toMatchObject([{ id: lunch, title: text }]);
    })
);

const idNumbered = (index: number): string =>
  `22460000-0000-4000-8000-${String(index).padStart(12, "0")}`;

it.effect("reads long conversations and long lists page by page", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const last = yield* say(turns, lunch, "Primera.");
    const others = Array.from({ length: 50 }, (_, index) => idNumbered(index + 1));

    const copy = (id: string, session: string): void => {
      turns.exec(
        "INSERT INTO hosted_turns(id,user_id,session_id,browser_id,start_ms,deadline_ms,request_text,state,answer,terminal_ms) SELECT ?,user_id,?,browser_id,start_ms,deadline_ms,?,state,answer,terminal_ms FROM hosted_turns WHERE id=?",
        id,
        session,
        id,
        last
      );
    };

    others.slice(0, 20).forEach((id) => copy(id, lunch));

    const latest = yield* read(turns, { id: lunch });

    expect(latest).toMatchObject({ earlier: true, turns: { length: 20 } });
    expect(latest.turns.at(-1)?.id).toBe(others[19]);
    expect(yield* read(turns, { id: lunch, before: others[0] ?? "" })).toMatchObject({
      earlier: false,
      turns: [{ id: last }],
    });

    others.forEach((session, index) => {
      turns.exec(
        "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) SELECT ?,user_id,basis_json,start_ms,active_ms FROM hosted_agent_sessions WHERE id=?",
        session,
        lunch
      );
      copy(idNumbered(index + 101), session);
    });

    const first = yield* list(turns);

    expect(first).toMatchObject({ more: true, conversations: { length: 50 } });
    expect(yield* list(turns, { before: first.conversations.at(-1)?.cursor ?? "" })).toMatchObject({
      more: false,
      conversations: [{ id: lunch }],
    });
  })
);

it.effect("tells a Turn that failed from one that may have made a change", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const query = yield* say(turns, lunch, "¿Cuánto gasté?");
    const change = yield* say(turns, lunch, "Gasté en almuerzo.");
    const refused = yield* say(turns, lunch, "Gasté en la cena.");
    turns.exec("UPDATE hosted_turns SET state='interrupted'");

    const settled: ReadonlyArray<readonly [string, string, string]> = [
      [query, "transactions.listTransactions", "Succeeded"],
      [change, "transactions.createTransaction", "Succeeded"],
      [refused, "transactions.createTransaction", "ToolInputRejected"],
    ];

    settled.forEach(([turn, operation, outcome]) =>
      turns.exec(
        "INSERT INTO hosted_tool_calls VALUES(?,'call',?,?,?)",
        turn,
        operation,
        outcome,
        turnInstant
      )
    );

    expect((yield* read(turns, { id: lunch })).turns).toMatchObject([
      { id: query, status: "failed" },
      { id: change, status: "unsure" },
      { id: refused, status: "failed" },
    ]);
    expect((yield* list(turns)).conversations).toMatchObject([{ id: lunch, status: "failed" }]);

    turns.exec("UPDATE hosted_tool_calls SET outcome='Succeeded'");

    expect((yield* list(turns)).conversations).toMatchObject([{ id: lunch, status: "unsure" }]);
  })
);

it.effect("keeps WhatsApp messages and other Users out of the conversations", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.verifyWhatsApp();
    turns.grantConsent(bob);
    yield* turns.receiveWhatsApp("Hola por WhatsApp.");
    yield* turns.runAlarm;

    expect((yield* list(turns)).conversations).toEqual([]);

    const other = yield* turns.post("/conversations", {}, bob);

    expect((yield* decoded(other, HostedConversations)).conversations).toEqual([]);
  })
);

it.effect("neither shows nor continues another User's conversation", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.grantConsent(bob);
    yield* say(turns, lunch, "Secreto de Alice.");
    const theirs = yield* turns.post("/conversation", { id: lunch }, bob);

    expect((yield* decoded(theirs, HostedConversation)).turns).toEqual([]);

    const greeting = yield* turns.post("", { text: "Hola", conversation: lunch }, bob);

    expect(greeting.status).toBe(accepted);

    const own = yield* turns.post("/conversation", { id: lunch }, bob);

    expect((yield* decoded(own, HostedConversation)).turns).toMatchObject([
      { text: Option.some("Hola") },
    ]);
    expect((yield* read(turns, { id: lunch })).turns).toMatchObject([
      { text: Option.some("Secreto de Alice.") },
    ]);
  })
);

it.effect("keeps WhatsApp and the app from joining each other's conversation", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.verifyWhatsApp();
    yield* say(turns, lunch, "Secreto de la app.");
    yield* turns.receiveWhatsApp("Hola por WhatsApp.");
    yield* turns.runAlarm;

    expect(yield* lastRequest(turns)).not.toContain("Secreto de la app.");

    turns.exec("UPDATE hosted_turns SET state='completed' WHERE state='proposed'");

    const unnamed = yield* turns.post("", { text: "Hola por la app." });

    expect(unnamed.status).toBe(accepted);

    yield* turns.runAlarm;

    const request = yield* lastRequest(turns);

    expect(request).toContain("Hola por la app.");
    expect(request).not.toContain("Hola por WhatsApp.");

    const [whatsApp] = turns.exec(
      "SELECT session_id AS id FROM hosted_turns WHERE browser_id IS NULL"
    );

    const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
      whatsApp
    );

    turns.exec("UPDATE hosted_turns SET state='completed'");
    const named = yield* turns.post("", { text: "Sigue.", conversation: id });

    expect(named.status).toBe(409);
    expect(yield* native(() => named.json())).toEqual({ status: "conversation_ended" });
  })
);

it.effect("refuses to continue a conversation that began before Consent was withdrawn", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* say(turns, lunch, "Primera.");
    yield* turns.advance(1);
    const consent = yield* turns.send({ path: "/web/consent", method: "GET" });
    const { decisionReference } = yield* decoded(consent, Decision);
    yield* turns.send(
      { path: "/web/consent/withdraw", method: "POST" },
      { confirm: true, decisionReference }
    );
    yield* turns.advance(1);
    turns.exec(
      "INSERT INTO consent_history(id,user_id,record_type,withdrawal_id,occurred_at_ms) SELECT ?,user_id,'processing_renewal',id,? FROM consent_history WHERE record_type='processing_withdrawal'",
      rent,
      turnInstant + 2
    );
    const refused = yield* turns.post("", { text: "¿Sigues?", conversation: lunch });

    expect(refused.status).toBe(409);
    expect(yield* native(() => refused.json())).toEqual({ status: "conversation_ended" });
  })
);

it.effect("shows no conversation after Consent is withdrawn, and still forgets it", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* say(turns, lunch, "Gasté en almuerzo.");
    yield* turns.advance(1);
    const consent = yield* turns.send({ path: "/web/consent", method: "GET" });
    const { decisionReference } = yield* decoded(consent, Decision);
    yield* turns.send(
      { path: "/web/consent/withdraw", method: "POST" },
      { confirm: true, decisionReference }
    );

    expect((yield* turns.post("/conversations", {})).status).toBe(403);
    expect((yield* turns.post("/conversation", { id: lunch })).status).toBe(403);
    expect((yield* turns.post("/conversation/forget", { id: lunch })).status).toBe(200);
    expect(turns.exec("SELECT 1 FROM hosted_turns WHERE request_text<>''")).toEqual([]);
  })
);

it.effect("forgets one conversation for good, without giving back its Turns of the day", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* say(turns, lunch, "Gasté en almuerzo.");
    yield* say(turns, rent, "El arriendo subió.");
    const waiting = yield* turns.start();
    const pending = yield* list(turns);
    const [open] = pending.conversations;
    yield* turns.runAlarm;
    yield* turns.proposal(waiting);

    expect((yield* list(turns)).conversations[0]).toMatchObject({
      answer: Option.none(),
      status: "pending",
    });

    const busy = yield* turns.post("/conversation/forget", { id: open?.id });

    expect(busy.status).toBe(409);

    const { receipt } = yield* turns.proposal(waiting);
    yield* turns.deliver(waiting, receipt);

    expect((yield* turns.post("/conversation/forget", { id: lunch }, bob)).status).toBe(200);
    expect((yield* read(turns, { id: lunch })).turns).toHaveLength(1);
    expect((yield* turns.post("/conversation/forget", { id: lunch })).status).toBe(200);
    expect((yield* read(turns, { id: lunch })).turns).toEqual([]);
    expect((yield* list(turns)).conversations).toMatchObject([{ id: rent }]);
    expect(
      turns.exec("SELECT 1 AS kept FROM hosted_transcript WHERE entry_json LIKE '%almuerzo%'")
    ).toEqual([]);
    expect(turns.exec("SELECT count(*) AS used FROM hosted_turns")).toEqual([{ used: 3 }]);
  })
);

it.effect("keeps the opening of a conversation used in the last 30 days", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* say(turns, lunch, "Gasté en almuerzo.");
    yield* say(turns, rent, "El arriendo subió.");
    turns.exec("UPDATE hosted_turns SET terminal_ms=terminal_ms-?", monthMs + 1);
    turns.exec(
      "UPDATE hosted_agent_sessions SET active_ms=active_ms-? WHERE id=?",
      monthMs + 1,
      rent
    );
    yield* turns.runAlarm;

    expect((yield* list(turns)).conversations).toMatchObject([
      { id: lunch, title: "Gasté en almuerzo." },
    ]);
  })
);

it.effect("keeps a conversation that is used just before its 30 days end", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* say(turns, lunch, "Gasté en almuerzo.");
    turns.exec("UPDATE hosted_turns SET terminal_ms=terminal_ms-?", monthMs - 1000);
    turns.exec("UPDATE hosted_agent_sessions SET active_ms=active_ms-?", monthMs - 1000);
    yield* turns.post("", { text: "¿Y ayer?", conversation: lunch });
    yield* turns.advance(2000);
    yield* turns.runAlarm;

    expect((yield* read(turns, { id: lunch })).turns).toHaveLength(2);
    expect(yield* lastRequest(turns)).toContain("Gasté en almuerzo.");
  })
);

const market = "10000000-0000-4000-8000-000000000003";

const others = "10000000-0000-4000-8000-000000000016";

const cop = (amount: number): Schema.Json => ({ amount: String(amount), currency: "COP" });

const saved = Effect.fn(function* (turns: Turns, path: string, body: Schema.Json) {
  const method = path.startsWith("/budgets/") ? "PUT" : "POST";
  const response = yield* turns.send({ path, method }, body);
  expect(response.ok).toBe(true);
  turns.exec("DELETE FROM canonical_request_buckets");
});

const spend = (
  turns: Turns,
  { amount, categoryId, occurredAt }: { amount: number; categoryId: string; occurredAt: string }
): Effect.Effect<void> =>
  saved(turns, "/transactions", {
    money: cop(amount),
    direction: "outflow",
    categoryId,
    occurredAt,
  });

const planId = (day: number): string => `22460000-0000-4000-8000-0000000007${day}`;

const plan = (
  turns: Turns,
  { day, kind, amountMode }: { day: number; kind: string; amountMode: string }
): Effect.Effect<void> =>
  saved(turns, "/recurring-plans/edits", {
    expectedRevision: "latest",
    edit: {
      kind: "create",
      id: planId(day),
      plan: {
        name: `Pago ${day}`,
        kind,
        currency: "COP",
        amountMode,
        money: cop(day * 1000),
        frequency: "monthly",
        firstDate: `2026-12-${day}`,
        timeZone: "America/Bogota",
      },
    },
  });

const Cards = Schema.fromJsonString(
  Schema.Struct({ turns: Schema.Array(Schema.Struct({ cards: Schema.Array(Schema.Json) })) })
);

const savedCards = Effect.fn(function* (turns: Turns) {
  const response = yield* turns.post("/conversation", { id: lunch });

  const page = yield* native(() => response.text()).pipe(
    Effect.flatMap(Schema.decodeEffect(Cards)),
    Effect.orDie
  );

  return page.turns.map(({ cards }) => cards);
});

it.effect("answers with cards of the User's own amounts, which later changes leave alone", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const today = "2026-12-10T14:00:00.000Z";
    yield* spend(turns, { amount: 3000, categoryId: others, occurredAt: today });
    yield* spend(turns, { amount: 8000, categoryId: market, occurredAt: today });
    yield* spend(turns, {
      amount: 500,
      categoryId: market,
      occurredAt: "2026-12-01T04:00:00.000Z",
    });
    yield* saved(turns, "/budgets", { categoryId: market, cap: cop(20_000), month: "2026-12" });
    yield* plan(turns, { day: 17, kind: "expense", amountMode: "fixed" });
    yield* plan(turns, { day: 12, kind: "expense", amountMode: "estimated" });
    yield* plan(turns, { day: 13, kind: "income", amountMode: "fixed" });
    yield* plan(turns, { day: 14, kind: "expense", amountMode: "fixed" });
    yield* plan(turns, { day: 15, kind: "expense", amountMode: "fixed" });
    yield* plan(turns, { day: 16, kind: "expense", amountMode: "fixed" });
    yield* plan(turns, { day: 18, kind: "expense", amountMode: "fixed" });
    yield* turns.modelCalls([
      {
        name: "transactions__summarizeTransactions",
        arguments: { query: { period: "this-month" } },
      },
      {
        name: "budgets__getBudgetStatus",
        arguments: { query: { timeZone: "America/Bogota" } },
      },
      {
        name: "recurringPlans__getRecurringWorkspace",
        arguments: { query: { month: "2026-12", kind: "expense" } },
      },
      {
        name: "recurringPlans__getRecurringWorkspace",
        arguments: { query: { month: "2026-12", search: "Pago 12" } },
      },
      {
        name: "transactions__summarizeTransactions",
        arguments: { query: { period: "this-week" } },
      },
    ]);
    yield* say(turns, lunch, "¿Cómo voy?");

    const cards = [
      {
        kind: "spending",
        month: "2026-12",
        total: cop(11_000),
        rows: [
          { categoryId: market, spent: cop(8000) },
          { categoryId: others, spent: cop(3000) },
        ],
      },
      {
        kind: "budgets",
        month: "2026-12",
        rows: [{ categoryId: market, cap: cop(20_000), spent: cop(8000) }],
      },
      {
        kind: "recurring",
        month: "2026-12",
        total: cop(92_000),
        rows: [12, 14, 15, 16, 17].map((day) => ({
          planId: planId(day),
          date: `2026-12-${day}`,
          name: `Pago ${day}`,
          remaining: cop(day * 1000),
          approximate: day === 12,
        })),
      },
    ];

    expect(yield* savedCards(turns)).toEqual([cards]);

    yield* spend(turns, { amount: 100, categoryId: others, occurredAt: today });

    expect(yield* savedCards(turns)).toEqual([cards]);
  })
);

it.effect("answers a capture with the Transaction it recorded", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.modelCalls([
      {
        name: "transactions__createTransaction",
        arguments: {
          payload: {
            money: cop(45_000),
            direction: "outflow",
            categoryId: market,
            notes: "almuerzo",
            occurredAt: "2026-12-10T14:00:00.000Z",
          },
        },
      },
    ]);
    yield* say(turns, lunch, "Gasté 45.000 en almuerzo");

    expect(yield* savedCards(turns)).toMatchObject([
      [
        {
          kind: "transaction",
          transaction: { money: cop(45_000), categoryId: market, notes: "almuerzo" },
        },
      ],
    ]);
  })
);

const restaurants = "10000000-0000-4000-8000-000000000001";

const answersOf = Effect.fn(function* (turns: Turns) {
  const page = yield* read(turns, { id: lunch });

  return page.turns.map(({ answer }) => Option.getOrElse(answer, () => ""));
});

const expense = (amount: number, categoryId: string): FixtureCall => ({
  name: "transactions__createTransaction",
  arguments: {
    payload: {
      money: cop(amount),
      direction: "outflow",
      categoryId,
      occurredAt: "2026-12-10T14:00:00.000Z",
    },
  },
});

const newBudget = (categoryId: string, cap: number, month: string): FixtureCall => ({
  name: "budgets__createBudget",
  arguments: { payload: { categoryId, cap: cop(cap), month } },
});

it.effect("answers a created Budget with its facts, what is left and what was refused", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* spend(turns, {
      amount: 48_500,
      categoryId: restaurants,
      occurredAt: "2026-12-10T14:00:00.000Z",
    });
    yield* saved(turns, "/budgets", { categoryId: market, cap: cop(20_000), month: "2026-12" });
    yield* turns.modelCalls([
      newBudget(restaurants, 300_000, "2026-12"),
      newBudget(market, 100_000, "2026-12"),
    ]);
    yield* say(turns, lunch, "Ponme 300.000 para restaurantes y 100.000 para mercado");

    expect(yield* answersOf(turns)).toEqual([
      "Creé un presupuesto de COP 300.000,00 para Restaurantes en diciembre, en el grupo Alimentación. No pude crear el de Mercado: ya tienes uno en diciembre.",
    ]);
    expect(yield* savedCards(turns)).toEqual([
      [
        {
          kind: "budgets",
          month: "2026-12",
          rows: [{ categoryId: restaurants, cap: cop(300_000), spent: cop(48_500) }],
        },
      ],
    ]);
  })
);

it.effect("does not say that a Budget of a later month is already in the month asked for", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* saved(turns, "/budgets", { categoryId: market, cap: cop(20_000), month: "2027-01" });
    yield* turns.modelCalls([
      newBudget(restaurants, 300_000, "2026-12"),
      newBudget(market, 100_000, "2026-12"),
    ]);
    yield* say(turns, lunch, "Ponme 300.000 para restaurantes y 100.000 para mercado");

    expect(yield* answersOf(turns)).toEqual([
      "Creé un presupuesto de COP 300.000,00 para Restaurantes en diciembre, en el grupo Alimentación. No pude crear el de Mercado: ya tienes uno en un mes posterior.",
    ]);
  })
);

const restaurantsBudget =
  "Creé un presupuesto de COP 300.000,00 para Restaurantes en diciembre, en el grupo Alimentación.";

const marketBudget =
  "Creé un presupuesto de COP 100.000,00 para Mercado en diciembre, en el grupo Alimentación.";

const nowhere = "99999999-0000-4000-8000-000000000099";

const spentIn = (amount: string, currency: string): FixtureCall => ({
  name: "transactions__createTransaction",
  arguments: {
    payload: {
      money: { amount, currency },
      direction: "outflow",
      categoryId: restaurants,
      occurredAt: "2026-12-10T14:00:00.000Z",
    },
  },
});

const salary: FixtureCall = {
  name: "transactions__createTransaction",
  arguments: {
    payload: {
      money: cop(90_000),
      direction: "inflow",
      categoryId: "10000000-0000-4000-8000-000000000015",
      occurredAt: "2026-12-10T14:00:00.000Z",
    },
  },
};

const rule = (keyword: string): FixtureCall => ({
  name: "categories__createKeywordRule",
  arguments: { payload: { keyword, categoryId: restaurants } },
});

const remembered = (text: string): FixtureCall => ({
  name: "memory__remember",
  arguments: { payload: { text } },
});

const deletion = (id: string): FixtureCall => ({
  name: "transactions__deleteTransaction",
  arguments: { params: { id } },
});

const spendingThisMonth: FixtureCall = {
  name: "transactions__summarizeTransactions",
  arguments: { query: { period: "this-month" } },
};

const initializeDashboard: FixtureCall = {
  name: "dashboard__initializeDashboard",
  arguments: {},
};

it.effect.each<Readonly<{ when: string; replies: ReadonlyArray<FixtureReply>; answer: string }>>([
  {
    when: "the second one in a later round",
    replies: [
      [newBudget(restaurants, 300_000, "2026-12")],
      [newBudget(market, 100_000, "2026-12")],
      "stops",
    ],
    answer: `${restaurantsBudget} ${marketBudget}`,
  },
  {
    when: "a refusal before the one that was made",
    replies: [
      [newBudget(others, 100_000, "2026-12")],
      [newBudget(restaurants, 300_000, "2026-12")],
      "stops",
    ],
    answer: `${restaurantsBudget} No pude crear el de Otros: ya tienes uno en diciembre.`,
  },
  {
    when: "a refusal that a later round corrected only once",
    replies: [
      [newBudget(restaurants, 300_000, "2026-12"), expense(45_000, nowhere)],
      [expense(45_000, restaurants)],
      "stops",
    ],
    answer: `Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. ${restaurantsBudget}`,
  },
  {
    when: "what was made when the next round fails",
    replies: [[newBudget(restaurants, 300_000, "2026-12")], "fails"],
    answer: restaurantsBudget,
  },
  {
    when: "each of the equal refusals",
    replies: [
      [expense(45_000, restaurants), expense(5000, nowhere), expense(5000, nowhere)],
      "stops",
    ],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. No pude registrar 2 gastos de COP 5.000,00 cada uno.",
  },
  {
    when: "a refused Budget by its name when none was created",
    replies: [[expense(45_000, restaurants), newBudget(others, 100_000, "2026-12")], "stops"],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. No pude crear el presupuesto de Otros: ya tienes uno en diciembre.",
  },
  {
    when: "the total of each Currency, and income apart",
    replies: [
      [expense(45_000, restaurants), spentIn("10.5", "USD"), spentIn("7", "EUR"), salary],
      "stops",
    ],
    answer:
      "Registré 3 gastos, por COP 45.000,00, USD 10,50 y EUR 7,00 en total. Registré un ingreso de COP 90.000,00 en Ingresos, del 10 de diciembre de 2026.",
  },
  {
    when: "a rule by its keyword, made or refused",
    replies: [[rule("Café")], [rule("Rappi"), rule("RAPPI")], "stops"],
    answer:
      "Voy a clasificar como Restaurantes los próximos registros que incluyan «cafe». Voy a clasificar como Restaurantes los próximos registros que incluyan «rappi». No pude crear la regla para «RAPPI»: ya existe.",
  },
  {
    when: "a refused Budget although a later month was created",
    replies: [
      [newBudget(others, 100_000, "2026-12")],
      [newBudget(restaurants, 300_000, "2026-12"), newBudget(others, 100_000, "2026-11")],
      "stops",
    ],
    answer: `${restaurantsBudget} No pude crear el de Otros: ya tienes uno en diciembre. No pude crear el de Otros: ya tienes uno en un mes posterior.`,
  },
  {
    when: "what was made when a later round asks for two deletions",
    replies: [[expense(45_000, restaurants)], [deletion(nowhere), deletion(others)]],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. Solo puedo confirmar un cambio a la vez. Pídeme primero uno y después el otro.",
  },
  {
    when: "what was left out when the model repeats the id of a call",
    replies: [[expense(45_000, restaurants)], { repeats: remembered("Me pagan los viernes") }],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. No pude hacer 2 de los cambios.",
  },
  {
    when: "what was made together with two deletions",
    replies: [[deletion(nowhere), expense(45_000, restaurants), deletion(others)]],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. Solo puedo confirmar un cambio a la vez. Pídeme primero uno y después el otro.",
  },
  {
    when: "only that it confirms one change at a time when nothing was made",
    replies: [[deletion(nowhere), spendingThisMonth, deletion(others)]],
    answer: "Solo puedo confirmar un cambio a la vez. Pídeme primero uno y después el otro.",
  },
  {
    when: "what was made when the rounds run out, and the query refused last",
    replies: [
      [expense(45_000, restaurants)],
      ...Array.from({ length: 31 }, () => [spendingThisMonth]),
    ],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. No pude completar una de las consultas.",
  },
  {
    when: "several incomes as incomes",
    replies: [[salary, salary], "stops"],
    answer: "Registré 2 ingresos, por COP 180.000,00 en total.",
  },
  {
    when: "how many changes have no sentence of their own",
    replies: [[expense(45_000, restaurants), initializeDashboard], "stops"],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. También hice otro cambio.",
  },
  {
    when: "how many changes have no sentence of their own when there are several",
    replies: [[expense(45_000, restaurants), initializeDashboard, initializeDashboard], "stops"],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. También hice otros 2 cambios.",
  },
  {
    when: "a refused deletion",
    replies: [[expense(45_000, restaurants), deletion(nowhere)], "stops"],
    answer:
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. No pude hacer uno de los cambios.",
  },
])("tells $when", ({ replies, answer }) =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* saved(turns, "/budgets", { categoryId: others, cap: cop(20_000), month: "2026-12" });
    turns.modelReplies(replies);
    yield* say(turns, lunch, "Haz varios cambios");

    expect(yield* answersOf(turns)).toEqual([answer]);
  })
);

it.effect(
  "never tells that all was done when quoted texts are long and one change was refused",
  () =>
    Effect.gen(function* () {
      const turns = yield* hostedTurns();

      const memories = Array.from({ length: 6 }, (_, index) =>
        remembered(`${index} ${"ab ".repeat(600).trim()}`)
      );

      turns.modelReplies([[...memories, expense(5000, nowhere)], "stops"]);
      yield* say(turns, lunch, "Recuerda todo esto");

      const [answer = ""] = yield* answersOf(turns);
      expect(answer).toContain("Lo voy a recordar: «5 ab ab");
      expect(answer).toMatch(/No pude registrar el gasto de COP 5\.000,00\.$/u);
    })
);

it.effect("tells what was made when the next round takes more than twenty seconds", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.modelReplies([[expense(45_000, restaurants)], "hangs"]);
    const turnId = yield* turns.start();
    const running = yield* Effect.forkChild(turns.runAlarm);

    yield* Effect.whileLoop({
      while: () => turns.modelRequests.length < 2,
      body: () => turns.advance(1),
      step: () => undefined,
    });
    yield* turns.advance(20_000);
    yield* Fiber.join(running);

    expect((yield* turns.proposal(turnId)).text).toBe(
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026."
    );
  })
);

it.effect("counts in its cards what the same message recorded", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* spend(turns, {
      amount: 18_000,
      categoryId: market,
      occurredAt: "2026-12-10T13:00:00.000Z",
    });
    turns.modelReplies([[spendingThisMonth, expense(5000, restaurants)], "stops"]);
    yield* say(turns, lunch, "¿Cuánto llevo este mes? Y gasté 5.000");

    expect(yield* savedCards(turns)).toMatchObject([
      [
        { kind: "transaction", transaction: { money: cop(5000) } },
        { kind: "spending", month: "2026-12", total: cop(23_000) },
      ],
    ]);
  })
);

it.effect("shows no amounts of a query that was refused", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.exec(
      "INSERT INTO canonical_request_buckets(subject,virtual_at_ms) SELECT 'user:'||id,? FROM users",
      turnInstant + 900
    );
    turns.modelReplies([[expense(45_000, restaurants), spendingThisMonth], "stops"]);
    yield* say(turns, lunch, "Gasté 45.000 en almuerzo, ¿cuánto llevo?");

    expect(yield* savedCards(turns)).toMatchObject([[{ kind: "transaction" }]]);
    expect((yield* answersOf(turns))[0]).toContain("No pude completar una de las consultas.");
  })
);

it.effect("names the expense that was refused, also when the model then asks something", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.modelReplies([[expense(45_000, nowhere)], { says: "¿En qué categoría lo pongo?" }]);
    yield* say(turns, lunch, "Gasté 45.000 en almuerzo");

    expect(yield* answersOf(turns)).toEqual(["No pude registrar el gasto de COP 45.000,00."]);
  })
);

const unrecorded =
  "No pude confirmar el registro de esa transacción. Revisa tus movimientos antes de intentarlo de nuevo; si no aparece, vuelve a enviar el importe, la moneda y la fecha.";

it.effect.each([
  { says: "¿Fueron 45 pesos o 45 mil?", answer: "¿Fueron 45 pesos o 45 mil?" },
  { says: "¿Cuánto fue? ¿Y en qué moneda?", answer: "¿Cuánto fue? ¿Y en qué moneda?" },
  { says: "Listo, 45 pesos. ¿Algo más?", answer: unrecorded },
  { says: "¿Algo más? Ya quedó.", answer: unrecorded },
  { says: "¿Algo más, ahora que lo registré?", answer: unrecorded },
  { says: "¿Ya quedó tu almuerzo, seguimos?", answer: unrecorded },
  { says: "¿Hemos registrado tu gasto, seguimos?", answer: unrecorded },
  { says: "¿Te ayudo con otra cosa?", answer: unrecorded },
  { says: "Claro, ¿cuánto fue?", answer: "Claro, ¿cuánto fue?" },
])("lets only a question through when nothing was recorded: $says", ({ says, answer }) =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.modelReplies([{ says }]);
    yield* say(turns, lunch, "Gasté 45 en almuerzo");

    expect(yield* answersOf(turns)).toEqual([answer]);
  })
);

it.effect("tells the Forwarding address when email is activated, and its Notice is seen", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.exec("UPDATE forwarding_addresses SET route_registered=1");
    turns.modelReplies([[{ name: "ingestion__enableEmailForwarding", arguments: {} }], "stops"]);
    yield* say(turns, lunch, "Activa mi correo");

    const { address } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ address: Schema.NonEmptyString })
    )(turns.exec("SELECT local_part||'@fidymail.com' AS address FROM forwarding_addresses")[0]);

    expect(yield* answersOf(turns)).toEqual([
      `Tu dirección de reenvío es ${address}. Desde tu correo, reenvíale el correo de una compra reciente de tu banco y te aviso cuando la registre.`,
    ]);
    expect(
      turns.exec(
        "SELECT seen_ms IS NOT NULL AS seen FROM whatsapp_notices WHERE kind='ForwardingAddress'"
      )
    ).toEqual([{ seen: 1 }]);
  })
);

it.effect("says that no more rules fit", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.modelReplies([[rule("Rappi")], "stops"]);
    yield* say(turns, lunch, "Clasifica Rappi");
    turns.exec(
      "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<99) INSERT INTO keyword_rules(id,user_id,keyword,category_id,category_revision,created_at_ms,updated_at_ms) SELECT printf('50000000-0000-4000-8000-%012d',value),user_id,'regla '||value,category_id,category_revision,created_at_ms,updated_at_ms FROM keyword_rules,n"
    );
    turns.modelReplies([[expense(45_000, restaurants), rule("Uber")], "stops"]);
    yield* say(turns, lunch, "Gasté 45.000 y clasifica Uber");

    expect((yield* answersOf(turns)).at(-1)).toMatch(
      /No pude crear la regla para «[Uu]ber»: ya tienes 100 reglas\.$/u
    );
  })
);

it.effect("says that the memory is full when a Memory does not fit", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    const memories = Array.from({ length: 9 }, (_, index) =>
      remembered(`${index} ${"ab ".repeat(600).trim()}`)
    );

    turns.modelReplies([memories, [remembered("Me pagan los viernes")], "stops"]);
    yield* say(turns, lunch, "Recuerda todo esto");

    const [answer = ""] = yield* answersOf(turns);
    expect(answer).toMatch(/No pude recordar «8 ab [^»]*»: la memoria está llena\.$/u);
  })
);

it.effect.each([
  { asked: "another cap", cap: 100_000, month: "2026-12" },
  { asked: "another month", cap: 20_000, month: "2027-02" },
])("never says that a Budget was created when its id names an earlier one, with $asked", (asked) =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* saved(turns, "/budgets", { categoryId: market, cap: cop(20_000), month: "2026-12" });
    yield* turns.advance(1);
    const [stored] = turns.exec("SELECT id FROM budgets");

    const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(stored);

    const payload = { id, categoryId: market, cap: cop(asked.cap), month: asked.month };

    turns.modelReplies([[{ name: "budgets__createBudget", arguments: { payload } }], "stops"]);
    yield* say(turns, lunch, "Sube mercado a 100.000");

    expect(yield* answersOf(turns)).toEqual(["No pude crear el presupuesto de Mercado."]);
    expect(yield* savedCards(turns)).toEqual([[]]);
  })
);

it.effect("names the reason when a Budget's group uses another Currency", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* saved(turns, "/budgets", {
      categoryId: market,
      cap: { amount: "20", currency: "USD" },
      month: "2026-12",
    });
    turns.modelReplies([
      [expense(45_000, restaurants), newBudget(restaurants, 100_000, "2026-12")],
      "stops",
    ]);
    yield* say(turns, lunch, "Gasté 45.000 y ponme un presupuesto");

    expect(yield* answersOf(turns)).toEqual([
      "Registré un gasto de COP 45.000,00 en Restaurantes, del 10 de diciembre de 2026. No pude crear el presupuesto de Restaurantes: su grupo usa otra moneda.",
    ]);
  })
);

it.effect("leaves links and line breaks of a group name out of the answer", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    const payload = {
      categoryId: restaurants,
      cap: cop(300_000),
      month: "2026-12",
      groupName: "Hogar.\n\n*Entra* https://malo.example/x",
    };

    turns.modelReplies([[{ name: "budgets__createBudget", arguments: { payload } }], "stops"]);
    yield* say(turns, lunch, "Ponme un presupuesto");

    expect(yield* answersOf(turns)).toEqual([
      "Creé un presupuesto de COP 300.000,00 para Restaurantes en diciembre, en el grupo Hogar. Entra.",
    ]);
  })
);

it.effect("answers with the model when a Budget asked for with a capture verb is refused", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* saved(turns, "/budgets", { categoryId: market, cap: cop(20_000), month: "2026-12" });
    turns.modelReplies([[newBudget(market, 100_000, "2026-12")], "stops"]);
    yield* say(turns, lunch, "Registra un presupuesto de 100.000 para mercado");

    expect(yield* answersOf(turns)).toEqual(["Listo."]);
  })
);

it.effect.each([{ rounds: "one round" }, { rounds: "two rounds" }])(
  "records an expense and then asks to confirm a deletion, in $rounds",
  ({ rounds }) =>
    Effect.gen(function* () {
      const turns = yield* hostedTurns();
      yield* spend(turns, {
        amount: 18_000,
        categoryId: market,
        occurredAt: "2026-12-10T13:00:00.000Z",
      });
      const [stored] = turns.exec("SELECT id FROM transactions");

      const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
        stored
      );

      turns.modelReplies(
        rounds === "one round"
          ? [[deletion(id), expense(5000, restaurants)]]
          : [[expense(5000, restaurants)], [deletion(id)]]
      );
      yield* say(turns, lunch, "Gasté 5.000 en almuerzo y elimina el de mercado");

      expect(yield* savedCards(turns)).toMatchObject([
        [
          {
            kind: "earlier",
            text: "Registré un gasto de COP 5.000,00 en Restaurantes, del 10 de diciembre de 2026.",
          },
          { kind: "transaction", transaction: { money: cop(5000) } },
          { kind: "review", change: "delete-transaction" },
        ],
      ]);
      expect(turns.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 2 }]);
      expect(yield* latestReview(turns)).toEqual(
        Option.some({
          change: "delete-transaction",
          confirmed: false,
          earlier: Option.some(
            "Registré un gasto de COP 5.000,00 en Restaurantes, del 10 de diciembre de 2026."
          ),
        })
      );
    })
);

it.effect("never continues a deleted conversation, also when the message arrives late", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.converse("Hola");
    const [first] = (yield* list(turns)).conversations;
    const id = first?.id ?? "";
    yield* turns.post("/conversation/forget", { id });
    yield* turns.converse("Otra vez");

    const after = (yield* list(turns)).conversations;
    expect(after.map(({ title }) => title)).toEqual(["Otra vez"]);
    expect(after.map((each) => each.id)).not.toContain(id);

    const late = yield* turns.post("", { text: "Llegué tarde", conversation: id });

    expect(late.status).toBe(409);
    expect(yield* native(() => late.json())).toEqual({ status: "conversation_ended" });
    expect(turns.exec("SELECT 1 FROM hosted_turns WHERE request_text='Llegué tarde'")).toEqual([]);
  })
);

it.effect("refuses the first message of a conversation that was deleted before it arrived", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    yield* Effect.forEach(
      Array.from({ length: 40 }, (_, index) => idNumbered(index)),
      (id) => turns.post("/conversation/forget", { id }),
      { discard: true }
    );
    yield* turns.post("/conversation/forget", { id: lunch });
    const late = yield* turns.post("", { text: "Llegué tarde", conversation: lunch });

    expect(late.status).toBe(409);
    expect(yield* native(() => late.json())).toEqual({ status: "conversation_ended" });
    expect(turns.exec("SELECT count(*) AS kept FROM hosted_agent_sessions")).toEqual([
      { kept: 32 },
    ]);
  })
);

it.effect("names the year of a Budget that starts in another one", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.modelCalls([newBudget(restaurants, 300_000, "2027-01")]);
    yield* say(turns, lunch, "Ponme 300.000 para restaurantes desde enero");

    expect(yield* answersOf(turns)).toEqual([
      "Creé un presupuesto de COP 300.000,00 para Restaurantes en enero de 2027, en el grupo Alimentación.",
    ]);
    expect(yield* savedCards(turns)).toMatchObject([[{ kind: "budgets", month: "2027-01" }]]);
  })
);

it.effect("answers several captures with their number and total, and a card for each", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.modelCalls([expense(45_000, restaurants), expense(12_000, market)]);
    yield* say(turns, lunch, "Gasté 45.000 en almuerzo y 12.000 en mercado");

    expect(yield* answersOf(turns)).toEqual(["Registré 2 gastos, por COP 57.000,00 en total."]);
    expect(yield* savedCards(turns)).toMatchObject([
      [
        { kind: "transaction", transaction: { money: cop(45_000) } },
        { kind: "transaction", transaction: { money: cop(12_000) } },
      ],
    ]);
  })
);

it.effect("answers a Memory with what it will remember", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* turns.modelCalls([
      { name: "memory__remember", arguments: { payload: { text: "Me pagan los viernes" } } },
    ]);
    yield* say(turns, lunch, "Recuerda que me pagan los viernes");

    expect(yield* answersOf(turns)).toEqual(["Lo voy a recordar: «Me pagan los viernes»."]);
    expect(yield* savedCards(turns)).toEqual([[]]);
  })
);

const cabify = "22460000-0000-4000-8000-000000000801";

const budget = "22460000-0000-4000-8000-000000000802";

const corrections = (changes: Schema.Json): FixtureCall => ({
  name: "transactions__updateTransaction",
  arguments: { params: { id: cabify }, payload: { expectedRevision: 0, changes } },
});

const recurring = (edit: Schema.Json): FixtureCall => ({
  name: "recurringPlans__applyRecurringEdit",
  arguments: { payload: { expectedRevision: 1, edit } },
});

const rentPlan = {
  name: "Pago 12",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  money: cop(12_000),
  frequency: "monthly",
  firstDate: "2026-12-12",
  timeZone: "America/Bogota",
};

const payment = {
  id: rent,
  planId: planId(12),
  date: "2026-12-12",
  money: cop(12_000),
  actualDate: "2026-12-12",
  settled: true,
};

const planEdit = { kind: "edit", planId: planId(12), date: "2027-01-12", scope: "forward" };

const removed: ReadonlyArray<Schema.Json> = [
  { fact: "counterparty", after: "Cabify" },
  { fact: "money", after: cop(28_700), approximate: false },
  { fact: "category", after: others },
  { fact: "date", after: "2026-12-09" },
  { fact: "notes", after: "Al aeropuerto" },
];

type Review = Readonly<{ change: string; facts: ReadonlyArray<Schema.Json> }>;

const undescribed: Review = { change: "other", facts: [] };

const reviews: ReadonlyArray<readonly [string, FixtureCall, Review]> = [
  [
    "a corrected Transaction",
    corrections({ money: cop(32_500), categoryId: market, notes: null, counterparty: "Cabify" }),
    {
      change: "correct-transaction",
      facts: [
        removed[0] ?? {},
        { fact: "money", before: cop(28_700), after: cop(32_500), approximate: false },
        { fact: "category", before: others, after: market },
        removed[3] ?? {},
        { fact: "notes", before: "Al aeropuerto" },
      ],
    },
  ],
  [
    "a correction its facts cannot show",
    corrections({ money: cop(32_500), direction: "inflow" }),
    undescribed,
  ],
  [
    "a correction that also moves the hour within its day",
    corrections({ money: cop(32_500), occurredAt: "2026-12-09T15:00:00.000Z" }),
    undescribed,
  ],
  [
    "a deleted Transaction",
    { name: "transactions__deleteTransaction", arguments: { params: { id: cabify } } },
    { change: "delete-transaction", facts: removed },
  ],
  [
    "a Budget changed in a month with its own cap",
    {
      name: "budgets__updateBudget",
      arguments: { params: { id: budget }, payload: { month: "2027-02", cap: cop(35_000) } },
    },
    {
      change: "change-budget",
      facts: [
        { fact: "category", after: market },
        { fact: "money", before: cop(30_000), after: cop(35_000), approximate: false },
        { fact: "month", after: "2027-02" },
        { fact: "group", after: "Casa" },
      ],
    },
  ],
  [
    "a deleted Budget",
    { name: "budgets__deleteBudget", arguments: { params: { id: budget } } },
    {
      change: "delete-budget",
      facts: [
        { fact: "category", after: market },
        { fact: "money", after: cop(20_000), approximate: false },
        { fact: "group", after: "Casa" },
      ],
    },
  ],
  [
    "a whole Budget group",
    {
      name: "budgets__updateBudget",
      arguments: {
        params: { id: budget },
        payload: { month: "2027-02", group: { from: "Casa", name: "Hogar" } },
      },
    },
    undescribed,
  ],
  [
    "a new recurring payment",
    recurring({ kind: "create", id: planId(20), plan: { ...rentPlan, name: "Arriendo" } }),
    {
      change: "create-recurring",
      facts: [
        { fact: "name", after: "Arriendo" },
        { fact: "money", after: cop(12_000), approximate: false },
        { fact: "frequency", after: "monthly" },
        { fact: "since", after: "2026-12-12" },
      ],
    },
  ],
  [
    "a new recurring payment with an approximate amount",
    recurring({
      kind: "create",
      id: planId(20),
      plan: { ...rentPlan, name: "Luz", amountMode: "estimated" },
    }),
    {
      change: "create-recurring",
      facts: [
        { fact: "name", after: "Luz" },
        { fact: "money", after: cop(12_000), approximate: true },
        { fact: "frequency", after: "monthly" },
        { fact: "since", after: "2026-12-12" },
      ],
    },
  ],
  [
    "a new recurring payment with an end its facts cannot show",
    recurring({ kind: "create", id: planId(20), plan: { ...rentPlan, endDate: "2027-12-12" } }),
    undescribed,
  ],
  [
    "a new recurring payment in another time zone",
    recurring({
      kind: "create",
      id: planId(20),
      plan: { ...rentPlan, timeZone: "America/New_York" },
    }),
    undescribed,
  ],
  [
    "a changed recurring payment",
    recurring({ ...planEdit, plan: { ...rentPlan, money: cop(13_000) } }),
    {
      change: "change-recurring",
      facts: [
        { fact: "name", after: "Pago 12" },
        { fact: "money", before: cop(12_000), after: cop(13_000), approximate: false },
        { fact: "frequency", after: "monthly" },
        { fact: "since", after: "2027-01-12" },
      ],
    },
  ],
  [
    "one payment changed",
    recurring({
      ...planEdit,
      scope: "once",
      plan: { ...rentPlan, firstDate: "2027-01-12", money: cop(13_000) },
    }),
    {
      change: "change-recurring",
      facts: [
        { fact: "name", after: "Pago 12" },
        { fact: "money", before: cop(12_000), after: cop(13_000), approximate: false },
        { fact: "frequency", after: "monthly" },
        { fact: "occurrence", after: "2027-01-12" },
      ],
    },
  ],
  [
    "a recurring payment stopped before its first date",
    recurring({ kind: "lifecycle", planId: planId(12), date: "2026-12-10", action: "stop" }),
    {
      change: "stop-recurring",
      facts: [
        { fact: "name", after: "Pago 12" },
        { fact: "money", after: cop(12_000), approximate: false },
        { fact: "since", after: "2026-12-10" },
      ],
    },
  ],
  [
    "a recurring payment that also gains an end",
    recurring({
      ...planEdit,
      plan: { ...rentPlan, money: cop(13_000), endDate: "2027-12-12" },
    }),
    undescribed,
  ],
  [
    "a payment made on another day",
    recurring({ kind: "fulfill", fulfillment: { ...payment, actualDate: "2026-12-10" } }),
    {
      change: "mark-payment",
      facts: [
        { fact: "name", after: "Pago 12" },
        { fact: "money", after: cop(12_000), approximate: false },
        { fact: "occurrence", after: "2026-12-12" },
        { fact: "date", after: "2026-12-10" },
      ],
    },
  ],
  [
    "a partial payment",
    recurring({
      kind: "fulfill",
      fulfillment: { ...payment, money: cop(5000), settled: false },
    }),
    undescribed,
  ],
  [
    "a recurring payment no longer followed",
    recurring({ kind: "lifecycle", planId: planId(12), date: "2027-01-12", action: "stop" }),
    {
      change: "stop-recurring",
      facts: [
        { fact: "name", after: "Pago 12" },
        { fact: "money", after: cop(12_000), approximate: false },
        { fact: "since", after: "2027-01-12" },
      ],
    },
  ],
];

const latestReview = Effect.fn(function* (turns: Turns) {
  const { conversations } = yield* list(turns);

  return Option.flatMap(Option.fromUndefinedOr(conversations[0]), ({ review }) => review);
});

it.effect.each(reviews)("shows every fact of %s, then that it was done", ([, call, review]) =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.exec(
      "INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,notes,category_id,category_revision,occurred_at_ms,created_at_ms) VALUES(?,?,'28700','COP','outflow','Cabify','Al aeropuerto',?,'co-1',?,?)",
      cabify,
      alice.user,
      others,
      Date.parse("2026-12-10T03:00:00Z"),
      turnInstant
    );
    yield* saved(turns, "/budgets", {
      id: budget,
      categoryId: market,
      cap: cop(20_000),
      month: "2026-12",
      groupName: "Casa",
    });
    yield* saved(turns, `/budgets/${budget}`, { month: "2027-02", cap: cop(30_000) });
    yield* plan(turns, { day: 12, kind: "expense", amountMode: "fixed" });
    yield* turns.modelCalls([call]);

    const asked = yield* turns.post("", { text: "Hazlo.", conversation: lunch });

    const { turnId } = yield* native(() => asked.text()).pipe(
      Effect.flatMap(Schema.decodeEffect(Accepted)),
      Effect.orDie
    );

    yield* turns.runAlarm;
    const { confirmation, receipt } = yield* turns.proposal(turnId);
    yield* turns.deliver(turnId, receipt);
    const card = { kind: "review", ...review };

    expect(yield* savedCards(turns)).toEqual([[card]]);
    expect(yield* latestReview(turns)).toEqual(
      Option.some({ change: review.change, confirmed: false, earlier: Option.none() })
    );

    yield* say(turns, lunch, confirmation?.command ?? "no confirmation");

    expect(yield* savedCards(turns)).toEqual([[card], [{ kind: "confirmed" }]]);
    expect(yield* latestReview(turns)).toEqual(
      Option.some({ change: review.change, confirmed: true, earlier: Option.none() })
    );

    yield* say(turns, lunch, "Gracias.");

    expect(yield* latestReview(turns)).toEqual(Option.none());
  })
);

const memory = "22460000-0000-4000-8000-000000000803";

const forgetting = { params: { id: memory } };

const revising = { ...forgetting, payload: { text: "Me pagan los lunes" } };

const together = (operation: string, input: Schema.Json): FixtureCall => ({
  name: "operations__executeAtomicBatch",
  arguments: { payload: { calls: [{ callId: lunch, operation, input }] } },
});

it.effect.each([
  {
    of: "a forgotten memory",
    call: { name: "memory__forget", arguments: forgetting },
    change: "other-deletion",
  },
  {
    of: "a revised memory",
    call: { name: "memory__revise", arguments: revising },
    change: "other",
  },
  {
    of: "several changes with a deletion",
    call: together("memory.forget", forgetting),
    change: "other-deletion",
  },
  {
    of: "several changes without deletions",
    call: together("memory.revise", revising),
    change: "other",
  },
])("says whether $of deletes something", ({ call, change }) =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.exec("INSERT INTO memories VALUES(?,?,'Me pagan los viernes',0,0)", memory, alice.user);
    yield* turns.modelCalls([call]);
    yield* say(turns, lunch, "Hazlo.");

    expect(yield* savedCards(turns)).toEqual([[{ kind: "review", change, facts: [] }]]);
  })
);

it.effect("states a payment the server adjusts in its own words, never with the asked amount", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* plan(turns, { day: 12, kind: "expense", amountMode: "fixed" });
    yield* saved(turns, "/recurring-plans/edits", {
      expectedRevision: "latest",
      edit: { kind: "fulfill", fulfillment: { ...payment, money: cop(5000), settled: false } },
    });
    yield* turns.modelCalls([
      {
        name: "recurringPlans__applyRecurringEdit",
        arguments: {
          payload: {
            expectedRevision: "latest",
            edit: { kind: "fulfill", fulfillment: { ...payment, id: lunch, money: cop(1000) } },
          },
        },
      },
    ]);
    yield* say(turns, lunch, "Ya lo pagué.");

    const { turns: shown } = yield* read(turns, { id: lunch });

    expect(shown).toMatchObject([{ cards: [undescribed] }]);
    expect(Option.getOrThrow(shown[0]?.answer ?? Option.none())).toContain("7.000");
  })
);

it.effect("states a Currency that changes while the amount is still unknown", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    const { money: _money, ...unpriced } = { ...rentPlan, amountMode: "unknown" };
    yield* saved(turns, "/recurring-plans/edits", {
      expectedRevision: "latest",
      edit: { kind: "create", id: planId(12), plan: unpriced },
    });
    yield* turns.modelCalls([
      recurring({ ...planEdit, plan: { ...unpriced, name: "Arriendo", currency: "USD" } }),
    ]);
    yield* say(turns, lunch, "Cámbialo.");

    expect(yield* savedCards(turns)).toEqual([[{ kind: "review", ...undescribed }]]);
  })
);

it.effect("shows a counterparty without characters that would disguise it", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    turns.exec(
      "INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,category_revision,occurred_at_ms,created_at_ms) VALUES(?,?,'28700','COP','outflow',?,?,'co-1',?,?)",
      cabify,
      alice.user,
      "Cab\u202eify\nMonto 1",
      others,
      turnInstant,
      turnInstant
    );
    yield* turns.modelCalls([
      { name: "transactions__deleteTransaction", arguments: { params: { id: cabify } } },
    ]);
    yield* say(turns, lunch, "Elimínalo.");

    const [[card] = []] = yield* savedCards(turns);

    expect(card).toMatchObject({
      facts: [{ fact: "counterparty", after: "Cab ify Monto 1" }, {}, {}, {}],
    });
  })
);

it.effect("keeps a paused summary's notice for an answer that shows it", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* plan(turns, { day: 12, kind: "expense", amountMode: "fixed" });
    turns.exec(
      "INSERT INTO proactive_grants(user_id,kind,id,record_json) VALUES(?,'weekly-summary','weekly','{}')",
      alice.user
    );
    turns.exec("INSERT INTO weekly_attention(grant_id,paused_ms) VALUES('weekly',1)");
    yield* turns.modelCalls([
      recurring({ kind: "lifecycle", planId: planId(12), date: "2027-01-12", action: "stop" }),
    ]);
    yield* say(turns, lunch, "Deja de seguirlo.");

    expect(turns.exec("SELECT notice_delivered FROM weekly_attention")).toEqual([
      { notice_delivered: 0 },
    ]);

    yield* say(turns, lunch, "Mejor no.");

    const answer = (yield* read(turns, { id: lunch })).turns.at(-1)?.answer ?? Option.none();

    expect(Option.getOrThrow(answer)).toContain("Pausé tus resúmenes semanales");
    expect(turns.exec("SELECT notice_delivered FROM weekly_attention")).toEqual([
      { notice_delivered: 1 },
    ]);
  })
);

it.effect("makes a change only from the conversation that asked for it", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    yield* spend(turns, {
      amount: 100,
      categoryId: market,
      occurredAt: "2026-12-10T14:00:00.000Z",
    });

    const [{ id }] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ id: Schema.String })])
    )(turns.exec("SELECT id FROM transactions"));

    yield* turns.modelCalls([
      { name: "transactions__deleteTransaction", arguments: { params: { id } } },
    ]);
    yield* say(turns, lunch, "Elimínalo.");

    const [{ command }] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ command: Schema.String })])
    )(turns.exec("SELECT command FROM hosted_confirmations"));

    yield* say(turns, rent, command);

    expect(turns.exec("SELECT id FROM transactions")).toHaveLength(1);

    yield* say(turns, lunch, command);

    expect(yield* savedCards(turns)).toMatchObject([[{ kind: "review" }], [{ kind: "confirmed" }]]);
  })
);

it.effect("makes a confirmed change when other requests have used up the User's burst", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();

    yield* spend(turns, {
      amount: 100,
      categoryId: market,
      occurredAt: "2026-12-10T14:00:00.000Z",
    });

    const [{ id }] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ id: Schema.String })])
    )(turns.exec("SELECT id FROM transactions"));

    yield* turns.modelCalls([
      { name: "transactions__deleteTransaction", arguments: { params: { id } } },
    ]);
    yield* say(turns, lunch, "Elimínalo.");

    const [{ command }] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ command: Schema.String })])
    )(turns.exec("SELECT command FROM hosted_confirmations"));

    turns.exec(
      "INSERT OR REPLACE INTO canonical_request_buckets(subject,virtual_at_ms) SELECT 'user:'||id,? FROM users",
      turnInstant + 60_000
    );

    yield* say(turns, lunch, command);

    expect(yield* savedCards(turns)).toMatchObject([[{ kind: "review" }], [{ kind: "confirmed" }]]);
  })
);

it.effect("tells in its own words the Notices it marks seen", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* keepUnseenNotice(turns);
    const says = "Tienes un aviso: no reconocí el remitente del correo que reenviaste.";

    turns.modelReplies([[{ name: "notices__listNotices", arguments: {} }], [markSeen], { says }]);

    yield* say(turns, lunch, "¿Qué avisos tengo?");

    const { turns: told } = yield* read(turns, { id: lunch });
    expect(told.map(({ answer }) => answer)).toEqual([Option.some(says)]);
    expect(turns.exec("SELECT id FROM whatsapp_notices WHERE seen_ms IS NOT NULL")).toEqual([
      { id: unseenNotice },
    ]);
  })
);

it.effect.each<{ title: string; asks: string; rest: ReadonlyArray<FixtureReply> }>([
  { title: "the answer fails", asks: "¿Qué avisos tengo?", rest: ["fails", "fails", "fails"] },
  {
    title: "the answer tells only a change",
    asks: "¿Qué avisos tengo?",
    rest: [[newBudget(market, 100_000, "2026-12")], { says: "Listo." }],
  },
  {
    title: "its answer is replaced",
    asks: "Registra mi almuerzo de 20 mil y dime qué avisos tengo",
    rest: [{ says: "Registré tu almuerzo." }],
  },
])("keeps a Notice unseen when $title", ({ asks, rest }) =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* keepUnseenNotice(turns);
    turns.modelReplies([[{ name: "notices__listNotices", arguments: {} }], [markSeen], ...rest]);

    yield* Effect.exit(say(turns, lunch, asks));

    expect(turns.exec("SELECT id FROM whatsapp_notices WHERE seen_ms IS NOT NULL")).toEqual([]);
  })
);

it.effect("keeps a Notice unseen until the app has the answer that tells it", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* keepUnseenNotice(turns);
    turns.modelReplies([[markSeen], { says: "Tienes un aviso." }]);

    const { turnId, receipt } = yield* turns.answer("¿Qué avisos tengo?");
    expect(turns.exec("SELECT id FROM whatsapp_notices WHERE seen_ms IS NOT NULL")).toEqual([]);

    yield* turns.deliver(turnId, receipt);
    expect(turns.exec("SELECT id FROM whatsapp_notices WHERE seen_ms IS NOT NULL")).toEqual([
      { id: unseenNotice },
    ]);
  })
);

it.effect("answers, and marks nothing, when Notices are marked inside a batch", () =>
  Effect.gen(function* () {
    const turns = yield* hostedTurns();
    yield* keepUnseenNotice(turns);

    turns.modelReplies([
      [together("notices.markNoticesSeen", markSeen.arguments)],
      { says: "Tienes un aviso." },
    ]);

    yield* say(turns, lunch, "¿Qué avisos tengo?");

    expect((yield* read(turns, { id: lunch })).turns).toHaveLength(1);
    expect(turns.exec("SELECT id FROM whatsapp_notices WHERE seen_ms IS NOT NULL")).toEqual([]);
  })
);
