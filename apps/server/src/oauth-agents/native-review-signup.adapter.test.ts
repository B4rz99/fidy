import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Predicate, Schema } from "effect";
import { expect } from "vitest";
import type { Miniflare } from "miniflare";
import { type OAuthReviewChoice, oauthIssuer, oauthPaths } from "./declarations";
import { type PATScope } from "~/tokens/model.pure";
import { BrowserLoginPrivateVerifier } from "~/browser-login/model.pure";
import { BackupRecoveryCode } from "~/recovery/model.pure";
import { ProviderBrowserProof } from "~/provider-authentication/declarations";
import { defaultOAuthConnectionLifetimeDays } from "./model.pure";
import { webSignupDisclosure, webSignupOffer } from "~/consent/operations";
import {
  browser,
  loginOnlyBrowser,
  reviewBrowser,
} from "~/test-support/browser-bootstrap.test-fixture";
import { native, nativeBrowserPlatform } from "~/test-support/user-store.test-fixture";
import {
  authorizationCode,
  connectedReview,
  exchangeCode,
  oauthBrowserSession,
  publicClient,
  reviewRequestId,
  seedOAuthOwners,
} from "~/test-support/native-grant.test-fixture";
import { alice, seed } from "~/test-support/financial-user-store.test-fixture";

const weekMs = 604800000;

const maximumBodyBytes = 16_384;

const reviewPath = (requestId: string): string => `${oauthPaths.review}?requestId=${requestId}`;

const choiceOf = (
  requestId: string,
  reviewedAt: DateTime.DateTime,
  scopes: ReadonlyArray<PATScope>
): typeof OAuthReviewChoice.Encoded => ({
  requestId,
  scopes,
  lifetimeDays: 7,
  reviewedAt: DateTime.formatIso(reviewedAt),
  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(reviewedAt) + weekMs)),
});

type Runtime = Miniflare;

const Completion = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["created", "disclosed"]),
    backupRecoveryCode: BackupRecoveryCode,
  }),
  Schema.Struct({ status: Schema.Literal("approved") }),
]);

const readCompletion = (
  response: Pick<Response, "json">
): Effect.Effect<typeof Completion.Type, Schema.SchemaError> =>
  Effect.flatMap(
    native(() => response.json()),
    Schema.decodeUnknownEffect(Completion)
  );

const drain = (response: Pick<Response, "arrayBuffer">): Effect.Effect<ArrayBuffer> =>
  native(() => response.arrayBuffer());

const supportAssertion = Effect.fnUntraced(function* (signer: Fetcher) {
  const response = yield* native(() => signer.fetch("https://fixture.invalid/support-assertion"));

  return yield* native(() => response.text());
});

const reviewProjection = Effect.fn(function* (runtime: Runtime, requestId: string) {
  const { headers } = browser(runtime);

  const anonymousReview = yield* native(() =>
    runtime.dispatchFetch(oauthIssuer + reviewPath(requestId), {
      headers: { ...headers, origin: "https://app.fidyapp.com" },
    })
  );

  expect(anonymousReview.status).toBe(200);

  return yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      visitor: Schema.String,
      reviewedAt: Schema.DateTimeUtcFromString,
      defaultLifetimeDays: Schema.Int,
      consentRevision: Schema.String,
    })
  )(yield* native(() => anonymousReview.json()));
});

const connectProvider = (
  runtime: Runtime,
  { pairingId, privateVerifier }: typeof ProviderBrowserProof.Type,
  choice: typeof OAuthReviewChoice.Encoded
): ReturnType<ReturnType<typeof browser>["post"]> =>
  browser(runtime).post(oauthPaths.connect, {
    choice,
    provider: { provider: "google", pairingId, privateVerifier },
  });

const connectStatus = (...attempt: Parameters<typeof connectProvider>): Effect.Effect<number> =>
  connectProvider(...attempt).pipe(
    Effect.tap(drain),
    Effect.map(({ status }) => status)
  );

