import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Data, Effect, Schema } from "effect";
import { expect } from "vitest";
import { nativeGrant, protocolFor } from "~/oauth-agents/native-grant.test-fixture";
import { productionTopology } from "~/runtime/runtime-contract";
import { alice, bob, seed } from "~/test-support/financial-user-store.test-fixture";
import { native, nativeBillingPlatform, settledRows } from "~/test-support/user-store.test-fixture";
import type { StatementCoordinatorActivity } from "./ingestion-contract";
import type { ReceiptReading, ReviewCommand, StatementLayout } from "./model.pure";

const CoordinatorWire = Data.taggedEnum<typeof StatementCoordinatorActivity.Encoded>();

const ReviewWire = Data.taggedEnum<typeof ReviewCommand.Encoded>();

const api = `https://${productionTopology.ingress.hostname}`;

const file = "27480000-0000-4000-8000-000000000001";

const otherFile = "27480000-0000-4000-8000-000000000002";

const statement = "fecha,valor,moneda,contraparte\n2026-08-02,-12000,COP,Café\n";

type Uploader = Effect.Success<ReturnType<typeof seed>>;

const issuePat = Effect.fn(function* ({
  exec,
  directory,
  now,
  token,
}: Pick<Uploader, "directory" | "exec" | "now"> & Readonly<{ token: string }>) {
  const id = "27480000-0000-4000-8000-000000000030";
  const expiry = now + 604_800_000;

  const digest = yield* native(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  );

  yield* exec(
    "INSERT INTO pats(id,user_id,short_id,bearer_digest,recipient_label,scopes_json,lifetime_days,created_at_ms,issued_at_ms,expires_at_ms,request_id) VALUES(?1,?2,'abcdefgh',?3,'agent','[\"read\",\"write\"]',7,?4,?4,?5,?1)",
    id,
    alice.user,
    digest,
    now,
    expiry
  );
  yield* native(() =>
    directory.exec(
      "INSERT INTO pat_routes VALUES ('abcdefgh',?,?,'route-pat',?)",
      alice.user,
      id,
      expiry
    )
  );
});

const uploading = Effect.gen(function* () {
  const runtime = yield* (yield* nativeBillingPlatform)(undefined, [], {
    OPENAI_API_KEY: "test-key",
    HOSTED_AI_MODEL: "gpt-6-luna",
  });

  const { exec, user, directory, now } = yield* seed(runtime, alice, false);

  yield* exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('27480000-0000-4000-8000-000000000010',?,'processing_grant',?)",
    alice.user,
    now
  );

  yield* native(() => directory.exec("UPDATE session_routes SET carrier='app'"));

  const authorization = "Bearer " + alice.bearer;

  const put = Effect.fn(function* (
    id: string,
    body: string | Uint8Array<ArrayBuffer>,
    headers: Readonly<Record<string, string>> = { authorization }
  ) {
    const response = yield* native(() =>
      runtime.dispatchFetch(`${api}/ingestion/files/${id}`, {
        method: "PUT",
        headers: { "CF-Connecting-IP": "192.0.2.1", ...headers },
        body,
      })
    );

    return { status: response.status, body: yield* native(() => response.json()) };
  });

  const read = Effect.fn(function* (path: string) {
    const response = yield* native(() =>
      runtime.dispatchFetch(api + path, {
        headers: { "CF-Connecting-IP": "192.0.2.1", authorization },
      })
    );

    return { status: response.status, body: yield* native(() => response.json()) };
  });

  const provider = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", { name: "provider" })
  );

  const photograph = Effect.fn(function* (reading: ReceiptReading) {
    const reply = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(reading);
    yield* native(() => provider.exec("CREATE TABLE receipt_model_replies(content TEXT NOT NULL)"));
    yield* native(() => provider.exec("INSERT INTO receipt_model_replies VALUES(?)", reply));
  });

  const bucket = yield* native(() => runtime.getR2Bucket("STATEMENT_STAGING_BUCKET", "core"));

  return { bucket, directory, exec, now, photograph, provider, put, read, runtime, user };
});

