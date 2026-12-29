import { it } from "@effect/vitest";
import { Clock, Data, DateTime, Duration, Effect, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";

const path = "/ingestion/review-workspace";

const editing = `${path}/edits`;

type Answer = Readonly<{ status: number; body: unknown }>;

const answered = (call: Effect.Effect<Response>): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    const response = yield* call;
    const body: unknown = yield* Effect.orDie(Effect.tryPromise(() => response.json()));

    return { status: response.status, body };
  });

type Reference = Readonly<{ id: string; revision: number }>;

type Items = Readonly<{ items: ReadonlyArray<Reference> }>;

const draft = {
  amount: "45000",
  currency: "COP",
  direction: "outflow",
  counterparty: "Café Uno",
  occurredAt: "2026-01-15",
  userProvidedFields: ["money", "counterparty"],
};

const extraction = {
  money: { amount: "45000", currency: "COP" },
  direction: "outflow",
  occurredAt: "2026-01-15T17:30:00.000Z",
};

type Command = Data.TaggedEnum<{
  Skip: Items;
  Restore: Items;
  Approve: Items;
  SaveDraft: Reference & Readonly<{ draft: typeof draft }>;
  Create: Reference & Readonly<{ extraction: typeof extraction }>;
}>;

const Edit = Data.taggedEnum<Command>();

const refill = (user: InProcessUser): void => {
  user.rows("DELETE FROM canonical_request_buckets");
};

const read = (user: InProcessUser, suffix = ""): Effect.Effect<Answer> => {
  refill(user);

  return answered(user.app(path + suffix));
};

const edit = (user: InProcessUser, command: Command): Effect.Effect<Answer> => {
  refill(user);

  return answered(user.app(editing, { body: command }));
};

const stale: Answer = {
  status: 400,
  body: {
    error: {
      code: "validation_failed",
      message: "Actualiza la revisión antes de continuar.",
      fields: [],
    },
    next: [],
  },
};

const missing = {
  status: 404,
  body: { error: { code: "not_found", message: "Elemento no disponible." } },
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const hours = (count: number): number => Duration.toMillis(Duration.hours(count));

const seed = (user: InProcessUser, caption: string, hoursLeft: number): Effect.Effect<string> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const [id, media] = [newId(), newId()];
    user.rows(
      "INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,caption,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,capacity_held) VALUES(?,?,'portfolio','bsuid',?,'digest',?,?,?,'CO','es-CO','America/Bogota',0)",
      media,
      user.user,
      media,
      caption,
      now,
      now + Duration.toMillis("30 days")
    );
    user.rows(
      "INSERT INTO ingestion_review_items(id,user_id,source_kind,media_submission_id,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone) VALUES(?,?,'media',?,'missing-required-fact',?,?,'CO','es-CO','America/Bogota')",
      id,
      user.user,
      media,
      now,
      now + hours(hoursLeft)
    );

    return id;
  });

const states = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows(
    "SELECT id,coalesce(workspace_state,'untouched') AS state,coalesce(workspace_revision,0) AS revision FROM ingestion_review_items ORDER BY evidence_expires_at_ms"
  );

type State = Reference & Readonly<{ state: string }>;