const verifiedReviewSignup = Effect.fn(function* (
  runtime: Runtime,
  scopes: ReadonlyArray<PATScope>,
  subject: string
) {
  const client = yield* publicClient(runtime, scopes);
  const requestId = reviewRequestId(client.start);
  const projected = yield* reviewProjection(runtime, requestId);
  const { proof } = yield* reviewBrowser({ runtime, requestId }).verified(subject);

  return {
    proof,
    requestId,
    projected,
    choice: choiceOf(requestId, projected.reviewedAt, scopes),
    clientId: client.client_id,
    verifier: client.verifier,
  };
});

const connectedOf = (
  response: Pick<Response, "json">
): Effect.Effect<typeof connectedReview.Type, Schema.SchemaError> =>
  Effect.flatMap(
    native(() => response.json()),
    Schema.decodeUnknownEffect(connectedReview)
  );

const issuer = "https://accounts.google.com";

const seedProviderUser = Effect.fn(function* (runtime: Runtime, subject: string) {
  const existing = yield* seed(runtime, alice, false);

  yield* existing.exec(
    "UPDATE users SET trial_started_at_ms=created_at_ms,trial_ends_at_ms=created_at_ms+604800000,lifetime_registered=1"
  );
  yield* existing.exec(
    "INSERT INTO provider_credentials(issuer,subject,user_id,contact_email,established_at_ms) VALUES (?,?,?,'shared@example.test',?)",
    issuer,
    subject,
    alice.user,
    existing.now
  );
  yield* native(() =>
    existing.directory.exec(
      "INSERT INTO provider_routes(issuer,subject,user_id,creation_attempt,established) VALUES (?,?,?,'preexisting',1)",
      issuer,
      subject,
      alice.user
    )
  );
  yield* existing.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('existing-grant',?,'processing_grant',?)",
    alice.user,
    existing.now
  );

  return existing;
});

const directoryStore = Effect.fn(function* (runtime: Runtime) {
  return yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "Directory", { name: "directory-v1" })
  );
});

const signupCounts = Effect.fn(function* (runtime: Runtime) {
  const directory = yield* directoryStore(runtime);

  const routes = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ user_id: Schema.String, established: Schema.Int }))
  )(yield* native(() => directory.exec("SELECT user_id,established FROM provider_routes")));

  const stores = yield* Effect.forEach(routes, (route) =>
    Effect.gen(function* () {
      const store = yield* native(() =>
        runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: route.user_id })
      );

      const [counts] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ users: Schema.Int, connections: Schema.Int }))
      )(
        yield* native(() =>
          store.exec(
            "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM oauth_connections) AS connections"
          )
        )
      );

      return counts ?? { users: 0, connections: 0 };
    })
  );

  return {
    routes,
    users: stores.reduce((total, row) => total + row.users, 0),
    connections: stores.reduce((total, row) => total + row.connections, 0),
  };
});

const signedOutRequest =
  (runtime: Runtime) =>
  (
    bearer: string,
    path: string,
    payload?: unknown
  ): ReturnType<ReturnType<typeof browser>["post"]> =>
    native(() =>
      runtime.dispatchFetch(oauthIssuer + path, {
        method: payload === undefined ? "GET" : "POST",
        headers: {
          ...browser(runtime).headers,
          cookie: "__Host-fidy_session=" + bearer,
          "Fidy-Session-Binding": "none",
        },
        body: payload === undefined ? null : JSON.stringify(payload),
      })
    );

