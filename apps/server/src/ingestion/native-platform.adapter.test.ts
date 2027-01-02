import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  type Cause,
  Context,
  Data,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schema,
} from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { retainedEmailLimit } from "~/directory/directory-contract";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { allowancePeriod } from "~/quotas/decisions.pure";
import { newId } from "~/secret-material/secret-material";
import { admitPurge, caseDriver } from "~/test-support/erasure-purge.test-fixture";
import {
  type NativeSubject,
  alice,
  bob,
  seed,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativePurgePlatform,
  nativeTransactionReadPlatform,
  settledCount,
  settledRows,
  workflowReaches,
} from "~/test-support/user-store.test-fixture";
import { generateDkimKey, signDkim } from "~/test-support/dkim-signing.test-fixture";
import {
  manualForward,
  providerRequests,
  publishKey,
} from "~/test-support/forwarding-journey.test-fixture";
import { type StatementCoordinatorActivity, localSampleReviewUrl } from "./ingestion-contract";
import { type SampleReviewCommand, SampleReviewResult, StatementSubmissionId } from "./model.pure";

class Deployment extends Context.Service<Deployment, { readonly runtime: Miniflare }>()(
  "@fidy/server/ingestion/native-platform.adapter.test/Deployment"
) {}

const Activity = Data.taggedEnum<typeof StatementCoordinatorActivity.Type>();

const ascending = (left: number, right: number): number => left - right;

const modelReplies = {
  receipt: {
    outcome: "single",
    amount: "45000",
    currency: "COP",
    direction: "outflow",
    counterparty: "Cafe Uno",
    date: null,
    time: null,
    category: "Otros",
  },
  email: { confidence: "uncertain" },
};

const ingestion = Layer.effect(
  Deployment,
  Effect.gen(function* () {
    const runtime = yield* (yield* nativePurgePlatform)(undefined, [], {
      OPENAI_API_KEY: "test-key",
      HOSTED_AI_MODEL: "gpt-6-luna",
    });

    const provider = yield* native(() =>
      runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", { name: "provider" })
    );

    yield* Effect.forEach(Object.entries(modelReplies), ([purpose, reply]) =>
      native(() =>
        provider.exec(`CREATE TABLE ${purpose}_model_replies(content TEXT NOT NULL)`)
      ).pipe(
        Effect.andThen(
          native(() =>
            provider.exec(`INSERT INTO ${purpose}_model_replies VALUES(?)`, JSON.stringify(reply))
          )
        )
      )
    );

    return { runtime };
  })
).pipe(Layer.provide(NodeFileSystem.layer));

const measured = Layer.effect(
  Deployment,
  Effect.gen(function* () {
    return { runtime: yield* (yield* nativeTransactionReadPlatform)() };
  })
).pipe(Layer.provide(NodeFileSystem.layer));

const stranger = (): NativeSubject => ({
  user: newId(),
  session: newId(),
  bearer: crypto
    .getRandomValues(new Uint8Array(32))
    .toBase64({ alphabet: "base64url", omitPadding: true }),
});

type Answer = Readonly<{ status: number; body: string }>;

const answered = (
  send: () => Promise<Readonly<{ status: number; text: () => Promise<string> }>>
): Effect.Effect<Answer> =>
  native(() =>
    send().then((response) => response.text().then((body) => ({ status: response.status, body })))
  );

const fixture = "https://fixture.invalid/";

const WorkerdClock = Schema.Tuple([Schema.Struct({ now: Schema.Int })]);

