import { expect, it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { Hex } from "effect/encoding";
import {
  appFixtureUsers,
  linkFixtureProviders,
  prepareFixtureUser,
} from "~/web-session/app-login.test-fixture";
import { sendAs } from "~/web-session/browser-session.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  type SheetProvider,
  appleAppAudience,
  appleAppProviderPaths,
  providerPaths,
  webProviderPaths,
} from "./declarations";
import { inProcessProviders } from "./in-process-providers.test-fixture";
import { appProviderPathList } from "./provider-authentication";
import {
  type Carrier,
  type Client,
  type Headers,
  type Proof,
  type Reply,
  api,
  appleOrigin,
  appleReturn,
  appleToken,
  authorizeSheet,
  authorized,
  authorizedSheet,
  browserOrigin,
  challengeOf,
  client,
  completeNativeApple,
  completeSheet,
  completion,
  directoryRows,
  field,
  followForm,
  json,
  login,
  nativeApple,
  outcome,
  pairing,
  proofOf,
  providerCallback,
  redeem,
  returnedSheet,
  sessionCookie,
  signup,
  startNativeApple,
  startSheet,
  startWebApple,
  storageRows,
  webApple,
} from "./provider-journey.test-fixture";

const apple = "https://appleid.apple.com";

const UserRow = Schema.Tuple([Schema.Struct({ userId: Schema.String })]);

const CountRow = Schema.Tuple([Schema.Struct({ count: Schema.Finite })]);

const providers = Effect.fn(function* (applePrivateKey: "configured" | "missing" = "configured") {
  return client((yield* inProcessProviders(applePrivateKey)).runtime);
});

const routes = Effect.fn(function* (at: Client) {
  return yield* directoryRows(at.runtime, "SELECT issuer,subject FROM provider_routes");
});

const pairedUser = Effect.fn(function* (at: Client, { pairingId }: Proof) {
  const rows = yield* directoryRows(
    at.runtime,
    "SELECT user_id AS userId FROM browser_pairings WHERE id=?",
    pairingId
  );

  return (yield* Schema.decodeUnknownEffect(UserRow)(rows))[0].userId;
});

const count = Effect.fn(function* (at: Client, query: string) {
  return (yield* Schema.decodeUnknownEffect(CountRow)(yield* directoryRows(at.runtime, query)))[0]
    .count;
});

const appleStatus = Effect.fn(function* (at: Client, value: Proof) {
  return yield* json(yield* at.browser("/web/providers/apple/status", proofOf(value)));
});

const appleComplete = Effect.fn(function* (at: Client, value: Proof) {
  return yield* completion(yield* at.browser("/web/providers/apple/complete", proofOf(value)));
});

const redemption = Effect.fn(function* (at: Client, carrier: Carrier, value: Proof) {
  const redeemed = yield* redeem(at, carrier, value);

  return [redeemed.status, redeemed.headers.get("set-cookie")];
});

const statusesOf = (replies: ReadonlyArray<Reply>): ReadonlyArray<number> =>
  replies.map(({ status }) => status);

it.live(
  "a native Apple signup records the private relay address and a later native login signs in the same User",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const subject = "apple-001";
      const signedUp = yield* nativeApple(at, { subject, scenario: "privateRelay" });

      expect(yield* completion(signedUp.completed)).toStrictEqual([200, "created"]);
      expect((yield* completeNativeApple(at, signedUp)).status).toBe(200);
      expect(yield* routes(at)).toStrictEqual([{ issuer: apple, subject }]);

      const userId = yield* pairedUser(at, signedUp.value);

      expect(
        yield* storageRows(
          at.runtime,
          { type: "UserStore", name: userId },
          "SELECT issuer,subject,contact_email AS email FROM provider_credentials"
        )
      ).toStrictEqual([{ issuer: apple, subject, email: "x7k2m9q4@privaterelay.appleid.com" }]);

      const loggedIn = yield* nativeApple(at, { subject, scenario: "valid" }, login);

      expect(yield* completion(loggedIn.completed)).toStrictEqual([200, { status: "approved" }]);
      expect(yield* pairedUser(at, loggedIn.value)).toBe(userId);
      expect(yield* redemption(at, "app", loggedIn.value)).toStrictEqual([200, null]);
      expect(yield* routes(at)).toHaveLength(1);
    })
);

