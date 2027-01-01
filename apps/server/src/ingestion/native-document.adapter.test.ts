import { it } from "@effect/vitest";
import { Clock, Data, Duration, Effect, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { localHostedCatalog } from "~/canonical-operations/canonical-operations";
import { newId } from "~/secret-material/secret-material";
import type { InProcessStorage } from "~/test-support/in-process-storage.test-fixture";
import { kapsoWebhookSecret, portfolio } from "./in-process-core.test-fixture";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";
import { type StatementCoordinatorActivity } from "./ingestion-contract";
import { type ReviewCommand, StatementSubmissionId } from "./model.pure";
import { batchCallId } from "./statement-batch.test-fixture";

const monthMs = Duration.toMillis("30 days");

const minuteMs = Duration.toMillis("1 minute");

const Activity = Data.taggedEnum<typeof StatementCoordinatorActivity.Type>();

const Edit = Data.taggedEnum<typeof ReviewCommand.Encoded>();

const text = Schema.decodeUnknownSync(Schema.String);

const wait = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const read = Effect.fnUntraced(function* (user: InProcessUser, path: string) {
  const response = yield* user.app(path);
  const body: unknown = yield* wait(() => response.json());

  return { status: response.status, body };
});

const statusOf = (reply: Effect.Effect<Response>): Effect.Effect<number> =>
  Effect.map(reply, ({ status }) => status);

const secondsNow = Effect.map(Clock.currentTimeMillis, (now) => String(Math.floor(now / 1000)));

const message = Effect.fnUntraced(function* (user: InProcessUser) {
  const sent = { id: "wamid." + newId(), timestamp: yield* secondsNow, type: "document" };

  return (media: string): Effect.Effect<number> =>
    statusOf(user.whatsApp({ ...sent, document: { id: media, filename: "a.csv" } }));
});

const file = (user: InProcessUser, media: string): Effect.Effect<number> =>
  Effect.flatMap(message(user), (deliver) => deliver(media));

const items = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT id,record_number AS record,workspace_state AS state,workspace_revision AS revision FROM ingestion_review_items ORDER BY record_number"
  );

const itemIds = (user: InProcessUser): ReadonlyArray<string> =>
  items(user).map(({ id }) => text(id));

const submissions = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT id,status,clarification_state AS clarification FROM statement_submissions");

const freeStatement = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT submission_id AS id,consumed_at_ms IS NOT NULL AS consumed FROM statement_backfill"
  );

const attestations = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT kind,statement_submission_id AS submission,statement_record_number AS record,source_format AS format FROM source_attestations"
  );

const movements = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT amount,currency,direction,counterparty FROM transactions ORDER BY rowid");

const withdraw = (user: InProcessUser): Effect.Effect<void> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    user.rows(
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('withdrawn',?,'processing_withdrawal',?)",
      user.user,
      now
    );
  });

const anotherMinute = (user: InProcessUser): Effect.Effect<ReturnType<InProcessUser["rows"]>> =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    user.rows(
      "UPDATE statement_documents SET last_stage_attempt_at_ms=? WHERE disposition=0 RETURNING id,object_key AS objectKey,expires_at_ms AS expires",
      now - Duration.toMillis("1 minute")
    )
  );

const unclear = (rows: number): string =>
  "encabezado,valor\n" + Array.from({ length: rows }, (_, index) => `fila${index},20\n`).join("");

const upload = Effect.fnUntraced(function* (user: InProcessUser, rows: number) {
  const id = newId();

  const status = yield* statusOf(
    user.app("/ingestion/files/" + id, {
      method: "PUT",
      body: unclear(rows),
      headers: { "content-type": "application/octet-stream" },
    })
  );

  expect(status).toBe(202);

  return id;
});

const work = (journey: Journey, user: InProcessUser, submissionId: string): Effect.Effect<number> =>
  wait(() =>
    journey.user(user.user).fetch("https://coordinator.internal/statement-work", {
      method: "POST",
      body: JSON.stringify(
        Activity.StatementWork({
          version: 1,
          userId: user.user,
          submissionId: StatementSubmissionId.make(submissionId),
        })
      ),
    })
  ).pipe(Effect.map(({ status }) => status));

const batch = (
  user: InProcessUser,
  ...calls: ReadonlyArray<Readonly<{ operation: string; input: unknown }>>
): Effect.Effect<Response> =>
  user.app("/operations/atomic-batch", {
    body: { calls: calls.map((call, index) => ({ callId: batchCallId(index), ...call })) },
  });

const facts = {
  money: { amount: "20", currency: "COP" as const },
  direction: "outflow" as const,
  occurredAt: "2026-08-01T12:00:00.000Z",
  counterparty: "Tienda",
};