const join = Effect.fn(function* (subject: NativeSubject = stranger()) {
  const { runtime } = yield* Deployment;
  const owner = yield* seed(runtime, subject, false);

  const [{ now }] = yield* Schema.decodeUnknownEffect(WorkerdClock)(
    yield* owner.exec("SELECT CAST(round(unixepoch('subsec')*1000) AS INTEGER) AS now")
  );

  const directory = (
    sql: string,
    ...bindings: readonly (string | number)[]
  ): ReturnType<typeof owner.exec> => native(() => owner.directory.exec(sql, ...bindings));

  yield* directory("UPDATE session_routes SET carrier='app' WHERE session_id=?", subject.session);
  yield* owner.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES(?,?,'processing_grant',?)",
    newId(),
    subject.user,
    now
  );

  const store = (yield* native(() =>
    runtime.getDurableObjectNamespace("USER_STORE", "core")
  )).getByName(subject.user);

  const app = Effect.fn(function* (
    path: string,
    init: { method: string; body: string | Uint8Array<ArrayBuffer> } | {} = {}
  ) {
    return yield* answered(() =>
      runtime.dispatchFetch("https://api.fidyapp.com" + path, {
        ...init,
        headers: {
          authorization: "Bearer " + subject.bearer,
          "cf-connecting-ip": "192.0.2.35",
          connection: "close",
        },
      })
    );
  });

  const post = (url: string, body: string = ""): ReturnType<typeof answered> =>
    answered(() => store.fetch(url, { method: "POST", body }));

  return { ...owner, now, directory, subject, app, post };
});

type Member = Effect.Success<ReturnType<typeof join>>;

const Forwarding = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      address: Schema.Struct({ address: Schema.String }),
      remainingThisMonth: Schema.Int,
    }),
  })
);

const readForwarding = Effect.fn(function* (member: Member) {
  const read = yield* member.app("/ingestion/email-forwarding");
  expect(read.status).toBe(200);

  return (yield* Schema.decodeEffect(Forwarding)(read.body)).data;
});

const forwardingAddress = (member: Member): Effect.Effect<string, Schema.SchemaError> =>
  Effect.map(readForwarding(member), ({ address }) => address.address);

const mailTo = Effect.fn(function* (to: string, original: string) {
  const { runtime } = yield* Deployment;

  const { PRIVATE_EMAIL: worker } = yield* native(() =>
    runtime.getBindings<{ PRIVATE_EMAIL: Pick<Fetcher, "fetch"> }>("core")
  );

  const { status } = yield* answered(() =>
    worker.fetch(fixture + "production", {
      method: "POST",
      headers: { "fidy-fixture-to": to },
      body: original,
    })
  );

  return status;
});

const forwardBankEmail = Effect.fn(function* (to: string, text: string) {
  return yield* mailTo(
    to,
    manualForward({ to, quotedSender: "BBVA@bbvanet.com.co", html: `<p>${text}</p>` })
  );
});

const bucketOf = Effect.fn(function* (binding: string) {
  const { runtime } = yield* Deployment;

  return yield* native(() => runtime.getR2Bucket(binding, "core"));
});

type Bucket = Effect.Success<ReturnType<typeof bucketOf>>;

const stage = (bucket: Bucket, key: string): Effect.Effect<unknown> =>
  native(() => bucket.put(key, "synthetic"));

const objectsUnder = (bucket: Bucket, prefix: string): Effect.Effect<readonly unknown[]> =>
  Effect.map(
    native(() => bucket.list({ prefix })),
    ({ objects }) => objects
  );

const versionOf = (bucket: Bucket, key: string): Effect.Effect<string, Cause.NoSuchElementError> =>
  native(() => bucket.head(key)).pipe(
    Effect.flatMap(Effect.fromNullishOr),
    Effect.map(({ version }) => version)
  );

const seedCandidate = Effect.fn(function* (member: Member) {
  const [candidate, receipt] = [newId(), newId()];
  const expires = member.now + Duration.toMillis("90 days");

  yield* member.exec(
    "INSERT INTO forwarded_email_receipts(id,user_id,received_at_ms,expires_at_ms,state,outcome) VALUES(?,?,?,?,'queued','accepted')",
    receipt,
    member.subject.user,
    member.now,
    expires
  );
  yield* member.exec(
    "INSERT INTO ingest_sample_candidates(id,user_id,receipt_id,service_market,source_format,source_provider,parser_revision,anonymization_revision,structure,expires_at_ms) VALUES(?,?,?,'CO','notification-email','cloudflare-email','cloudflare-mime-v1','structural-tags-v1',?,?)",
    candidate,
    member.subject.user,
    receipt,
    '{"table":1,"tr":2,"td":3,"p":0,"span":0,"div":0}',
    expires
  );
});

