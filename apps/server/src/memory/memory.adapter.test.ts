import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  type NativeSubject,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  makeSharedNativeTransactionJourney,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import { recording } from "~/test-support/recording.test-fixture";
import { native, nativeBrowserPlatform } from "~/test-support/user-store.test-fixture";

afterAll(closeSharedNativeRuntimes);

const logs = recording<string>();

const closesCategoryRequest = (lines: ReadonlyArray<string>): boolean => {
  const operation = lines.findIndex((line) => line.includes("'categories.listCategories'"));

  return lines.some(
    (line, index) => operation !== -1 && index > operation && line.includes("'worker.public.fetch'")
  );
};

const loggedPlatform: typeof nativeBrowserPlatform = nativeBrowserPlatform.pipe(
  Effect.map((create) => (ceiling, _logs, deployment) => create(ceiling, logs, deployment))
);

type Call = readonly [method: string, path: string, body?: string];

type Answer = Readonly<{ status: number; text: string; body: unknown; cache: string }>;

const memoryId = (position: number): string => `38200000-0000-4000-8000-00000000000${position}`;

const prose = (text: string): string => JSON.stringify({ text });

const remember = (text: string): Call => ["POST", "/memories", prose(text)];

const revise = (id: string, text: string): Call => ["PUT", `/memories/${id}`, prose(text)];

const forget = (id: string): Call => ["DELETE", `/memories/${id}`];

const recall: Call = ["GET", "/memories"];

const batch = (...calls: ReadonlyArray<readonly [operation: string, input: unknown]>): Call => [
  "POST",
  "/operations/atomic-batch",
  JSON.stringify({
    calls: calls.map(([operation, input], index) => ({
      callId: memoryId(index),
      operation,
      input,
    })),
  }),
];

const MemoryAnswer = Schema.Struct({
  data: Schema.Struct({
    id: Schema.String,
    text: Schema.String,
    createdAt: Schema.String,
    updatedAt: Schema.String,
  }),
});

const memoryOf = (answer: Answer): Effect.Effect<(typeof MemoryAnswer.Type)["data"]> =>
  Schema.decodeUnknownEffect(MemoryAnswer)(answer.body).pipe(
    Effect.map(({ data }) => data),
    Effect.orDie
  );

type Refusal = Readonly<{ status: number; body: { error: { code: string } } }>;

const refusal = (status: number, code: string): Refusal => ({
  status,
  body: { error: { code } },
});