const resolution = (id: string): Parameters<typeof batch>[1] => ({
  operation: "ingestion.resolveNeedsReviewItem",
  input: { params: { id }, payload: { extraction: facts } },
});

const abandonment = (id: string): Parameters<typeof batch>[1] => ({
  operation: "ingestion.abandonStatementSubmission",
  input: { params: { id } },
});

const attached = "Adjunté un estado de cuenta para procesar.";

const unreadable =
  "No puedo leer ese tipo de archivo. Envíame tu extracto en CSV o Excel (.xlsx) sin contraseña, o una foto del recibo enviada como foto.";

const startTrial = (user: InProcessUser, now: number): void => {
  user.rows(
    "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
    now,
    now + Duration.toMillis("7 days")
  );
};

const lineAttestation = (
  submission: string,
  record: number
): ReturnType<typeof attestations>[number] => ({
  kind: "statement-line",
  submission,
  record,
  format: "csv",
});

afterEach(() => {
  vi.useRealTimers();
});

it.live("resumes a WhatsApp statement whose original was never stored under the same Turn", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const deliver = yield* message(user);
    const writes: string[] = [];
    journey.buckets.statements.onPut((write, key) => {
      writes.push(key);

      return writes.length === 1 ? Promise.reject(new Error("R2 is unavailable")) : write();
    });

    expect(yield* deliver("media_statement_123")).toBe(503);
    expect(submissions(user)).toEqual([]);
    expect(journey.buckets.statements.objects.size).toBe(0);

    const [stage] = user.rows(
      "SELECT id,object_key AS objectKey,expires_at_ms-occurred_at_ms AS lasts FROM statement_documents"
    );

    expect(stage?.lasts).toBe(Duration.toMillis("24 hours"));
    vi.setSystemTime(now + minuteMs - 1);
    expect(yield* deliver("media_statement_123")).toBe(503);
    vi.setSystemTime(now + minuteMs);
    expect(yield* deliver("media_statement_123")).toBe(202);
    expect(yield* deliver("media_statement_123")).toBe(202);
    expect(yield* deliver("media_statement_bank")).toBe(409);
    yield* journey.settle;
    expect(yield* deliver("media_statement_123")).toBe(202);
    yield* journey.settle;

    expect(new Set(writes)).toEqual(new Set([stage?.objectKey]));
    expect(submissions(user)).toEqual([
      { id: stage?.id, status: "completed", clarification: "awaiting" },
    ]);
    expect(freeStatement(user)).toEqual([{ id: stage?.id, consumed: 0 }]);
    expect(journey.messages()).toEqual([
      "Las Transacciones claras ya son visibles. Para la fila 2, indica fecha, importe, moneda y si es entrada o salida. También puedes pedir omitirla o cancelar lo pendiente. No envíes credenciales ni números de cuenta.",
    ]);

    const [turn, ...others] = user.rows("SELECT id,session_id AS session FROM hosted_turns");
    expect(others).toEqual([]);
    expect(
      user.rows(
        "SELECT hosted_session_id AS session,hosted_turn_id AS id,hosted_expires_at_ms-(SELECT start_ms FROM hosted_turns) AS lasts FROM statement_submissions"
      )
    ).toEqual([{ ...turn, lasts: Duration.toMillis("15 minutes") }]);
    expect(user.rows("SELECT turn_id AS id,operation,outcome FROM hosted_tool_calls")).toEqual([
      { id: turn?.id, operation: "ingestion.submitForExtraction", outcome: "Succeeded" },
    ]);
  })
);