const reviewer = {
  issuer: "https://fixture.cloudflareaccess.com",
  operator: "reviewer-1",
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const reviewSample = Effect.fn(function* (
  member: Member,
  command: typeof SampleReviewCommand.Type
) {
  const body = yield* encodeJson({
    command,
    authority: {
      ...reviewer,
      permission: "ingestion.reviewSample",
      deadline: member.now + 60_000,
    },
  });

  return yield* member.post(localSampleReviewUrl, body);
});

const decodeReview = Schema.decodeUnknownEffect(Schema.fromJsonString(SampleReviewResult));

const previewSample = Effect.fn(function* (member: Member) {
  const userId = member.subject.user;
  yield* seedCandidate(member);

  const preview = yield* decodeReview(
    (yield* reviewSample(member, { action: "preview", userId })).body
  );

  if (preview.status !== "preview") return yield* Effect.die("The candidate was not previewed");
  const { candidateId, revision, digest, artifact } = preview;

  return {
    artifact: yield* encodeJson(artifact),
    digest,
    approve: reviewSample(member, { action: "approve", userId, candidateId, revision, digest }),
  };
});

const holdOriginal = Effect.fn(function* (member: Member, to: string) {
  yield* member.post(fixture + "hold-original");

  const sending = yield* forwardBankEmail(to, "Compra").pipe(
    Effect.exit,
    Effect.forkChild({ startImmediately: true })
  );

  const [writer] = yield* settledCount(1)(
    member.user,
    "SELECT nonce,object_key AS key FROM original_writers WHERE length(upload_id)>0"
  );

  const { nonce, key } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ nonce: Schema.String, key: Schema.String })
  )(writer);

  return { nonce, key, sending };
});

