import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import type { Miniflare } from "miniflare";
import { webSignupDisclosure, webSignupOffer } from "~/consent/operations";
import { bootstrapCompleteUrl } from "~/directory/directory-contract";
import { fixtureProviderIssuers } from "~/directory/oidc-issuers.test-fixture";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { ProviderBrowserProof } from "./declarations";
import { inProcessProviders } from "./in-process-providers.test-fixture";
import {
  beginProvider,
  directoryRows,
  maintenanceRows,
  identity,
  post,
  providerCallback,
  providerStep,
  redeemPairing,
  reply,
  signUpWith,
  userStoreRows,
  usersOf,
  verifyProvider,
} from "./web-provider-journey.test-fixture";

const journey = Effect.gen(function* () {
  const { runtime } = yield* inProcessProviders();
  yield* browser(runtime).pair;

  return runtime;
});

const pending = { status: 202, session: false };

const invalid = { status: 400, body: { status: "invalid" }, cookie: "" };

const unavailable = { status: 503, body: { status: "unavailable" }, cookie: "" };

const recoveryCode: unknown = expect.stringMatching(/^[A-Z2-9]{5}(?:-[A-Z2-9]{5}){4}$/u);

const signup = { intent: "signup", consentRevision: webSignupOffer() };

const Started = Schema.Struct({ authorizationUrl: Schema.String });

const routes = "SELECT issuer,subject,user_id FROM provider_routes";

const erasureReference = "20000000-0000-4000-8000-000000000902";

const barrierOnBinding = `CREATE TRIGGER erased_on_binding AFTER UPDATE OF state ON provider_attempts WHEN NEW.state='bound' BEGIN INSERT INTO erasure_barriers(user_id,reference,requested_at_ms) SELECT user_id,'${erasureReference}',1 FROM browser_pairings WHERE id=NEW.pairing_id; END`;

const challengeOf = (verifier: string): Effect.Effect<string> =>
  native(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest)))
  );

const postRaw = Effect.fn(function* (
  runtime: Miniflare,
  { path, sent, body }: Readonly<{ path: string; sent: Record<string, string>; body: string }>
) {
  return yield* reply(
    yield* native(() => runtime.dispatchFetch(path, { method: "POST", headers: sent, body }))
  );
});

const expireAttempt = Effect.fn(function* (runtime: Miniflare, state: string) {
  const now = yield* Clock.currentTimeMillis;
  yield* directoryRows(
    runtime,
    "UPDATE provider_attempts SET expires_at_ms=? WHERE id=?",
    now - 5000,
    state
  );
});

describe.each(["google", "microsoft"] as const)("%s web authentication", (provider) => {
  it.live.each([
    ["refused", "code"],
    ["denied", "error"],
  ] as const)("rejects a %s authorization without a route or a session", ([, parameter]) =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      const { proof, state, nonce, cookie } = yield* beginProvider(runtime, provider);
      const outcome = parameter === "code" ? `${nonce}.subject-a.signature` : "access_denied";

      const callback = yield* providerCallback(runtime, provider, {
        query: { state, [parameter]: outcome },
        cookie,
      });

      expect(callback.status).toBe(303);
      expect((yield* providerStep(runtime, `${provider}/status`, proof)).body).toStrictEqual({
        status: "rejected",
      });
      expect(yield* providerStep(runtime, `${provider}/complete`, proof)).toStrictEqual(invalid);
      expect(yield* directoryRows(runtime, routes)).toStrictEqual([]);
      expect(yield* redeemPairing(runtime, proof)).toStrictEqual(pending);
    })
  );

  it.live("starts with a PKCE S256 verifier cookie and the openid email scope", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      const proof = yield* browser(runtime).pair;

      const started = yield* post(runtime, `/web/providers/${provider}/start`, {
        ...proof,
        ...signup,
      });

      const [name, verifier = ""] = started.cookie.split(";")[0]?.split("=") ?? [];
      const { authorizationUrl } = yield* Schema.decodeUnknownEffect(Started)(started.body);

      expect(name).toBe(`__Host-fidy_${provider}`);
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(Object.fromEntries(new URL(authorizationUrl).searchParams)).toMatchObject({
        client_id: "test-browser-client",
        redirect_uri: `https://api.fidyapp.com/providers/${provider}/callback`,
        response_type: "code",
        scope: "openid email",
        code_challenge: yield* challengeOf(verifier),
        code_challenge_method: "S256",
      });
      expect(yield* directoryRows(runtime, routes)).toStrictEqual([]);
    })
  );

  it.live(
    "creates a User with a BackupRecoveryCode, the exact Consent revision and no session",
    () =>
      Effect.gen(function* () {
        const runtime = yield* journey;
        const { proof, completed } = yield* signUpWith(runtime, provider, identity("subject-a"));
        const [user = ""] = yield* usersOf(runtime, "subject-a");
        const other = yield* browser(runtime).pair;
        const foreign = { ...proof, privateVerifier: other.privateVerifier };

        expect(completed).toStrictEqual({
          status: 200,
          body: {
            status: "created",
            backupRecoveryCode: recoveryCode,
          },
          cookie: "",
        });
        expect(
          yield* userStoreRows(runtime, user, "SELECT issuer,subject FROM provider_credentials")
        ).toStrictEqual([{ issuer: fixtureProviderIssuers[provider], subject: "subject-a" }]);
        expect(
          yield* userStoreRows(
            runtime,
            user,
            "SELECT json_extract(disclosure_json,'$.revision') AS revision FROM consent_history"
          )
        ).toStrictEqual([{ revision: webSignupDisclosure().revision }]);
        expect(yield* userStoreRows(runtime, user, "SELECT id FROM web_sessions")).toStrictEqual(
          []
        );
        expect(yield* providerStep(runtime, `${provider}/complete`, foreign)).toStrictEqual(
          invalid
        );
        expect(yield* redeemPairing(runtime, proof)).toStrictEqual({ status: 200, session: true });
      })
  );
});