it.live("shows a WebSession the unclear rows of a WhatsApp statement and records one once", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    expect(yield* file(user, "media_statement_123")).toBe(202);
    yield* journey.settle;
    const [submission] = submissions(user);
    const id = text(submission?.id);

    expect(
      user.rows(
        "SELECT record_number AS record,reason,evidence_state AS evidence,evidence_expires_at_ms-created_at_ms AS kept FROM ingestion_review_items ORDER BY record_number"
      )
    ).toEqual(
      [2, 3].map((record) => ({
        record,
        reason: "mapping-unavailable",
        evidence: "retained",
        kept: monthMs,
      }))
    );
    expect(yield* read(user, "/ingestion/statements/" + id)).toMatchObject({
      status: 200,
      body: {
        data: {
          id,
          status: "awaiting-clarification",
          accounting: { inputRows: 2, acceptedRows: 0, needsReviewRows: 2 },
        },
      },
    });

    const newestFirst = user.rows(
      "SELECT id,statement_submission_id AS submissionId,record_number AS recordNumber,'pending' AS status,'csv' AS sourceFormat FROM ingestion_review_items ORDER BY created_at_ms DESC,id DESC"
    );

    const pages = yield* Effect.forEach([0, 1], (offset) =>
      read(user, `/ingestion/needs-review?status=pending&limit=1&offset=${offset}`)
    );

    expect(pages).toEqual(
      newestFirst.map((item) => ({
        status: 200,
        body: { data: [expect.objectContaining(item)], next: [] },
      }))
    );

    const [first = ""] = itemIds(user);
    expect(yield* read(user, `/ingestion/review-workspace/${first}/material`)).toEqual({
      status: 200,
      body: {
        data: { available: true, text: "encabezado: primero\nvalor: 20", truncated: false },
        next: [],
      },
    });
    expect(
      yield* Effect.forEach([`needs-review/${first}/skip`, `statements/${id}/abandon`], (path) =>
        statusOf(user.app("/ingestion/" + path, { method: "POST" }))
      )
    ).toEqual([404, 404]);
    expect(items(user).map(({ state }) => state)).toEqual([null, null]);

    const record = Edit.Create({ id: first, revision: 0, extraction: facts });
    const edit = statusOf(user.app("/ingestion/review-workspace/edits", { body: record }));
    expect([yield* edit, yield* edit]).toEqual([200, 400]);
    expect(movements(user)).toEqual([
      { amount: "20", currency: "COP", direction: "outflow", counterparty: "Tienda" },
    ]);
    expect(user.rows("SELECT kind,review_item_id AS item FROM source_attestations")).toEqual([
      { kind: "manual", item: first },
    ]);
    expect(items(user)).toMatchObject([{ state: "created", revision: 1 }, { state: null }]);
    expect(submissions(user)).toEqual([{ id, status: "completed", clarification: "awaiting" }]);
    const [, second = ""] = itemIds(user);
    const skip = Edit.Skip({ items: [{ id: second, revision: 0 }] });
    expect(yield* statusOf(user.app("/ingestion/review-workspace/edits", { body: skip }))).toBe(
      200
    );
    expect(submissions(user)).toEqual([{ id, status: "completed", clarification: "completed" }]);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);
  })
);

it("offers statement publication only to a Turn with verified WhatsApp authority", () => {
  const offered = (authority: Parameters<typeof localHostedCatalog>[0]): ReadonlyArray<string> =>
    localHostedCatalog(authority).map(({ id }) => id);

  const web = offered("no-verified-whatsapp-authority");
  expect(web).toContain("ingestion.getStatementSubmission");
  expect(web).not.toContain("ingestion.submitForExtraction");
  expect(offered("verified-whatsapp")).toContain("ingestion.submitForExtraction");
});

it.live("counts pending and expired reviews without listing them", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    yield* upload(user, 2);
    yield* journey.settle;
    user.rows(
      `INSERT INTO ingestion_review_items(id,user_id,source_kind,statement_submission_id,record_number,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,source_format,parser_revision,extractor_revision,issues_json,evidence_state)
      WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<10000)
      SELECT 'expired-'||value,user_id,source_kind,statement_submission_id,100+value,reason,1,2,service_market,locale,time_zone,source_format,parser_revision,extractor_revision,issues_json,'expired' FROM n,(SELECT * FROM ingestion_review_items LIMIT 1)`
    );

    expect(yield* read(user, "/ingestion/review-workspace?limit=0")).toEqual({
      status: 200,
      body: { data: { pendingCount: 2, total: 2, items: [] }, next: [] },
    });
    expect(yield* read(user, "/ingestion/review-workspace?status=expired&limit=0")).toEqual({
      status: 200,
      body: { data: { pendingCount: 2, total: 10_000, items: [] }, next: [] },
    });
  })
);

