import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";
import type { Miniflare } from "miniflare";
import { oauthPaths } from "./declarations";
import { alice } from "~/test-support/financial-user-store.test-fixture";
import {
  authorizationCode,
  connectedReview,
  exchangeCode,
  oauthBrowserSession,
  publicClient,
  reviewChoice,
  reviewRequestId,
  seedOAuthOwners,
} from "~/test-support/native-grant.test-fixture";
import { native, nativeOAuthPlatform } from "~/test-support/user-store.test-fixture";

const connect = Effect.fnUntraced(function* (
  runtime: Miniflare,
  choice: Effect.Success<ReturnType<typeof reviewChoice>>
) {
  return yield* oauthBrowserSession(runtime)(oauthPaths.connect, alice, { choice });
});

type BrowserResponse = Awaited<ReturnType<Miniflare["dispatchFetch"]>>;

const collectApproval = Effect.fnUntraced(function* (
  attempt: BrowserResponse,
  approvals: Array<typeof connectedReview.Type>
) {
  if (attempt.status !== 200) {
    yield* native(() => attempt.arrayBuffer());

    return;
  }

  approvals.push(
    yield* Schema.decodeUnknownEffect(connectedReview)(yield* native(() => attempt.json()))
  );
});

const exchangeApproval = Effect.fnUntraced(function* (
  approval: typeof connectedReview.Type,
  { runtime, ...client }: Readonly<{ runtime: Miniflare; clientId: string; verifier: string }>,
  exchanged: { count: number }
) {
  const exchange = yield* exchangeCode({
    runtime,
    ...client,
    code: authorizationCode(approval.callback),
  });

  if (exchange.status === 200) exchanged.count += 1;
  yield* native(() => exchange.arrayBuffer());
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "repeating connect returns the same connection with a new code and only the newest code exchanges",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeOAuthPlatform)();
        const client = yield* publicClient(runtime, ["read", "write"]);
        const owner = yield* seedOAuthOwners(runtime);
        const requestId = reviewRequestId(client.start);

        const choice = yield* reviewChoice(runtime, client.start, {
          scopes: ["read", "write"],
          subject: alice,
        });

        const first = yield* connect(runtime, choice);
        expect(first.status).toBe(200);

        const firstConnected = yield* Schema.decodeUnknownEffect(connectedReview)(
          yield* native(() => first.json())
        );

        const repeated = yield* connect(runtime, choice);
        expect(repeated.status).toBe(200);

        const repeatedConnected = yield* Schema.decodeUnknownEffect(connectedReview)(
          yield* native(() => repeated.json())
        );

        expect(repeatedConnected.connectionId).toBe(firstConnected.connectionId);

        const firstCode = authorizationCode(firstConnected.callback);
        const repeatedCode = authorizationCode(repeatedConnected.callback);
        expect(firstCode).not.toBe("");
        expect(repeatedCode).not.toBe("");
        expect(repeatedCode).not.toBe(firstCode);

        const stale = yield* exchangeCode({
          runtime,
          clientId: client.client_id,
          verifier: client.verifier,
          code: firstCode,
        });

        expect(stale.status).toBe(400);

        yield* native(() => stale.arrayBuffer());

        const current = yield* exchangeCode({
          runtime,
          clientId: client.client_id,
          verifier: client.verifier,
          code: repeatedCode,
        });

        expect(current.status).toBe(200);

        yield* native(() => current.arrayBuffer());

        const replayed = yield* exchangeCode({
          runtime,
          clientId: client.client_id,
          verifier: client.verifier,
          code: repeatedCode,
        });

        expect(replayed.status).toBe(400);

        yield* native(() => replayed.arrayBuffer());

        const afterExchange = yield* connect(runtime, choice);
        expect(afterExchange.status).toBe(400);
        expect(yield* native(() => afterExchange.json())).toEqual({ error: "invalid_request" });

        const connections = yield* owner.exec(
          "SELECT code_consumed_at_ms,code_generation FROM oauth_connections WHERE request_id=?",
          requestId
        );

        expect(connections).toHaveLength(1);

        expect(connections[0]?.code_consumed_at_ms).not.toBeNull();
        expect(connections[0]?.code_generation).toBe(2);

        const grants = yield* owner.exec(
          "SELECT count(*) AS n FROM consent_history WHERE record_type='oauth_grant'"
        );

        expect(grants).toEqual([{ n: 1 }]);
      })
  );

  test.effect("concurrent retries leave exactly one exchangeable code", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeOAuthPlatform)();
      const client = yield* publicClient(runtime, ["read", "write"]);
      yield* seedOAuthOwners(runtime);

      const choice = yield* reviewChoice(runtime, client.start, {
        scopes: ["read", "write"],
        subject: alice,
      });

      const attempts = yield* Effect.all([connect(runtime, choice), connect(runtime, choice)], {
        concurrency: "unbounded",
      });

      const approvals: Array<typeof connectedReview.Type> = [];

      yield* Effect.forEach(attempts, (attempt) => collectApproval(attempt, approvals), {
        discard: true,
      });

      expect(approvals.length).toBeGreaterThan(0);
      expect(new Set(approvals.map((approval) => approval.connectionId)).size).toBe(1);

      const exchanged = { count: 0 };

      const exchangeInput = {
        runtime,
        clientId: client.client_id,
        verifier: client.verifier,
      };

      yield* Effect.forEach(
        approvals,
        (approval) => exchangeApproval(approval, exchangeInput, exchanged),
        {
          discard: true,
        }
      );

      expect(exchanged.count).toBe(1);
    })
  );

  test.effect(
    "withdrawn processing consent refuses before claiming or writing approval state",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeOAuthPlatform)();
        const client = yield* publicClient(runtime, ["read", "write"]);
        const owner = yield* seedOAuthOwners(runtime);
        const requestId = reviewRequestId(client.start);

        const choice = yield* reviewChoice(runtime, client.start, {
          scopes: ["read", "write"],
          subject: alice,
        });

        yield* owner.exec(
          "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('90000000-0000-4000-8000-000000000254',?,'processing_withdrawal',?)",
          alice.user,
          owner.now + 1
        );

        const refusal = yield* connect(runtime, choice);
        expect(refusal.status).toBe(400);
        expect(yield* native(() => refusal.json())).toEqual({ error: "consent_withdrawn" });

        expect(yield* owner.exec("SELECT count(*) AS n FROM oauth_connections")).toEqual([
          { n: 0 },
        ]);
        expect(
          yield* owner.exec(
            "SELECT count(*) AS n FROM consent_history WHERE record_type='oauth_grant'"
          )
        ).toEqual([{ n: 0 }]);
        expect(
          yield* native(() =>
            owner.directory.exec(
              "SELECT count(*) AS n FROM oauth_review_requests WHERE id=? AND connection_id IS NOT NULL",
              requestId
            )
          )
        ).toEqual([{ n: 0 }]);
        expect(
          yield* native(() =>
            owner.directory.exec(
              "SELECT count(*) AS n FROM oauth_routes WHERE kind='code' AND operation=?",
              requestId
            )
          )
        ).toEqual([{ n: 0 }]);
      })
  );

  test.effect("a stale first-party session is refused and a forged expiration is invalid", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeOAuthPlatform)();
      const client = yield* publicClient(runtime, ["read", "write"]);
      const owner = yield* seedOAuthOwners(runtime);

      const choice = yield* reviewChoice(runtime, client.start, {
        scopes: ["read", "write"],
        subject: alice,
      });

      const forged = yield* connect(runtime, {
        ...choice,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(choice.expiresAt) + 1)),
      });

      expect(forged.status).toBe(400);

      yield* native(() => forged.arrayBuffer());

      yield* owner.exec(
        "UPDATE web_sessions SET created_at_ms=created_at_ms-600001,fresh_until_ms=fresh_until_ms-600001,hard_expires_at_ms=hard_expires_at_ms-600001 WHERE user_id=?",
        alice.user
      );

      const stale = yield* connect(runtime, choice);
      expect(stale.status).toBe(401);

      expect(yield* native(() => stale.json())).toEqual({ error: "unauthenticated" });
    })
  );
});
