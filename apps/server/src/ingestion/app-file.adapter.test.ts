import { it } from "@effect/vitest";
import { Clock, Data, DateTime, Duration, Effect, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { oauthPaths, oauthResource } from "~/oauth-agents/declarations";
import { StatementSubmissionId } from "./declarations";
import { StatementWork } from "./ingestion-contract";
import { newId } from "~/secret-material/secret-material";
import { settledRowsOf } from "~/test-support/settled-rows.test-fixture";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";

const origin = "https://api.fidyapp.com";

const source = { "CF-Connecting-IP": "192.0.2.1" };

const header = "fecha,valor,moneda,contraparte\n";

const clear = `${header}2026-01-15,-45000.5,COP,Café Uno\n`;

const otherClear = `${header}2026-01-16,-12000,COP,Panadería Sol\n`;

const twoUnclear = `${header}2026-01-15,incierto,COP,Tienda\n2026-01-16,incierto,COP,Taller\n`;

const oneUnclear = `${header}2026-01-17,incierto,COP,Bodega\n`;

const unknownHeader = "Dia;Detalle;Monto\n2026-01-15;Café Uno;-45000\n";

const jpeg = Uint8Array.fromBase64("/9j/wAALCAZABLABAREA/9k=");

const photo = (mark: number): Uint8Array => Uint8Array.from([...jpeg, mark]);

const receipt = {
  outcome: "single",
  amount: "45000",
  currency: "COP",
  direction: "outflow",
  counterparty: "Café Uno",
  date: null,
  time: null,
  category: "Restaurantes",
};

const layout = {
  isStatement: true,
  header: 0,
  date: 0,
  description: 1,
  amount: 2,
  debit: null,
  credit: null,
  type: null,
  currency: null,
  currencyCode: "COP",
  dateOrder: "year-first",
  movements: [{ row: 1, direction: "outflow" }],
};

const taken = "Tu extracto gratis ya está en uso con otro archivo.";

type Refusal = Readonly<{
  error: Readonly<{ code: string; message: string }>;
  next: ReadonlyArray<never>;
}>;

const refusal = (code: string, message: string): Refusal => ({
  error: { code, message },
  next: [],
});

const paywall = refusal(
  "paywall_required",
  "The Free statement is already used. More statements require Pro access."
);

const differentFile = refusal("validation_failed", "This id already names a different file.");

const noAuthority = refusal(
  "unauthenticated",
  "Present a currently authorized credential and retry."
);

const rateLimited = {
  error: {
    code: "rate_limited",
    message: "Too many concurrent or recent requests. Retry later.",
    retryAfterSeconds: 1,
  },
  next: [],
};

type Answer = Readonly<{ status: number; body: unknown }>;

const Activity = Schema.TaggedStruct("StatementWork", StatementWork.fields);

const promised = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const raw = (journey: Journey, path: string, init: RequestInit): Effect.Effect<Response> =>
  promised(() => journey.request(new Request(new URL(path, origin), init)));

const answered = (call: Effect.Effect<Response>): Effect.Effect<Answer> =>
  Effect.flatMap(call, (response) =>
    Effect.map(
      promised(() => response.json()),
      (body: unknown) => ({ status: response.status, body })
    )
  );

const statuses = (
  calls: ReadonlyArray<Effect.Effect<Answer>>
): Effect.Effect<ReadonlyArray<number>> =>
  Effect.forEach(calls, (call) => Effect.map(call, ({ status }) => status));

const refill = (user: InProcessUser): void => {
  user.rows("DELETE FROM canonical_request_buckets");
};

const upload = (
  user: InProcessUser,
  id: string,
  body: string | Uint8Array
): Effect.Effect<Answer> => {
  refill(user);

  return answered(user.app(`/ingestion/files/${id}`, { method: "PUT", body }));
};

const read = (user: InProcessUser, path: string): Effect.Effect<Answer> => {
  refill(user);

  return answered(user.app(path));
};

const submission = (user: InProcessUser, id: string): Effect.Effect<Answer> =>
  read(user, `/ingestion/statements/${id}`);

type Items = Readonly<{ items: ReadonlyArray<unknown> }>;

const Edit = Data.taggedEnum<Data.TaggedEnum<{ Skip: Items; Restore: Items }>>();

const edit = (
  user: InProcessUser,
  kind: "Skip" | "Restore",
  chosen: ReadonlyArray<unknown>
): Effect.Effect<Answer> => {
  refill(user);

  return answered(
    user.app("/ingestion/review-workspace/edits", { body: Edit[kind]({ items: chosen }) })
  );
};

const pass = (duration: Duration.Input): void => {
  vi.advanceTimersByTime(Duration.toMillis(duration));
};

const documents = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows("SELECT id,kind FROM statement_documents ORDER BY rowid");

const holds = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows("SELECT submission_id FROM statement_backfill").map((row) => row.submission_id);

const submissions = (user: InProcessUser): ReadonlyArray<unknown> =>
  [
    ...user.rows("SELECT id FROM statement_submissions ORDER BY rowid"),
    ...user.rows("SELECT id FROM media_submissions ORDER BY rowid"),
  ].map((row) => row.id);

const items = (user: InProcessUser, statement: string): ReadonlyArray<unknown> =>
  user.rows(
    "SELECT id,coalesce(workspace_revision,0) AS revision FROM ingestion_review_items WHERE statement_submission_id=? ORDER BY record_number",
    statement
  );

const audits = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows(
    "SELECT record_type,session_id,outcome FROM audit_entries WHERE operation='ingestion.submitForExtraction' ORDER BY rowid"
  );

const startTrial = (user: InProcessUser): Effect.Effect<void> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    user.rows(
      "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
      now,
      now + Duration.toMillis("7 days")
    );
  });