it.live("resolves a row only with its Audit and abandons the rest atomically", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    const id = yield* upload(user, 2);
    yield* journey.settle;
    const [first = "", second = ""] = itemIds(user);
    const draft = { amount: "7", counterparty: "", occurredAt: "", userProvidedFields: [] };

    const edit = {
      operation: "ingestion.applyReviewEdit",
      input: { payload: Edit.SaveDraft({ id: second, revision: 0, draft }) },
    };

    expect(yield* statusOf(batch(user, edit, abandonment(id)))).toBe(400);
    expect(items(user)).toMatchObject([{ state: null }, { state: null, revision: null }]);
    expect(user.rows("SELECT draft_json FROM ingestion_review_items WHERE id=?", second)).toEqual([
      { draft_json: null },
    ]);
    expect(submissions(user)).toMatchObject([{ clarification: "awaiting" }]);
    expect(yield* statusOf(batch(user, edit))).toBe(200);

    const resolve = statusOf(
      user.app(`/ingestion/needs-review/${first}/resolve`, { body: { extraction: facts } })
    );

    user.rows(
      "CREATE TRIGGER lost_audit BEFORE INSERT ON audit_entries WHEN NEW.operation='ingestion.resolveNeedsReviewItem' BEGIN SELECT RAISE(ABORT,'lost audit'); END"
    );
    expect(yield* resolve).toBe(503);
    expect([attestations(user), movements(user)]).toEqual([[], []]);
    expect(items(user)).toMatchObject([{ state: null }, { state: "pending" }]);
    expect(freeStatement(user)).toEqual([{ id, consumed: 0 }]);
    user.rows("DROP TRIGGER lost_audit");
    expect(yield* resolve).toBe(200);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);

    const abandoned = yield* batch(user, abandonment(id));
    expect(abandoned.status).toBe(200);
    expect(yield* wait(() => abandoned.json())).toMatchObject({
      data: {
        results: [
          {
            output: {
              data: {
                id,
                status: "abandoned",
                accounting: {
                  inputRows: 2,
                  acceptedRows: 1,
                  needsReviewRows: 0,
                  abandonedRows: 1,
                },
              },
            },
          },
        ],
      },
    });
    expect(attestations(user)).toEqual([lineAttestation(id, 2)]);
    expect(
      user.rows(
        "SELECT workspace_state AS state,evidence_state AS evidence,original_evidence AS original,draft_json AS draft,transaction_id IS NOT NULL AS recorded FROM ingestion_review_items ORDER BY record_number"
      )
    ).toEqual([
      { state: "created", evidence: "resolved", original: null, draft: null, recorded: 1 },
      { state: "abandoned", evidence: "expired", original: null, draft: null, recorded: 0 },
    ]);
    expect(submissions(user)).toMatchObject([{ clarification: "abandoned" }]);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);
  })
);

it.live("skips one row and resolves the other in a single atomic batch", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    const id = yield* upload(user, 2);
    yield* journey.settle;
    const [first = "", second = ""] = itemIds(user);

    expect(
      yield* statusOf(
        batch(
          user,
          { operation: "ingestion.skipNeedsReviewItem", input: { params: { id: first } } },
          resolution(second)
        )
      )
    ).toBe(200);
    expect(items(user)).toEqual([
      { id: first, record: 2, state: "skipped", revision: 1 },
      { id: second, record: 3, state: "created", revision: 1 },
    ]);
    expect(attestations(user)).toEqual([lineAttestation(id, 3)]);
    expect(submissions(user)).toEqual([{ id, status: "completed", clarification: "completed" }]);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);
  })
);

it.live.each([
  { moment: "before its bytes are stored", withdrawnAt: 1, status: 503 },
  { moment: "before publication", withdrawnAt: 2, status: 403 },
])("erases a statement whose User withdraws Consent $moment", ({ withdrawnAt, status }) =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    let writes = 0;
    const services = yield* Effect.context<never>();
    journey.buckets.statements.onPut((write) =>
      write().then((object) => {
        writes += 1;

        return writes === withdrawnAt
          ? withdraw(user).pipe(Effect.as(object), Effect.runPromiseWith(services))
          : object;
      })
    );

    expect(yield* file(user, "media_statement_123")).toBe(status);
    expect(writes).toBe(withdrawnAt);
    expect(journey.buckets.statements.objects.size).toBe(1);
    yield* anotherMinute(user);
    yield* wait(() => journey.user(user.user).runAlarm());
    yield* journey.settle;
    expect(writes).toBe(withdrawnAt);
    expect(journey.buckets.statements.objects.size).toBe(0);
    expect([submissions(user), freeStatement(user)]).toEqual([[], []]);
    expect(user.rows("SELECT disposition,media_id AS media FROM statement_documents")).toEqual([
      { disposition: 2, media: null },
    ]);
  })
);

it.live("resumes a failed publication from the stored original with its first deadline", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const writes: string[] = [];
    journey.buckets.statements.onPut((write, key) => {
      writes.push(key);

      return write();
    });
    user.rows(
      "CREATE TRIGGER lost_publication BEFORE INSERT ON statement_submissions BEGIN SELECT RAISE(ABORT,'lost publication'); END"
    );

    expect(yield* file(user, "media_statement_123")).toBe(503);
    user.rows("DROP TRIGGER lost_publication");
    const [stage] = yield* anotherMinute(user);
    expect(submissions(user)).toEqual([]);
    yield* wait(() => journey.user(user.user).runAlarm());
    yield* journey.settle;

    expect(writes).toEqual([stage?.objectKey, stage?.objectKey]);
    expect(submissions(user)).toMatchObject([{ id: stage?.id, status: "completed" }]);
    expect(
      user.rows(
        "SELECT m.object_key AS objectKey,m.expires_at_ms AS expires,s.retention_expires_at_ms AS retained FROM statement_submissions s JOIN statement_staging_objects m ON m.id=s.staging_id"
      )
    ).toEqual([{ objectKey: stage?.objectKey, expires: stage?.expires, retained: stage?.expires }]);
  })
);