const profile =
  "SELECT u.created_at_ms,u.trial_started_at_ms,u.trial_ends_at_ms,u.lifetime_registered,r.revision FROM users u JOIN backup_recovery_credentials r ON r.user_id=u.id";

describe("returning provider login", () => {
  it.live.each([
    ["google", "changedEmail"],
    ["microsoft", "missingEmail"],
  ] as const)(
    "approves a returning %s User (%s) without changing the User",
    ([provider, scenario]) =>
      Effect.gen(function* () {
        const runtime = yield* journey;
        yield* signUpWith(runtime, provider, identity("subject-a"));
        const [user = ""] = yield* usersOf(runtime, "subject-a");
        const before = yield* userStoreRows(runtime, user, profile);

        const { proof, completed } = yield* signUpWith(runtime, provider, {
          ...identity("subject-a"),
          scenario,
        });

        expect(completed).toStrictEqual({ status: 200, body: { status: "approved" }, cookie: "" });
        expect(before).toHaveLength(1);
        expect(yield* userStoreRows(runtime, user, profile)).toStrictEqual(before);
        expect(yield* redeemPairing(runtime, proof)).toStrictEqual({ status: 200, session: true });
      })
  );

  it.live.each([
    ["google", identity("subject-b")],
    ["microsoft", { ...identity("subject-a"), scenario: "enterprise" }],
  ] as const)("makes another %s identity another User", ([provider, other]) =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      yield* signUpWith(runtime, provider, identity("subject-a"));
      const { completed } = yield* signUpWith(runtime, provider, other);

      expect(completed.body).toMatchObject({ status: "created" });
      expect(
        yield* directoryRows(runtime, "SELECT DISTINCT user_id FROM provider_routes")
      ).toHaveLength(2);
    })
  );
});