const revoke = (user: InProcessUser, now: number): void => {
  user.rows("UPDATE web_sessions SET revoked_at_ms=?", now);
};

const joined = Effect.fn(function* (options?: Parameters<Journey["join"]>[0]) {
  const journey = startJourney();

  return { journey, user: yield* journey.join(options) };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a statement from the app", () => {
  it.live(
    "is admitted once, read exactly and kept bound to its bytes after they are forgotten",
    () =>
      Effect.gen(function* () {
        const { journey, user } = yield* joined();
        const id = newId();
        const at = DateTime.formatIso(yield* DateTime.now);

        const base = {
          id,
          sourceFormat: "csv",
          parserRevision: "statement-reading-v2",
          submittedAt: at,
        };

        const queued = { status: 202, body: { data: { ...base, status: "queued" }, next: [] } };

        expect(yield* upload(user, id, clear)).toEqual(queued);
        expect(yield* upload(user, id, clear)).toEqual(queued);
        expect(yield* upload(user, id, otherClear)).toEqual({ status: 409, body: differentFile });
        expect(yield* upload(user, id, jpeg)).toEqual({ status: 409, body: differentFile });
        expect(yield* upload(user, newId(), otherClear)).toEqual({ status: 402, body: paywall });
        expect(submissions(user)).toEqual([id]);
        expect(documents(user)).toEqual([{ id, kind: "statement" }]);
        expect(holds(user)).toEqual([id]);
        expect(audits(user)).toEqual(
          ["success", "success", ...Array.from({ length: 3 }, () => "validation_failed")].map(
            (outcome) => ({ record_type: "session_call", session_id: user.session, outcome })
          )
        );

        yield* journey.settle;

        const completed = {
          ...base,
          status: "completed",
          startedAt: at,
          completedAt: at,
          accounting: { inputRows: 1, acceptedRows: 1, needsReviewRows: 0 },
        };

        expect(yield* submission(user, id)).toEqual({
          status: 200,
          body: { data: completed, next: [] },
        });

        const recorded = yield* read(user, `/transactions?submissionId=${id}`);

        expect(recorded).toMatchObject({
          status: 200,
          body: {
            data: [
              {
                money: { amount: "45000.5", currency: "COP" },
                direction: "outflow",
                counterparty: "Café Uno",
                occurredAt: "2026-01-15T05:00:00.000Z",
              },
            ],
          },
        });
        expect(yield* read(user, `/transactions?submissionId=${newId()}`)).toMatchObject({
          status: 200,
          body: { data: [] },
        });
        expect(
          user.rows(
            "SELECT kind,interpretation_revision,interpretation_json,statement_submission_id,statement_record_number,content_sha256,source_format FROM source_attestations"
          )
        ).toEqual([
          {
            kind: "statement-line",
            interpretation_revision: "statement-reading-v2",
            interpretation_json: '{"currencyBasis":"explicit"}',
            statement_submission_id: id,
            statement_record_number: 2,
            content_sha256: new Bun.CryptoHasher("sha256").update(clear).digest("hex"),
            source_format: "csv",
          },
        ]);

        pass("24 hours");
        yield* journey.settle;
        expect(documents(user)).toEqual([]);
        expect([...journey.buckets.statements.objects.keys()]).toEqual([]);
        expect(yield* upload(user, id, clear)).toEqual({
          status: 202,
          body: { data: completed, next: [] },
        });
        expect(yield* upload(user, id, otherClear)).toEqual({ status: 409, body: differentFile });
        expect(yield* upload(user, newId(), otherClear)).toEqual({ status: 402, body: paywall });
      })
  );

  it.live("keeps two Users with the same id apart", () =>
    Effect.gen(function* () {
      const { journey, user: first } = yield* joined();
      const second = yield* journey.join();
      const id = newId();
      const own = newId();

      expect((yield* upload(first, id, clear)).status).toBe(202);
      expect((yield* upload(second, id, otherClear)).status).toBe(202);
      expect((yield* upload(first, own, photo(1))).status).toBe(202);
      yield* journey.settle;

      expect(yield* read(first, "/transactions")).toMatchObject({
        body: { data: [{ money: { amount: "45000.5" }, counterparty: "Café Uno" }] },
      });
      expect(yield* read(second, "/transactions")).toMatchObject({
        body: { data: [{ money: { amount: "12000" }, counterparty: "Panadería Sol" }] },
      });
      expect([submissions(first), submissions(second)]).toEqual([[id, own], [id]]);
      expect([holds(first), holds(second)]).toEqual([[id], [id]]);
      expect((yield* submission(first, own)).status).toBe(200);
      expect((yield* submission(second, own)).status).toBe(404);
    })
  );

  it.live("waits for a proper layout answer and settles the statement with it", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();
      journey.replies("layout", [{ isStatement: "quizás" }]);
      expect((yield* upload(user, id, unknownHeader)).status).toBe(202);

      const attempt = yield* promised(() =>
        journey.user(user.user).fetch("https://coordinator.internal/statement-work", {
          method: "POST",
          body: JSON.stringify(
            Activity.make({
              version: 1,
              userId: user.user,
              submissionId: StatementSubmissionId.make(id),
            })
          ),
        })
      );

      expect(attempt.status).toBe(503);
      expect(journey.requests("layout")).toHaveLength(1);
      expect(yield* submission(user, id)).toMatchObject({
        body: { data: { status: "processing" } },
      });
      expect(items(user, id)).toEqual([]);

      journey.replies("layout", [layout]);
      yield* journey.settle;
      expect(yield* submission(user, id)).toMatchObject({
        body: {
          data: {
            status: "completed",
            accounting: { inputRows: 1, acceptedRows: 1, needsReviewRows: 0 },
          },
        },
      });
      expect(yield* read(user, `/transactions?submissionId=${id}`)).toMatchObject({
        body: { data: [{ money: { amount: "45000", currency: "COP" } }] },
      });
      expect(items(user, id)).toEqual([]);
    })
  );

  it.live("goes to review when every layout answer is malformed", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();
      journey.replies("layout", [{ isStatement: "quizás" }]);
      expect((yield* upload(user, id, unknownHeader)).status).toBe(202);
      yield* journey.settle;
      expect(journey.requests("layout")).toHaveLength(3);
      expect(yield* submission(user, id)).toMatchObject({
        body: {
          data: {
            status: "awaiting-clarification",
            accounting: { inputRows: 1, acceptedRows: 0, needsReviewRows: 1 },
          },
        },
      });
      expect(user.rows("SELECT reason,record_number FROM ingestion_review_items")).toEqual([
        { reason: "mapping-unavailable", record_number: 2 },
      ]);
      expect(yield* read(user, "/transactions")).toMatchObject({ body: { data: [] } });
    })
  );
});