it.live("settles materialized rows in whole chunks without reading the file again", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    const id = yield* upload(user, 33);
    const advance = work(journey, user, id);

    const progress = (): ReturnType<InProcessUser["rows"]> =>
      user.rows(
        "SELECT s.status,materialized_rows AS total,processed_rows AS processed,processed_review_rows AS review,source_parse_attempts AS parses,(SELECT count(*) FROM ingestion_review_items) AS items,(SELECT count(*) FROM statement_parts) AS parts FROM statement_submissions s"
      );

    const interrupted = { status: "processing", total: 33, processed: 0, review: 0, parses: 1 };
    user.rows(
      "CREATE TRIGGER silent_loss BEFORE INSERT ON ingestion_review_items WHEN NEW.record_number=9 BEGIN SELECT RAISE(IGNORE); END"
    );

    expect(yield* advance).toBe(503);
    expect(progress()).toEqual([{ ...interrupted, items: 0, parts: 33 }]);
    user.rows("DROP TRIGGER silent_loss");
    yield* Effect.forEach(journey.buckets.statements.objects.keys(), (key) =>
      wait(() => journey.buckets.statements.binding.delete(key))
    );

    expect(yield* advance).toBe(202);
    expect(progress()).toEqual([
      { ...interrupted, processed: 32, review: 32, items: 32, parts: 33 },
    ]);
    expect(yield* advance).toBe(200);

    const settled = {
      ...interrupted,
      status: "completed",
      processed: 33,
      review: 33,
      items: 33,
      parts: 0,
    };

    expect(progress()).toEqual([settled]);
    expect([yield* advance, yield* work(journey, user, newId())]).toEqual([200, 200]);
    expect(progress()).toEqual([settled]);
  })
);

it.live("finishes a queued statement after withdrawal and admits nothing new", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const deliver = yield* message(user);
    expect(yield* deliver("media_statement_123")).toBe(202);
    const admitted = submissions(user);
    expect(admitted).toHaveLength(1);
    yield* withdraw(user);
    yield* journey.settle;

    const completed = submissions(user);
    const reviewed = items(user);
    const usage = freeStatement(user);
    expect(completed).toMatchObject([
      { id: admitted[0]?.id, status: "completed", clarification: "awaiting" },
    ]);
    expect(reviewed).toHaveLength(2);
    expect(yield* deliver("media_statement_123")).toBe(403);
    expect(yield* file(user, "media_statement_123")).toBe(403);
    yield* journey.settle;
    expect(submissions(user)).toStrictEqual(completed);
    expect(items(user)).toStrictEqual(reviewed);
    expect(freeStatement(user)).toStrictEqual(usage);
    expect(user.rows("SELECT count(*) AS held FROM statement_documents")).toEqual([{ held: 1 }]);
    expect([401, 403]).toContain((yield* user.app("/ingestion/review-workspace")).status);
  })
);

const closingParenthesis = (text: string): number => {
  let depth = 1;

  for (const [index, character] of Array.from(text).entries()) {
    if (character === "(") depth += 1;

    if (character === ")") depth -= 1;

    if (depth === 0) return index;
  }

  return text.length;
};

const nestedJson = (statement: string): string => {
  const [outside = "", ...nested] = statement.split(", (SELECT json_");

  return (
    outside +
    nested
      .map((part) => {
        const end = closingParenthesis(part);

        return `, json((SELECT json_${part.slice(0, end)}))${part.slice(end + 1)}`;
      })
      .join("")
  );
};

const keepJsonSubtypes = (journey: Journey, user: InProcessUser): void => {
  const { sql }: InProcessStorage = journey.user(user.user).storage;
  const execute = sql.exec.bind(sql);
  vi.spyOn(sql, "exec").mockImplementation(
    (statement: string, ...bindings: ReadonlyArray<SqlStorageValue>) =>
      execute(nestedJson(statement), ...bindings)
  );
};

const confirmByButton = Effect.fnUntraced(function* (
  journey: Journey,
  user: InProcessUser,
  command: string
) {
  expect(
    yield* statusOf(
      user.whatsApp({
        type: "text",
        context: { id: "wamid.review", forwarded: true },
        text: { body: command },
      })
    )
  ).toBe(200);
  yield* journey.settle;
  expect(
    user.rows("SELECT consumed_turn FROM hosted_confirmations WHERE command=?", command)
  ).toEqual([{ consumed_turn: null }]);
  expect(
    yield* statusOf(
      user.whatsApp({
        type: "interactive",
        interactive: { type: "button_reply", button_reply: { id: command, title: "Confirmar" } },
      })
    )
  ).toBe(202);
  yield* journey.settle;
});