const resent = Effect.gen(function* () {
  const { exec, user, put, read } = yield* uploading;

  const first = yield* put(file, statement);

  expect(first).toMatchObject({ status: 202, body: { data: { id: file, sourceFormat: "csv" } } });
  expect((yield* put(file, statement)).status).toBe(202);
  expect(yield* exec("SELECT id FROM statement_submissions")).toEqual([{ id: file }]);
  expect(yield* exec("SELECT submission_id FROM statement_backfill")).toEqual([
    { submission_id: file },
  ]);
  expect((yield* put(file, statement + "2026-08-03,-5000,COP,Pan\n")).status).toBe(409);
  expect(yield* put(otherFile, statement)).toMatchObject({
    status: 402,
    body: { error: { code: "paywall_required" } },
  });
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    status: 200,
    body: { data: { id: file } },
  });
  yield* settledRows(user, "SELECT 1 FROM statement_submissions WHERE status='completed'");
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    body: { data: { status: "completed", accounting: { inputRows: 1, acceptedRows: 1 } } },
  });
  expect(yield* exec("SELECT amount,counterparty FROM transactions")).toEqual([
    { amount: "12000", counterparty: "Café" },
  ]);
  expect(
    yield* exec(
      "SELECT interpretation_revision AS revision,interpretation_json AS basis FROM source_attestations"
    )
  ).toEqual([{ revision: "statement-reading-v2", basis: '{"currencyBasis":"explicit"}' }]);
});

const recordedBy = (id: string): string => `/transactions?submissionId=${id}`;

const remembered = Effect.gen(function* () {
  const { exec, user, put, read } = yield* uploading;

  yield* put(file, statement);
  yield* settledRows(user, "SELECT 1 FROM statement_submissions WHERE status='completed'");
  yield* exec("DELETE FROM statement_documents");
  expect(yield* put(file, statement)).toMatchObject({
    status: 202,
    body: { data: { status: "completed" } },
  });
  expect((yield* put(file, statement + "2026-08-03,-5000,COP,Pan\n")).status).toBe(409);
  expect(yield* read(recordedBy(file))).toMatchObject({
    status: 200,
    body: { data: [{ counterparty: "Café" }] },
  });
  expect(yield* read(recordedBy(otherFile))).toMatchObject({ status: 200, body: { data: [] } });
  expect(
    yield* exec(
      "SELECT session_id,outcome FROM audit_entries WHERE operation='ingestion.submitForExtraction' ORDER BY rowid"
    )
  ).toEqual([
    { session_id: alice.session, outcome: "success" },
    { session_id: alice.session, outcome: "success" },
    { session_id: alice.session, outcome: "validation_failed" },
  ]);
});

const burst = Effect.gen(function* () {
  const { exec, put } = yield* uploading;

  const ids = Array.from(
    { length: 5 },
    (_, index) => `27480000-0000-4000-8000-00000000010${index}`
  );

  const replies = yield* Effect.forEach(ids, (id) => put(id, statement), {
    concurrency: "unbounded",
  });

  expect(replies.map(({ status }) => status).toSorted()).toEqual([202, 402, 402, 402, 402]);
  expect(
    yield* exec(
      "SELECT (SELECT count(*) FROM statement_submissions) AS files,(SELECT count(*) FROM statement_backfill) AS held"
    )
  ).toEqual([{ files: 1, held: 1 }]);
});

const photoBurst = Effect.gen(function* () {
  const { photograph, put } = yield* uploading;
  yield* photograph(receipt);

  const replies = yield* Effect.forEach(
    Array.from({ length: 5 }, (_, index) => `27480000-0000-4000-8000-00000000011${index}`),
    (id) => put(id, photo),
    { concurrency: "unbounded" }
  );

  expect(replies.map(({ status }) => status).toSorted()).toEqual([202, 202, 402, 402, 402]);
});