const untouched = (id: string): State => ({ id, state: "untouched", revision: 0 });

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

  return `Bearer ${(yield* Schema.decodeUnknownEffect(IssuedPAT)(issued.body)).data.bearer}`;
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reading the review workspace", () => {
  it.live("pages the owner's pending items by expiry and counts them all", () =>
    Effect.gen(function* () {
      const journey = startJourney();
      const [user, other] = [yield* journey.join(), yield* journey.join()];
      const third = yield* seed(user, "tercera", 3);
      const first = yield* seed(user, "primera", 1);
      const second = yield* seed(user, "segunda", 2);
      yield* seed(user, "vencida", 0);
      const foreign = yield* seed(other, "ajena", 1);

      const page = (ids: ReadonlyArray<string>, counted: number): Answer => ({
        status: 200,
        body: {
          data: {
            pendingCount: counted,
            total: counted,
            items: ids.map((id) => ({ id, status: "pending" })),
          },
        },
      });

      expect(yield* read(user)).toMatchObject(page([first, second, third], 3));
      expect(yield* read(user, "?limit=2")).toMatchObject(page([first, second], 3));
      expect(yield* read(user, "?limit=2&offset=2")).toMatchObject(page([third], 3));
      expect(yield* read(user, "?limit=0")).toMatchObject(page([], 3));
      expect((yield* read(user, "?limit=50")).status).toBe(200);
      expect(yield* read(user, "?limit=51")).toMatchObject({
        status: 400,
        body: { error: { code: "validation_failed" } },
      });
      expect(yield* read(other)).toMatchObject(page([foreign], 1));
      expect(yield* read(user, "/context?limit=1&offset=2")).toMatchObject({
        status: 200,
        body: { data: { items: [{ id: third, reference: "Elemento 3", excerpt: "tercera" }] } },
      });
    })
  );

  it.live("shows a caption only to the owner's WebSession, outside the list", () =>
    Effect.gen(function* () {
      const journey = startJourney();
      const [user, other] = [yield* journey.join({ carrier: "browser" }), yield* journey.join()];
      const caption = "Almuerzo\n secreto " + "a".repeat(200);
      const excerpt = "Almuerzo secreto " + "a".repeat(162);
      const id = yield* seed(user, caption, 24);
      const expiresAt = (yield* DateTime.now).pipe(DateTime.add({ hours: 24 }), DateTime.formatIso);
      const material = `/${id}/material`;

      const list = yield* answered(user.browser(path));
      expect(list).toMatchObject({ status: 200, body: { data: { items: [{ id }] } } });
      expect(yield* encodeJson(list.body)).not.toContain("secreto");
      expect(yield* answered(user.browser(`${path}/context`))).toEqual({
        status: 200,
        body: {
          data: { items: [{ id, reference: "Elemento 1", expiresAt, excerpt }] },
          next: [],
        },
      });
      expect(yield* answered(user.browser(path + material))).toEqual({
        status: 200,
        body: { data: { available: true, text: caption, truncated: false }, next: [] },
      });
      expect(yield* read(other, material)).toMatchObject(missing);
      expect(yield* read(other, "/context")).toMatchObject({ body: { data: { items: [] } } });

      const headers = { authorization: yield* issuePAT(user) };
      refill(user);
      expect((yield* user.app(path, { headers })).status).toBe(200);

      yield* Effect.forEach(
        [`${path}/context`, path + material],
        Effect.fnUntraced(function* (target) {
          const refused = yield* answered(user.app(target, { headers }));
          expect(refused).toMatchObject({
            status: 403,
            body: { error: { code: "scope_missing" } },
          });
          expect(yield* encodeJson(refused.body)).not.toContain("secreto");
        })
      );
    })
  );

  it.live("withholds material, draft and restoration once the evidence expires", () =>
    Effect.gen(function* () {
      const user = yield* startJourney().join();
      const id = yield* seed(user, "Almuerzo", 1);
      expect((yield* edit(user, Edit.SaveDraft({ id, revision: 0, draft }))).status).toBe(200);
      expect((yield* edit(user, Edit.Skip({ items: [{ id, revision: 1 }] }))).status).toBe(200);
      vi.setSystemTime((yield* Clock.currentTimeMillis) + hours(1) - 1);
      expect(yield* read(user, `/${id}/material`)).toMatchObject({
        body: { data: { available: true, text: "Almuerzo" } },
      });
      expect(yield* read(user, `/${id}`)).toMatchObject({
        body: { data: { item: { status: "skipped" }, draft } },
      });

      vi.setSystemTime((yield* Clock.currentTimeMillis) + 1);
      expect(yield* read(user, `/${id}/material`)).toEqual({
        status: 200,
        body: { data: { available: false, reason: "expired" }, next: [] },
      });
      const detail = yield* read(user, `/${id}`);
      expect(detail).toMatchObject({
        status: 200,
        body: { data: { item: { status: "expired" }, revision: 2 } },
      });
      expect(detail).not.toHaveProperty("body.data.draft");
      expect(detail).not.toHaveProperty("body.data.item.preview");
      const context = yield* read(user, "/context?status=expired");
      expect(context).toMatchObject({ body: { data: { items: [{ id }] } } });
      expect(context).not.toHaveProperty("body.data.items.0.excerpt");
      expect(yield* edit(user, Edit.Restore({ items: [{ id, revision: 2 }] }))).toEqual(stale);
    })
  );

  it.live("refuses a revoked WebSession and audits nothing for it", () =>
    Effect.gen(function* () {
      const user = yield* startJourney().join();
      const id = yield* seed(user, "Almuerzo", 1);

      const audits = (): ReadonlyArray<unknown> =>
        user.rows("SELECT operation FROM audit_entries").map((row) => row.operation);

      expect((yield* read(user)).status).toBe(200);
      expect(audits()).toEqual(["ingestion.getReviewWorkspace"]);
      user.rows("UPDATE web_sessions SET revoked_at_ms=?", yield* Clock.currentTimeMillis);

      const refused = yield* Effect.forEach(
        ["", `/${id}`, `/${id}/material`, "/context"],
        (suffix) => read(user, suffix)
      );

      expect(refused.map(({ status }) => status)).toEqual([401, 401, 401, 401]);
      expect((yield* edit(user, Edit.Skip({ items: [{ id, revision: 0 }] }))).status).toBe(401);
      expect(audits()).toHaveLength(1);
      expect(states(user)).toEqual([untouched(id)]);
    })
  );
});