describe("the Free statement", () => {
  it.live.each(["live", "expired"])("releases on the last skip with a %s document", (state) =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();
      const other = newId();
      expect((yield* upload(user, id, twoUnclear)).status).toBe(202);
      yield* journey.settle;
      const [first, second] = items(user, id);

      if (state === "expired") pass("24 hours");

      expect((yield* edit(user, "Skip", [first])).status).toBe(200);
      expect(holds(user)).toEqual([id]);
      expect(yield* upload(user, other, clear)).toEqual({ status: 402, body: paywall });
      expect((yield* edit(user, "Skip", [second])).status).toBe(200);
      expect(holds(user)).toEqual([]);

      expect((yield* edit(user, "Restore", items(user, id).slice(0, 1))).status).toBe(200);
      expect(holds(user)).toEqual([id]);
      expect(yield* upload(user, other, clear)).toEqual({ status: 402, body: paywall });

      expect((yield* edit(user, "Skip", items(user, id).slice(0, 1))).status).toBe(200);
      expect((yield* upload(user, other, clear)).status).toBe(202);
      expect(holds(user)).toEqual([other]);

      expect(yield* edit(user, "Restore", items(user, id).slice(0, 1))).toMatchObject({
        status: 400,
        body: { error: { code: "validation_failed", message: taken } },
      });
      expect(
        user.rows("SELECT workspace_state FROM ingestion_review_items ORDER BY record_number")
      ).toEqual([{ workspace_state: "skipped" }, { workspace_state: "skipped" }]);
      expect(holds(user)).toEqual([other]);
    })
  );

  it.live("returns to one of two old statements, never to both", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const [first, second] = [newId(), newId()];

      yield* Effect.forEach(
        [
          [first, twoUnclear],
          [second, oneUnclear],
        ] as const,
        Effect.fnUntraced(function* ([id, file]) {
          expect((yield* upload(user, id, file)).status).toBe(202);
          yield* journey.settle;
          pass("24 hours");
          expect((yield* edit(user, "Skip", items(user, id))).status).toBe(200);
          expect(holds(user)).toEqual([]);
        })
      );

      expect(
        yield* edit(user, "Restore", [...items(user, first), ...items(user, second)])
      ).toMatchObject({ status: 400, body: { error: { message: taken } } });
      expect(holds(user)).toEqual([]);
      expect(
        user.rows("SELECT 1 FROM ingestion_review_items WHERE workspace_state!='skipped'")
      ).toEqual([]);

      expect((yield* edit(user, "Restore", items(user, second))).status).toBe(200);
      expect(holds(user)).toEqual([second]);
    })
  );

  it.live("ignores a statement sent during the TrialPeriod", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const [trial, free] = [newId(), newId()];
      yield* startTrial(user);
      expect((yield* upload(user, trial, twoUnclear)).status).toBe(202);
      yield* journey.settle;
      expect(holds(user)).toEqual([]);
      pass("8 days");

      const skipAndRestore = Effect.fnUntraced(function* (held: ReadonlyArray<string>) {
        expect((yield* edit(user, "Skip", items(user, trial))).status).toBe(200);
        expect(holds(user)).toEqual(held);
        expect((yield* edit(user, "Restore", items(user, trial))).status).toBe(200);
        expect(holds(user)).toEqual(held);
      });

      yield* skipAndRestore([]);
      expect((yield* upload(user, free, clear)).status).toBe(202);
      yield* skipAndRestore([free]);
      expect(yield* upload(user, newId(), otherClear)).toEqual({ status: 402, body: paywall });
    })
  );
});

