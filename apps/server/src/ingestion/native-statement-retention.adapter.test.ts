import { it } from "@effect/vitest";
import { Clock, Data, Duration, Effect, Fiber, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { portfolio } from "./in-process-core.test-fixture";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";
import { type StatementCoordinatorActivity, StatementWork } from "./ingestion-contract";
import { StatementSubmissionId } from "./model.pure";

type Rows = ReturnType<InProcessUser["rows"]>;

const Activity = Data.taggedEnum<typeof StatementCoordinatorActivity.Type>();

const decodeWork = Schema.decodeUnknownSync(StatementWork);

const text = Schema.decodeUnknownSync(Schema.String);

const minuteMs = Duration.toMillis("1 minute");

const readingMs = Duration.toMillis("23 hours");

const originalMs = Duration.toMillis("24 hours");

const monthMs = Duration.toMillis("30 days");

afterEach(() => {
  vi.useRealTimers();
});

const freeze = Effect.map(Clock.currentTimeMillis, (now): number => {
  vi.useFakeTimers({ toFake: ["Date"], now });

  return now;
});

const wait = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const alarm = (journey: Journey, user: InProcessUser): Effect.Effect<"done" | "failed"> =>
  wait(() =>
    journey
      .user(user.user)
      .runAlarm()
      .then(
        () => "done" as const,
        () => "failed" as const
      )
  );

const upload = Effect.fnUntraced(function* (user: InProcessUser) {
  const id = newId();

  const { status } = yield* user.app("/ingestion/files/" + id, {
    method: "PUT",
    body: "encabezado,valor\nfila,20\n",
    headers: { "content-type": "application/octet-stream" },
  });

  expect(status).toBe(202);

  return id;
});

const deliver = Effect.fnUntraced(function* (
  user: InProcessUser,
  message: Parameters<InProcessUser["whatsApp"]>[0]
) {
  const { status } = yield* user.whatsApp(message);

  return status;
});

const sendPhoto = Effect.fnUntraced(function* (user: InProcessUser) {
  user.rows("UPDATE users SET whatsapp_endpoint=?", portfolio);
  const image = { id: "media_photo_receipt" };
  expect(yield* deliver(user, { type: "image", image })).toBe(202);
  const [photo] = user.rows("SELECT id FROM media_submissions");

  return text(photo?.id);
});

const photos = (user: InProcessUser): Rows =>
  user.rows(
    "SELECT outcome,media_id AS media,capacity_held AS held,settled_at_ms AS settled FROM media_submissions"
  );

const unread = { outcome: null, media: "media_photo_receipt", held: 1, settled: null };

const failStep = (user: InProcessUser, moment: string): void => {
  user.rows(
    `CREATE TRIGGER stuck BEFORE ${moment} BEGIN SELECT RAISE(ABORT,'retention is stuck'); END`
  );
};

const offeredIds = (journey: Journey, { user }: InProcessUser): ReadonlyArray<string> =>
  journey.queues.waiting
    .map(({ body }) => decodeWork(body))
    .flatMap(({ userId, submissionId }) => (userId === user ? [submissionId] : []));

const freeStatement = (user: InProcessUser): Rows =>
  user.rows("SELECT submission_id AS id,consumed_at_ms AS consumed FROM statement_backfill");

const originals = (user: InProcessUser): Rows =>
  user.rows("SELECT id,object_deleted_at_ms AS deleted FROM statement_staging_objects");

it.live("offers unfinished statements and photos again only while no erasure drains", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const erasing = yield* journey.join({ phone: true });
    const user = yield* journey.join({ phone: true });

    const prepare = Effect.fnUntraced(function* (owner: InProcessUser) {
      const ids = [yield* sendPhoto(owner), yield* upload(owner)];
      owner.rows("UPDATE media_submissions SET work_last_attempt_at_ms=NULL");
      owner.rows("UPDATE statement_submissions SET work_last_attempt_at_ms=NULL");

      return { ids, before: offeredIds(journey, owner).length };
    });

    const drained = yield* prepare(erasing);
    const live = yield* prepare(user);
    erasing.rows(
      "INSERT INTO erasure_requests(id,user_id,state) VALUES('erasure',?,'Draining')",
      erasing.user
    );
    yield* alarm(journey, erasing);
    expect(offeredIds(journey, erasing)).toHaveLength(drained.before);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(offeredIds(journey, user).slice(live.before)).toEqual(live.ids);
  })
);