describe("editing the review workspace", () => {
  it.live("saves a draft and returns it with its revision", () =>
    Effect.gen(function* () {
      const user = yield* startJourney().join();
      const id = yield* seed(user, "Almuerzo", 1);
      const saved = yield* edit(user, Edit.SaveDraft({ id, revision: 0, draft }));

      const data = {
        item: {
          id,
          status: "pending",
          revision: 1,
          preview: { counterparty: "Café Uno", amount: "45000", currency: "COP" },
        },
        revision: 1,
        draft,
      };

      expect(saved).toMatchObject({ status: 200, body: { data: [data] } });
      expect(yield* read(user, `/${id}`)).toMatchObject({ status: 200, body: { data } });

      const changed = { ...draft, amount: "46000" };
      expect((yield* edit(user, Edit.SaveDraft({ id, revision: 1, draft: changed }))).status).toBe(
        200
      );
      expect(yield* edit(user, Edit.SaveDraft({ id, revision: 1, draft }))).toEqual(stale);
      expect(yield* read(user, `/${id}`)).toMatchObject({
        body: { data: { revision: 2, draft: changed } },
      });
    })
  );

  it.live("applies one edit to every named item or to none", () =>
    Effect.gen(function* () {
      const journey = startJourney();
      const [user, other] = [yield* journey.join(), yield* journey.join()];
      const [first, second] = [yield* seed(user, "una", 1), yield* seed(user, "dos", 2)];
      const foreign = yield* seed(other, "ajena", 1);
      const at = (id: string, revision = 0): Reference => ({ id, revision });
      const before = [untouched(first), untouched(second)];

      yield* Effect.forEach(
        [
          [at(first), at(foreign)],
          [at(first), at(second, 1)],
          [at(first), at(first)],
          [at(first), at(newId())],
        ],
        Effect.fnUntraced(function* (items) {
          expect(yield* edit(user, Edit.Skip({ items }))).toEqual(stale);
          expect(states(user)).toEqual(before);
        })
      );
      expect(states(other)).toEqual([untouched(foreign)]);

      expect(yield* edit(user, Edit.Approve({ items: [at(first)] }))).toMatchObject({
        status: 400,
        body: { error: { code: "validation_failed" } },
      });
      expect(states(user)).toEqual(before);

      expect(yield* edit(user, Edit.Skip({ items: [at(first), at(second)] }))).toMatchObject({
        status: 200,
        body: { data: [{ item: { id: first } }, { item: { id: second } }] },
      });
      expect(states(user)).toEqual(
        [first, second].map((id) => ({ id, state: "skipped", revision: 1 }))
      );
    })
  );

  it.live.each(["ABORT,'refused'", "IGNORE"])(
    "changes nothing while its Audit cannot be written (%s)",
    (action) =>
      Effect.gen(function* () {
        const user = yield* startJourney().join();
        const id = yield* seed(user, "Almuerzo", 1);

        const command = Edit.Create({ id, revision: 0, extraction });

        user.rows(
          `CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_entries WHEN NEW.operation='ingestion.applyReviewEdit' BEGIN SELECT RAISE(${action}); END`
        );
        expect(yield* edit(user, command)).toMatchObject({
          status: 503,
          body: { error: { code: "unavailable" } },
        });
        expect(states(user)).toEqual([untouched(id)]);
        expect(user.rows("SELECT id FROM transactions")).toEqual([]);
        user.rows("DROP TRIGGER refuse_audit");
        expect((yield* edit(user, command)).status).toBe(200);
        expect(user.rows("SELECT amount FROM transactions")).toEqual([{ amount: "45000" }]);
        expect(
          user.rows("SELECT outcome FROM audit_entries WHERE operation='ingestion.applyReviewEdit'")
        ).toEqual([{ outcome: "success" }]);
      })
  );
});

const unclear = "fecha,valor,moneda,contraparte\n2026-01-15,incierto,COP,Tienda\n";

const Rows = Schema.Tuple([Schema.Struct({ id: Schema.String })]);

const reviewItem = Effect.fnUntraced(function* (user: InProcessUser, origin: "NULL" | "NOT NULL") {
  const [{ id }] = yield* Schema.decodeUnknownEffect(Rows)(
    user.rows(
      `SELECT r.id FROM ingestion_review_items r JOIN statement_submissions s ON s.id=r.statement_submission_id WHERE s.hosted_session_id IS ${origin}`
    )
  );

  return id;
});