const maximumBytes = 5 * 1024 * 1024;

const tooLarge = {
  status: 413,
  body: refusal("validation_failed", "The file is larger than 5 MiB."),
};

const unsupported = {
  status: 422,
  body: refusal("validation_failed", "Submit a CSV, XLSX, JPEG or PNG file."),
};

const interrupted = refusal("unavailable", "The operation is unavailable. Retry later.");

type Write = Parameters<Parameters<Journey["buckets"]["statements"]["onPut"]>[0]>[0];

const interveneInWrites = (
  journey: Journey,
  intervene: (count: number, write: Write) => ReturnType<Write>
): (() => number) => {
  let writes = 0;
  journey.buckets.statements.onPut((write) => {
    writes += 1;

    return intervene(writes, write);
  });

  return () => writes;
};

const loseReply = (write: Write): ReturnType<Write> =>
  write().then(() => Promise.reject(new Error("The reply was lost")));

const arriving = (
  [first, rest]: readonly [string, string],
  beforeRest: () => Promise<void>
): ReadableStream =>
  new ReadableStream({
    start: (controller): Promise<void> => {
      controller.enqueue(new TextEncoder().encode(first));

      return beforeRest().then(() => {
        controller.enqueue(new TextEncoder().encode(rest));
        controller.close();
      });
    },
  });