describe("provider attempt", () => {
  it.live("refuses to start with an outdated Consent revision or another pairing's verifier", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      const proof = yield* browser(runtime).pair;
      const other = yield* browser(runtime).pair;

      expect(
        yield* post(runtime, "/web/providers/google/start", {
          ...proof,
          ...signup,
          consentRevision: "web-0",
        })
      ).toStrictEqual(invalid);
      expect(
        yield* post(runtime, "/web/providers/google/start", {
          ...proof,
          ...signup,
          privateVerifier: other.privateVerifier,
        })
      ).toStrictEqual(invalid);
    })
  );

  it.live(
    "ignores a callback at another provider, without the cookie or with an unknown state",
    () =>
      Effect.gen(function* () {
        const runtime = yield* journey;
        const { proof, state, nonce, cookie } = yield* beginProvider(runtime, "google");
        const code = `${nonce}.subject-a.valid`;
        const verifier = cookie.slice("__Host-fidy_google=".length);
        const unknown = state.startsWith("A") ? `B${state.slice(1)}` : `A${state.slice(1)}`;

        const ignored = [
          yield* providerCallback(runtime, "microsoft", {
            query: { state, code },
            cookie: `__Host-fidy_microsoft=${verifier}`,
          }),
          yield* providerCallback(runtime, "google", { query: { state, code }, cookie: "" }),
          yield* providerCallback(runtime, "google", { query: { state: unknown, code }, cookie }),
        ];

        expect(ignored.map((answer) => [answer.status, answer.cookie])).toStrictEqual([
          [303, ""],
          [303, ""],
          [303, ""],
        ]);
        expect((yield* providerStep(runtime, "google/status", proof)).body).toStrictEqual({
          status: "pending",
        });

        yield* providerCallback(runtime, "google", { query: { state, code }, cookie });

        expect((yield* providerStep(runtime, "google/status", proof)).body).toStrictEqual({
          status: "verified",
        });
      })
  );

  it.live("refuses to complete an expired attempt while another browser can still sign up", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      const { proof, state } = yield* verifyProvider(runtime, "google", identity("subject-a"));
      yield* expireAttempt(runtime, state);

      expect(yield* providerStep(runtime, "google/complete", proof)).toStrictEqual(invalid);
      expect(
        (yield* signUpWith(runtime, "google", identity("subject-a"))).completed.body
      ).toMatchObject({
        status: "created",
      });
    })
  );

  it.live("refuses start, status and complete from a foreign or absent Origin", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      const { api, headers, pair } = browser(runtime);
      const { origin: _, ...anonymous } = headers;

      const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        ...(yield* pair),
        ...signup,
      });

      const requests = ["start", "status", "complete"].flatMap((name) => [
        {
          path: `${api}/web/providers/google/${name}`,
          sent: { ...anonymous, origin: "https://evil.example" },
        },
        { path: `${api}/web/providers/google/${name}`, sent: anonymous },
      ]);

      const replies = yield* Effect.forEach(requests, (request) =>
        postRaw(runtime, { ...request, body })
      );

      expect(replies.map(({ status, cookie }) => [status, cookie])).toStrictEqual(
        Array.from({ length: 6 }, () => [403, ""])
      );
    })
  );
});

const enrollment = [
  "SELECT 'user' FROM users",
  "SELECT 'credential' FROM provider_credentials",
  "SELECT 'consent' FROM consent_history",
  "SELECT 'recovery' FROM backup_recovery_credentials",
  "SELECT 'handoff' FROM browser_handoffs WHERE outcome='committed'",
].join(" UNION ALL ");

const lostUserStoreWrites = [
  "BEFORE INSERT ON users",
  "BEFORE INSERT ON provider_credentials",
  "BEFORE INSERT ON consent_history",
  "BEFORE INSERT ON backup_recovery_credentials",
  "BEFORE UPDATE OF outcome ON browser_handoffs WHEN NEW.outcome='committed'",
];

type Namespaces = Readonly<{
  USER_STORE: {
    getByName: (name: string) => {
      fetch: (input: string, init?: RequestInit) => Promise<Response>;
    };
  };
}>;

type Store = ReturnType<Namespaces["USER_STORE"]["getByName"]>;

const losingReplies = (store: Store): Store => {
  const fetch = store.fetch.bind(store);

  const losing = (input: string, init?: RequestInit): Promise<Response> =>
    input === bootstrapCompleteUrl
      ? fetch(input, init).then(() => Promise.reject(new Error("lost")))
      : fetch(input, init);

  return Object.assign(store, { fetch: losing });
};

const loseCompletionReplies = Effect.fn(function* (runtime: Miniflare) {
  const { USER_STORE } = yield* native(() => runtime.getBindings<Namespaces>("core"));
  const getByName = USER_STORE.getByName.bind(USER_STORE);
  const lost = new WeakSet<Store>();

  const losing = (name: string): Store => {
    const store = getByName(name);

    if (lost.has(store)) return store;
    lost.add(store);

    return losingReplies(store);
  };

  Object.assign(USER_STORE, { getByName: losing });
});

const completeWithLostWrite = Effect.fn(function* (
  runtime: Miniflare,
  {
    user,
    proof,
    trigger,
  }: Readonly<{ user: string; proof: typeof ProviderBrowserProof.Type; trigger: string }>
) {
  const left = yield* userStoreRows(runtime, user, enrollment);

  yield* userStoreRows(
    runtime,
    user,
    `CREATE TRIGGER lost ${trigger} BEGIN SELECT RAISE(ABORT,'lost'); END`
  );
  const { status } = yield* providerStep(runtime, "google/complete", proof);
  yield* userStoreRows(runtime, user, "DROP TRIGGER lost");

  return { status, left };
});