const journey = Effect.gen(function* () {
  const db = yield* makeSharedNativeTransactionJourney(loggedPlatform);
  yield* grantProcessingForJourney(db);
  const [alice, bob] = db.subjects;

  const send = (
    user: NativeSubject,
    headers: Record<string, string>,
    [method, path, body]: Call
  ): Effect.Effect<Answer> =>
    Effect.gen(function* () {
      const response = yield* native(() =>
        db.send(
          new Request(`https://api.fidyapp.com${path}`, {
            method,
            headers: { "content-type": "application/json", ...headers },
            body: body ?? null,
          })
        )
      );

      yield* native(() => db.refillRequestBurst(user.user));
      const text = yield* native(() => response.text());

      return {
        status: response.status,
        text,
        body: yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
          Effect.orDie
        ),
        cache: response.headers.get("cache-control") ?? "",
      };
    });

  const as =
    (user: NativeSubject) =>
    (call: Call): Effect.Effect<Answer> =>
      send(
        user,
        {
          origin: "https://app.fidyapp.com",
          cookie: `__Host-fidy_session=${user.bearer}`,
          "Fidy-Session-Binding": user.session,
        },
        call
      );

  const query = (
    user: NativeSubject,
    sql: string,
    ...params: ReadonlyArray<string | number>
  ): Effect.Effect<Awaited<ReturnType<typeof db.exec>>> =>
    native(() => db.owner(user.user).exec(sql, ...params));

  return {
    db,
    alice,
    bob,
    send,
    query,
    asAlice: as(alice),
    asBob: as(bob),
    store: (
      user: NativeSubject,
      rows: ReadonlyArray<readonly [id: string, text: string, createdAtMs: number]>
    ): Effect.Effect<ReadonlyArray<unknown>> =>
      query(
        user,
        "INSERT INTO memories SELECT value->>0,?,value->>1,value->>2,value->>2 FROM json_each(?)",
        user.user,
        JSON.stringify(rows)
      ),
    texts: (user: NativeSubject): Effect.Effect<ReadonlyArray<unknown>> =>
      query(user, "SELECT text FROM memories ORDER BY created_at_ms,id").pipe(
        Effect.map((rows) => rows.map((row) => row.text))
      ),
    audit: (user: NativeSubject): Effect.Effect<ReadonlyArray<unknown>> =>
      query(
        user,
        "SELECT operation||' '||outcome||coalesce(' '||refusal_reason,'') AS entry FROM audit_entries WHERE user_id=? AND session_id=? ORDER BY rowid",
        user.user,
        user.session
      ).pipe(Effect.map((rows) => rows.map((row) => row.entry))),
  };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("keeps one User's Memories in creation order through revision and forgetting", () =>
    Effect.gen(function* () {
      const { alice, bob, asAlice, asBob, store, texts, audit } = yield* journey;
      const created = yield* asAlice(remember("  cuarta\r\nprosa\r "));
      const newest = yield* memoryOf(created);
      expect(created).toMatchObject({ status: 201, body: { data: newest, next: [] } });
      expect(newest).toMatchObject({ text: "cuarta\nprosa", updatedAt: newest.createdAt });
      yield* store(alice, [
        [memoryId(9), "primera", 1000],
        [memoryId(2), "tercera", 2000],
        [memoryId(1), "segunda", 2000],
      ]);
      const revised = yield* asAlice(revise(memoryId(9), " primera\rnueva "));
      const oldest = yield* memoryOf(revised);
      expect(revised).toMatchObject({ status: 200, body: { data: oldest, next: [] } });
      expect(oldest).toMatchObject({
        id: memoryId(9),
        text: "primera\nnueva",
        createdAt: "1970-01-01T00:00:01.000Z",
      });
      expect(oldest.updatedAt >= newest.createdAt).toBe(true);

      const unchanged = (
        position: number,
        text: string
      ): Partial<(typeof MemoryAnswer.Type)["data"]> => ({
        id: memoryId(position),
        text,
        createdAt: "1970-01-01T00:00:02.000Z",
        updatedAt: "1970-01-01T00:00:02.000Z",
      });

      const recalled = yield* asAlice(recall);
      expect(recalled).toMatchObject({ status: 200, cache: "no-store" });
      expect(recalled.body).toEqual({
        data: [oldest, unchanged(1, "segunda"), unchanged(2, "tercera"), newest],
        next: [],
      });
      expect(yield* asBob(revise(newest.id, "ajena"))).toMatchObject(refusal(404, "not_found"));
      expect(yield* asBob(forget(newest.id))).toMatchObject(refusal(404, "not_found"));
      expect((yield* asBob(recall)).body).toEqual({ data: [], next: [] });
      expect(yield* asAlice(forget(memoryId(1)))).toMatchObject({
        status: 200,
        body: { data: memoryId(1), next: [] },
      });
      expect(yield* asAlice(forget(memoryId(1)))).toMatchObject(refusal(404, "not_found"));
      expect(yield* asAlice(revise(memoryId(1), "vuelve"))).toMatchObject(
        refusal(404, "not_found")
      );
      expect(yield* texts(alice)).toEqual(["primera\nnueva", "tercera", "cuarta\nprosa"]);
      expect(yield* texts(bob)).toEqual([]);
      expect(yield* audit(alice)).toEqual([
        "memory.remember success",
        "memory.revise success",
        "memory.recall success",
        "memory.forget success",
        "memory.forget not_found",
        "memory.revise not_found",
      ]);
      expect(yield* audit(bob)).toEqual([
        "memory.revise not_found",
        "memory.forget not_found",
        "memory.recall success",
      ]);
    })
  );

  test.effect("refuses invalid and excessive prose without storing, echoing or logging it", () =>
    Effect.gen(function* () {
      const { alice, asAlice, store, texts, audit } = yield* journey;
      const retained = `prosa-${"é".repeat(997)}`;
      const seven = Array.from({ length: 7 }, () => retained);
      const fitting = `prosa-${"é".repeat(272)}"a`;
      yield* store(
        alice,
        seven.map((text, index) => [memoryId(index + 1), text, index])
      );

      const invalid = yield* Effect.forEach(
        [
          remember(" \r\n "),
          remember(`prosa-${"a".repeat(1995)}`),
          remember(`prosa-${"a".repeat(1_200_000)}`),
          ["POST", "/memories", '{"text":"prosa-'],
          revise("prosa-1", "prosa-nueva"),
          forget("prosa-1"),
        ] satisfies ReadonlyArray<Call>,
        asAlice
      );

      expect(invalid).toMatchObject(invalid.map(() => refusal(400, "validation_failed")));

      const refusedBatch = yield* asAlice(
        batch(
          ["memory.remember", { payload: { text: "prosa-uno" } }],
          ["memory.remember", { payload: { text: fitting } }]
        )
      );

      expect(refusedBatch).toMatchObject({
        status: 400,
        body: {
          error: { code: "quota_exhausted", failedCallIndex: 1, operation: "memory.remember" },
        },
      });
      const tooLarge = yield* asAlice(remember(`${fitting}a`));
      expect(tooLarge).toMatchObject(refusal(409, "quota_exhausted"));
      expect(yield* texts(alice)).toEqual(seven);

      const rivals = yield* Effect.all([asAlice(remember(fitting)), asAlice(remember(fitting))], {
        concurrency: 2,
      });

      const [accepted, late] = rivals.toSorted((left, right) => left.status - right.status);
      expect(accepted?.status).toBe(201);
      expect(late).toMatchObject(refusal(409, "quota_exhausted"));
      const oversized = yield* asAlice(revise(memoryId(1), `${retained}a`));
      expect(oversized).toMatchObject(refusal(409, "quota_exhausted"));
      expect(yield* texts(alice)).toEqual([...seven, fitting]);
      const exact = `prosa+${retained.slice(6)}`;
      expect((yield* asAlice(revise(memoryId(1), exact))).status).toBe(200);
      expect(yield* texts(alice)).toEqual([exact, ...seven.slice(1), fitting]);
      expect(
        [...invalid, refusedBatch, tooLarge, late, oversized].filter((answer) =>
          answer?.text.includes("prosa")
        )
      ).toEqual([]);
      expect(yield* audit(alice)).toEqual([
        "memory.remember validation_failed",
        "memory.remember validation_failed",
        "memory.remember validation_failed",
        "memory.remember validation_failed",
        "memory.revise validation_failed",
        "memory.forget validation_failed",
        "memory.remember validation_failed resource_limit",
        "operations.executeAtomicBatch validation_failed",
        "memory.remember validation_failed resource_limit",
        "memory.remember success",
        "memory.remember validation_failed resource_limit",
        "memory.revise validation_failed resource_limit",
        "memory.revise success",
      ]);
      yield* asAlice(["GET", "/categories"]);
      yield* native(() => logs.until(closesCategoryRequest));
      expect(logs.items.some((line) => line.includes("'memory.remember'"))).toBe(true);
      expect(logs.items.filter((line) => line.includes("prosa"))).toEqual([]);
    })
  );

  test.effect("bars a User whose session or Consent has ended and keeps the Memories", () =>
    Effect.gen(function* () {
      const { alice, bob, asAlice, asBob, query, store, texts, audit } = yield* journey;
      const unauthenticated = refusal(401, "unauthenticated");

      const attempts = Effect.forEach([recall, remember("tardía"), forget(memoryId(1))], asAlice);

      yield* store(alice, [[memoryId(1), "conservada", 1000]]);
      expect((yield* asAlice(recall)).status).toBe(200);
      yield* query(alice, "UPDATE web_sessions SET revoked_at_ms=created_at_ms");
      expect(yield* attempts).toMatchObject([unauthenticated, unauthenticated, unauthenticated]);
      yield* query(
        alice,
        "UPDATE web_sessions SET revoked_at_ms=NULL,created_at_ms=unixepoch()*1000-3600000,fresh_until_ms=unixepoch()*1000-3000000,idle_expires_at_ms=unixepoch()*1000-3000000,hard_expires_at_ms=unixepoch()*1000+7772400000"
      );
      expect(yield* attempts).toMatchObject([unauthenticated, unauthenticated, unauthenticated]);
      expect(yield* texts(alice)).toEqual(["conservada"]);
      expect(yield* audit(alice)).toEqual(["memory.recall success"]);
      expect((yield* asBob(recall)).status).toBe(200);
      yield* query(
        bob,
        "INSERT INTO consent_history(user_id,record_type,occurred_at_ms) VALUES(?,'processing_withdrawal',1)",
        bob.user
      );
      expect(yield* asBob(recall)).toMatchObject(unauthenticated);
      expect(yield* audit(bob)).toEqual(["memory.recall success"]);
    })
  );

  test.effect("replays a PAT retry for 24 hours and holds each PAT to its scope and life", () =>
    Effect.gen(function* () {
      const { db, alice, send, query, texts } = yield* journey;
      const current = yield* Clock.currentTimeMillis;

      const pat = Effect.fnUntraced(function* (scope: "read" | "write") {
        const token = `fin_${scope.padEnd(8, "x")}_${"p".repeat(43)}`;
        yield* seedNativePAT({ db, userId: alice.user, token, scopes: [scope], current });

        return (call: Call, headers: Record<string, string> = {}): Effect.Effect<Answer> =>
          send(alice, { authorization: `Bearer ${token}`, ...headers }, call);
      });

      const reader = yield* pat("read");
      const writer = yield* pat("write");
      const retryKey = { "Fidy-Retry-Key": "pago" };
      const attempt = writer(remember(" pago\r\nel lunes "), retryKey);
      const charges = query(alice, "SELECT count(*) AS n FROM commercial_allowance_consumptions");

      const age = (milliseconds: number): Effect.Effect<ReadonlyArray<unknown>> =>
        query(
          alice,
          "UPDATE canonical_request_receipts SET accepted_at_ms=accepted_at_ms-?",
          milliseconds
        );

      const usedPats = query(
        alice,
        "SELECT short_id FROM pats WHERE last_used_at_ms IS NOT NULL ORDER BY short_id"
      );

      const first = yield* attempt;
      expect(first.status).toBe(201);
      expect(yield* attempt).toMatchObject({ status: 201, text: first.text });
      expect(yield* writer(remember("otro"), retryKey)).toMatchObject(
        refusal(400, "validation_failed")
      );
      yield* age(86_340_000);
      expect(yield* attempt).toMatchObject({ status: 201, text: first.text });
      expect(yield* texts(alice)).toEqual(["pago\nel lunes"]);
      expect(yield* charges).toEqual([{ n: 1 }]);
      yield* age(60_000);
      const renewed = yield* attempt;
      expect(renewed.status).toBe(201);
      expect((yield* memoryOf(renewed)).id).not.toBe((yield* memoryOf(first)).id);
      expect(yield* charges).toEqual([{ n: 2 }]);
      const scopeMissing = refusal(403, "scope_missing");
      expect(yield* writer(recall)).toMatchObject(scopeMissing);
      expect(yield* reader(remember("prohibida"))).toMatchObject(scopeMissing);
      expect(yield* reader(forget((yield* memoryOf(first)).id))).toMatchObject(scopeMissing);
      expect(yield* usedPats).toEqual([{ short_id: "writexxx" }]);
      expect(yield* reader(recall)).toMatchObject({
        status: 200,
        body: { data: [yield* memoryOf(first), yield* memoryOf(renewed)] },
      });
      expect(yield* usedPats).toEqual([{ short_id: "readxxxx" }, { short_id: "writexxx" }]);
      expect(
        yield* query(
          alice,
          "SELECT short_id||' '||operation||' '||outcome AS entry,count(*) AS n FROM audit_entries JOIN pats ON pats.id=pat_id WHERE record_type='credential_call' GROUP BY entry ORDER BY entry"
        )
      ).toEqual([
        { entry: "readxxxx memory.forget rejected", n: 1 },
        { entry: "readxxxx memory.recall accepted", n: 1 },
        { entry: "readxxxx memory.remember rejected", n: 1 },
        { entry: "writexxx memory.recall rejected", n: 1 },
        { entry: "writexxx memory.remember accepted", n: 4 },
        { entry: "writexxx memory.remember rejected", n: 1 },
      ]);
      yield* query(
        alice,
        "UPDATE pats SET created_at_ms=1,issued_at_ms=1,expires_at_ms=2 WHERE short_id='readxxxx'"
      );
      expect(yield* reader(recall)).toMatchObject(refusal(401, "unauthenticated"));
      yield* query(
        alice,
        "INSERT INTO consent_history(user_id,record_type,occurred_at_ms) VALUES(?,'processing_withdrawal',1)",
        alice.user
      );
      expect(yield* writer(remember("retirada"))).toMatchObject(
        refusal(403, "user_action_required")
      );
      yield* query(alice, "UPDATE pats SET revoked_at_ms=1 WHERE short_id='writexxx'");
      expect(yield* attempt).toMatchObject(refusal(401, "unauthenticated"));
      expect(yield* texts(alice)).toEqual(["pago\nel lunes", "pago\nel lunes"]);
    })
  );

  test.effect("stores a normalized Memory in one batch with another owner's operation", () =>
    Effect.gen(function* () {
      const { alice, asAlice, query, texts } = yield* journey;

      const answer = yield* asAlice(
        batch(
          ["memory.remember", { payload: { text: "  dos\r\nlíneas " } }],
          ["dashboard.initializeDashboard", {}]
        )
      );

      expect(answer).toMatchObject({
        status: 200,
        body: { data: { results: [{ output: { data: { text: "dos\nlíneas" } } }, {}] } },
      });
      expect(yield* texts(alice)).toEqual(["dos\nlíneas"]);
      expect(yield* query(alice, "SELECT kind FROM user_documents")).toEqual([
        { kind: "dashboard" },
      ]);
    })
  );
});