const deliverAnswer = Effect.fnUntraced(function* (journey: Journey, user: InProcessUser) {
  const [held] = user.rows(
    "SELECT correlation,operation_id AS turn FROM whatsapp_deliveries WHERE family='hosted' AND state='ambiguous'"
  );

  const id = "wamid." + newId();

  const receipt = {
    id,
    status: "delivered",
    timestamp: yield* secondsNow,
    recipient_user_id: user.recipient,
    biz_opaque_callback_data: held?.correlation,
  };

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    phone_number_id: portfolio,
    message: { id, kapso: { direction: "outbound", status: "delivered", statuses: [receipt] } },
  });

  const { status } = yield* wait(() =>
    journey.request(
      new Request("https://api.fidyapp.com/providers/kapso/callback", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-event": "whatsapp.message.delivered",
          "x-idempotency-key": id,
          "x-webhook-signature": new Bun.CryptoHasher("sha256", kapsoWebhookSecret)
            .update(body)
            .digest("hex"),
        },
        body,
      })
    )
  );

  expect(status).toBe(200);
  yield* journey.settle;
  expect(user.rows("SELECT state FROM hosted_turns WHERE id=?", text(held?.turn))).toEqual([
    { state: "completed" },
  ]);
});

it.live.each([
  { name: "alone", request: "Omite la fila-prueba", operation: "ingestion.skipNeedsReviewItem" },
  {
    name: "inside an atomic batch",
    request: "Confirma el lote fila-prueba",
    operation: "operations.executeAtomicBatch",
  },
])("records the clear row once and skips the last row $name after confirmation", (scenario) =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    keepJsonSubtypes(journey, user);

    const say = Effect.fnUntraced(function* (body: string) {
      expect(yield* statusOf(user.whatsApp({ type: "text", text: { body } }))).toBe(202);
      yield* journey.settle;
    });

    const deliver = yield* message(user);
    expect(yield* deliver("media_statement_mixed")).toBe(202);
    yield* journey.settle;
    expect(yield* deliver("media_statement_mixed")).toBe(202);
    yield* journey.settle;
    const [submission] = submissions(user);
    const id = text(submission?.id);
    expect(movements(user)).toEqual([
      { amount: "45000", currency: "COP", direction: "outflow", counterparty: "Cafe" },
    ]);
    expect(attestations(user)).toEqual([lineAttestation(id, 2)]);
    const [item] = items(user);
    expect(items(user)).toEqual([{ id: item?.id, record: 3, state: null, revision: null }]);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);
    yield* deliverAnswer(journey, user);

    yield* say(`${scenario.request} ${text(item?.id)}`);

    const calls = (): ReturnType<InProcessUser["rows"]> =>
      user.rows(
        "SELECT outcome FROM hosted_tool_calls WHERE operation=? ORDER BY rowid",
        scenario.operation
      );

    expect(calls()).toEqual([{ outcome: "CanonicalOperationFailed" }]);
    expect(items(user)).toMatchObject([{ state: null, revision: null }]);
    expect(submissions(user)).toMatchObject([{ clarification: "awaiting" }]);
    const [confirmation] = user.rows("SELECT command FROM hosted_confirmations");
    yield* deliverAnswer(journey, user);

    yield* confirmByButton(journey, user, text(confirmation?.command));
    expect(calls()).toEqual([{ outcome: "CanonicalOperationFailed" }, { outcome: "Succeeded" }]);
    expect(items(user)).toMatchObject([{ state: "skipped", revision: 1 }]);
    expect(submissions(user)).toEqual([{ id, status: "completed", clarification: "completed" }]);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);
    expect(movements(user)).toHaveLength(1);
    expect(
      user.rows("SELECT operation,outcome FROM hosted_batch_child_audit ORDER BY position")
    ).toEqual(
      scenario.operation === "operations.executeAtomicBatch"
        ? [
            { operation: "ingestion.skipNeedsReviewItem", outcome: "success" },
            { operation: "dashboard.initializeDashboard", outcome: "success" },
          ]
        : []
    );
  })
);