it.live("a User who withdrew Consent still logs in through the provider and reads their User", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const identity = { subject: "apple-001", scenario: "valid" };
    const signedUp = yield* nativeApple(at, { ...identity, scenario: "privateRelay" });
    const userId = yield* pairedUser(at, signedUp.value);

    yield* storageRows(
      at.runtime,
      { type: "UserStore", name: userId },
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,grant_record_id) SELECT '80000000-0000-4000-8000-000000000001',user_id,'processing_withdrawal',occurred_at_ms,id FROM consent_history WHERE record_type='processing_grant'"
    );

    const loggedIn = yield* nativeApple(at, identity, login);
    const session = yield* field(yield* redeem(at, "app", loggedIn.value), "session");
    const headers = { authorization: `Bearer ${session}` };

    expect((yield* sendAs(at.runtime, "/user", { headers })).status).toBe(401);
    expect((yield* sendAs(at.runtime, "/web/consent", { headers })).body).toContain("Revoked");

    const answer = yield* sendAs(at.runtime, "/web/user", { headers });
    const user = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(answer.body);

    expect(user).toMatchObject({
      id: userId,
      logins: {
        providers: [{ provider: "apple", contactEmail: "x7k2m9q4@privaterelay.appleid.com" }],
        whatsapp: null,
      },
    });
  })
);

it.live("a refused native Apple attempt cannot be completed with a valid token for its nonce", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const refused = yield* nativeApple(at, { subject: "apple-001", scenario: "signature" });

    const token = yield* appleToken(at, {
      nonce: refused.nonce,
      subject: "apple-001",
      scenario: "valid",
    });

    expect(yield* outcome(refused.completed)).toStrictEqual([400, { status: "invalid" }]);
    expect((yield* completeNativeApple(at, { value: refused.value, token })).status).toBe(400);
    expect(yield* routes(at)).toStrictEqual([]);
    expect(yield* redemption(at, "app", refused.value)).toStrictEqual([202, null]);
  })
);

it.live("an expired native Apple attempt cannot be completed", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const value = yield* pairing(at, "app");
    const nonce = yield* startNativeApple(at, value);
    yield* directoryRows(
      at.runtime,
      "UPDATE provider_attempts SET expires_at_ms=? WHERE pairing_id=?",
      (yield* Clock.currentTimeMillis) - 5000,
      value.pairingId
    );
    const token = yield* appleToken(at, { nonce, subject: "apple-001", scenario: "valid" });

    expect((yield* completeNativeApple(at, { value, token })).status).toBe(400);
    expect(yield* routes(at)).toStrictEqual([]);
  })
);

it.live("without the Apple private key only Sign in with Apple on the web is unavailable", () =>
  Effect.gen(function* () {
    const at = yield* providers("missing");
    const value = yield* pairing(at, "web");

    const started = yield* at.browser("/web/providers/apple/start", {
      ...proofOf(value),
      ...login,
    });

    const signedUp = yield* nativeApple(at, { subject: "apple-001", scenario: "valid" });

    expect(started.status).toBe(503);
    expect((yield* at.form("state=a&code=b")).status).toBe(400);
    expect(yield* completion(signedUp.completed)).toStrictEqual([200, "created"]);
  })
);