type Standing = Readonly<Record<"charged" | "documents", ReadonlyArray<unknown>>>;

type Interruptible = Readonly<{
  seen: ReadonlyArray<Standing>;
  send: (id: string, whileArriving: () => void) => Effect.Effect<Answer>;
}>;

const interruptible = (journey: Journey, user: InProcessUser): Interruptible => {
  const { until } = settledRowsOf(journey.user(user.user).storage);
  const sql = "SELECT subject FROM canonical_request_buckets";
  const seen: Array<Standing> = [];

  const send: Interruptible["send"] = (id, whileArriving) => {
    refill(user);

    const body = arriving([header, clear.slice(header.length)], () =>
      until({ sql, params: [] }).then((charged) => {
        seen.push({ charged, documents: documents(user) });
        whileArriving();
      })
    );

    const headers = { ...source, authorization: `Bearer ${user.bearer}` };

    return answered(raw(journey, `/ingestion/files/${id}`, { method: "PUT", headers, body }));
  };

  return { seen, send };
};

describe("an upload that is refused or cut", () => {
  it.live.each([
    ["a PDF", "%PDF-1.7", unsupported],
    ["an empty file", new Uint8Array(), unsupported],
    ["a file one byte over 5 MiB", new Uint8Array(maximumBytes + 1).fill(97), tooLarge],
  ] as const)("refuses %s and leaves its id free", ([, file, refused]) =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();
      expect(yield* upload(user, id, file)).toEqual(refused);
      expect([documents(user), holds(user), submissions(user)]).toEqual([[], [], []]);
      expect(journey.buckets.statements.objects.size).toBe(0);
      expect((yield* upload(user, id, new Uint8Array(maximumBytes).fill(97))).status).toBe(202);
      expect(holds(user)).toEqual([id]);
    })
  );

  it.live("resumes only with the same bytes once they were stored", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();

      const writes = interveneInWrites(journey, (count, write) =>
        count === 2 ? loseReply(write) : write()
      );

      expect(yield* upload(user, id, clear)).toEqual({ status: 503, body: interrupted });
      expect(submissions(user)).toEqual([]);
      expect(yield* upload(user, id, otherClear)).toEqual({ status: 409, body: differentFile });
      expect(yield* upload(user, id, jpeg)).toEqual({ status: 409, body: differentFile });
      expect(submissions(user)).toEqual([]);
      expect((yield* upload(user, id, clear)).status).toBe(202);
      expect(writes()).toBe(2);
      expect(submissions(user)).toEqual([id]);
      expect(documents(user)).toEqual([{ id, kind: "statement" }]);
      expect(journey.buckets.statements.objects.size).toBe(1);
      expect(user.rows("SELECT 1 FROM original_writers")).toEqual([]);
    })
  );

  it.live.each([
    ["the bytes were sent", 1],
    ["the submission was published", 2],
  ] as const)("publishes nothing when the reservation expired before %s", ([, expiring]) =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();

      const writes = interveneInWrites(journey, (count, write) => {
        if (count === expiring) pass("24 hours");

        return write();
      });

      expect(yield* upload(user, id, clear)).toEqual({ status: 503, body: interrupted });
      expect(writes()).toBe(expiring);
      expect(submissions(user)).toEqual([]);
    })
  );

  it.live("reserves nothing when the WebSession is revoked while the file arrives", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const [id, now] = [newId(), yield* Clock.currentTimeMillis];
      const { seen, send } = interruptible(journey, user);
      const accepted = { charged: [{ subject: `user:${user.user}` }], documents: [] };

      expect(yield* send(id, () => revoke(user, now))).toEqual({ status: 401, body: noAuthority });
      expect(seen).toEqual([accepted]);
      expect([documents(user), holds(user), submissions(user)]).toEqual([[], [], []]);
      expect(journey.buckets.statements.objects.size).toBe(0);

      user.rows("UPDATE web_sessions SET revoked_at_ms=NULL");
      expect((yield* send(id, () => undefined)).status).toBe(202);
      expect(seen).toEqual([accepted, accepted]);
      expect(holds(user)).toEqual([id]);
    })
  );

  it.live("refuses a User over the request rate until it recovers", () =>
    Effect.gen(function* () {
      const { user } = yield* joined();
      const id = newId();
      const send = user.app(`/ingestion/files/${id}`, { method: "PUT", body: clear });

      const reads = yield* Effect.forEach(Array.from({ length: 10 }), () =>
        user.app("/ingestion/review-workspace")
      );

      expect(new Set(reads.map(({ status }) => status))).toEqual(new Set([200]));
      const refused = yield* send;
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(yield* answered(Effect.succeed(refused))).toEqual({ status: 429, body: rateLimited });
      expect(documents(user)).toEqual([]);
      pass("100 millis");
      expect((yield* send).status).toBe(202);
    })
  );
});