it.live("reads a bank statement by the columns the model names", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    journey.replies("layout", [
      {
        isStatement: true,
        header: 1,
        date: 0,
        description: 1,
        amount: null,
        debit: 2,
        credit: 3,
        type: null,
        currency: null,
        currencyCode: null,
        dateOrder: "day-first",
        movements: [
          { row: 2, direction: "outflow" },
          { row: 3, direction: "inflow" },
        ],
      },
    ]);
    expect(yield* file(user, "media_statement_bank")).toBe(202);
    yield* journey.settle;

    expect(movements(user)).toEqual([
      {
        amount: "210000",
        currency: "COP",
        direction: "outflow",
        counterparty: "PAGO PSE CLARO",
      },
      {
        amount: "120000.5",
        currency: "COP",
        direction: "inflow",
        counterparty: "TRANSF DE ANDRES",
      },
    ]);
    expect(attestations(user).map(({ record }) => record)).toEqual([3, 4]);
    expect(
      user.rows(
        "SELECT record_number AS record,reason,evidence_expires_at_ms-created_at_ms AS kept FROM ingestion_review_items"
      )
    ).toEqual([{ record: 5, reason: "missing-required-fact", kept: monthMs }]);
    const requests = journey.requests("layout");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("PAGO PSE CLARO");
    expect(requests[0]).toContain("TRANSF DE ANDRES");
    expect(requests[0]?.replaceAll(/\D/gu, "")).not.toContain("4111111111111111");
  })
);

it.live.each([
  ["a PDF", "media_statement_pdf"],
  ["a photo sent as a file", "media_photo_receipt"],
  ["a file over 5 MiB", "media_statement_large"],
] as const)("refuses %s every time and keeps nothing of it", ([_case, media]) =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const deliver = (yield* message(user))(media);

    expect([yield* deliver, yield* deliver]).toEqual([422, 422]);
    yield* journey.settle;
    expect(yield* deliver).toBe(422);
    expect([submissions(user), freeStatement(user)]).toEqual([[], []]);
    expect(Array.from(journey.buckets.statements.objects.keys())).toEqual([]);
    expect(journey.messages()).toEqual([unreadable]);
  })
);

const answerTurn = Effect.fnUntraced(function* (journey: Journey, user: InProcessUser) {
  vi.setSystemTime((yield* Clock.currentTimeMillis) + Duration.toMillis("15 seconds"));
  yield* wait(() => journey.user(user.user).runAlarm());
  yield* journey.settle;
  yield* deliverAnswer(journey, user);
});

const turnRequests = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows("SELECT request_text FROM hosted_turns ORDER BY rowid").map((row) => row.request_text);

it.live("reads the statements sent together one Turn each, in the order they came", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    startTrial(user, now);
    const pdf = yield* message(user);

    const statuses = [
      yield* file(user, "media_statement_mixed"),
      yield* statusOf(user.whatsApp({ type: "text", text: { body: "Van dos más" } })),
      yield* pdf("media_statement_pdf"),
      yield* pdf("media_statement_pdf"),
      yield* pdf("media_statement_bank"),
      yield* file(user, "media_statement_123"),
    ];

    expect(statuses).toEqual([202, 202, 202, 202, 409, 202]);
    yield* Effect.replicateEffect(answerTurn(journey, user), 4);

    expect(turnRequests(user)).toEqual([attached, "Van dos más", attached, attached]);
    const [first, , third, fourth] = journey.messages();
    expect([first, third, fourth]).toEqual([
      expect.stringContaining("Para la fila 3,"),
      unreadable,
      expect.stringContaining("Para la fila 2,"),
    ]);
    expect(submissions(user)).toHaveLength(2);
    expect(
      user.rows(
        "SELECT hosted_expires_at_ms-start_ms AS lasts FROM statement_submissions s JOIN hosted_turns t ON t.id=s.hosted_turn_id AND t.session_id=s.hosted_session_id"
      )
    ).toEqual([1, 2].map(() => ({ lasts: Duration.toMillis("15 minutes") })));
  })
);

it.live("tells a Free User once that the other statements sent together need Pro", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const spent = "Ya usaste tu extracto gratis. Para enviarme más, pasa a Pro.";
    const media = ["media_statement_mixed", "media_statement_bank", "media_statement_123"];
    expect(yield* Effect.forEach(media, (id) => file(user, id))).toEqual([202, 202, 202]);
    yield* Effect.replicateEffect(answerTurn(journey, user), 2);

    expect(turnRequests(user)).toEqual([attached, `${attached}\n${attached}`]);
    expect(journey.messages().slice(1)).toEqual([spent]);
    expect(submissions(user)).toHaveLength(1);
    expect(freeStatement(user)).toHaveLength(1);

    const deliver = (yield* message(user))("media_statement_bank");
    expect([yield* deliver, yield* deliver]).toEqual([202, 202]);
    yield* journey.settle;
    yield* deliverAnswer(journey, user);
    expect(yield* deliver).toBe(202);
    yield* journey.settle;
    expect(journey.messages().slice(1)).toEqual([spent, spent]);
    expect(submissions(user)).toHaveLength(1);
  })
);

