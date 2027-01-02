import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { allowancePeriod } from "~/quotas/decisions.pure";
import {
  alice,
  category,
  closeSharedNativeRuntimes,
  seed,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import { inProcessUserPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native, nativeConnectionPlatform } from "~/test-support/user-store.test-fixture";
import { newId } from "~/secret-material/secret-material";
import {
  type OAuthJourney,
  connected,
  connectedJourney,
  issuedPair,
  tool,
} from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const anyInstant: unknown = expect.any(String);

const budget = {
  categoryId: category,
  cap: { amount: "91.75", currency: "COP" },
  month: "2023-11",
};

const createBudget = (retryKey: string): ReturnType<typeof tool> =>
  tool("budgets.createBudget", { payload: budget }, retryKey);

const Refusal = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

const outcomeOf = (body: unknown): string =>
  Option.match(Schema.decodeUnknownOption(Refusal)(body), {
    onNone: () => "accepted",
    onSome: ({ error }) => error.code,
  });

const totals =
  "SELECT (SELECT count(*) FROM budgets) AS budgets,(SELECT count(*) FROM canonical_request_receipts) AS receipts,(SELECT count(*) FROM commercial_allowance_consumptions) AS charges,(SELECT count(*) FROM keyword_rules) AS rules";

const agents = Effect.fn(function* (platform: typeof inProcessUserPlatform) {
  const db = yield* connectedJourney(["read", "write"], platform);
  const current = yield* Clock.currentTimeMillis;
  const token = `fin_${newId().slice(0, 8)}_${"p".repeat(43)}`;
  yield* seedNativePAT({
    db,
    userId: db.holder.user,
    token,
    scopes: ["read", "write"],
    current,
  });

  return {
    ...db,
    totals: native(() => db.exec(totals)),
    spend: (calls: number): Effect.Effect<unknown> =>
      native(() =>
        db.exec(
          "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO commercial_allowance_consumptions SELECT ?,'canonical_call','spent-'||i,?,?,1 FROM n",
          calls,
          db.holder.user,
          DateTime.toEpochMillis(allowancePeriod(DateTime.makeUnsafe(current)).startsAt),
          current
        )
      ),
    http: (path: string, retryKey: string, body: Schema.Json): Effect.Effect<Response> =>
      native(() =>
        db.send(
          new Request("https://api.fidyapp.com" + path, {
            method: "POST",
            headers: {
              authorization: "Bearer " + token,
              "content-type": "application/json",
              "Fidy-Retry-Key": retryKey,
            },
            body: JSON.stringify(body),
          })
        )
      ),
  };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("replays over PAT HTTP the atomic batch that ran over MCP", () =>
    Effect.gen(function* () {
      const db = yield* agents(inProcessUserPlatform);

      const batch = {
        calls: [
          { operation: "budgets.createBudget", input: { payload: budget } },
          {
            operation: "categories.createKeywordRule",
            input: { payload: { keyword: "panadería", categoryId: category } },
          },
        ].map((child) => ({ callId: newId(), ...child })),
      };

      const { isError, structuredContent } = yield* db.call(
        tool("operations.executeAtomicBatch", { payload: batch }, "batch")
      );

      expect(isError).toBe(false);
      const retried = yield* db.http("/operations/atomic-batch", "batch", batch);
      expect(yield* native(() => retried.json())).toEqual(structuredContent);
      expect(yield* db.totals).toEqual([{ budgets: 1, receipts: 1, charges: 1, rules: 1 }]);
    })
  );

  test.effect("spends the last free call once for a PAT and an OAuth credential in a race", () =>
    Effect.gen(function* () {
      const db = yield* agents(nativeConnectionPlatform);
      yield* db.spend(49);
      const create = db.http("/budgets", "shared", budget);

      const [overHttp, overMcp] = yield* Effect.all([create, db.call(createBudget("shared"))], {
        concurrency: 2,
      });

      expect(overHttp.status).toBe(201);
      expect(Object.fromEntries(overHttp.headers)).toMatchObject({
        "fidy-canonical-remaining": "0",
      });
      expect(overMcp).toMatchObject({
        isError: false,
        _meta: { "co.fidy/canonicalAllowance": { remaining: "0" } },
      });
      expect((yield* create).status).toBe(201);
      const { access_token } = yield* issuedPair((yield* db.refresh(db.refreshToken)).text);
      expect(yield* db.call(createBudget("shared"), access_token)).toEqual(overMcp);
      expect(yield* db.totals).toEqual([{ budgets: 1, receipts: 1, charges: 50, rules: 0 }]);
    })
  );

  test.effect("lets one of two credentials take the last free call and refuses the other", () =>
    Effect.gen(function* () {
      const db = yield* agents(nativeConnectionPlatform);
      yield* db.spend(49);

      const [overHttp, overMcp] = yield* Effect.all(
        [db.http("/budgets", "http", budget), db.call(createBudget("mcp"))],
        { concurrency: 2 }
      );

      expect([
        { status: 201, http: "accepted", mcp: "quota_exhausted" },
        { status: 429, http: "quota_exhausted", mcp: "accepted" },
      ]).toContainEqual({
        status: overHttp.status,
        http: outcomeOf(yield* native(() => overHttp.json())),
        mcp: outcomeOf(overMcp["structuredContent"]),
      });
      expect(yield* db.totals).toMatchObject([{ budgets: 1, charges: 50 }]);
      expect(yield* db.call(tool("quota.getQuota"))).toMatchObject({
        structuredContent: { data: { canonicalCalls: { consumed: 50, remaining: 0 } } },
      });
    })
  );

  test.effect("names the upgrade destination when MCP and PAT HTTP refuse a spent allowance", () =>
    Effect.gen(function* () {
      const db = yield* agents(inProcessUserPlatform);
      yield* db.spend(50);

      const refusal = {
        error: {
          code: "quota_exhausted",
          allowance: "canonical_call",
          resetsAt: anyInstant,
        },
        next: [
          {
            destination: "https://app.fidyapp.com/upgrade",
            reason:
              "Pro access removes this Free allowance; send the User to this destination to subscribe.",
          },
        ],
      };

      expect(yield* db.call(createBudget("mcp"))).toMatchObject({
        isError: true,
        structuredContent: refusal,
      });
      const direct = yield* db.http("/budgets", "http", budget);
      expect(direct.status).toBe(429);
      expect(yield* native(() => direct.json())).toMatchObject(refusal);
    })
  );

  test.effect("revokes the Connection and its subscription when two refreshes race", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["read"], nativeConnectionPlatform);
      const mounted = yield* db.listen;
      expect(mounted.first).toContain("notifications/subscriptions/acknowledged");

      const replies = yield* Effect.all(
        [db.refresh(db.refreshToken), db.refresh(db.refreshToken)],
        { concurrency: 2 }
      );

      expect(replies.map(({ status }) => status)).toEqual(expect.arrayContaining([200, 400]));
      const won = replies.find(({ status }) => status === 200)?.text ?? "";
      const { access_token } = yield* issuedPair(won);
      expect(yield* db.statusFor(access_token)).toBe(401);
      yield* mounted.closed;
      expect(
        yield* native(() =>
          db.exec(
            "SELECT record_type FROM consent_history WHERE record_type LIKE 'oauth%revocation'"
          )
        )
      ).toEqual([{ record_type: "oauth_replay_revocation" }]);
    })
  );

  test.effect(
    "starts one institution Connection for a retried MCP call and names it Connecting",
    () =>
      Effect.gen(function* () {
        const { runtime } = yield* connectedJourney(["read"], nativeConnectionPlatform);
        const { directory, exec, local } = yield* seed(runtime, alice, false);

        const store: OAuthJourney = {
          runtime,
          directory,
          exec: (...statement) => local.exec(...statement),
        };

        const db = yield* connected(store, alice.user, ["read", "write"]);

        const start = tool(
          "connections.connectInstitution",
          { payload: { institutionId: "bancolombia" } },
          "connect"
        );

        const first = yield* db.call(start);
        expect(first).toMatchObject({ isError: false });
        expect(yield* db.call(start)).toEqual(first);
        expect(
          yield* exec(
            "SELECT (SELECT count(*) FROM connection_attempts) AS attempts,(SELECT count(*) FROM canonical_request_receipts) AS receipts,(SELECT count(*) FROM audit_entries WHERE operation='connections.connectInstitution' AND outcome='accepted' AND oauth_connection_id=?) AS accepted",
            db.connection
          )
        ).toEqual([{ attempts: 1, receipts: 1, accepted: 2 }]);
        expect(yield* db.call(tool("connections.listConnections"))).toMatchObject({
          structuredContent: { data: [{ state: "Connecting" }] },
        });
        yield* exec("UPDATE oauth_connections SET scopes_json='[\"read\"]'");
        expect((yield* db.request(db.access, start)).status).toBe(401);
      })
  );

  test.effect("resolves a statement row without asking and attests it to its statement", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["read", "write"], nativeConnectionPlatform);
      const { user } = db.holder;
      const [submission, item] = [newId(), newId()];
      const expiry = (yield* Clock.currentTimeMillis) + 600000;

      const insert = (
        sql: string,
        ...values: ReadonlyArray<string | number>
      ): Effect.Effect<unknown> => native(() => db.exec("INSERT INTO " + sql, ...values));

      yield* insert(
        "statement_staging_objects(id,user_id,object_key,byte_length,sha256,status,created_at_ms,expires_at_ms,published_submission_id,source_format) VALUES(?1,?2,?1,1,printf('%064d',0),'published',1,?3,?1,'csv')",
        submission,
        user,
        expiry
      );
      yield* insert(
        "statement_submissions(id,user_id,idempotency_key,staging_id,submitted_at_ms,retention_expires_at_ms,status,processed_rows,processed_review_rows,clarification_state,clarification_expires_at_ms,source_format,parser_revision,service_market,locale,time_zone) VALUES(?1,?2,?1,?1,1,?3,'completed',1,1,'awaiting',?3,'csv','fixture','CO','es-CO','America/Bogota')",
        submission,
        user,
        expiry
      );
      yield* insert(
        "ingestion_review_items(id,user_id,source_kind,statement_submission_id,record_number,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone,source_format,parser_revision,extractor_revision,original_evidence,issues_json,evidence_state) SELECT value,?1,'statement',?2,key+1,'missing-required-fact',1,?3,'CO','es-CO','America/Bogota','csv','fixture','fixture','{\"rawRecord\":\"evidencia privada\"}','[]','retained' FROM json_each(json_array(?4))",
        user,
        submission,
        expiry,
        item
      );

      const extraction = {
        money: { amount: "8.50", currency: "USD" },
        occurredAt: "2025-11-01T18:00:00.000Z",
        direction: "outflow",
      };

      const resolve = tool("ingestion.resolveNeedsReviewItem", {
        params: { id: item },
        payload: { extraction },
      });

      const attested = native(() =>
        db.exec("SELECT statement_submission_id AS submission FROM source_attestations")
      );

      expect(yield* db.call(resolve)).toMatchObject({ isError: false });
      expect(yield* attested).toEqual([{ submission }]);
    })
  );
});