describe("limits per kind of file", () => {
  it.live("counts five unfinished statements and five unfinished photos apart", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      yield* startTrial(user);
      journey.replies("receipt", [receipt]);

      const five = (file: (mark: number) => string | Uint8Array): Effect.Effect<unknown> =>
        statuses([1, 2, 3, 4, 5].map((mark) => upload(user, newId(), file(mark))));

      const statement = (mark: number): string => `${header}2026-01-15,-${mark},COP,Tienda\n`;
      const allowed = [202, 202, 202, 202, 202];

      expect(yield* five(statement)).toEqual(allowed);
      expect(yield* upload(user, newId(), statement(6))).toEqual({
        status: 429,
        body: rateLimited,
      });
      expect(yield* five(photo)).toEqual(allowed);
      expect((yield* upload(user, newId(), photo(6))).status).toBe(429);
      expect(documents(user)).toHaveLength(10);
      yield* journey.settle;
      expect((yield* upload(user, newId(), statement(6))).status).toBe(202);
      expect((yield* upload(user, newId(), photo(6))).status).toBe(202);
    })
  );

  it.live("counts unread and read app photos against the two Free photos", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      journey.replies("receipt", [receipt]);

      const resetsAt = (yield* DateTime.now).pipe(
        DateTime.subtract({ hours: 5 }),
        DateTime.startOf("month"),
        DateTime.add({ months: 1, hours: 5 }),
        DateTime.formatIso
      );

      const exhausted = {
        status: 402,
        body: {
          error: {
            code: "quota_exhausted",
            message: "Your Free receipt/screenshot allowance is exhausted.",
            allowance: "media_submission",
            resetsAt,
          },
          next: [],
        },
      };

      const [first, second] = [newId(), newId()];
      expect((yield* upload(user, first, photo(1))).status).toBe(202);
      expect((yield* upload(user, second, photo(2))).status).toBe(202);
      expect(yield* upload(user, newId(), photo(3))).toEqual(exhausted);
      expect(submissions(user)).toEqual([first, second]);
      expect(documents(user)).toHaveLength(2);
      yield* journey.settle;
      expect(yield* upload(user, newId(), photo(3))).toEqual(exhausted);
    })
  );
});