const stagedDocuments = (user: InProcessUser): ReadonlyArray<string> =>
  user.rows("SELECT id FROM statement_documents ORDER BY rowid").map(({ id }) => text(id));

const writersOf = (user: InProcessUser): ReadonlyArray<string> =>
  user.rows("SELECT nonce FROM original_writers").map(({ nonce }) => text(nonce));

const stagedKey = (user: InProcessUser): string =>
  text(user.rows("SELECT object_key AS objectKey FROM statement_documents")[0]?.objectKey);

const csv = {
  type: "document",
  document: { id: "media_statement_123", filename: "a.csv" },
} as const;

it.live("keeps an expired original until its unconfirmed write appears", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join();
    const { statements } = journey.buckets;
    const id = yield* upload(user);
    const key = stagedKey(user);
    yield* wait(() => statements.binding.delete(key));
    user.rows(
      "INSERT INTO original_writers(nonce,bucket,object_key) VALUES('late','statement',?)",
      key
    );

    vi.setSystemTime(now + originalMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect([stagedDocuments(user), writersOf(user)]).toEqual([[id], ["late"]]);
    expect(originals(user)).toEqual([{ id, deleted: null }]);

    yield* wait(() =>
      statements.binding.put(key, "encabezado,valor\n", { customMetadata: { writer: "late" } })
    );
    const retry = now + originalMs + minuteMs;
    vi.setSystemTime(retry - 1);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(statements.objects.size).toBe(1);
    vi.setSystemTime(retry);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(statements.objects.size).toBe(0);
    expect(originals(user)).toEqual([{ id, deleted: retry }]);
    expect([stagedDocuments(user), writersOf(user)]).toEqual([[], []]);
  })
);

it.live("cancels an original that is still being written when it expires", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const { statements } = journey.buckets;
    const landing: Array<Parameters<Parameters<typeof statements.onPut>[0]>[0]> = [];
    statements.onPut((write) => {
      landing.push(write);

      return Promise.reject(new Error("The reply of R2 is late"));
    });
    expect(yield* deliver(user, csv)).toBe(503);
    expect(landing).toHaveLength(1);
    expect(writersOf(user)).toHaveLength(1);

    vi.setSystemTime(now + originalMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect([stagedDocuments(user), writersOf(user)]).toEqual([[], []]);
    const late = yield* wait(() => Promise.allSettled(landing.map((write) => write())));
    expect(late.map(({ status }) => status)).toEqual(["rejected"]);
    expect(statements.objects.size).toBe(0);
  })
);

it.live("stores nothing when an upload starts only after its original expired", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const { statements } = journey.buckets;
    const create = statements.binding.createMultipartUpload.bind(statements.binding);
    const requested = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    vi.spyOn(statements.binding, "createMultipartUpload").mockImplementation((key, options) => {
      requested.resolve();

      return answered.promise.then(() => create(key, options));
    });

    const sending = yield* deliver(user, csv).pipe(Effect.forkChild({ startImmediately: true }));
    yield* wait(() => requested.promise);
    expect(writersOf(user)).toHaveLength(1);
    vi.setSystemTime(now + originalMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect([stagedDocuments(user), writersOf(user)]).toEqual([[], []]);

    answered.resolve();
    expect(yield* Fiber.join(sending)).toBe(503);
    expect(statements.objects.size).toBe(0);
  })
);