const undated = "fecha,valor,moneda,contraparte\nayer,-12000,COP,Café\n";

const reviewing = Effect.gen(function* () {
  const uploader = yield* uploading;
  const { exec, put, runtime, user } = uploader;

  const edit = Effect.fnUntraced(function* (command: typeof ReviewCommand.Encoded) {
    const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(command);

    const response = yield* native(() =>
      runtime.dispatchFetch(`${api}/ingestion/review-workspace/edits`, {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "192.0.2.1",
          "content-type": "application/json",
          authorization: "Bearer " + alice.bearer,
        },
        body,
      })
    );

    return { status: response.status, text: yield* native(() => response.text()) };
  });

  const putUndated = Effect.fnUntraced(function* (id: string) {
    expect((yield* put(id, undated)).status).toBe(202);
    yield* settledRows(
      user,
      `SELECT 1 FROM ingestion_review_items WHERE statement_submission_id='${id}'`
    );
    yield* exec("UPDATE statement_documents SET expires_at_ms=1");

    const [row] = yield* exec(
      "SELECT id FROM ingestion_review_items WHERE statement_submission_id=?",
      id
    );

    return String(row?.id);
  });

  const held = exec("SELECT submission_id AS id FROM statement_backfill");

  return { ...uploader, edit, held, putUndated };
});

const skipped = Effect.gen(function* () {
  const { edit, exec, held, put, putUndated } = yield* reviewing;
  const id = yield* putUndated(file);

  expect((yield* put(otherFile, statement)).status).toBe(402);
  expect((yield* edit(ReviewWire.Skip({ items: [{ id, revision: 0 }] }))).status).toBe(200);
  expect(yield* held).toEqual([]);
  expect((yield* edit(ReviewWire.Restore({ items: [{ id, revision: 1 }] }))).status).toBe(200);
  expect(yield* held).toEqual([{ id: file }]);
  expect((yield* put(otherFile, statement)).status).toBe(402);
  expect((yield* edit(ReviewWire.Skip({ items: [{ id, revision: 2 }] }))).status).toBe(200);
  expect((yield* put(otherFile, statement)).status).toBe(202);

  const refused = yield* edit(ReviewWire.Restore({ items: [{ id, revision: 3 }] }));

  expect(refused.status).toBe(400);
  expect(refused.text).toContain("Tu extracto gratis ya está en uso con otro archivo.");
  expect(yield* exec("SELECT workspace_state FROM ingestion_review_items WHERE id=?", id)).toEqual([
    { workspace_state: "skipped" },
  ]);
});

const restoredTogether = Effect.gen(function* () {
  const { edit, held, putUndated } = yield* reviewing;
  const first = yield* putUndated(file);

  yield* edit(ReviewWire.Skip({ items: [{ id: first, revision: 0 }] }));

  const second = yield* putUndated(otherFile);

  yield* edit(ReviewWire.Skip({ items: [{ id: second, revision: 0 }] }));
  expect(yield* held).toEqual([]);

  const later = { id: second, revision: 1 };

  expect(
    (yield* edit(ReviewWire.Restore({ items: [{ id: first, revision: 1 }, later] }))).status
  ).toBe(400);
  expect(yield* held).toEqual([]);
  expect((yield* edit(ReviewWire.Restore({ items: [later] }))).status).toBe(200);
  expect(yield* held).toEqual([{ id: otherFile }]);
});