it.live("answers a statement sent after the day's last Turn and keeps nothing of it", () =>
  Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-10T15:00:00Z") });
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    yield* statusOf(user.whatsApp({ type: "text", text: { body: "Hola" } }));
    yield* answerTurn(journey, user);
    user.rows(
      "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<9) INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state,terminal_ms) SELECT 'past-'||value,user_id,session_id,start_ms,start_ms,'Hola','completed',start_ms FROM hosted_turns,n"
    );
    expect(yield* file(user, "media_statement_mixed")).toBe(202);
    yield* journey.settle;
    expect(journey.messages().slice(1)).toEqual([
      "Ya usaste tus 10 mensajes de hoy. Escríbeme otra vez mañana o pasa a Pro.",
    ]);
    expect(user.rows("SELECT id FROM statement_documents")).toEqual([]);
    expect(freeStatement(user)).toEqual([]);
  })
);

it.live("tells the User when five statements are still unfinished", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    startTrial(user, now);
    user.rows(
      "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<5) INSERT INTO statement_documents(id,user_id,occurred_at_ms,received_at_ms,expires_at_ms,object_key,last_stage_attempt_at_ms,kind) SELECT 'held-'||value,?1,?2,?2,?3,'held-'||value,?2,'statement' FROM n",
      user.user,
      now,
      now + Duration.toMillis("1 day")
    );
    expect(yield* file(user, "media_statement_mixed")).toBe(202);
    yield* journey.settle;
    expect(journey.messages()).toEqual([
      "Por ahora no puedo recibir más extractos. Inténtalo de nuevo en una hora.",
    ]);
    expect(submissions(user)).toEqual([]);
  })
);

it.live("retains review evidence up to exactly 5000 live items", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join();
    const id = yield* upload(user, 64);
    const now = yield* Clock.currentTimeMillis;
    user.rows(
      `INSERT INTO ingestion_review_items(id,user_id,source_kind,statement_submission_id,record_number,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,source_format,parser_revision,extractor_revision,issues_json,evidence_state,original_evidence)
      WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<4990)
      SELECT 'held-'||value,user_id,'statement',id,100+value,'mapping-unavailable',1,CASE WHEN value<=4960 THEN ? ELSE 2 END,'CO','es-CO','America/Bogota','csv','r','r','[]','retained','{}' FROM n,statement_submissions`,
      now + Duration.toMillis("1 day")
    );

    expect([yield* work(journey, user, id), yield* work(journey, user, id)]).toEqual([202, 200]);
    expect(
      user.rows(
        "SELECT evidence_state AS evidence,original_evidence IS NOT NULL AS original,count(*) AS rows,min(record_number) AS first,max(record_number) AS last FROM ingestion_review_items WHERE record_number<=100 GROUP BY evidence_state,original_evidence IS NOT NULL ORDER BY first"
      )
    ).toEqual([
      { evidence: "retained", original: 1, rows: 40, first: 2, last: 41 },
      { evidence: "expired", original: 0, rows: 24, first: 42, last: 65 },
    ]);
  })
);

it.live("reclaims and consumes a Free statement after the app and WhatsApp skip its two rows", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    keepJsonSubtypes(journey, user);
    expect(yield* file(user, "media_statement_123")).toBe(202);
    yield* journey.settle;
    const [submission] = submissions(user);
    const id = text(submission?.id);
    const [first = "", second = ""] = itemIds(user);

    const edit = (body: typeof ReviewCommand.Encoded): Effect.Effect<number> =>
      statusOf(user.app("/ingestion/review-workspace/edits", { body }));

    expect(yield* edit(Edit.Skip({ items: [{ id: first, revision: 0 }] }))).toBe(200);
    expect(freeStatement(user)).toEqual([{ id, consumed: 0 }]);

    const say = Effect.fnUntraced(function* (body: string) {
      expect(yield* statusOf(user.whatsApp({ type: "text", text: { body } }))).toBe(202);
      yield* journey.settle;
    });

    yield* deliverAnswer(journey, user);
    yield* say("Omite la fila-prueba " + second);
    const [confirmation] = user.rows("SELECT command FROM hosted_confirmations");
    yield* deliverAnswer(journey, user);
    yield* confirmByButton(journey, user, text(confirmation?.command));
    expect(freeStatement(user)).toEqual([]);
    expect(yield* edit(Edit.Restore({ items: [{ id: first, revision: 1 }] }))).toBe(200);
    expect(freeStatement(user)).toEqual([{ id, consumed: 0 }]);
    expect(yield* edit(Edit.Create({ id: first, revision: 2, extraction: facts }))).toBe(200);
    expect(freeStatement(user)).toEqual([{ id, consumed: 1 }]);
  })
);