describe("provider enrollment", () => {
  it.live(
    "writes nothing to the UserStore when any part of the enrollment is lost, and a retry creates the User",
    () =>
      Effect.gen(function* () {
        const runtime = yield* journey;
        yield* maintenanceRows(
          runtime,
          "CREATE TRIGGER lost BEFORE INSERT ON lifetime_registry BEGIN SELECT RAISE(ABORT,'lost'); END"
        );
        const { proof, completed } = yield* signUpWith(runtime, "google", identity("subject-a"));
        const [user = ""] = yield* usersOf(runtime, "subject-a");
        yield* maintenanceRows(runtime, "DROP TRIGGER lost");

        const retried = yield* Effect.forEach(lostUserStoreWrites, (trigger) =>
          completeWithLostWrite(runtime, { user, proof, trigger })
        );

        expect([completed, ...retried].map(({ status }) => status)).toStrictEqual([
          503, 503, 503, 503, 503, 503,
        ]);
        expect(retried.map(({ left }) => left)).toStrictEqual(lostUserStoreWrites.map(() => []));
        expect(yield* userStoreRows(runtime, user, enrollment)).toStrictEqual([]);
        expect(yield* usersOf(runtime, "subject-a")).toStrictEqual([user]);
        expect((yield* providerStep(runtime, "google/complete", proof)).body).toMatchObject({
          status: "created",
        });
      })
  );

  it.live("answers 503 while provider routes are unreadable and 400 once the attempt expired", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      const { proof, state } = yield* signUpWith(runtime, "google", identity("subject-a"));
      const users = yield* usersOf(runtime, "subject-a");
      yield* directoryRows(runtime, "ALTER TABLE provider_routes RENAME TO hidden_routes");
      const unreadable = yield* providerStep(runtime, "google/complete", proof);
      yield* directoryRows(runtime, "ALTER TABLE hidden_routes RENAME TO provider_routes");
      yield* expireAttempt(runtime, state);

      expect(unreadable.status).toBe(503);
      expect(yield* providerStep(runtime, "google/complete", proof)).toStrictEqual(invalid);
      expect(yield* usersOf(runtime, "subject-a")).toStrictEqual(users);
    })
  );

  it.live("refuses a verified login of a User under erasure and keeps the provider route", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      yield* signUpWith(runtime, "google", identity("subject-a"));
      const users = yield* usersOf(runtime, "subject-a");
      yield* directoryRows(
        runtime,
        "INSERT INTO erasure_barriers(user_id,reference,requested_at_ms) VALUES(?,?,1)",
        users[0] ?? "",
        erasureReference
      );
      const { proof, completed } = yield* signUpWith(runtime, "google", identity("subject-a"));

      expect(completed).toStrictEqual(invalid);
      expect(yield* redeemPairing(runtime, proof)).toStrictEqual(pending);
      expect(yield* usersOf(runtime, "subject-a")).toStrictEqual(users);
    })
  );

  it.live("refuses a signup whose User is erased right after the attempt was bound", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      yield* directoryRows(runtime, barrierOnBinding);
      const { proof, completed } = yield* signUpWith(runtime, "google", identity("subject-a"));

      expect(completed).toStrictEqual(invalid);
      expect((yield* redeemPairing(runtime, proof)).session).toBe(false);
      expect(yield* usersOf(runtime, "subject-a")).toHaveLength(1);
    })
  );

  it.live("answers 503 when the Directory cannot bind the pairing", () =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      yield* directoryRows(
        runtime,
        "CREATE TRIGGER unbound BEFORE UPDATE OF user_id ON browser_pairings BEGIN SELECT RAISE(IGNORE); END"
      );

      expect((yield* signUpWith(runtime, "google", identity("subject-a"))).completed.status).toBe(
        503
      );
    })
  );

  it.live.each([
    ["answers 503", "SELECT 1", unavailable],
    ["answers 400 under a simultaneous erasure", barrierOnBinding, invalid],
  ] as const)("%s when the UserStore completion reply is lost", ([, prepare, expected]) =>
    Effect.gen(function* () {
      const runtime = yield* journey;
      yield* directoryRows(runtime, prepare);
      yield* loseCompletionReplies(runtime);

      expect((yield* signUpWith(runtime, "google", identity("subject-a"))).completed).toStrictEqual(
        expected
      );
    })
  );
});