const visitorOf = Effect.fnUntraced(function* (response: Pick<Response, "status" | "json">) {
  const body = yield* native(() => response.json());

  return [response.status, Predicate.hasProperty(body, "visitor") ? body.visitor : body];
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "signs up inside the OAuth review, records both decisions, and returns the client callback",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();

        const { proof, requestId, projected, choice } = yield* verifiedReviewSignup(
          runtime,
          ["read", "write"],
          "oauth-signup"
        );

        expect(projected).toMatchObject({
          visitor: "unknown",
          defaultLifetimeDays: defaultOAuthConnectionLifetimeDays,
          consentRevision: webSignupOffer(),
        });

        const completed = yield* connectProvider(runtime, proof, choice);
        expect(completed.status).toBe(200);
        const connected = yield* connectedOf(completed);
        expect(authorizationCode(connected.callback)).not.toBe("");

        const directory = yield* directoryStore(runtime);

        const [route] = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ user_id: Schema.String, established: Schema.Int }))
        )(yield* native(() => directory.exec("SELECT user_id,established FROM provider_routes")));

        expect(route?.established).toBe(1);

        if (route === undefined) return yield* Effect.die("Missing provider route");

        const store = yield* native(() =>
          runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: route.user_id })
        );

        expect(
          yield* native(() =>
            store.exec(
              "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM provider_credentials) AS credentials,(SELECT count(*) FROM backup_recovery_credentials) AS recovery,(SELECT count(*) FROM oauth_connections) AS connections,(SELECT count(*) FROM consent_history WHERE record_type='processing_grant') AS processing,(SELECT count(*) FROM consent_history WHERE record_type='oauth_grant' AND connection_id=?) AS oauth",
              connected.connectionId
            )
          )
        ).toEqual([
          { users: 1, credentials: 1, recovery: 0, connections: 1, processing: 1, oauth: 1 },
        ]);
        expect(
          yield* native(() =>
            store.exec(
              "SELECT json_extract(disclosure_json,'$.revision') AS revision FROM consent_history WHERE record_type='processing_grant'"
            )
          )
        ).toEqual([{ revision: webSignupDisclosure().revision }]);
        expect(
          yield* native(() =>
            store.exec("SELECT state FROM oauth_review_requests WHERE id=?", requestId)
          )
        ).toEqual([{ state: "connected" }]);
      })
  );

  test.effect(
    "returns the client callback again when the committed OAuth completion is retried",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();

        const { proof, choice } = yield* verifiedReviewSignup(
          runtime,
          ["read", "write"],
          "oauth-retry"
        );

        const completed = yield* connectProvider(runtime, proof, choice);
        expect(completed.status).toBe(200);
        const first = yield* connectedOf(completed);

        const retried = yield* connectProvider(runtime, proof, choice);
        expect(retried.status).toBe(200);
        const second = yield* connectedOf(retried);

        expect(second.connectionId).toBe(first.connectionId);
        expect(authorizationCode(second.callback)).not.toBe(authorizationCode(first.callback));

        const wrongVerifier = BrowserLoginPrivateVerifier.make(
          "A" + proof.privateVerifier.slice(1)
        );

        expect(
          yield* connectStatus(runtime, { ...proof, privateVerifier: wrongVerifier }, choice)
        ).toBe(400);
      })
  );

  test.effect(
    "connects the existing User for a provider subject without a second User or TrialPeriod",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();
        const subject = "oauth-existing";
        const existing = yield* seedProviderUser(runtime, subject);
        const { proof, choice } = yield* verifiedReviewSignup(runtime, ["read"], subject);
        const completed = yield* connectProvider(runtime, proof, choice);
        expect(completed.status).toBe(200);
        expect(authorizationCode((yield* connectedOf(completed)).callback)).not.toBe("");
        expect(
          yield* native(() =>
            existing.directory.exec(
              "SELECT user_id,established FROM provider_routes WHERE issuer=? AND subject=?",
              issuer,
              subject
            )
          )
        ).toEqual([{ user_id: alice.user, established: 1 }]);
        expect(
          yield* native(() =>
            existing.local.exec(
              "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM users WHERE trial_started_at_ms IS NOT NULL) AS trials,(SELECT count(*) FROM oauth_connections) AS connections,(SELECT count(*) FROM consent_history WHERE record_type='processing_grant') AS processing"
            )
          )
        ).toEqual([{ users: 1, trials: 1, connections: 1, processing: 1 }]);
      })
  );

  test.effect("a rejected provider sign-in creates no User and leaves the request reviewable", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      const { start } = yield* publicClient(runtime, ["read"]);
      const requestId = reviewRequestId(start);

      const { proof, review } = yield* reviewBrowser({ runtime, requestId }).login("oauth-signup", {
        provider: "google",
        scenario: "deny",
      });

      expect(review).toEqual({ status: "rejected" });
      const { reviewedAt } = yield* reviewProjection(runtime, requestId);

      expect(yield* connectStatus(runtime, proof, choiceOf(requestId, reviewedAt, ["read"]))).toBe(
        400
      );
      expect(yield* signupCounts(runtime)).toEqual({ routes: [], users: 0, connections: 0 });
      yield* reviewProjection(runtime, requestId);
    })
  );

  test.effect("creates no User for a choice the review did not offer", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      const { proof, choice } = yield* verifiedReviewSignup(runtime, ["read"], "oauth-forged");

      const forgeries = [
        { ...choice, scopes: ["read", "write"] as const },
        {
          ...choice,
          expiresAt: DateTime.makeUnsafe(choice.expiresAt).pipe(
            DateTime.add({ days: 1 }),
            DateTime.formatIso
          ),
        },
        Object.assign(structuredClone(choice), { lifetimeDays: 8 }),
      ];

      const refused = yield* Effect.forEach(forgeries, (forged) =>
        connectStatus(runtime, proof, forged)
      );

      expect(refused).toEqual([400, 400, 400]);
      expect(yield* signupCounts(runtime)).toMatchObject({
        routes: [{ established: 0 }],
        users: 0,
        connections: 0,
      });

      expect(yield* connectStatus(runtime, proof, choice)).toBe(200);
    })
  );

  test.effect(
    "settles distinct provider accounts racing one review into exactly one completion",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();

        const { proof, requestId, choice } = yield* verifiedReviewSignup(
          runtime,
          ["read", "write"],
          "oauth-race-first"
        );

        const second = yield* reviewBrowser({ runtime, requestId }).verified("oauth-race-second");

        const race = Effect.all(
          [connectStatus(runtime, proof, choice), connectStatus(runtime, second.proof, choice)],
          { concurrency: 2 }
        );

        const directory = yield* directoryStore(runtime);
        yield* native(() =>
          directory.exec(
            "CREATE TRIGGER code_unavailable BEFORE UPDATE OF code_generation ON oauth_review_requests BEGIN SELECT RAISE(ABORT,'unavailable'); END"
          )
        );
        const failed = yield* race;
        expect(new Set(failed)).toEqual(new Set([400, 503]));

        yield* native(() => directory.exec("DROP TRIGGER code_unavailable"));
        expect(yield* race).toEqual(failed.map((status) => (status === 503 ? 200 : status)));

        const counts = yield* signupCounts(runtime);
        expect(counts.users).toBe(1);
        expect(counts.connections).toBe(1);
        expect(
          counts.routes.map((route) => route.established).sort((left, right) => left - right)
        ).toEqual([0, 1]);
      })
  );

  test.effect(
    "settles concurrent completions of the same attempt into exactly one User and one OAuthConnection",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();

        const { proof, choice } = yield* verifiedReviewSignup(
          runtime,
          ["read", "write"],
          "oauth-concurrent"
        );

        const responses = yield* Effect.all(
          [connectProvider(runtime, proof, choice), connectProvider(runtime, proof, choice)],
          { concurrency: 2 }
        );

        yield* Effect.forEach(responses, drain, { discard: true });

        expect(responses.some((response) => response.status === 200)).toBe(true);

        const counts = yield* signupCounts(runtime);
        expect(counts.users).toBe(1);
        expect(counts.connections).toBe(1);
      })
  );

  test.effect("refuses a retry that names a different pending review", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();

      const { proof, choice } = yield* verifiedReviewSignup(
        runtime,
        ["read", "write"],
        "oauth-review-swap"
      );

      expect(yield* connectStatus(runtime, proof, choice)).toBe(200);

      const other = yield* publicClient(runtime, ["read", "write"]);

      expect(
        yield* connectStatus(runtime, proof, {
          ...choice,
          requestId: reviewRequestId(other.start),
        })
      ).toBe(400);

      const counts = yield* signupCounts(runtime);
      expect(counts.users).toBe(1);
      expect(counts.connections).toBe(1);
    })
  );

  test.effect(
    "completes the retry with the client callback when Directory fencing fails after the User Store commit",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();

        const { proof, choice, clientId, verifier } = yield* verifiedReviewSignup(
          runtime,
          ["read", "write"],
          "oauth-fencing"
        );

        const directory = yield* directoryStore(runtime);
        yield* native(() =>
          directory.exec(
            "CREATE TRIGGER fencing_unavailable BEFORE UPDATE OF established ON provider_routes BEGIN SELECT RAISE(ABORT,'unavailable'); END"
          )
        );

        expect(yield* connectStatus(runtime, proof, choice)).toBe(503);
        expect(yield* signupCounts(runtime)).toMatchObject({
          routes: [{ established: 0 }],
          users: 1,
          connections: 1,
        });

        yield* native(() => directory.exec("DROP TRIGGER fencing_unavailable"));

        const retried = yield* connectProvider(runtime, proof, choice);
        expect(retried.status).toBe(200);
        const code = authorizationCode((yield* connectedOf(retried)).callback);
        const issued = yield* exchangeCode({ runtime, clientId, verifier, code });
        expect(issued.status).toBe(200);
        yield* drain(issued);

        const counts = yield* signupCounts(runtime);
        expect(counts.users).toBe(1);
        expect(counts.connections).toBe(1);
        expect(counts.routes).toEqual([{ user_id: counts.routes[0]?.user_id, established: 1 }]);
      })
  );

  test.effect.each([
    {
      when: "before the approval",
      withdrawal:
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) SELECT 'withdrawal',user_id,'processing_withdrawal',occurred_at_ms+1 FROM consent_history",
      claimed: 0,
    },
    {
      when: "after the Directory claimed the review",
      withdrawal:
        "CREATE TRIGGER withdraw AFTER INSERT ON oauth_review_requests BEGIN INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) SELECT 'withdrawal',user_id,'processing_withdrawal',occurred_at_ms+1 FROM consent_history; END",
      claimed: 1,
    },
  ])(
    "refuses an existing User whose processing Consent is withdrawn $when with consent_withdrawn",
    ({ withdrawal, claimed }) =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();
        const subject = "oauth-withdrawn";
        const existing = yield* seedProviderUser(runtime, subject);
        yield* existing.exec(withdrawal);
        const { proof, choice } = yield* verifiedReviewSignup(runtime, ["read"], subject);
        const completed = yield* connectProvider(runtime, proof, choice);

        expect(
          yield* native(() =>
            existing.directory.exec(
              "SELECT count(*) AS n FROM oauth_review_requests WHERE connection_id IS NOT NULL"
            )
          )
        ).toEqual([{ n: claimed }]);
        expect(completed.status).toBe(400);

        const refusal = yield* Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }))(
          yield* native(() => completed.json())
        );

        expect(refusal.error).toBe("consent_withdrawn");

        const counts = yield* signupCounts(runtime);
        expect(counts.connections).toBe(0);
        expect(
          yield* native(() =>
            existing.local.exec(
              "SELECT count(*) AS n FROM consent_history WHERE record_type='oauth_grant'"
            )
          )
        ).toEqual([{ n: 0 }]);
      })
  );

  test.effect(
    "discloses exactly one working BackupRecoveryCode across overlapping first web sign-ins",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();
        const subject = "oauth-first-web";
        const { proof, choice } = yield* verifiedReviewSignup(runtime, ["read"], subject);
        expect(yield* connectStatus(runtime, proof, choice)).toBe(200);

        const login = loginOnlyBrowser(runtime);
        const older = yield* login.verified(subject);
        const newer = yield* login.verified(subject);

        const [olderReply, newerReply] = yield* Effect.all(
          [
            login.post("/web/providers/google/complete", older.proof),
            login.post("/web/providers/google/complete", newer.proof),
          ],
          { concurrency: 2 }
        );

        expect([200, 400]).toContain(olderReply.status);
        expect(newerReply.status).toBe(200);

        const accepted = [olderReply, newerReply].filter(({ status }) => status === 200);
        const completions = yield* Effect.forEach(accepted, readCompletion);

        const codes = completions.flatMap((completion) =>
          "backupRecoveryCode" in completion ? [completion.backupRecoveryCode] : []
        );

        expect(codes).toHaveLength(1);
        const [backupRecoveryCode] = codes;

        if (backupRecoveryCode === undefined) return yield* Effect.die("Missing disclosure");

        const redeemed = yield* login.post("/web/pairings/redeem", newer.proof);
        expect(redeemed.status).toBe(200);
        yield* drain(redeemed);

        const pairing = yield* login.post("/web/pairings", {});

        const recovery = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ ...ProviderBrowserProof.fields, publicCode: Schema.String })
        )(yield* native(() => pairing.json()));

        const { FIXTURE_PROVIDER: signer } = yield* native(() =>
          runtime.getBindings<{ FIXTURE_PROVIDER: Fetcher }>("core")
        );

        const assertion = yield* supportAssertion(signer);

        const approved = yield* native(() =>
          runtime.dispatchFetch(login.api + "/internal/support-recovery", {
            method: "POST",
            headers: {
              "cf-access-jwt-assertion": assertion,
              connection: "close",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              pairingCode: recovery.publicCode,
              backupRecoveryCode,
            }),
          })
        );

        expect(approved.status).toBe(200);
        yield* drain(approved);

        const later = yield* login.verified(subject);
        const repeated = yield* login.post("/web/providers/google/complete", later.proof);

        expect(repeated.status).toBe(200);
        expect(yield* native(() => repeated.json())).toEqual({ status: "approved" });
      })
  );

  test.effect(
    "the provider completion endpoint refuses an OAuth-intent handoff outside connect",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();

        const { proof } = yield* verifiedReviewSignup(runtime, ["read"], "oauth-complete-refused");

        const completed = yield* browser(runtime).post("/web/providers/google/complete", proof);

        expect(completed.status).toBe(400);
        yield* native(() => completed.arrayBuffer());

        const counts = yield* signupCounts(runtime);
        expect(counts.users).toBe(0);
        expect(counts.connections).toBe(0);
      })
  );

  test.effect("refuses an oversized provider approval before reading it as JSON", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();

      const { proof, choice } = yield* verifiedReviewSignup(runtime, ["read"], "oauth-oversized");

      const { api, headers } = browser(runtime);

      const oversized = yield* native(() =>
        runtime.dispatchFetch(api + oauthPaths.connect, {
          method: "POST",
          headers,
          body:
            JSON.stringify({ choice, provider: { provider: "google", ...proof } }) +
            " ".repeat(maximumBodyBytes),
        })
      );

      expect([oversized.status, yield* native(() => oversized.json())]).toEqual([
        400,
        { error: "invalid_request" },
      ]);
      expect(yield* signupCounts(runtime)).toEqual({ routes: [], users: 0, connections: 0 });

      expect(yield* connectStatus(runtime, proof, choice)).toBe(200);
    })
  );

  test.effect(
    "lets a browser whose session cookie is no longer valid review and sign up as signed out",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();
        const owner = yield* seedOAuthOwners(runtime);

        const unbound = signedOutRequest(runtime);

        const live = yield* publicClient(runtime, ["read"]);
        const liveReview = reviewPath(reviewRequestId(live.start));
        const signedIn = yield* oauthBrowserSession(runtime)(liveReview, alice);
        expect(yield* visitorOf(signedIn)).toEqual([200, "signed-in-user"]);
        const unmounted = yield* unbound(alice.bearer, liveReview);
        expect(unmounted.status).toBe(401);
        yield* drain(unmounted);

        yield* owner.exec(
          "UPDATE web_sessions SET revoked_at_ms=? WHERE id=?",
          owner.now,
          alice.session
        );
        const { start } = yield* publicClient(runtime, ["read"]);
        const requestId = reviewRequestId(start);
        const review = reviewPath(requestId);

        expect(yield* visitorOf(yield* unbound("x".repeat(43), review))).toEqual([200, "unknown"]);
        expect(yield* visitorOf(yield* unbound(alice.bearer, review))).toEqual([200, "unknown"]);

        const { reviewedAt } = yield* reviewProjection(runtime, requestId);
        const choice = choiceOf(requestId, reviewedAt, ["read"]);
        const connected = yield* unbound(alice.bearer, oauthPaths.connect, { choice });
        const cancelled = yield* unbound(alice.bearer, oauthPaths.cancel, { requestId });

        expect([connected.status, cancelled.status]).toEqual([401, 401]);
        yield* drain(connected);
        yield* drain(cancelled);

        const { proof } = yield* reviewBrowser({ runtime, requestId }).verified(
          "oauth-stale-cookie"
        );

        const approved = yield* unbound(alice.bearer, oauthPaths.connect, {
          choice,
          provider: { provider: "google", ...proof },
        });

        expect(approved.status).toBe(200);
        yield* drain(approved);
      })
  );
});