const trialStatement = Effect.gen(function* () {
  const { edit, exec, held, now, put, putUndated } = yield* reviewing;

  yield* exec(
    "UPDATE users SET trial_started_at_ms=?1-86400000,trial_ends_at_ms=?1+518400000",
    now
  );

  const id = yield* putUndated(file);

  yield* exec("UPDATE users SET trial_started_at_ms=?1-604800001,trial_ends_at_ms=?1-1", now);
  expect((yield* edit(ReviewWire.Skip({ items: [{ id, revision: 0 }] }))).status).toBe(200);
  expect((yield* edit(ReviewWire.Restore({ items: [{ id, revision: 1 }] }))).status).toBe(200);
  expect(yield* held).toEqual([]);
  expect((yield* put(otherFile, statement)).status).toBe(202);
  expect((yield* edit(ReviewWire.Skip({ items: [{ id, revision: 2 }] }))).status).toBe(200);
  expect((yield* edit(ReviewWire.Restore({ items: [{ id, revision: 3 }] }))).status).toBe(200);
  expect(yield* held).toEqual([{ id: otherFile }]);
});

const unreadable = Effect.gen(function* () {
  const { exec, put } = yield* uploading;

  expect((yield* put(file, "%PDF-1.7")).status).toBe(422);
  expect((yield* put(file, "x".repeat(5_242_881))).status).toBe(413);
  expect(yield* exec("SELECT count(*) AS n FROM statement_documents")).toEqual([{ n: 0 }]);
  expect(yield* exec("SELECT count(*) AS n FROM statement_backfill")).toEqual([{ n: 0 }]);
  expect((yield* put(file, statement)).status).toBe(202);
});

const photo = Uint8Array.fromBase64("/9j/wAALCAZABLABAREA/9k=");

const otherPhoto = Uint8Array.fromBase64("/9j/wAALCAZABLEBAREA/9k=");

const receipt: ReceiptReading = {
  outcome: "single",
  amount: "45000",
  currency: null,
  direction: "outflow",
  counterparty: "Café Uno",
  date: null,
  time: null,
  category: "Restaurantes",
};

const settledPhoto = "SELECT 1 FROM media_submissions WHERE outcome IS NOT NULL";

const photographed = Effect.gen(function* () {
  const { bucket, exec, user, photograph, put, read } = yield* uploading;
  yield* photograph(receipt);
  yield* put(otherFile, statement);

  expect(yield* put(file, photo)).toMatchObject({
    status: 202,
    body: { data: { id: file, sourceFormat: "photo", status: "queued" } },
  });
  expect((yield* put(file, photo)).status).toBe(202);
  expect((yield* put(file, otherPhoto)).status).toBe(409);

  const [stored] = yield* exec("SELECT object_key FROM statement_documents WHERE id=?", file);
  yield* settledRows(user, settledPhoto);
  expect(yield* read(recordedBy(file))).toMatchObject({
    body: { data: [{ counterparty: "Café Uno" }] },
  });
  expect((yield* put(file, photo)).status).toBe(202);
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    body: {
      data: {
        status: "completed",
        accounting: { inputRows: 1, acceptedRows: 1, needsReviewRows: 0 },
      },
    },
  });
  expect(yield* exec("SELECT amount,counterparty FROM transactions WHERE amount='45000'")).toEqual([
    { amount: "45000", counterparty: "Café Uno" },
  ]);
  yield* settledRows(
    user,
    `SELECT 1 FROM statement_documents WHERE id='${file}' AND disposition=2`
  );
  expect(yield* native(() => bucket.head(String(stored?.object_key)))).toBeNull();
  expect(yield* exec("SELECT count(*) AS n FROM whatsapp_notices")).toEqual([{ n: 0 }]);
});

const doubtful = Effect.gen(function* () {
  const { exec, user, photograph, put, read } = yield* uploading;
  yield* photograph({ ...receipt, amount: null });

  expect((yield* put(file, photo)).status).toBe(202);
  expect((yield* put(otherFile, otherPhoto)).status).toBe(202);
  expect(yield* put("27480000-0000-4000-8000-000000000003", photo)).toMatchObject({
    status: 402,
    body: { error: { code: "quota_exhausted", allowance: "media_submission" } },
  });
  yield* settledRows(user, "SELECT 1 WHERE (SELECT count(*) FROM ingestion_review_items)=2");
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    body: { data: { status: "awaiting-clarification", accounting: { needsReviewRows: 1 } } },
  });
  expect(yield* read("/ingestion/needs-review")).toMatchObject({
    body: { data: [{ sourceChannel: "app" }, { sourceChannel: "app" }] },
  });
  expect(yield* exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 0 }]);
  yield* exec("UPDATE ingestion_review_items SET evidence_expires_at_ms=1");
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    body: {
      data: { status: "abandoned", accounting: { needsReviewRows: 0, abandonedRows: 1 } },
    },
  });
});