describe("a photo from the app", () => {
  it.live("is recorded once without a Notice while the Free statement is held", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined({ phone: true });
      const [statement, id] = [newId(), newId()];
      journey.replies("receipt", [receipt]);
      expect((yield* upload(user, statement, twoUnclear)).status).toBe(202);
      const at = DateTime.formatIso(yield* DateTime.now);

      const base = { id, sourceFormat: "photo", parserRevision: "capture-v1", submittedAt: at };
      const queued = { status: 202, body: { data: { ...base, status: "queued" }, next: [] } };
      expect(yield* upload(user, id, photo(1))).toEqual(queued);
      expect(yield* upload(user, id, photo(1))).toEqual(queued);
      expect(yield* upload(user, id, photo(2))).toEqual({ status: 409, body: differentFile });
      expect(journey.buckets.statements.objects.size).toBe(2);
      yield* journey.settle;

      const data = {
        ...base,
        status: "completed",
        startedAt: at,
        completedAt: at,
        accounting: { inputRows: 1, acceptedRows: 1, needsReviewRows: 0 },
      };

      expect(yield* submission(user, id)).toEqual({ status: 200, body: { data, next: [] } });
      expect(yield* upload(user, id, photo(1))).toEqual({ status: 202, body: { data, next: [] } });
      expect(yield* upload(user, id, photo(2))).toEqual({ status: 409, body: differentFile });
      expect(journey.requests("receipt")).toHaveLength(1);
      expect(yield* read(user, "/transactions")).toMatchObject({
        body: { data: [{ money: { amount: "45000", currency: "COP" }, counterparty: "Café Uno" }] },
      });
      expect(yield* read(user, `/transactions?submissionId=${id}`)).toMatchObject({
        body: { data: [{ counterparty: "Café Uno" }] },
      });
      expect(journey.buckets.statements.objects.size).toBe(1);
      expect(user.rows("SELECT 1 FROM notices")).toEqual([]);

      yield* user.whatsApp({ type: "image", image: { id: "media_photo_receipt" } });
      yield* journey.settle;
      expect(user.rows("SELECT kind FROM notices")).toEqual([{ kind: "PhotoOutcome" }]);
    })
  );

  it.live("waits in Needs review without an amount until its evidence expires", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();
      journey.replies("receipt", [{ ...receipt, amount: null }]);
      expect((yield* upload(user, id, photo(1))).status).toBe(202);
      yield* journey.settle;
      expect(yield* submission(user, id)).toMatchObject({
        body: {
          data: {
            status: "awaiting-clarification",
            accounting: { inputRows: 1, acceptedRows: 0, needsReviewRows: 1 },
          },
        },
      });
      expect(yield* read(user, "/transactions")).toMatchObject({ body: { data: [] } });
      expect(yield* read(user, "/ingestion/needs-review")).toMatchObject({
        body: {
          data: [
            {
              mediaSubmissionId: id,
              reason: "missing-required-fact",
              sourceChannel: "app",
              sourceFormat: "image",
              status: "pending",
            },
          ],
        },
      });

      user.rows(
        "UPDATE ingestion_review_items SET evidence_expires_at_ms=?",
        yield* Clock.currentTimeMillis
      );
      const expired = yield* submission(user, id);
      expect(expired).toMatchObject({ body: { data: { status: "abandoned" } } });
      expect(expired).toHaveProperty("body.data.accounting", {
        inputRows: 1,
        acceptedRows: 0,
        needsReviewRows: 0,
        abandonedRows: 1,
      });
    })
  );

  it.live("fails when it shows several movements", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined();
      const id = newId();
      journey.replies("receipt", [{ ...receipt, outcome: "multiple" }]);
      expect((yield* upload(user, id, photo(1))).status).toBe(202);
      yield* journey.settle;
      expect(yield* submission(user, id)).toMatchObject({
        status: 200,
        body: { data: { status: "failed", failureReason: "several-movements" } },
      });
      expect(yield* read(user, "/transactions")).toMatchObject({ body: { data: [] } });
    })
  );
});

const withHeaders = (
  journey: Journey,
  id: string,
  headers: Readonly<Record<string, string>>
): Effect.Effect<Answer> =>
  answered(
    raw(journey, `/ingestion/files/${id}`, {
      method: "PUT",
      headers: { ...source, ...headers },
      body: clear,
    })
  );

const IssuedPAT = Schema.Struct({ data: Schema.Struct({ bearer: Schema.String }) });

const issuePAT = Effect.fn(function* (user: InProcessUser) {
  const issued = yield* answered(
    user.browser("/pats", {
      body: {
        requestId: newId(),
        grant: {
          recipientLabel: "Agente",
          scopes: ["read", "write"],
          lifetimeDays: 7,
          reviewExpiresAt: (yield* DateTime.now).pipe(
            DateTime.add({ days: 7 }),
            DateTime.formatIso
          ),
        },
      },
    })
  );

  return (yield* Schema.decodeUnknownEffect(IssuedPAT)(issued.body)).data.bearer;
});

const withdraw = (user: InProcessUser, now: number): void => {
  user.rows(
    "INSERT INTO consent_history(id,user_id,record_type,grant_record_id,occurred_at_ms) SELECT ?,user_id,'processing_withdrawal',id,? FROM consent_history WHERE record_type='processing_grant'",
    newId(),
    now
  );
};

const requestErasure = (user: InProcessUser): void => {
  user.rows(
    "INSERT INTO erasure_requests(id,user_id,state) VALUES(?,?,'Draining')",
    newId(),
    user.user
  );
};