it.layer(ingestion, { excludeTestServices: true })((test) => {
  test.effect("admits one Free statement and two Free photos of ten files sent at once", () =>
    Effect.gen(function* () {
      const member = yield* join();
      const jpeg = Uint8Array.fromBase64("/9j/wAALCAZABLABAREA/9k=");

      const statements = Array.from({ length: 5 }, (_, index) =>
        new TextEncoder().encode(
          `fecha,valor,moneda,contraparte\n2026-08-01,-${index + 1}000,COP,Cafe\n`
        )
      );

      const photos = Array.from({ length: 5 }, (_, index) => Uint8Array.from([...jpeg, index]));

      const answers = yield* Effect.forEach(
        [...statements, ...photos],
        (body) => member.app("/ingestion/files/" + newId(), { method: "PUT", body }),
        { concurrency: "unbounded" }
      );

      const statuses = answers.map(({ status }) => status);
      expect(statuses.slice(0, 5).toSorted(ascending)).toEqual([202, 402, 402, 402, 402]);
      expect(statuses.slice(5).toSorted(ascending)).toEqual([202, 202, 402, 402, 402]);
      yield* settledCount(3)(member.user, "SELECT id FROM transactions");
      expect(
        yield* member.exec(
          "SELECT (SELECT count(*) FROM statement_submissions) AS statements,(SELECT count(*) FROM statement_backfill b JOIN statement_submissions s ON s.id=b.submission_id) AS held,(SELECT count(*) FROM media_submissions) AS photos,(SELECT count(*) FROM statement_documents WHERE id NOT IN(SELECT id FROM statement_submissions UNION SELECT id FROM media_submissions)) AS refused,(SELECT sum(units) FROM commercial_allowance_consumptions WHERE allowance='media_submission') AS spent"
        )
      ).toEqual([{ statements: 1, held: 1, photos: 2, refused: 0, spent: 2 }]);
    })
  );

  test.effect("confirms exactly five of eight Gmail verifications that arrive at once", () =>
    Effect.gen(function* () {
      const { runtime } = yield* Deployment;
      const member = yield* join();
      const to = yield* forwardingAddress(member);
      const key = yield* generateDkimKey();
      yield* publishKey(runtime, "burst._domainkey.google.com", key);

      const links = Array.from(
        { length: 8 },
        (_, index) => `https://mail-settings.google.com/mail/vf-burst-${index}`
      );

      const originals = yield* Effect.forEach(links, (link) =>
        signDkim(
          [
            "From: Gmail Team <forwarding-noreply@google.com>",
            "To: " + to,
            "Subject: Gmail Forwarding Confirmation",
            "Content-Type: text/plain; charset=utf-8",
            "",
            "Confirm: " + link,
            "",
          ].join("\r\n"),
          { key, domain: "google.com", selector: "burst", headers: ["from", "to", "subject"] }
        )
      );

      const statuses = yield* Effect.forEach(originals, (original) => mailTo(to, original), {
        concurrency: "unbounded",
      });

      expect(statuses.toSorted(ascending)).toEqual([204, 204, 204, 204, 204, 422, 422, 422]);

      const confirmed = (yield* providerRequests(runtime)).flatMap(({ kind, detail }) =>
        kind === "gmail-confirmation" ? [detail] : []
      );

      expect(confirmed.toSorted()).toEqual(links.filter((_, index) => statuses[index] === 204));
    })
  );

  test.effect("completes a dead-lettered statement on the next work check", () =>
    Effect.gen(function* () {
      const { runtime } = yield* Deployment;
      const member = yield* join();
      const id = newId();

      const standing = member.exec(
        "SELECT status,work_published_at_ms IS NOT NULL AS pending,processed_rows AS rows,processed_review_rows AS reviews FROM statement_submissions"
      );

      const reviews = member.exec(
        "SELECT statement_submission_id AS submission,record_number AS record,evidence_state AS evidence FROM ingestion_review_items ORDER BY record_number"
      );

      yield* member.exec(
        "CREATE TRIGGER break_handoff AFTER INSERT ON statement_submissions BEGIN UPDATE statement_submissions SET time_zone=NULL WHERE id=NEW.id; END"
      );

      const sent = yield* member.app("/ingestion/files/" + id, {
        method: "PUT",
        body: "encabezado,valor\nprimero,20\nsegundo,50\n",
      });

      expect(sent.status).toBe(202);
      const deadLetters = yield* native(() => runtime.getWorker("private-email-fixture"));
      yield* answered(() => deadLetters.fetch(fixture + "?dead-lettered=" + id));
      expect(yield* standing).toEqual([{ status: "queued", pending: 1, rows: 0, reviews: 0 }]);
      expect(yield* reviews).toEqual([]);

      yield* member.exec("DROP TRIGGER break_handoff");
      yield* member.exec(
        "UPDATE statement_submissions SET time_zone='America/Bogota',work_last_attempt_at_ms=work_last_attempt_at_ms-60000"
      );
      yield* member.post(ownerCheckUrl);
      yield* settledRows(
        member.user,
        "SELECT 1 FROM statement_submissions WHERE status='completed'"
      );
      yield* workflowReaches(runtime)({
        binding: "STATEMENT_EXTRACTION_WORKFLOW",
        id: `${member.subject.user}_${id}`,
        status: "complete",
      });
      expect(yield* standing).toEqual([{ status: "completed", pending: 0, rows: 2, reviews: 2 }]);
      expect(yield* reviews).toEqual([
        { submission: id, record: 2, evidence: "retained" },
        { submission: id, record: 3, evidence: "retained" },
      ]);
    })
  );

  test.effect("cancels an original that is still being written when its receipt expires", () =>
    Effect.gen(function* () {
      const member = yield* join();
      const bucket = yield* bucketOf("EMAIL_BUCKET");
      const to = yield* forwardingAddress(member);
      const { key, sending } = yield* holdOriginal(member, to);
      const past = member.now - 1;

      const receipt = member.exec(
        "SELECT state,object_key AS key,(SELECT group_concat(nonce) FROM original_writers) AS writers FROM forwarded_email_receipts"
      );

      yield* member.exec("UPDATE forwarded_email_receipts SET expires_at_ms=?", past);
      yield* member.directory(
        "UPDATE email_capacity_slots SET expires_at_ms=? WHERE receipt IS NOT NULL",
        past
      );
      expect((yield* member.post(fixture + "user-alarm")).status).toBe(204);
      expect(yield* receipt).toEqual([{ state: "expired", key: null, writers: null }]);
      yield* member.post(fixture + "release-original");
      expect(Exit.isFailure(yield* Fiber.join(sending))).toBe(true);
      expect(yield* native(() => bucket.head(key))).toBeNull();
    })
  );

  test.effect("lets only one of two competing Users claim the last shared email slot", () =>
    Effect.gen(function* () {
      const members = yield* Effect.all([join(), join()]);
      const [{ directory, now }] = members;
      const bucket = yield* bucketOf("EMAIL_BUCKET");
      const addresses = yield* Effect.forEach(members, forwardingAddress);

      yield* directory(
        "WITH RECURSIVE pool(slot) AS (SELECT 1 UNION ALL SELECT slot+1 FROM pool WHERE slot<?) INSERT INTO email_capacity_slots(slot,generation,receipt,expires_at_ms,state) SELECT slot,1,'other-'||slot,?,'retained' FROM pool WHERE true ON CONFLICT(slot) DO UPDATE SET receipt=excluded.receipt,expires_at_ms=excluded.expires_at_ms,state=excluded.state",
        retainedEmailLimit - 1,
        now + Duration.toMillis("1 day")
      );

      const statuses = yield* Effect.forEach(addresses, (to) => forwardBankEmail(to, "Compra"), {
        concurrency: "unbounded",
      });

      expect(statuses.toSorted(ascending)).toEqual([204, 422]);
      const lost = statuses.indexOf(422);
      const [winner, loser] = lost === 0 ? [members[1], members[0]] : members;

      const [receipt] = yield* settledRows(
        winner.user,
        "SELECT id FROM forwarded_email_receipts WHERE capacity_settled=1"
      );

      expect(
        yield* directory(
          "SELECT slot,generation,receipt,state FROM email_capacity_slots WHERE receipt NOT LIKE 'other-%'"
        )
      ).toEqual([
        { slot: retainedEmailLimit, generation: 1, receipt: receipt?.id, state: "retained" },
      ]);
      expect(yield* forwardBankEmail(addresses[lost] ?? "", "Otra compra")).toBe(422);
      yield* settledCount(0)(loser.user, "SELECT 1 FROM forwarded_email_receipts");
      expect(yield* objectsUnder(bucket, `users/${loser.subject.user}/`)).toEqual([]);
      yield* directory("DELETE FROM email_capacity_slots");
    })
  );

  test.effect("approves a sample again without writing its published object twice", () =>
    Effect.gen(function* () {
      const member = yield* join();
      const bucket = yield* bucketOf("SAMPLE_BUCKET");

      yield* member.exec(
        "CREATE TRIGGER leave_to_reviewer AFTER INSERT ON ingest_sample_decisions BEGIN UPDATE ingest_sample_decisions SET due_ms=9000000000000 WHERE candidate_id=NEW.candidate_id; END"
      );
      yield* member.exec(
        "CREATE TRIGGER lose_publication BEFORE UPDATE OF phase ON ingest_sample_decisions BEGIN SELECT RAISE(ABORT,'lost'); END"
      );
      const lost = yield* previewSample(member);
      expect((yield* lost.approve).status).toBe(503);

      expect(
        yield* member.exec("SELECT phase,artifact,issuer,operator FROM ingest_sample_decisions")
      ).toEqual([{ ...reviewer, phase: "approved", artifact: lost.artifact }]);

      const [{ sampleId }] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ sampleId: Schema.String })])
      )(yield* member.exec("SELECT sample_id AS sampleId FROM ingest_sample_decisions"));

      const kept = "samples/" + sampleId;
      const version = yield* versionOf(bucket, kept);
      yield* member.exec("DROP TRIGGER lose_publication");
      expect(yield* decodeReview((yield* lost.approve).body)).toEqual({
        status: "published",
        sampleId,
      });
      expect(yield* versionOf(bucket, kept)).toBe(version);
    })
  );

  test.effect(
    "erases a User's stores after cancelling an original that is still being written",
    () =>
      Effect.gen(function* () {
        const { runtime } = yield* Deployment;
        const member = yield* join(alice);
        const emails = yield* bucketOf("EMAIL_BUCKET");
        const statements = yield* bucketOf("STATEMENT_STAGING_BUCKET");
        const own = `users/${alice.user}/`;
        const neighbour = `users/${bob.user}/kept`;
        yield* stage(statements, own + "staging/statement/v1/left");
        yield* stage(statements, neighbour);
        const to = yield* forwardingAddress(member);
        const { key, sending } = yield* holdOriginal(member, to);
        const driver = yield* caseDriver(runtime);

        const held = member.directory(
          "SELECT count(*) AS held FROM email_capacity_slots WHERE receipt IS NOT NULL"
        );

        expect(yield* held).toEqual([{ held: 1 }]);
        yield* member.directory("UPDATE session_routes SET carrier='browser'");
        expect((yield* admitPurge(runtime)).status).toBe(202);
        expect(
          yield* driver
            .step()
            .pipe(Effect.repeat({ until: (phase) => phase === "ExternalPending", times: 12 }))
        ).toBe("ExternalPending");

        yield* member.post(fixture + "release-original");
        expect(Exit.isFailure(yield* Fiber.join(sending))).toBe(true);
        expect(yield* native(() => emails.head(key))).toBeNull();
        expect(yield* objectsUnder(emails, own)).toEqual([]);
        expect(yield* objectsUnder(statements, own)).toEqual([]);
        expect(yield* native(() => statements.head(neighbour))).not.toBeNull();
        expect(yield* held).toEqual([{ held: 0 }]);
        expect((yield* member.post(fixture + "storage")).body).toBe('{"keys":0,"alarm":null}');
      })
  );
});