it.live(
  "Apple's form post returns the browser to Fidy, and only the browser with the PKCE cookie is verified",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const web = yield* startWebApple(at);
      const verifier = web.cookie.slice("__Host-fidy_apple=".length);

      expect([web.authorization.origin + web.authorization.pathname, web.setCookie]).toStrictEqual([
        "https://appleid.apple.com/auth/authorize",
        `__Host-fidy_apple=${verifier}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      ]);
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(Object.fromEntries(web.authorization.searchParams)).toMatchObject({
        response_mode: "form_post",
        response_type: "code",
        scope: "openid email",
        redirect_uri: "https://api.fidyapp.com/providers/apple/callback",
        code_challenge_method: "S256",
        code_challenge: yield* challengeOf(verifier),
      });

      const code = web.code({ subject: "apple-001" });
      const form = new URLSearchParams({ state: web.state, user: "{}", code }).toString();
      const posted = yield* at.form(form);
      const location = posted.headers.get("location") ?? "";

      expect([posted.status, posted.headers.get("set-cookie"), location]).toStrictEqual([
        303,
        null,
        `${api}/providers/apple/callback?${new URLSearchParams({ state: web.state, code })}`,
      ]);
      yield* at.get(location);
      expect(yield* appleStatus(at, web.value)).toStrictEqual({ status: "pending" });

      const returned = yield* at.get(location, { cookie: web.cookie });

      expect([returned.status, returned.headers.get("location")]).toStrictEqual([
        303,
        "https://app.fidyapp.com/auth/apple-return",
      ]);
      expect(returned.headers.get("set-cookie") ?? "").not.toContain("__Host-fidy_session");
      expect(yield* appleStatus(at, web.value)).toStrictEqual({ status: "verified" });
      yield* followForm(at, form, web.cookie);
      expect(yield* appleStatus(at, web.value)).toStrictEqual({ status: "verified" });
      expect(yield* appleComplete(at, web.value)).toStrictEqual([200, "created"]);
      expect(yield* routes(at)).toStrictEqual([{ issuer: apple, subject: "apple-001" }]);
    })
);

it.live("a User who signed up with native Apple logs in on the web as the same User", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const signedUp = yield* nativeApple(at, { subject: "apple-001", scenario: "valid" });
    const web = yield* webApple(at, "apple-001", login);

    expect(yield* completion(web.completed)).toStrictEqual([200, { status: "approved" }]);
    expect(yield* pairedUser(at, web.value)).toBe(yield* pairedUser(at, signedUp.value));
    expect(yield* routes(at)).toHaveLength(1);
  })
);

const refusedCodes: ReadonlyArray<Readonly<{ refused: string; overrides: Headers }>> = [
  { refused: "the app bundle's audience", overrides: { audience: appleAppAudience } },
  { refused: "another nonce", overrides: { nonce: "n".repeat(43) } },
  { refused: "another PKCE verifier", overrides: { challenge: "c".repeat(43) } },
];

it.live.each(refusedCodes)(
  "the Apple web callback rejects a code with $refused and the pairing stays pending",
  ({ overrides }) =>
    Effect.gen(function* () {
      const at = yield* providers();
      const web = yield* startWebApple(at);
      yield* appleReturn(at, web, web.code({ subject: "apple-001", ...overrides }));

      expect(yield* appleStatus(at, web.value)).toStrictEqual({ status: "rejected" });
      expect(yield* appleComplete(at, web.value)).toStrictEqual([400, { status: "invalid" }]);
      expect(yield* routes(at)).toStrictEqual([]);
      expect(yield* redemption(at, "web", web.value)).toStrictEqual([202, null]);
    })
);

it.live("only Apple may post to the Apple callback, and Apple may call nothing else", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const fromApple = { origin: appleOrigin };

    const replies = yield* Effect.all([
      at.form("state=a&code=b", { origin: "https://evil.example" }),
      at.get("/providers/apple/callback?state=a&code=b", fromApple),
      at.post("/web/providers/apple/start", {}, fromApple),
      at.post("/web/providers/apple/status", {}, fromApple),
      at.post("/web/providers/apple/complete", {}, fromApple),
    ]);

    expect(statusesOf(replies)).toStrictEqual([403, 403, 403, 403, 403]);
  })
);

it.live(
  "the Apple form callback refuses malformed posts, and only a duplicated code rejects the attempt",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const web = yield* startWebApple(at);
      const code = encodeURIComponent(web.code({ subject: "apple-001" }));

      const padded = (length: number): string =>
        `state=${web.state}&code=x&pad=`.padEnd(length, "p");

      const replies = yield* Effect.all([
        at.form(`state=${web.state}&code=x`, { "content-type": "text/plain" }),
        at.form(padded(12289)),
        at.form(padded(12288)),
      ]);

      expect(statusesOf(replies)).toStrictEqual([400, 400, 303]);
      yield* followForm(at, `state=${web.state}&state=${web.state}&code=${code}`, web.cookie);
      expect(yield* appleStatus(at, web.value)).toStrictEqual({ status: "pending" });
      yield* followForm(at, `state=${web.state}&code=${code}&code=${code}`, web.cookie);
      expect(yield* appleStatus(at, web.value)).toStrictEqual({ status: "rejected" });
      expect(yield* routes(at)).toStrictEqual([]);
    })
);

const authorizeEndpoints = {
  google: "https://accounts.google.com/o/oauth2/v2/auth",
  microsoft: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
} as const;

const sheetStatus = Effect.fn(function* (
  at: Client,
  { provider, value }: Readonly<{ provider: SheetProvider; value: Proof }>,
  headers: Headers = {}
) {
  return yield* outcome(
    yield* at.post(`/app/providers/${provider}/status`, proofOf(value), headers)
  );
});

const appReturn = (reply: Reply): ReadonlyArray<unknown> => [
  reply.status,
  reply.headers.get("location"),
  reply.headers.get("set-cookie"),
];

const emptyReturn = [303, "fidy://auth/return", null];

const verified = [200, { status: "verified" }];

it.live.each(["google", "microsoft"] as const)(
  "a %s signup in the app's browser sheet returns to the app with a return proof and redeems an app WebSession",
  (provider) =>
    Effect.gen(function* () {
      const at = yield* providers();
      const sheet = yield* authorizedSheet(at, provider);
      const verifier = sheet.cookie.slice(`__Host-fidy_${provider}=`.length);

      expect(sheet.started.headers.get("set-cookie")).toBeNull();
      expect(sheet.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect([
        sheet.reply.status,
        sheet.authorization.origin + sheet.authorization.pathname,
      ]).toStrictEqual([303, authorizeEndpoints[provider]]);
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(Object.fromEntries(sheet.authorization.searchParams)).toMatchObject({
        code_challenge_method: "S256",
        code_challenge: yield* challengeOf(verifier),
      });
      expect(appReturn(yield* authorizeSheet(at, provider, sheet.ticket))).toStrictEqual(
        emptyReturn
      );

      const returned = yield* providerCallback(at, provider, { ...sheet, subject: "sheet-001" });
      const location = returned.headers.get("location") ?? "";
      const returnProof = new URL(location).searchParams.get("proof") ?? "";
      const proof = proofOf(sheet.value);

      expect(location).toMatch(/^fidy:\/\/auth\/return\?proof=[A-Za-z0-9_-]{43}$/u);
      expect(returned.headers.get("set-cookie") ?? "").not.toContain("__Host-fidy_session");
      expect(yield* sheetStatus(at, { provider, value: sheet.value })).toStrictEqual(verified);

      const refused = yield* Effect.all([
        completeSheet(at, provider, proof),
        completeSheet(at, provider, { ...proof, returnProof: "r".repeat(43) }),
      ]);

      expect(statusesOf(refused)).toStrictEqual([400, 400]);
      expect(
        yield* completion(yield* completeSheet(at, provider, { ...proof, returnProof }))
      ).toStrictEqual([200, "created"]);

      const redeemed = yield* redeem(at, "app", sheet.value);
      const session = yield* field(redeemed, "session");
      const userId = yield* pairedUser(at, sheet.value);
      const user = yield* at.get("/user", { authorization: `Bearer ${session}` });

      expect(redeemed.headers.get("set-cookie")).toBeNull();
      expect(yield* json(user)).toMatchObject({ data: { id: userId } });
      expect(
        yield* storageRows(
          at.runtime,
          { type: "UserStore", name: userId },
          "SELECT substr(disclosure_message_id,1,4) AS disclosure,substr(decision_message_id,1,4) AS decision FROM consent_history WHERE record_type='processing_grant'"
        )
      ).toStrictEqual([{ disclosure: "app:", decision: "app:" }]);

      const again = yield* returnedSheet(at, { provider, subject: "sheet-001" }, login);

      expect(
        yield* completion(
          yield* completeSheet(at, provider, {
            ...proofOf(again.value),
            returnProof: again.returnProof,
          })
        )
      ).toStrictEqual([200, { status: "approved" }]);
    })
);

const anyCode: unknown = expect.any(String);

it.live(
  "a provider-linked User signs in with both providers in the app's browser sheet and receives the missing BackupRecoveryCode once",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const { alice } = appFixtureUsers;
      yield* prepareFixtureUser(at.runtime, alice);
      yield* linkFixtureProviders(at.runtime, alice);

      const signIn = Effect.fn(function* (provider: SheetProvider) {
        const sheet = yield* returnedSheet(at, { provider, subject: alice.subject }, login);
        const body = { ...proofOf(sheet.value), returnProof: sheet.returnProof };

        return [
          yield* completion(yield* completeSheet(at, provider, body)),
          yield* pairedUser(at, sheet.value),
        ];
      });

      expect(yield* Effect.forEach(["google", "microsoft"] as const, signIn)).toStrictEqual([
        [[200, { status: "disclosed", backupRecoveryCode: anyCode }], alice.userId],
        [[200, { status: "approved" }], alice.userId],
      ]);
    })
);

it.live("reauthenticating leaves a missing BackupRecoveryCode for the next ordinary login", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const { alice } = appFixtureUsers;
    yield* prepareFixtureUser(at.runtime, alice);
    yield* linkFixtureProviders(at.runtime, alice);

    const signIn = Effect.fn(function* (intent: "login" | "reauthenticate") {
      const identity = { provider: "google", subject: alice.subject } as const;
      const sheet = yield* returnedSheet(at, identity, { intent });
      const body = { ...proofOf(sheet.value), returnProof: sheet.returnProof };

      return [
        yield* completion(yield* completeSheet(at, "google", body)),
        yield* pairedUser(at, sheet.value),
      ];
    });

    expect(yield* Effect.forEach(["reauthenticate", "login"] as const, signIn)).toStrictEqual([
      [[200, { status: "approved" }], alice.userId],
      [[200, { status: "disclosed", backupRecoveryCode: anyCode }], alice.userId],
    ]);
  })
);

it.live(
  "app start refuses browser carriers and invalid input, and browser routes refuse an app attempt",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const sheet = yield* returnedSheet(at, { provider: "google", subject: "sheet-001" });
      const value = proofOf(yield* pairing(at, "app"));
      const start = "/app/providers/google/start";

      const replies = yield* Effect.all([
        at.post(start, { ...value, ...signup }, { origin: browserOrigin }),
        at.post(start, { ...value, ...signup }, { cookie: sessionCookie }),
        at.post(start, { ...value, intent: "link" }),
        at.post(start, { ...value, ...signup, consentRevision: "outdated" }),
        at.browser("/web/providers/google/status", proofOf(sheet.value)),
        at.browser("/web/providers/google/complete", proofOf(sheet.value)),
      ]);

      expect(statusesOf(replies)).toStrictEqual([403, 403, 400, 400, 400, 400]);
      expect(appReturn(yield* authorizeSheet(at, "google", "t".repeat(43)))).toStrictEqual(
        emptyReturn
      );
      expect(yield* sheetStatus(at, { provider: "google", value: sheet.value })).toStrictEqual(
        verified
      );
    })
);

it.live(
  "an app sheet ticket works only at its provider, and the other provider refuses the pairing's proof",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const sheet = yield* startSheet(at, "google");

      expect(appReturn(yield* authorizeSheet(at, "microsoft", sheet.ticket))).toStrictEqual(
        emptyReturn
      );

      const ticketed = authorized(yield* authorizeSheet(at, "google", sheet.ticket));
      yield* providerCallback(at, "google", { ...ticketed, subject: "sheet-001" });

      expect(yield* sheetStatus(at, { provider: "google", value: sheet.value })).toStrictEqual(
        verified
      );
      expect((yield* sheetStatus(at, { provider: "microsoft", value: sheet.value }))[0]).toBe(400);
    })
);

it.live(
  "an app sheet callback without its own PKCE cookie leaves the attempt unverified, and status and complete refuse foreign proofs",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const sheet = yield* authorizedSheet(at, "google");
      const other = yield* authorizedSheet(at, "google");
      const withCookie = { ...sheet, subject: "sheet-001" };
      const target = { provider: "google", value: sheet.value } as const;
      const anyProof = { ...proofOf(sheet.value), returnProof: "r".repeat(43) };
      const foreign = { ...anyProof, privateVerifier: other.value.privateVerifier };
      const complete = "/app/providers/google/complete";

      expect(
        appReturn(yield* providerCallback(at, "google", { ...withCookie, cookie: "" }))
      ).toStrictEqual(emptyReturn);
      expect(
        appReturn(yield* providerCallback(at, "google", { ...withCookie, cookie: other.cookie }))[1]
      ).toBe("fidy://auth/return");
      expect(yield* sheetStatus(at, target)).toStrictEqual([200, { status: "pending" }]);
      expect(yield* redemption(at, "app", sheet.value)).toStrictEqual([202, null]);

      const refused = yield* Effect.all([
        sheetStatus(at, { ...target, value: foreign }),
        at.post(complete, foreign).pipe(Effect.flatMap(outcome)),
        sheetStatus(at, target, { origin: browserOrigin }),
        at.post(complete, anyProof, { origin: browserOrigin }).pipe(Effect.flatMap(outcome)),
        sheetStatus(at, target, { cookie: sessionCookie }),
        at.post(complete, anyProof, { cookie: sessionCookie }).pipe(Effect.flatMap(outcome)),
      ]);

      expect(refused.map(([status]) => status)).toStrictEqual([400, 400, 403, 403, 403, 403]);
    })
);

const admissionKey = "test-only-admission-key-with-32-bytes";

const sourceOf = (address: string): Effect.Effect<string> =>
  native(() =>
    crypto.subtle
      .importKey(
        "raw",
        new TextEncoder().encode(admissionKey),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      )
      .then((key) => crypto.subtle.sign("HMAC", key, new TextEncoder().encode(address)))
  ).pipe(Effect.map((signature) => Hex.encode(new Uint8Array(signature))));

const fill = Effect.fn(function* (
  at: Client,
  scope: string,
  { size, expiresAtMs }: Readonly<{ size: number; expiresAtMs: number }>
) {
  yield* directoryRows(
    at.runtime,
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO bootstrap_admissions(scope,expires_at_ms) SELECT ?,? FROM n",
    size,
    scope,
    expiresAtMs
  );
});

const fromAddress = (address: string): Headers => ({ "CF-Connecting-IP": address });

const retryAfter = (reply: Reply): number => Number(reply.headers.get("retry-after"));

it.live("one source gets 120 disclosure requests per window, whatever source header it sends", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const spoofed = { "x-provider-source": "a".repeat(64) };

    const disclosure = Effect.fn(function* (headers: Headers) {
      return (yield* at.get(providerPaths.disclosure, headers)).status;
    });

    expect(yield* disclosure({})).toBe(200);
    yield* fill(at, "source:" + (yield* sourceOf("192.0.2.1")), {
      size: 118,
      expiresAtMs: (yield* Clock.currentTimeMillis) + 60000,
    });

    expect(yield* disclosure(spoofed)).toBe(200);
    expect(yield* disclosure(spoofed)).toBe(429);
    expect(yield* disclosure(fromAddress("192.0.2.2"))).toBe(200);
  })
);

it.live("when 300 exchanges are spent, provider start is limited and stores no attempt", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const [first, second] = yield* Effect.all([pairing(at, "web"), pairing(at, "web")]);

    const spent = yield* count(
      at,
      "SELECT COUNT(*) AS count FROM bootstrap_admissions WHERE scope='exchanges'"
    );

    const start = "/web/providers/google/start";
    yield* fill(at, "exchanges", {
      size: 299 - spent,
      expiresAtMs: (yield* Clock.currentTimeMillis) + 60000,
    });

    expect((yield* at.browser(start, { ...proofOf(first), ...signup })).status).toBe(200);
    expect((yield* at.browser(start, { ...proofOf(second), ...signup })).status).toBe(429);
    expect(
      yield* directoryRows(at.runtime, "SELECT pairing_id AS pairingId FROM provider_attempts")
    ).toStrictEqual([{ pairingId: first.pairingId }]);
  })
);

const unavailableLogin = {
  error: {
    code: "rate_limited",
    message: "El inicio de sesión no está disponible temporalmente. Intenta de nuevo más tarde.",
  },
};

const unavailablePat = {
  error: {
    code: "rate_limited",
    message: "PAT pairing is temporarily unavailable. Try again later.",
  },
};

type Limited = Readonly<{ path: string; send: "browser" | "post" | "get"; body: unknown }>;

const limitedPaths: ReadonlyArray<Limited> = [
  { path: "/web/pairings", send: "browser", body: unavailableLogin },
  { path: "/app/pairings", send: "post", body: unavailableLogin },
  { path: "/pat-pairings", send: "post", body: unavailablePat },
  ...[
    "/web/pairings/redeem",
    ...Object.values(webProviderPaths).flatMap(({ start, status, complete }) => [
      start,
      status,
      complete,
    ]),
  ].map((path): Limited => ({ path, send: "browser", body: null })),
  ...[
    "/app/pairings/redeem",
    "/pat-pairings/claim",
    ...appProviderPathList,
    ...Object.values(appleAppProviderPaths),
  ].map((path): Limited => ({
    path,
    send: path.endsWith("/authorize") ? "get" : "post",
    body: null,
  })),
  ...[
    providerPaths.disclosure,
    ...Object.values(webProviderPaths).map(({ callback }) => callback),
  ].map((path): Limited => ({ path, send: "get", body: null })),
];

it.live(
  "when the global limit is spent, every pairing and provider path is limited until the first slot reopens",
  () =>
    Effect.gen(function* () {
      const at = yield* providers();
      const now = yield* Clock.currentTimeMillis;
      yield* at.get(providerPaths.disclosure);
      yield* fill(at, "global", { size: 1, expiresAtMs: now + 40000 });
      yield* fill(at, "global", { size: 1198, expiresAtMs: now + 60000 });

      const limited = Effect.fn(function* ({ path, send, body }: Limited) {
        const reply = send === "get" ? yield* at.get(path) : yield* at[send](path, {});
        const seconds = retryAfter(reply);

        return [
          path,
          reply.status,
          Number.isInteger(seconds) && seconds > 0 && seconds <= 40,
          yield* json(reply),
          body ?? { error: { code: "rate_limited", retryAfterSeconds: seconds } },
        ];
      });

      const replies = yield* Effect.forEach(limitedPaths, limited);

      expect(
        replies.map(([path, status, retry, body]) => [path, status, retry, body])
      ).toStrictEqual(replies.map(([path, , , , body]) => [path, 429, true, body]));
    })
);

it.live("unreadable admission storage makes pairing unavailable", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    yield* pairing(at, "web");
    yield* directoryRows(at.runtime, "DROP TABLE bootstrap_admissions");

    expect((yield* at.browser("/web/pairings", {})).status).toBe(503);
  })
);

it.live("one private verifier gets five provider status polls across sources", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    const value = proofOf(yield* pairing(at, "web"));

    const poll = Effect.fn(function* (source: number) {
      return yield* at.browser(
        "/web/providers/google/status",
        value,
        fromAddress(`192.0.2.${source}`)
      );
    });

    expect(statusesOf(yield* Effect.forEach([1, 2, 3, 4, 5], poll))).toStrictEqual([
      400, 400, 400, 400, 400,
    ]);

    const limited = yield* poll(6);

    expect([limited.status, retryAfter(limited) > 0 && retryAfter(limited) <= 5]).toStrictEqual([
      429,
      true,
    ]);
  })
);

it.live("the public Worker refuses a request without a Cloudflare source address before Core", () =>
  Effect.gen(function* () {
    const at = yield* providers();
    yield* pairing(at, "web");
    const admitted = yield* count(at, "SELECT COUNT(*) AS count FROM bootstrap_admissions");

    const refused = yield* native(() =>
      at.runtime.dispatchFetch(`${api}/web/pairings`, {
        method: "POST",
        headers: {
          origin: browserOrigin,
          "content-type": "application/json",
          "x-provider-source": "a".repeat(64),
        },
        body: "{}",
      })
    );

    expect(refused.status).toBe(503);
    expect(yield* count(at, "SELECT COUNT(*) AS count FROM bootstrap_admissions")).toBe(admitted);
    expect(yield* count(at, "SELECT COUNT(*) AS count FROM browser_pairings")).toBe(1);
  })
);