const unreadablePhoto = Effect.gen(function* () {
  const { user, photograph, put, read } = yield* uploading;
  yield* photograph({ ...receipt, outcome: "multiple" });

  expect((yield* put(file, photo)).status).toBe(202);
  yield* settledRows(user, settledPhoto);
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    body: { data: { status: "failed", failureReason: "several-movements" } },
  });
});

const separated = Effect.gen(function* () {
  const { directory, exec, put, read, runtime } = yield* uploading;
  const other = yield* seed(runtime, bob, false);
  const authorization = "Bearer " + bob.bearer;

  yield* other.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('27480000-0000-4000-8000-000000000011',?,'processing_grant',?)",
    bob.user,
    other.now
  );
  yield* native(() => directory.exec("UPDATE session_routes SET carrier='app'"));

  const theirs = "fecha,valor,moneda,contraparte\n2026-08-02,-7000,COP,Panadería\n";

  expect((yield* put(file, statement)).status).toBe(202);
  expect((yield* put(file, theirs, { authorization })).status).toBe(202);
  yield* settledRows(other.user, "SELECT 1 FROM statement_submissions WHERE status='completed'");
  expect(yield* other.exec("SELECT counterparty FROM transactions")).toEqual([
    { counterparty: "Panadería" },
  ]);
  expect((yield* put(otherFile, theirs, { authorization })).status).toBe(402);
  expect((yield* read(`/ingestion/statements/${otherFile}`)).status).toBe(404);
  expect(yield* exec("SELECT count(*) AS n FROM statement_submissions")).toEqual([{ n: 1 }]);
});

const interrupted = Effect.gen(function* () {
  const { exec, put } = yield* uploading;

  yield* exec(
    "CREATE TRIGGER cut BEFORE INSERT ON statement_submissions BEGIN SELECT RAISE(ABORT,'cut'); END"
  );
  expect((yield* put(file, statement)).status).toBe(503);
  yield* exec("DROP TRIGGER cut");
  expect((yield* put(file, statement + "2026-08-03,-5000,COP,Pan\n")).status).toBe(409);
  expect((yield* put(file, statement)).status).toBe(202);
  expect(yield* exec("SELECT id FROM statement_submissions")).toEqual([{ id: file }]);
  expect(yield* exec("SELECT count(*) AS n FROM statement_documents")).toEqual([{ n: 1 }]);
});

const expiredWhileSending = Effect.gen(function* () {
  const { exec, put } = yield* uploading;

  yield* exec(
    "CREATE TRIGGER lapse AFTER INSERT ON statement_documents BEGIN UPDATE statement_documents SET expires_at_ms=1 WHERE id=NEW.id; END"
  );
  expect((yield* put(file, statement)).status).toBe(503);
  expect(yield* exec("SELECT count(*) AS n FROM statement_submissions")).toEqual([{ n: 0 }]);
});

const layout: StatementLayout = {
  isStatement: true,
  header: 0,
  date: 0,
  description: 1,
  amount: 2,
  debit: null,
  credit: null,
  type: null,
  currency: null,
  currencyCode: null,
  dateOrder: "day-first",
  movements: [{ row: 1, direction: "outflow" }],
};