const rowsReadBy = Effect.fn(function* <A, E, R>(member: Member, work: Effect.Effect<A, E, R>) {
  const take = member.post(fixture + "rows-read");
  yield* take;
  const answer = yield* work;
  const rowsRead = Number((yield* take).body);
  expect(rowsRead).toBeGreaterThan(0);

  return { answer, rowsRead };
});

const series = (count: number): string =>
  `WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n<${count})`;

const seedStatement = Effect.fn(function* (member: Member, status: string, rows: number) {
  const id = newId();
  const expires = member.now + Duration.toMillis("1 day");

  yield* member.exec(
    "INSERT INTO statement_staging_objects(id,user_id,object_key,byte_length,sha256,status,created_at_ms,expires_at_ms,published_submission_id,source_format) VALUES(?1,?2,?1,1,?3,'published',?4,?5,?1,'csv')",
    id,
    member.subject.user,
    "0".repeat(64),
    member.now,
    expires
  );
  yield* member.exec(
    "INSERT INTO statement_submissions(id,user_id,idempotency_key,staging_id,submitted_at_ms,source_format,parser_revision,service_market,locale,time_zone,retention_expires_at_ms,status,materialized_rows,headers_json) VALUES(?1,?2,?1,?1,?3,'csv','statement-reading-v2','CO','es-CO','America/Bogota',?4,?5,?6,'[]')",
    id,
    member.subject.user,
    member.now,
    expires,
    status,
    rows
  );

  return id;
});

