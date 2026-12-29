import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { DisclosureSnapshot } from "~/consent/declarations";
import { whatsappSignupDisclosure } from "~/consent/operations";
import {
  type NativeSubject,
  closeSharedNativeRuntimes,
  makeSharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativePurgePlatform,
  nativeTransactionReadPlatform,
} from "~/test-support/user-store.test-fixture";

afterAll(closeSharedNativeRuntimes);

const setup = Effect.fn(function* () {
  const db = yield* makeSharedNativeTransactionJourney(nativePurgePlatform);
  const [alice, bob] = db.subjects;

  const users = yield* native(() => db.runtime.getDurableObjectNamespace("USER_STORE", "core")),
    bucket = yield* native(() => db.runtime.getR2Bucket("STATEMENT_STAGING_BUCKET", "core")),
    now = yield* Clock.currentTimeMillis;

  const alarm = Effect.fn(function* (at: number) {
    return yield* native(() =>
      users.getByName(alice.user).fetch("https://fixture.invalid/user-alarm", {
        method: "POST",
        headers: { "fixture-clock": String(at) },
      })
    );
  });

  const retain = Effect.fn(function* (
    who: NativeSubject,
    state: "queued" | "processing",
    expires: number
  ) {
    const user = who.user,
      key = "users/" + user + "/staging/statement/v1/" + user,
      local = db.owner(user);

    yield* native(() => bucket.put(key, "original"));
    yield* native(() =>
      local.exec(
        "INSERT INTO statement_documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,0,'statement',0)",
        user,
        user,
        "portfolio",
        "CO.Source",
        "message",
        "endpoint",
        "media",
        now - 1000,
        now - 1000,
        expires,
        key,
        now
      )
    );
    yield* native(() =>
      local.exec(
        "INSERT INTO statement_staging_objects(id,user_id,object_key,byte_length,sha256,status,created_at_ms,expires_at_ms,published_submission_id,source_format) VALUES(?,?,?,8,?,'published',?,?,?,'csv')",
        user,
        user,
        key,
        "0".repeat(64),
        now - 1000,
        expires,
        user
      )
    );
    yield* native(() =>
      local.exec(
        "INSERT INTO statement_submissions(id,user_id,idempotency_key,staging_id,submitted_at_ms,status,retention_expires_at_ms,started_at_ms) VALUES(?,?,?,?,?,?,?,?)",
        user,
        user,
        user,
        user,
        now - 1000,
        state,
        expires,
        state === "processing" ? now - 1000 : null
      )
    );
    yield* native(() => local.exec("INSERT INTO statement_backfill VALUES(?,?,NULL)", user, user));

    return key;
  });

  return { db, alice, bob, bucket, now, alarm, retain };
});

const retention = Effect.fn(function* (status: "queued" | "processing") {
  const { db, alice, bob, bucket, now, alarm, retain } = yield* setup(),
    expires = now + 10000;

  const key = yield* retain(alice, status, expires),
    foreign = yield* retain(bob, status, expires);

  yield* native(() =>
    db.exec("ALTER TABLE forwarded_email_receipts RENAME TO fixture_unavailable_email")
  );
  expect((yield* alarm(expires + 1)).status).toBe(503);
  expect(
    yield* native(() =>
      db.exec("SELECT status,failure_reason,completed_at_ms FROM statement_submissions")
    )
  ).toEqual([
    { status: "failed", failure_reason: "retention-expired", completed_at_ms: expires + 1 },
  ]);
  expect(yield* native(() => bucket.head(key))).toBeNull();
  expect(yield* native(() => bucket.head(foreign))).not.toBeNull();
  expect(yield* native(() => db.exec("SELECT count(*) n FROM statement_backfill"))).toEqual([
    { n: 0 },
  ]);
  expect(
    yield* native(() => db.owner(bob.user).exec("SELECT status FROM statement_submissions"))
  ).toEqual([{ status }]);
  yield* native(() =>
    db.exec("ALTER TABLE fixture_unavailable_email RENAME TO forwarded_email_receipts")
  );
  expect((yield* alarm(expires + 2)).status).toBe(204);
});