const withTwoOrigins = Effect.fn(function* () {
  const journey = startJourney();
  const user = yield* journey.join({ carrier: "browser", phone: true });
  const pat = yield* issuePAT(user);
  journey.directoryRows("UPDATE session_routes SET carrier='app'");
  const now = yield* Clock.currentTimeMillis;
  user.rows(
    "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
    now,
    now + Duration.toMillis("7 days")
  );
  expect(
    (yield* user.app(`/ingestion/files/${newId()}`, { method: "PUT", body: unclear })).status
  ).toBe(202);
  yield* user.whatsApp({
    type: "document",
    document: { id: "media_statement_mixed", filename: "a.csv", mime_type: "text/csv" },
  });
  yield* journey.settle;

  return {
    journey,
    user,
    pat,
    app: yield* reviewItem(user, "NULL"),
    hosted: yield* reviewItem(user, "NOT NULL"),
  };
});

const settleTurns = (user: InProcessUser): Effect.Effect<void> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    user.rows(
      "UPDATE hosted_turns SET state='completed',terminal_ms=? WHERE state='proposed'",
      now
    );
    user.rows("UPDATE whatsapp_deliveries SET state='delivered',delivered_at_ms=?", now);
  });

const skipping = (id: string, revision = 0): Command => Edit.Skip({ items: [{ id, revision }] });

const completion = (id: string): Response =>
  Response.json({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "edit-review",
              type: "function",
              function: {
                name: "ingestion__applyReviewEdit",
                arguments: JSON.stringify({ payload: skipping(id) }),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  });

const answerWithEdit = (journey: Journey, ids: ReadonlyArray<string>): void => {
  vi.stubGlobal("fetch", (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);

    if (!request.url.endsWith("/chat/completions")) return journey.outbound(request);

    return request.text().then((text) => {
      const asked = ids.toSorted(
        (left, right) => text.lastIndexOf(`omite ${right}`) - text.lastIndexOf(`omite ${left}`)
      );

      return completion(asked[0] ?? "");
    });
  });
};

describe("a row of a statement sent by WhatsApp", () => {
  it.live("is edited by the WebSession, alone or in an atomic batch, never by a PAT", () =>
    Effect.gen(function* () {
      const { user, pat, app, hosted } = yield* withTwoOrigins();
      const headers = { authorization: pat };
      refill(user);
      expect(yield* answered(user.app(editing, { headers, body: skipping(hosted) }))).toEqual(
        stale
      );
      expect((yield* user.app(editing, { headers, body: skipping(app) })).status).toBe(200);
      expect((yield* edit(user, skipping(hosted))).status).toBe(200);

      const operation = "ingestion.applyReviewEdit";
      const payload = Edit.Restore({ items: [{ id: hosted, revision: 1 }] });
      expect(
        yield* answered(
          user.app("/operations/atomic-batch", {
            body: { calls: [{ callId: newId(), operation, input: { payload } }] },
          })
        )
      ).toMatchObject({
        status: 200,
        body: {
          data: {
            results: [
              { operation, output: { data: [{ item: { id: hosted, status: "pending" } }] } },
            ],
          },
        },
      });
    })
  );

  it.live("is not edited by a hosted Turn, which asks for no confirmation", () =>
    Effect.gen(function* () {
      const { journey, user, app, hosted } = yield* withTwoOrigins();

      answerWithEdit(journey, [hosted, app]);

      const ask = Effect.fnUntraced(function* (id: string) {
        yield* settleTurns(user);
        const said = yield* user.whatsApp({ type: "text", text: { body: `omite ${id}` } });
        expect(said.status).toBe(202);
        yield* journey.settle;

        return {
          outcomes: user.rows(
            "SELECT operation,outcome FROM hosted_tool_calls WHERE operation='ingestion.applyReviewEdit'"
          ),
          confirmations: user.rows("SELECT operation FROM hosted_confirmations"),
        };
      });

      const operation = "ingestion.applyReviewEdit";
      const failed = { operation, outcome: "CanonicalOperationFailed" };
      const asked = yield* ask(hosted);
      expect(asked).toEqual({ outcomes: [failed], confirmations: [] });
      expect(yield* ask(app)).toEqual({
        outcomes: [failed, failed],
        confirmations: [{ operation }],
      });
      expect(
        user.rows("SELECT id FROM ingestion_review_items WHERE workspace_state IS NOT NULL")
      ).toEqual([]);
    })
  );
});