const misread = Effect.gen(function* () {
  const { exec, provider, put, read, user } = yield* uploading;
  const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

  yield* native(() => provider.exec("CREATE TABLE layout_model_replies(content TEXT NOT NULL)"));
  yield* native(() => provider.exec("INSERT INTO layout_model_replies VALUES('{}')"));
  expect((yield* put(file, "Dia;Detalle;Total\n14/12/2026;Compra;-87.450,00\n")).status).toBe(202);

  const body = yield* encode(
    CoordinatorWire.StatementWork({ version: 1, userId: alice.user, submissionId: file })
  );

  const attempt = native(() =>
    user.fetch("https://coordinator.internal/statement-work", { method: "POST", body })
  );

  yield* attempt;
  expect(yield* exec("SELECT count(*) AS n FROM ingestion_review_items")).toEqual([{ n: 0 }]);

  return { attempt, encode, exec, provider, read, user };
});

const neverMapped = Effect.gen(function* () {
  const { attempt, exec, read, user } = yield* misread;

  yield* attempt;
  yield* settledRows(user, "SELECT 1 FROM statement_submissions WHERE status='completed'");
  expect(yield* exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 0 }]);
  expect(yield* read(`/ingestion/statements/${file}`)).toMatchObject({
    body: { data: { status: "awaiting-clarification", accounting: { needsReviewRows: 1 } } },
  });
});

const mappedAgain = Effect.gen(function* () {
  const { attempt, encode, exec, provider } = yield* misread;
  const reply = yield* encode(layout);

  yield* native(() => provider.exec("UPDATE layout_model_replies SET content=?", reply));
  yield* attempt;
  expect(yield* exec("SELECT amount FROM transactions")).toEqual([{ amount: "87450" }]);
  expect(yield* exec("SELECT count(*) AS n FROM ingestion_review_items")).toEqual([{ n: 0 }]);
});

const separateLimits = Effect.gen(function* () {
  const { exec, now, photograph, put } = yield* uploading;

  yield* photograph(receipt);
  yield* exec(
    "WITH n(x) AS(VALUES(1),(2),(3),(4),(5)) INSERT INTO statement_documents(id,user_id,occurred_at_ms,received_at_ms,expires_at_ms,object_key,last_stage_attempt_at_ms,kind) SELECT 'held-'||x,?1,?2,?2,?2+86400000,'held-'||x,?2,'statement' FROM n",
    alice.user,
    now
  );
  expect((yield* put(otherFile, statement)).status).toBe(429);
  expect((yield* put(file, photo)).status).toBe(202);
});

const revokedWhileSending = Effect.gen(function* () {
  const { exec, put } = yield* uploading;

  yield* exec(
    "CREATE TRIGGER leave AFTER INSERT ON canonical_request_buckets BEGIN UPDATE web_sessions SET revoked_at_ms=1; END"
  );
  expect((yield* put(file, statement)).status).toBe(401);
  expect(
    yield* exec(
      "SELECT (SELECT count(*) FROM statement_documents) AS documents,(SELECT count(*) FROM statement_backfill) AS held"
    )
  ).toEqual([{ documents: 0, held: 0 }]);
});

const flooded = Effect.gen(function* () {
  const { exec, now, put } = yield* uploading;

  yield* exec(
    "INSERT INTO canonical_request_buckets(subject,virtual_at_ms) VALUES(?,?)",
    `user:${alice.user}`,
    now + 600_000
  );
  expect((yield* put(file, statement)).status).toBe(429);
  expect(yield* exec("SELECT count(*) AS n FROM statement_documents")).toEqual([{ n: 0 }]);
});

const erasing = Effect.gen(function* () {
  const { exec, put } = yield* uploading;

  yield* exec(
    "INSERT INTO erasure_requests(id,user_id,state) VALUES('erase',?,'Draining')",
    alice.user
  );
  expect((yield* put(file, statement)).status).toBe(401);
  expect(yield* exec("SELECT count(*) AS n FROM statement_documents")).toEqual([{ n: 0 }]);
});

