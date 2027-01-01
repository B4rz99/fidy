import { it } from "@effect/vitest";
import { Data, Effect, Fiber, Schema } from "effect";
import { expect } from "vitest";
import { native } from "~/test-support/user-store.test-fixture";
import { type FixtureCall, alice, hostedTurns, turnInstant } from "./in-process-turn.test-fixture";
import type { CanonicalToolOutcome, TranscriptEntry } from "./model.pure";

const EntryWire = Data.taggedEnum<typeof TranscriptEntry.Encoded>();

const OutcomeWire = Data.taggedEnum<typeof CanonicalToolOutcome.Encoded>();

type Entry = typeof TranscriptEntry.Encoded;

const dayMs = 86_400_000;

const idleMs = 900_000;

const requestRefillMs = 60_000;

const day = Date.parse("2026-12-10T05:00:00Z");

const nextDay = Date.parse("2026-12-11T05:00:00Z");

const firstSession = "24460000-0000-4000-8000-000000000001";

const secondSession = "24460000-0000-4000-8000-000000000002";

const longestText = 16_000;

const newSummary = "Resumen anterior.";

const earlier = { text: "Lo acordado antes.", through: 4 };

const uuid = (kind: string, position: number): string =>
  `24460000-0000-4000-${kind}-${String(position).padStart(12, "0")}`;

type SeededTurn = (identity: Readonly<{ id: string; turnId: string }>) => Entry;

const said =
  (text: string): SeededTurn =>
  (identity) =>
    EntryWire.UserTranscriptEntry({ ...identity, occurredAt: "2026-12-09T15:00:00.000Z", text });

const read =
  (characters: number): SeededTurn =>
  (identity) =>
    EntryWire.CanonicalToolResultEntry({
      ...identity,
      occurredAt: "2026-12-09T15:00:00.000Z",
      iteration: 1,
      toolCallId: "call-" + characters,
      operation: "memory.recall",
      outcome: OutcomeWire.Succeeded({ output: "a".repeat(characters) }),
    });

const repeated = (count: number, entry: SeededTurn): ReadonlyArray<SeededTurn> =>
  Array.from({ length: count }, () => entry);

const eightyEntries = Array.from({ length: 40 }, () => repeated(2, said("Hola")));

type Seeded = Readonly<{
  session: string;
  after: number;
  turns: ReadonlyArray<ReadonlyArray<SeededTurn>>;
  activeAt: number;
}>;

type Statement = readonly [sql: string, ...bindings: ReadonlyArray<string | number>];

const conversation = ({ session, after, turns, activeAt }: Seeded): ReadonlyArray<Statement> => {
  const entries = turns
    .flatMap((turn, index) =>
      turn.map((entry) => ({ entry, turnId: uuid("8000", after * 1000 + index) }))
    )
    .map(({ entry, turnId }, index) => {
      const sequence = after + index + 1;

      return [sequence, turnId, JSON.stringify(entry({ id: uuid("9000", sequence), turnId }))];
    });

  return [
    [
      "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms,compacted_text,compacted_through) VALUES(?,?,'{}',?,?,?,?)",
      session,
      alice.user,
      activeAt - dayMs,
      activeAt,
      earlier.text,
      after,
    ],
    [
      "INSERT INTO hosted_turns(id,user_id,session_id,browser_id,start_ms,deadline_ms,request_text,state,terminal_ms) SELECT value,?,?,?,?,?,'Hola','completed',? FROM json_each(?)",
      alice.user,
      session,
      alice.session,
      activeAt - dayMs,
      activeAt - dayMs,
      activeAt - dayMs,
      JSON.stringify([...new Set(entries.map(([, turnId]) => turnId))]),
    ],
    [
      "INSERT INTO hosted_transcript(sequence,session_id,turn_id,entry_json) SELECT value->>'$[0]',?,value->>'$[1]',value->>'$[2]' FROM json_each(?)",
      session,
      JSON.stringify(entries),
    ],
  ];
};

const quoted = (characters: number): string => `"${"a".repeat(characters)}"`;

const leftOut =
  '{"code":"tool_result_too_large","message":"The call succeeded. Its result was left out because the Turn is too large to send."}';

const page = (limit: number): FixtureCall => ({
  name: "transactions__listTransactions",
  arguments: { query: { limit: String(limit) } },
});

const transactionIds = JSON.stringify(
  Array.from({ length: 100 }, (_, index) => uuid("b000", index))
);

const outgrowingPages = Array.from({ length: 9 }, () => page(100));

const Calls = Schema.Struct({ calls: Schema.Int });

const CompactionMessages = Schema.Array(
  Schema.Struct({ role: Schema.String, content: Schema.NullOr(Schema.String) })
);