describe("who may upload", () => {
  it.live.each([
    ["withdrawing Processing Consent", withdraw],
    ["revoking the WebSession", revoke],
    ["asking for erasure", requestErasure],
  ] as const)("refuses the app after %s", ([, change]) =>
    Effect.gen(function* () {
      const { user } = yield* joined();
      yield* startTrial(user);
      const admitted = newId();
      expect((yield* upload(user, admitted, clear)).status).toBe(202);
      change(user, yield* Clock.currentTimeMillis);
      expect(yield* upload(user, newId(), otherClear)).toEqual({ status: 401, body: noAuthority });
      expect(documents(user)).toEqual([{ id: admitted, kind: "statement" }]);
    })
  );

  it.live("refuses every credential but an app WebSession", () =>
    Effect.gen(function* () {
      const { journey, user } = yield* joined({ carrier: "browser" });
      const id = newId();
      const pat = `Bearer ${yield* issuePAT(user)}`;
      const session = `Bearer ${user.bearer}`;
      const transactions = yield* user.app("/transactions", { headers: { authorization: pat } });
      expect(transactions.status).toBe(200);
      expect((yield* user.browser("/transactions")).status).toBe(200);

      const refused = yield* statuses(
        Array.of<Readonly<Record<string, string>>>(
          {},
          { authorization: pat },
          { authorization: session }
        ).map((headers) => withHeaders(journey, id, headers))
      );

      expect(refused).toEqual([401, 401, 401]);
      expect(
        yield* answered(user.browser(`/ingestion/files/${id}`, { method: "PUT", body: clear }))
      ).toEqual({ status: 403, body: { status: "forbidden_origin" } });
      expect(documents(user)).toEqual([]);

      journey.directoryRows("UPDATE session_routes SET carrier='app'");
      expect((yield* withHeaders(journey, id, { authorization: session })).status).toBe(202);
    })
  );
});

const callback = "https://client.example/callback";

const verifier = "test-verifier-".repeat(4);

const located = (text: string): URL => new URL(text, origin);

const textField = (name: string, call: Effect.Effect<Response>): Effect.Effect<string> =>
  answered(call).pipe(
    Effect.flatMap(({ body }) =>
      Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(body)
    ),
    Effect.flatMap((fields) => Schema.decodeUnknownEffect(Schema.String)(fields[name])),
    Effect.orDie
  );

const json = { ...source, "content-type": "application/json" };

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const accessToken = Effect.fn(function* (journey: Journey, user: InProcessUser) {
  const client_id = yield* textField(
    "client_id",
    raw(journey, oauthPaths.register, {
      method: "POST",
      headers: json,
      body: yield* encodeJson({ client_name: "Agente", redirect_uris: [callback] }),
    })
  );

  const query = new URLSearchParams({
    client_id,
    response_type: "code",
    redirect_uri: callback,
    resource: oauthResource,
    code_challenge_method: "S256",
    code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
    scope: "read write",
  });

  const started = yield* raw(journey, `${oauthPaths.authorize}?${query.toString()}`, {
    headers: source,
  });

  const requestId =
    located(started.headers.get("location") ?? "")
      .pathname.split("/")
      .at(-1) ?? "";

  const reviewedAt = yield* textField(
    "reviewedAt",
    user.browser(`${oauthPaths.review}?requestId=${requestId}`)
  );

  const connected = yield* textField(
    "callback",
    user.browser(oauthPaths.connect, {
      body: {
        choice: {
          requestId,
          scopes: ["read", "write"],
          lifetimeDays: 7,
          reviewedAt,
          expiresAt: DateTime.makeUnsafe(reviewedAt).pipe(
            DateTime.add({ days: 7 }),
            DateTime.formatIso
          ),
        },
      },
    })
  );

  return yield* textField(
    "access_token",
    raw(journey, oauthPaths.token, {
      method: "POST",
      headers: { ...source, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id,
        resource: oauthResource,
        code: located(connected).searchParams.get("code") ?? "",
        grant_type: "authorization_code",
        redirect_uri: callback,
        code_verifier: verifier,
      }).toString(),
    })
  );
});

it.live("refuses an OAuthConnection token that works for MCP", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* joined({ carrier: "browser" });
    const authorization = `Bearer ${yield* accessToken(journey, user)}`;

    const listed = yield* raw(journey, oauthPaths.mcp, {
      method: "POST",
      headers: {
        ...json,
        authorization,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: yield* encodeJson({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

    expect(listed.status).toBe(200);
    expect((yield* withHeaders(journey, newId(), { authorization })).status).toBe(401);
    expect(documents(user)).toEqual([]);
  })
);