const dispatch = Effect.fn(function* (interrupted: boolean) {
  const { db, alice, now, alarm, retain } = yield* setup(),
    expires = now + 86400000;

  yield* retain(alice, "queued", expires);
  yield* native(() =>
    db.exec("ALTER TABLE ingestion_review_items RENAME TO fixture_unavailable_review")
  );
  yield* native(() =>
    db.exec(
      "UPDATE statement_submissions SET work_published_at_ms=?,work_last_attempt_at_ms=?",
      now - 70000,
      interrupted ? now - 65000 : null
    )
  );
  expect((yield* alarm(now)).status).toBe(503);
  expect(
    yield* native(() => db.exec("SELECT work_last_attempt_at_ms FROM statement_submissions"))
  ).toEqual([{ work_last_attempt_at_ms: now }]);
  yield* native(() =>
    db.exec("ALTER TABLE fixture_unavailable_review RENAME TO ingestion_review_items")
  );
});

const expiredTurn = Effect.gen(function* () {
  const { db, alice, bob, now, alarm } = yield* setup(),
    old = now - 31 * 86400000;

  const add = Effect.fn(function* (who: NativeSubject, suffix: string, time: number) {
    const local = db.owner(who.user),
      session = "session-" + suffix,
      turn = "turn-" + suffix;

    yield* native(() =>
      local.exec(
        "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms,compacted_text,compacted_through) VALUES(?,?,'{}',?,?,'private summary',1)",
        session,
        who.user,
        time,
        time
      )
    );
    yield* native(() =>
      local.exec(
        "INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state,answer,terminal_ms) VALUES(?,?,?,?,?,'private question','failed','private answer',?)",
        turn,
        who.user,
        session,
        time,
        time + 5000,
        time + 1
      )
    );
    yield* native(() =>
      local.exec(
        "INSERT INTO hosted_transcript(session_id,turn_id,entry_json) VALUES(?,?,?)",
        session,
        turn,
        '{"content":"private"}'
      )
    );
  });

  yield* add(alice, "old", old);
  yield* add(alice, "current", now - 86400000);
  yield* add(bob, "foreign", old);
  expect((yield* alarm(now)).status).toBe(204);

  const snapshot =
    "SELECT t.id,t.state,t.request_text,t.answer,s.compacted_text,(SELECT count(*) FROM hosted_transcript WHERE turn_id=t.id) AS entries FROM hosted_turns t JOIN hosted_agent_sessions s ON s.id=t.session_id ORDER BY t.id";

  const current = {
    state: "failed",
    request_text: "private question",
    answer: "private answer",
    compacted_text: "private summary",
    entries: 1,
  };

  expect(yield* native(() => db.exec(snapshot))).toEqual([
    { id: "turn-current", ...current },
    {
      id: "turn-old",
      state: "failed",
      request_text: "",
      answer: null,
      compacted_text: null,
      entries: 0,
    },
  ]);
  expect(yield* native(() => db.owner(bob.user).exec(snapshot))).toEqual([
    { id: "turn-foreign", ...current },
  ]);
});