const refusedCallers = Effect.gen(function* () {
  const { directory, exec, now, put, runtime } = yield* uploading;
  const token = "fin_abcdefgh_" + "a".repeat(43);

  yield* issuePat({ exec, directory, now, token });

  const authorization = "Bearer " + token;

  const listed = yield* native(() =>
    runtime.dispatchFetch(api + "/transactions", {
      headers: { "CF-Connecting-IP": "192.0.2.1", authorization },
    })
  );

  expect(listed.status).toBe(200);
  expect((yield* put(file, statement, {})).status).toBe(401);
  expect((yield* put(file, statement, { authorization })).status).toBe(401);
  expect(
    (yield* put(file, statement, { cookie: "__Host-fidy_session=" + "a".repeat(43) })).status
  ).toBe(403);
  yield* native(() => directory.exec("UPDATE session_routes SET carrier='browser'"));
  expect((yield* put(file, statement)).status).toBe(401);
  yield* native(() => directory.exec("UPDATE session_routes SET carrier='app'"));
  yield* exec(
    "INSERT INTO consent_history(id,user_id,record_type,grant_record_id,session_id,occurred_at_ms) VALUES('withdraw',?,'processing_withdrawal','27480000-0000-4000-8000-000000000010',?,?)",
    alice.user,
    alice.session,
    now
  );
  expect((yield* put(file, statement)).status).toBe(401);
  yield* exec("UPDATE web_sessions SET revoked_at_ms=1");
  expect((yield* put(file, statement)).status).toBe(401);
  expect(yield* exec("SELECT count(*) AS n FROM statement_documents")).toEqual([{ n: 0 }]);
});

const refusedAgent = Effect.gen(function* () {
  const { credential, owner, runtime } = yield* nativeGrant;
  const listed = yield* protocolFor(runtime)(credential.access_token, "tools/list");

  expect(listed.status).toBe(200);
  yield* native(() => listed.text());

  const response = yield* native(() =>
    runtime.dispatchFetch(`${api}/ingestion/files/${file}`, {
      method: "PUT",
      headers: {
        "CF-Connecting-IP": "192.0.2.75",
        authorization: "Bearer " + credential.access_token,
      },
      body: statement,
    })
  );

  expect(response.status).toBe(401);
  yield* native(() => response.text());
  expect(yield* owner.exec("SELECT count(*) AS n FROM statement_documents")).toEqual([{ n: 0 }]);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "submits one statement from the app however often it is resent, and holds the Free statement once",
    () => resent
  );
  test.effect("answers a file sent again a day later with what it recorded", () => remembered);
  test.effect("admits one Free statement when five are sent at once", () => burst);
  test.effect("admits two Free photos when five are sent at once", () => photoBurst);
  test.effect("frees the Free statement once every row of an old one is skipped", () => skipped);
  test.effect(
    "restores only one of two statements that gave back the Free statement",
    () => restoredTogether
  );
  test.effect(
    "restores a statement sent during the trial without the Free statement",
    () => trialStatement
  );
  test.effect("keeps apart two Users who send different files under one id", () => separated);
  test.effect("refuses an unreadable file without spending the Free statement", () => unreadable);
  test.effect("records a photo from the app and forgets it once read", () => photographed);
  test.effect(
    "counts unread photos against the Free ones and shows what waits for review",
    () => doubtful
  );
  test.effect("reports why a photo recorded nothing", () => unreadablePhoto);
  test.effect("resumes an upload cut before it was published", () => interrupted);
  test.effect(
    "reserves nothing for a WebSession revoked while its file arrives",
    () => revokedWhileSending
  );
  test.effect("maps a statement again after a malformed answer from the model", () => mappedAgain);
  test.effect(
    "leaves a statement in review when the model never answers properly",
    () => neverMapped
  );
  test.effect("publishes no upload whose reservation lapsed", () => expiredWhileSending);
  test.effect("counts unfinished statements and photos apart", () => separateLimits);
  test.effect("limits how often one User sends files", () => flooded);
  test.effect("accepts no file once the User asks for erasure", () => erasing);
  test.effect("accepts files only from a live app WebSession", () => refusedCallers);
  test.effect("accepts no file from an OAuth agent", () => refusedAgent);
});