const seedReviews = Effect.fn(function* (
  member: Member,
  {
    count,
    evidence,
    expires,
  }: Readonly<{ count: number; evidence: "retained" | "expired"; expires: number }>
) {
  const submission = yield* seedStatement(member, "completed", count);

  yield* member.exec(
    `${series(count)} INSERT INTO ingestion_review_items(id,user_id,source_kind,statement_submission_id,record_number,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,source_format,parser_revision,extractor_revision,original_evidence,issues_json,evidence_state) SELECT printf('%s%06d',substr(?1,1,30),n),?2,'statement',?1,n,'mapping-unavailable',?3,?4,'CO','es-CO','America/Bogota','csv','fixture','fixture',CASE ?5 WHEN 'retained' THEN '{}' END,'[]',?5 FROM series`,
    submission,
    member.subject.user,
    member.now,
    expires,
    evidence
  );
});

it.layer(measured, { excludeTestServices: true })((test) => {
  test.effect("runs the alarm and reads the Forwarding address beside a settled history", () =>
    Effect.gen(function* () {
      const member = yield* join();
      const { now, subject } = member;
      yield* member.exec(
        "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) VALUES('session',?1,'{}',?2,?2)",
        subject.user,
        now
      );
      yield* Effect.forEach(
        [
          `${series(200)} INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state,terminal_ms) SELECT 'turn-'||n,?1,'session',?2,?2,'hola','completed',?2 FROM series`,
          `${series(2000)} INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,capacity_held,sent_at_ms,settled_at_ms,outcome) SELECT 'media-'||n,?1,'portfolio','bsuid','message-'||n,'digest',?2,?2+2592000000,'CO','es-CO','America/Bogota',0,?2,?2,'needs-review' FROM series`,
          `${series(2000)} INSERT INTO ingestion_review_items(id,user_id,source_kind,media_submission_id,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,workspace_state,workspace_revision,workspace_updated_at_ms,workspace_archive_row_ref) SELECT 'review-'||n,?1,'media','media-'||n,'missing-required-fact',?2,?2+2592000000,'CO','es-CO','America/Bogota','skipped',1,?2,'row-'||n FROM series`,
        ],
        (history) => member.exec(history, subject.user, now)
      );
      yield* member.exec(
        `${series(4003)} INSERT INTO commercial_allowance_consumptions SELECT ?1,'forwarded_email','email-'||n,?2,?3,n>4000 FROM series`,
        subject.user,
        DateTime.toEpochMillis(allowancePeriod(DateTime.makeUnsafe(now)).startsAt),
        now
      );

      const alarm = yield* rowsReadBy(member, member.post(fixture + "user-alarm"));
      expect(alarm.answer.status).toBe(204);
      expect(alarm.rowsRead).toBeLessThan(2000);

      const forwarding = yield* rowsReadBy(member, readForwarding(member));
      expect(forwarding.answer.remainingThisMonth).toBe(27);
      expect(forwarding.rowsRead).toBeLessThan(500);
    })
  );

  test.effect("counts and settles NeedsReviewItems within their read budgets", () =>
    Effect.gen(function* () {
      const member = yield* join();
      const later = member.now + Duration.toMillis("30 days");
      yield* seedReviews(member, { count: 10_000, evidence: "expired", expires: member.now - 1 });
      yield* seedReviews(member, { count: 2, evidence: "retained", expires: later });

      const pending = yield* rowsReadBy(member, member.app("/ingestion/review-workspace?limit=0"));
      expect(pending.answer).toEqual({
        status: 200,
        body: '{"data":{"pendingCount":2,"total":2,"items":[]},"next":[]}',
      });
      expect(pending.rowsRead).toBeLessThan(500);
      expect(yield* member.app("/ingestion/review-workspace?limit=0&status=expired")).toEqual({
        status: 200,
        body: '{"data":{"pendingCount":2,"total":10000,"items":[]},"next":[]}',
      });

      yield* seedReviews(member, { count: 4998, evidence: "retained", expires: later });
      const submission = yield* seedStatement(member, "processing", 64);
      yield* member.exec(
        `${series(64)} INSERT INTO statement_parts SELECT ?1,n-1,json_object('recordNumber',n,'evidence',json_object('sourceFormat','csv','recordNumber',n,'startLine',n,'endLine',n,'rawRecord','fila','fields',json_array('fila')),'outcome','needs-review','reason','mapping-unavailable','issues',json_array()) FROM series`,
        submission
      );

      const settleChunk = member.post(
        "https://coordinator.internal/statement-work",
        yield* encodeJson(
          Activity.StatementWork({
            version: 1,
            userId: member.subject.user,
            submissionId: StatementSubmissionId.make(submission),
          })
        )
      );

      const settled = yield* rowsReadBy(member, Effect.all([settleChunk, settleChunk]));
      expect(settled.answer.map(({ status }) => status)).toEqual([202, 200]);
      expect(settled.rowsRead).toBeLessThan(25_000);
      expect(
        yield* member.exec(
          "SELECT evidence_state AS evidence,count(*) AS items FROM ingestion_review_items WHERE statement_submission_id=? GROUP BY evidence_state",
          submission
        )
      ).toEqual([{ evidence: "expired", items: 64 }]);
    })
  );
});