const longConversation = Effect.fn(function* (...seeded: ReadonlyArray<Seeded>) {
  const turns = yield* hostedTurns();

  const seed = (conversationSeed: Seeded): void => {
    for (const [sql, ...bindings] of conversation(conversationSeed)) turns.exec(sql, ...bindings);
  };

  const compaction = (mode: string): Effect.Effect<Response> =>
    native(() =>
      turns.provider.fetch("https://fixture.invalid/compaction", { method: "POST", body: mode })
    );

  const report = <Value, Encoded>(
    path: string,
    schema: Schema.Codec<Value, Encoded>
  ): Effect.Effect<Value> =>
    turns.control(path).pipe(
      Effect.flatMap((response) => native(() => response.json())),
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.orDie
    );

  const summary = (session = firstSession): ReadonlyArray<unknown> =>
    turns.exec(
      "SELECT compacted_text AS text,compacted_through AS through FROM hosted_agent_sessions WHERE id=?",
      session
    );

  const kept = (session = firstSession): ReadonlyArray<unknown> =>
    turns.exec(
      "SELECT sequence,entry_json FROM hosted_transcript WHERE session_id=? AND turn_id GLOB '24460000*' ORDER BY sequence",
      session
    );

  seeded.forEach(seed);

  return {
    ...turns,
    seed,
    compaction,
    summary,
    kept,
    calls: report("compaction", Calls).pipe(Effect.map(({ calls }) => calls)),
    messages: report("compaction-messages", CompactionMessages),
    attempts: (): ReadonlyArray<unknown> =>
      turns.exec("SELECT day_ms AS day,used FROM hosted_compaction_budgets ORDER BY day_ms"),
  };
});

const short = {
  session: firstSession,
  after: earlier.through,
  activeAt: turnInstant,
  turns: eightyEntries,
};

const later = { ...short, session: secondSession, after: 1000 };

it.effect("keeps the conversation and spends one attempt when Compaction output is invalid", () =>
  Effect.gen(function* () {
    const turns = yield* longConversation(short);
    const before = turns.kept();
    yield* turns.compaction("invalid");
    const reply = yield* turns.converse();

    expect(reply.text).toBe("Listo.");
    expect(before).toHaveLength(80);
    expect(turns.kept()).toStrictEqual(before);
    expect(turns.summary()).toStrictEqual([earlier]);
    expect(turns.attempts()).toStrictEqual([{ day, used: 1 }]);
    expect(yield* turns.calls).toBe(1);
  })
);

it.effect.each([
  {
    change: "an entry was replaced",
    sql: "UPDATE hosted_transcript SET entry_json=json_set(entry_json,'$.id','24460000-0000-4000-a000-000000000001') WHERE sequence=5",
  },
  {
    change: "another Compaction was retained",
    sql: "UPDATE hosted_agent_sessions SET compacted_text='Otro resumen.',compacted_through=3",
  },
])("discards a Compaction when $change while the model worked", ({ sql }) =>
  Effect.gen(function* () {
    const turns = yield* longConversation(short);
    yield* turns.compaction("held");
    const turnId = yield* turns.start();
    const running = yield* Effect.forkScoped(turns.runAlarm);
    yield* turns.compaction("await-held");
    turns.exec(sql);
    const changed = { summary: turns.summary(), kept: turns.kept() };
    yield* turns.compaction("release");
    yield* Fiber.join(running);

    expect((yield* turns.proposal(turnId)).text).toBe("Listo.");
    expect(changed.kept).toHaveLength(80);
    expect({ summary: turns.summary(), kept: turns.kept() }).toStrictEqual(changed);
  })
);

it.effect("shares three Compaction attempts a day in Bogotá between Sessions", () =>
  Effect.gen(function* () {
    const turns = yield* longConversation(short);
    yield* turns.compaction("invalid");
    yield* turns.converse();
    yield* turns.converse();
    turns.exec("UPDATE hosted_agent_sessions SET active_ms=?", turnInstant - idleMs);
    turns.seed(later);
    yield* turns.converse();
    expect(yield* turns.calls).toBe(3);
    yield* turns.compaction("valid");

    const wake = (): void => {
      turns.exec("UPDATE web_sessions SET idle_expires_at_ms=hard_expires_at_ms");
      turns.exec(
        "UPDATE hosted_agent_sessions SET active_ms=? WHERE id=?",
        nextDay - 1,
        secondSession
      );
    };

    yield* turns.advance(nextDay - turnInstant - 1);
    wake();
    expect((yield* turns.converse()).text).toBe("Listo.");
    expect(yield* turns.calls).toBe(3);
    expect(turns.attempts()).toStrictEqual([{ day, used: 3 }]);
    expect(turns.summary(secondSession)).toStrictEqual([{ text: earlier.text, through: 1000 }]);

    yield* turns.advance(1);
    yield* turns.converse();
    expect(yield* turns.calls).toBe(4);
    expect(turns.attempts()).toStrictEqual([
      { day, used: 3 },
      { day: nextDay, used: 1 },
    ]);
    expect(turns.summary()).toStrictEqual([earlier]);
    expect(turns.summary(secondSession)).toStrictEqual([{ text: newSummary, through: 1084 }]);
    expect(turns.kept(secondSession)).toStrictEqual([]);
  })
);