const boundedAlarm = Effect.gen(function* () {
  const db = yield* makeSharedNativeTransactionJourney(nativeTransactionReadPlatform);
  const user = db.subjects[0].user;
  const settled = (yield* Clock.currentTimeMillis) - 60 * 86400000;

  yield* Effect.forEach(
    [
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) SELECT 'session-'||i,?1,'{}',?2,?2 FROM n`,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state,terminal_ms) SELECT 'turn-'||i,?1,'session-'||i,?2,?2,'','completed',?2 FROM n`,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
      INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,capacity_held) SELECT 'media-'||i,?1,'portfolio','CO.Source','message-'||i,'digest',?2,?2+2592000000,'CO','es-CO','America/Bogota',0 FROM n`,
      `INSERT INTO ingestion_review_items(id,user_id,source_kind,media_submission_id,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone)
      SELECT 'review-'||id,?1,'media',id,'missing-required-fact',?2,?2+2592000000,service_market,locale,time_zone FROM media_submissions`,
    ],
    (statement) => native(() => db.exec(statement, user, settled)),
    { discard: true }
  );

  const users = yield* native(() => db.runtime.getDurableObjectNamespace("USER_STORE", "core"));
  const owner = users.getByName(user);

  const takeRowsRead = native(() =>
    owner.fetch("https://fixture.invalid/rows-read").then((reply) => reply.json())
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Int)));

  yield* takeRowsRead;
  const alarm = yield* native(() => owner.fetch("https://fixture.invalid/user-alarm"));
  expect(alarm.status).toBe(204);
  const rowsRead = yield* takeRowsRead;
  expect(rowsRead).toBeGreaterThan(0);
  expect(rowsRead).toBeLessThan(2000);
});

const day = 86_400_000;

const openReview = Effect.gen(function* () {
  const { db, alice, bucket, now, alarm, retain } = yield* setup(),
    expires = now + day,
    reviewEnds = now + 30 * day;

  const key = yield* retain(alice, "queued", expires);
  yield* native(() =>
    db.exec(
      `INSERT INTO ingestion_review_items(id,user_id,source_kind,statement_submission_id,record_number,source_format,parser_revision,extractor_revision,original_evidence,issues_json,evidence_state,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone)
      SELECT 'review',user_id,'statement',id,1,'csv','1','1','{}','[]','retained','missing-required-fact',?,?,'CO','es-CO','America/Bogota' FROM statement_submissions`,
      now,
      reviewEnds
    )
  );
  yield* native(() =>
    db.exec(
      "UPDATE statement_submissions SET status='completed',started_at_ms=?1,completed_at_ms=?1,processed_rows=1,processed_review_rows=1,clarification_state='awaiting',clarification_expires_at_ms=?2",
      now,
      reviewEnds
    )
  );

  const reserved = native(() => db.exec("SELECT count(*) n FROM statement_backfill"));

  expect((yield* alarm(expires + 1)).status).toBe(204);
  expect(yield* native(() => bucket.head(key))).toBeNull();
  expect(yield* reserved).toEqual([{ n: 1 }]);
  expect((yield* alarm(reviewEnds + 1)).status).toBe(204);
  expect(yield* reserved).toEqual([{ n: 0 }]);
});

const queuePhoto = (
  db: Effect.Success<ReturnType<typeof setup>>["db"],
  { id, message, sentAt }: Readonly<{ id: string; message: string; sentAt: number }>
): Effect.Effect<unknown> =>
  native(() =>
    db.exec(
      "INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,endpoint,message_id,media_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,sent_at_ms,work_published_at_ms) VALUES(?1,?2,'123456789012345','CO.Source','123456789012345',?3,'media','digest',?4,?4+2592000000,'CO','es-CO','America/Bogota',?4,?4)",
      id,
      db.subjects[0].user,
      message,
      sentAt
    )
  );

const unreadPhoto = Effect.gen(function* () {
  const { db, alice, now, alarm } = yield* setup();
  const id = "27480000-0000-4000-8000-000000000041";
  const hour = 3_600_000;

  yield* native(() =>
    db.exec(
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES('27480000-0000-4000-8000-000000000042',?,'processing_grant',?,?)",
      alice.user,
      now,
      Schema.encodeSync(Schema.fromJsonString(DisclosureSnapshot))(whatsappSignupDisclosure())
    )
  );
  yield* queuePhoto(db, { id, message: "wamid.unread", sentAt: now });

  const state = native(() =>
    db.exec(
      "SELECT outcome,media_id,(SELECT json_extract(notice_json,'$.text') FROM whatsapp_notices WHERE kind='PhotoOutcome') AS told FROM media_submissions"
    )
  );

  yield* alarm(now + 22 * hour);
  expect(yield* state).toEqual([{ outcome: null, media_id: "media", told: null }]);
  yield* alarm(now + 23 * hour);
  expect(yield* state).toEqual([
    {
      outcome: "failed",
      media_id: null,
      told: "No pude leer tu foto por un problema de nuestro lado y no la conté entre tus fotos gratis. Envíamela otra vez en un rato.",
    },
  ]);
});

const unconsentedPhoto = Effect.gen(function* () {
  const { db, alice, now, alarm } = yield* setup();
  const id = "27480000-0000-4000-8000-000000000043";
  const deadline = now + 82_800_000;

  yield* queuePhoto(db, { id, message: "wamid.unconsented", sentAt: now });
  yield* native(() =>
    db.exec(
      "INSERT INTO media_capacity_receipts(id,user_id,portfolio,message,input_digest,accepted_at_ms,expires_at_ms,due_ms,state) VALUES(?1,?2,'123456789012345','wamid.unconsented','digest',0,?3,?3,'retained')",
      id,
      alice.user,
      now + 2_592_000_000
    )
  );
  yield* alarm(deadline);
  expect(
    yield* native(() =>
      db.exec(
        "SELECT outcome,media_id,capacity_held,(SELECT count(*) FROM media_capacity_receipts WHERE due_ms>?) AS held,(SELECT count(*) FROM whatsapp_notices) AS told FROM media_submissions",
        deadline
      )
    )
  ).toEqual([{ outcome: "failed", media_id: null, capacity_held: 0, held: 0, told: 0 }]);
});

const stuckPhoto = Effect.gen(function* () {
  const { db, alice, now, alarm, retain } = yield* setup();
  const overdue = now - 82_800_000;

  yield* retain(alice, "queued", now + 86_400_000);
  yield* native(() =>
    db.exec(
      "UPDATE statement_submissions SET work_published_at_ms=?,work_last_attempt_at_ms=NULL",
      now - 70_000
    )
  );
  yield* queuePhoto(db, {
    id: "27480000-0000-4000-8000-000000000044",
    message: "wamid.stuck",
    sentAt: overdue,
  });
  yield* native(() =>
    db.exec(
      "CREATE TRIGGER stuck BEFORE UPDATE OF outcome ON media_submissions BEGIN SELECT RAISE(ABORT,'stuck'); END"
    )
  );
  expect((yield* alarm(now)).status).toBe(503);
  expect(
    yield* native(() => db.exec("SELECT work_last_attempt_at_ms FROM statement_submissions"))
  ).toEqual([{ work_last_attempt_at_ms: now }]);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("suppresses statement and photo dispatch during drain", () =>
    Effect.gen(function* () {
      const { db, alice, now, alarm, retain } = yield* setup();
      yield* alarm(now - 1);
      yield* retain(alice, "queued", now + 86400000);
      yield* native(() =>
        db.exec(
          "INSERT INTO erasure_requests(id,user_id,state) VALUES('synthetic-erasure',?,'Draining')",
          alice.user
        )
      );
      yield* native(() =>
        db.exec(
          "UPDATE statement_submissions SET work_published_at_ms=?,work_last_attempt_at_ms=NULL",
          now - 70000
        )
      );
      yield* queuePhoto(db, {
        id: "27480000-0000-4000-8000-000000000045",
        message: "wamid.draining",
        sentAt: now - 70000,
      });
      const response = yield* alarm(now);

      const rows = yield* native(() =>
        db.exec("SELECT status,work_last_attempt_at_ms FROM statement_submissions")
      );

      const photos = yield* native(() =>
        db.exec("SELECT outcome,work_last_attempt_at_ms FROM media_submissions")
      );

      expect(response.status).toBe(204);
      expect(rows).toEqual([{ status: "queued", work_last_attempt_at_ms: null }]);
      expect(photos).toEqual([{ outcome: null, work_last_attempt_at_ms: null }]);
    })
  );
  test.effect("a blocked first page does not starve the next expired document", () =>
    Effect.gen(function* () {
      const { db, alice, now, alarm } = yield* setup();

      yield* native(() =>
        db.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<33)
         INSERT INTO statement_documents(id,user_id,occurred_at_ms,received_at_ms,expires_at_ms,object_key,last_stage_attempt_at_ms,kind)
         SELECT 'doc-'||i,?1,1,1,100+i,'users/'||?1||'/staging/statement/v1/'||i,1,'statement' FROM n`,
          alice.user
        )
      );
      yield* native(() =>
        db.exec(
          "INSERT INTO original_writers(nonce,bucket,object_key) SELECT id,'statement',object_key FROM statement_documents WHERE id<>'doc-33'"
        )
      );
      expect((yield* alarm(now)).status).toBe(204);
      expect(yield* native(() => db.exec("SELECT count(*) n FROM statement_documents"))).toEqual([
        { n: 33 },
      ]);
      expect((yield* alarm(now + 1)).status).toBe(204);
      expect(
        yield* native(() => db.exec("SELECT count(*) n FROM statement_documents WHERE id='doc-33'"))
      ).toEqual([{ n: 0 }]);
      expect(yield* native(() => db.exec("SELECT count(*) n FROM original_writers"))).toEqual([
        { n: 32 },
      ]);
    })
  );
  test.effect(
    "a successful abort cannot retire a different marker and retries wait for backoff",
    () =>
      Effect.gen(function* () {
        const { db, alice, now, alarm, retain, bucket } = yield* setup();
        const key = yield* retain(alice, "queued", now + 10000);
        const upload = yield* native(() => bucket.createMultipartUpload(key));

        yield* native(() =>
          db.exec(
            "INSERT INTO original_writers(nonce,bucket,object_key,upload_id) VALUES('active','statement',?,?)",
            key,
            upload.uploadId
          )
        );
        expect((yield* alarm(now + 10001)).status).toBe(204);
        expect(yield* native(() => db.exec("SELECT nonce FROM original_writers"))).toEqual([
          { nonce: "active" },
        ]);
        expect(yield* native(() => bucket.head(key))).not.toBeNull();
        yield* native(() => bucket.delete(key));
        yield* alarm(now + 10002);
        expect(yield* native(() => db.exec("SELECT nonce FROM original_writers"))).toEqual([
          { nonce: "active" },
        ]);
        yield* alarm(now + 80000);
        expect(yield* native(() => db.exec("SELECT nonce FROM original_writers"))).toEqual([]);
        expect(yield* native(() => db.exec("SELECT id FROM statement_documents"))).toEqual([]);
      })
  );
  test.effect("cancels an unbound marker before a late upload ID can be persisted", () =>
    Effect.gen(function* () {
      const { db, alice, now, alarm, retain, bucket } = yield* setup();
      const key = yield* retain(alice, "queued", now + 10000);

      yield* native(() => bucket.delete(key));
      yield* native(() =>
        db.exec(
          "INSERT INTO original_writers(nonce,bucket,object_key,upload_id) VALUES('starting','statement',?,'')",
          key
        )
      );
      expect((yield* alarm(now + 10001)).status).toBe(204);
      expect(
        yield* native(() =>
          db.exec(
            "UPDATE original_writers SET upload_id='late' WHERE nonce='starting' AND upload_id='' RETURNING nonce"
          )
        )
      ).toEqual([]);
      expect(yield* native(() => db.exec("SELECT id FROM statement_documents"))).toEqual([]);
    })
  );
  test.effect("waits for an unconfirmed statement write before marking disposal", () =>
    Effect.gen(function* () {
      const { db, alice, now, alarm, retain, bucket } = yield* setup();
      const key = yield* retain(alice, "queued", now + 10000);
      yield* native(() => bucket.delete(key));
      yield* native(() =>
        db.exec(
          "INSERT INTO original_writers(nonce,bucket,object_key) VALUES('pending','statement',?)",
          key
        )
      );
      const response = yield* alarm(now + 10001);

      const rows = yield* native(() =>
        db.exec(
          "SELECT (SELECT count(*) FROM original_writers) writers,(SELECT count(*) FROM statement_documents) docs,(SELECT count(*) FROM statement_staging_objects WHERE object_deleted_at_ms IS NOT NULL) marked"
        )
      );

      const later = yield* native(() =>
        bucket.put(key, "placeholder", {
          onlyIf: { etagDoesNotMatch: "*" },
          customMetadata: { writer: "pending", purpose: "private-object-placeholder" },
        })
      );

      yield* alarm(now + 80000);
      const found = yield* native(() => bucket.head(key));
      expect(response.status).toBe(204);
      expect(rows).toEqual([{ writers: 1, docs: 1, marked: 0 }]);
      expect(later).not.toBeNull();
      expect(found).toBeNull();
      expect(yield* native(() => db.exec("SELECT count(*) n FROM original_writers"))).toEqual([
        { n: 0 },
      ]);
    })
  );
  test.effect(
    "offers statements again although an unread photo cannot be closed",
    () => stuckPhoto
  );
  test.effect("frees the slot of an unread photo without current Consent", () => unconsentedPhoto);
  test.effect(
    "apologizes for a photo nobody could read while WhatsApp still accepts the answer",
    () => unreadPhoto
  );
  test.effect(
    "holds the Free backfill while its rows can still be reviewed, after the original is erased",
    () => openReview
  );
  test.effect(
    "runs the User alarm without work proportional to retained Turns, media and reviews",
    () => boundedAlarm
  );
  test.effect(
    "erases expired personal Turn content while preserving terminal metadata, current content and the other User",
    () => expiredTurn
  );
  test.effect.each(["queued", "processing"] as const)(
    "the actual User alarm expires a %s submission and releases the unconsumed Free backfill and original object despite independent email failure",
    retention
  );
  test.effect.each([false, true])(
    "independent review failure still permits a fresh or abandoned statement Queue offer, previously attempted=%s",
    dispatch
  );
});