it.live("keeps an original that another writer stored and retries a minute later", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join();
    const { statements } = journey.buckets;
    const id = yield* upload(user);
    const key = stagedKey(user);
    const { uploadId } = yield* wait(() => statements.binding.createMultipartUpload(key));
    user.rows(
      "INSERT INTO original_writers(nonce,bucket,object_key,upload_id) VALUES('other','statement',?,?)",
      key,
      uploadId
    );

    vi.setSystemTime(now + originalMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(writersOf(user)).toEqual(["other"]);
    expect(Array.from(statements.objects.keys())).toEqual([key]);

    yield* wait(() => statements.binding.delete(key));
    vi.setSystemTime(now + originalMs + minuteMs - 1);
    expect(yield* alarm(journey, user)).toBe("done");
    expect([stagedDocuments(user), writersOf(user)]).toEqual([[id], ["other"]]);
    vi.setSystemTime(now + originalMs + minuteMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect([stagedDocuments(user), writersOf(user)]).toEqual([[], []]);
  })
);

it.live("reaches the next expired original although the first page cannot finish", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join();
    const pageSize = 32;
    user.rows(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=${pageSize})
       INSERT INTO statement_documents(id,user_id,occurred_at_ms,received_at_ms,expires_at_ms,object_key,last_stage_attempt_at_ms,kind)
       SELECT 'document-'||i,?1,1,1,100+i,'users/'||?1||'/staging/statement/v1/'||i,1,'statement' FROM n`,
      user.user
    );
    const next = `document-${pageSize + 1}`;
    user.rows(
      "INSERT INTO original_writers(nonce,bucket,object_key) SELECT id,'statement',object_key FROM statement_documents WHERE id<>?",
      next
    );

    expect(yield* alarm(journey, user)).toBe("done");
    expect(stagedDocuments(user)).toContain(next);
    vi.setSystemTime(now + 1);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(stagedDocuments(user)).toHaveLength(pageSize);
    expect(stagedDocuments(user)).not.toContain(next);
    expect(writersOf(user)).toHaveLength(pageSize);
  })
);

it.live("offers a statement again when closing an overdue photo fails", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    yield* sendPhoto(user);
    vi.setSystemTime(now + readingMs);
    const id = yield* upload(user);
    user.rows("UPDATE statement_submissions SET work_last_attempt_at_ms=NULL");
    failStep(user, "UPDATE OF outcome ON media_submissions");
    const before = offeredIds(journey, user).length;

    expect(yield* alarm(journey, user)).toBe("failed");
    expect(photos(user)).toEqual([unread]);
    expect(offeredIds(journey, user).slice(before)).toContain(id);
    user.rows("DROP TRIGGER stuck");
    expect(yield* alarm(journey, user)).toBe("done");
    expect(photos(user)).toMatchObject([{ outcome: "failed" }]);
  })
);

it.live.each([
  {
    name: "apologizes to a User with Consent",
    revocation: [],
    messages: [
      "No pude leer tu foto por un problema de nuestro lado y no la conté entre tus fotos gratis. Envíamela otra vez en un rato.",
    ],
  },
  {
    name: "sends nothing to a User who withdrew Consent",
    revocation: [
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) SELECT 'withdrawn',user_id,'processing_withdrawal',occurred_at_ms FROM consent_history",
    ],
    messages: [],
  },
  {
    name: "tells nothing to a User without any grant",
    revocation: ["DROP TRIGGER consent_history_no_delete", "DELETE FROM consent_history"],
    messages: [],
  },
])("closes a photo unread for 23 hours and $name", ({ revocation, messages }) =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    yield* sendPhoto(user);

    for (const statement of revocation) user.rows(statement);

    vi.setSystemTime(now + readingMs - 1);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(photos(user)).toEqual([unread]);
    vi.setSystemTime(now + readingMs);
    expect(yield* alarm(journey, user)).toBe("done");
    yield* journey.settle;

    expect(photos(user)).toEqual([
      { outcome: "failed", media: null, held: 0, settled: now + readingMs },
    ]);
    expect(user.rows("SELECT id FROM media_capacity_receipts")).toEqual([]);
    expect(
      journey.directoryRows("SELECT slot FROM media_capacity_slots WHERE receipt IS NOT NULL")
    ).toEqual([]);
    vi.setSystemTime(now + readingMs + minuteMs);
    yield* journey.settle;
    expect(journey.messages()).toEqual(messages);
    expect(user.rows("SELECT identity FROM commercial_allowance_consumptions")).toEqual([]);
  })
);

it.live("holds the Free statement until its review evidence expires", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join();
    const id = yield* upload(user);
    yield* journey.settle;
    const held = [{ id, consumed: null }];

    const retained = (): Rows =>
      user.rows(
        "SELECT evidence_state AS state,original_evidence IS NOT NULL AS original FROM ingestion_review_items"
      );

    vi.setSystemTime(now + originalMs - 1);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(journey.buckets.statements.objects.size).toBe(1);
    vi.setSystemTime(now + originalMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(journey.buckets.statements.objects.size).toBe(0);
    expect(originals(user)).toEqual([{ id, deleted: now + originalMs }]);
    expect(freeStatement(user)).toEqual(held);

    vi.setSystemTime(now + monthMs - 1);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(freeStatement(user)).toEqual(held);
    expect(retained()).toEqual([{ state: "retained", original: 1 }]);
    vi.setSystemTime(now + monthMs);
    expect(yield* alarm(journey, user)).toBe("done");
    expect(freeStatement(user)).toEqual([]);
    expect(retained()).toEqual([{ state: "expired", original: 0 }]);
  })
);

it.live("forgets the content of a Turn older than 30 days and keeps its state", () =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join();
    const other = yield* journey.join();

    const seed = (owner: InProcessUser, turn: string, settled: number): void => {
      owner.rows(
        "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms,compacted_text,compacted_through) VALUES(?1,?2,'{}',?3,?3,'resumen',1)",
        "session-" + turn,
        owner.user,
        settled
      );
      owner.rows(
        "INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state,answer,terminal_ms) VALUES(?1,?2,?3,?4,?4,'¿Cuánto gasté?','completed','Gastaste 20.',?4)",
        turn,
        owner.user,
        "session-" + turn,
        settled
      );
      owner.rows(
        "INSERT INTO hosted_transcript(session_id,turn_id,entry_json) VALUES(?,?,'{}')",
        "session-" + turn,
        turn
      );
    };

    const content = (owner: InProcessUser): Rows =>
      owner.rows(
        "SELECT t.id,t.state,t.request_text AS request,t.answer,s.compacted_text AS compacted,s.compacted_through AS through,(SELECT count(*) FROM hosted_transcript WHERE turn_id=t.id) AS entries FROM hosted_turns t JOIN hosted_agent_sessions s ON s.id=t.session_id ORDER BY t.id"
      );

    const kept = {
      state: "completed",
      request: "¿Cuánto gasté?",
      answer: "Gastaste 20.",
      compacted: "resumen",
      through: 1,
      entries: 1,
    };

    seed(user, "current", now - monthMs);
    seed(user, "old", now - monthMs - 1);
    seed(other, "other", now - monthMs - 1);
    expect(yield* alarm(journey, user)).toBe("done");

    expect(content(user)).toEqual([
      { id: "current", ...kept },
      {
        id: "old",
        state: "completed",
        request: "",
        answer: null,
        compacted: null,
        through: 0,
        entries: 0,
      },
    ]);
    expect(content(other)).toEqual([{ id: "other", ...kept }]);
  })
);

it.live.each(["queued", "processing"])(
  "fails an expired %s statement although email retention fails",
  (status) =>
    Effect.gen(function* () {
      const now = yield* freeze;
      const journey = startJourney();
      const user = yield* journey.join();
      const other = yield* journey.join();
      const id = yield* upload(user);
      const untouched = yield* upload(other);

      if (status === "processing") {
        const work = Activity.StatementWork({
          version: 1,
          userId: user.user,
          submissionId: StatementSubmissionId.make(id),
        });

        failStep(user, "INSERT ON ingestion_review_items");
        yield* wait(() =>
          journey.user(user.user).fetch("https://coordinator.internal/statement-work", {
            method: "POST",
            body: JSON.stringify(work),
          })
        );
        user.rows("DROP TRIGGER stuck");
      }

      const statement = (owner: InProcessUser): Rows =>
        owner.rows(
          "SELECT id,status,failure_reason AS reason,started_at_ms AS started,completed_at_ms AS completed,work_published_at_ms IS NOT NULL AS offered FROM statement_submissions"
        );

      const live = {
        id,
        status,
        reason: null,
        started: status === "processing" ? now : null,
        completed: null,
        offered: 1,
      };

      expect(statement(user)).toEqual([live]);
      vi.setSystemTime(now + originalMs - 1);
      expect(yield* alarm(journey, user)).toBe("done");
      expect(statement(user)).toEqual([live]);
      expect(freeStatement(user)).toEqual([{ id, consumed: null }]);

      user.rows(
        "INSERT INTO forwarded_email_receipts(id,user_id,object_key,state,expires_at_ms) VALUES('email',?1,'users/'||?1||'/email/original','discarding',1)",
        user.user
      );
      const remove = vi.spyOn(journey.buckets.email.binding, "delete");
      remove.mockRejectedValue(new Error("R2 is unavailable"));

      const expired = now + originalMs;
      vi.setSystemTime(expired);
      expect(yield* alarm(journey, user)).toBe("failed");
      expect(remove).toHaveBeenCalled();
      expect(statement(user)).toEqual([
        {
          id,
          status: "failed",
          reason: "retention-expired",
          started: live.started ?? expired,
          completed: expired,
          offered: 0,
        },
      ]);
      expect(originals(user)).toEqual([{ id, deleted: expired }]);
      expect(freeStatement(user)).toEqual([]);

      expect(statement(other)).toMatchObject([{ id: untouched, status: "queued", reason: null }]);
      expect(originals(other)).toEqual([{ id: untouched, deleted: null }]);
      expect(Array.from(journey.buckets.statements.objects.keys())).toEqual(
        other.rows("SELECT object_key FROM statement_staging_objects").map((row) => row.object_key)
      );
      remove.mockRestore();
      const emails = (): Rows => user.rows("SELECT id FROM forwarded_email_receipts");
      vi.setSystemTime(expired + minuteMs - 1);
      expect(yield* alarm(journey, user)).toBe("done");
      expect(emails()).toEqual([{ id: "email" }]);
      vi.setSystemTime(expired + minuteMs);
      expect(yield* alarm(journey, user)).toBe("done");
      expect(emails()).toEqual([]);
    })
);

it.live.each([
  { attempt: "never attempted", ago: null, offered: true },
  { attempt: "attempted a minute ago", ago: minuteMs, offered: true },
  { attempt: "attempted just under a minute ago", ago: minuteMs - 1, offered: false },
])("decides whether to offer a statement $attempt although review retention fails", (scenario) =>
  Effect.gen(function* () {
    const now = yield* freeze;
    const journey = startJourney();
    const user = yield* journey.join();
    const id = yield* upload(user);
    user.rows(
      "UPDATE statement_submissions SET work_last_attempt_at_ms=?",
      scenario.ago === null ? null : now - scenario.ago
    );
    user.rows(
      "INSERT INTO whatsapp_voice_refusals(portfolio,message,user_id,claimed_ms,outcome) VALUES('p','m',?,1,'accepted')",
      user.user
    );
    failStep(user, "DELETE ON whatsapp_voice_refusals");
    const before = offeredIds(journey, user).length;

    expect(yield* alarm(journey, user)).toBe("failed");
    expect(offeredIds(journey, user).slice(before)).toEqual(scenario.offered ? [id] : []);
    user.rows("DROP TRIGGER stuck");
    expect(yield* alarm(journey, user)).toBe("done");
  })
);