it.effect("keeps the CompactedConversation when the incorporated prefix cannot be removed", () =>
  Effect.gen(function* () {
    const turns = yield* longConversation(short);
    const before = turns.kept();
    turns.exec(
      "CREATE TRIGGER keep_entry BEFORE DELETE ON hosted_transcript WHEN OLD.sequence=40 BEGIN SELECT RAISE(IGNORE); END"
    );
    const reply = yield* turns.converse();

    expect(reply.text).toBe("Listo.");
    expect(yield* turns.calls).toBe(1);
    expect(turns.summary()).toStrictEqual([earlier]);
    expect(turns.kept()).toStrictEqual(before);
  })
);

it.effect(
  "spends no attempt on a Transcript that cannot be sent, and compacts a later Session",
  () =>
    Effect.gen(function* () {
      const turns = yield* longConversation({
        ...short,
        turns: [repeated(60, said("a".repeat(longestText)))],
      });

      expect((yield* turns.converse()).text).toBe("Listo.");
      expect(yield* turns.calls).toBe(0);
      expect(turns.attempts()).toStrictEqual([]);
      expect(turns.kept()).toHaveLength(60);

      turns.exec("UPDATE hosted_agent_sessions SET active_ms=?", turnInstant - idleMs);
      turns.seed(later);
      yield* turns.converse();
      expect(turns.attempts()).toStrictEqual([{ day, used: 1 }]);
      expect(turns.summary(secondSession)).toStrictEqual([{ text: newSummary, through: 1080 }]);
      expect(turns.kept(secondSession)).toStrictEqual([]);
    })
);

it.effect("compacts the most complete Turns that fit and leaves the rest for the next one", () =>
  Effect.gen(function* () {
    const entriesPerTurn = 15;

    const turns = yield* longConversation({
      ...short,
      turns: Array.from({ length: 5 }, () =>
        repeated(entriesPerTurn, said("a".repeat(longestText)))
      ),
    });

    const before = turns.kept();
    yield* turns.converse();
    expect(turns.summary()).toStrictEqual([{ text: newSummary, through: earlier.through + 45 }]);
    expect(turns.kept()).toStrictEqual(before.slice(45));

    yield* turns.converse();
    expect(turns.kept()).toStrictEqual([]);
    expect(turns.attempts()).toStrictEqual([{ day, used: 2 }]);
  })
);

it.effect("compacts a Turn that is too large without its largest results", () =>
  Effect.gen(function* () {
    const following = repeated(8, said("a".repeat(longestText)));

    const turns = yield* longConversation({
      ...short,
      turns: [[said("Hola"), read(60_000), read(900_000), read(50_000), read(880_000)], following],
    });

    const before = turns.kept();
    yield* turns.converse();
    const results = (yield* turns.messages).filter(({ role }) => role === "tool");

    expect(results.map(({ content }) => content)).toStrictEqual([
      quoted(60_000),
      leftOut,
      quoted(50_000),
      leftOut,
    ]);
    expect(turns.summary()).toStrictEqual([{ text: newSummary, through: earlier.through + 5 }]);
    expect(turns.kept()).toStrictEqual(before.slice(5));

    yield* turns.converse();
    expect(turns.kept()).toStrictEqual([]);
  })
);

it.effect(
  "answers questions that read long pages, and the one after a Turn that outgrew the model",
  () =>
    Effect.gen(function* () {
      const turns = yield* longConversation();
      turns.exec(
        "INSERT INTO pro_grant_events(user_id,action,operator,occurred_at_ms) VALUES(?,'grant','test',?)",
        alice.user,
        turnInstant
      );
      turns.exec(
        "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,notes,occurred_at_ms,created_at_ms) SELECT value,?,'1000','COP','outflow','10000000-0000-4000-8000-000000000016',?,?,? FROM json_each(?)",
        alice.user,
        "ñ".repeat(500),
        turnInstant,
        turnInstant,
        transactionIds
      );

      const pages = (): ReadonlyArray<unknown> =>
        turns.exec(
          "SELECT count(*) AS pages,min(json_array_length(entry_json,'$.outcome.output.data')) AS shortest FROM hosted_transcript WHERE entry_json->>'$.outcome._tag'='Succeeded'"
        );

      const answers = yield* Effect.forEach([1, 2, 3], () =>
        turns.modelCalls([page(30)]).pipe(Effect.andThen(turns.converse()))
      );

      expect(answers.map(({ text }) => text)).toStrictEqual(["Listo.", "Listo.", "Listo."]);
      expect(pages()).toStrictEqual([{ pages: 3, shortest: 30 }]);
      expect(yield* turns.calls).toBe(0);

      yield* turns.advance(requestRefillMs);
      yield* turns.modelCalls(outgrowingPages);
      yield* turns.start();
      yield* turns.runAlarm;
      expect(
        turns.exec("SELECT state,count(*) AS turns FROM hosted_turns GROUP BY state ORDER BY state")
      ).toStrictEqual([
        { state: "completed", turns: 3 },
        { state: "failed", turns: 1 },
      ]);
      expect(pages()).toStrictEqual([{ pages: 9, shortest: 100 }]);
      expect((yield* turns.converse()).text).toBe("Listo.");
    })
);
