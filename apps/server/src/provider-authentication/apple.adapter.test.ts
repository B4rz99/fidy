import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { recording } from "~/test-support/recording.test-fixture";
import { native, nativeBrowserPlatform } from "~/test-support/user-store.test-fixture";
import { providerPaths } from "./declarations";
import {
  type Client,
  appleReturn,
  appleToken,
  authorizeSheet,
  browserOrigin,
  client,
  completeNativeApple,
  directoryRows,
  pairing,
  sessionCookie,
  startNativeApple,
  startSheet,
  startWebApple,
  webApple,
} from "./provider-journey.test-fixture";

const browserPlatform = Effect.fn(function* () {
  return client(yield* (yield* nativeBrowserPlatform)());
});

const routes = Effect.fn(function* (at: Client) {
  return yield* directoryRows(at.runtime, "SELECT issuer,subject FROM provider_routes");
});

const mentionsInvalidGrant = (lines: ReadonlyArray<string>): boolean =>
  lines.some((line) => line.includes("token_invalid_grant"));

const verifierOf = (cookie: string): string => cookie.split("=")[1] ?? "";

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "keeps the configured Apple private key and protocol proofs out of exported diagnostics",
    () =>
      Effect.gen(function* () {
        const logs = recording<string>();
        const at = client(yield* (yield* nativeBrowserPlatform)("1000000000", logs));

        const { APPLE_PRIVATE_KEY: privateKey } = yield* native(() =>
          at.runtime.getBindings<{ APPLE_PRIVATE_KEY: string }>("core")
        );

        const verified = yield* webApple(at, "apple-verified-subject");
        const refused = yield* startWebApple(at);

        const refusedCode = refused.code({
          subject: "apple-refused-subject",
          challenge: "c".repeat(43),
        });

        yield* appleReturn(at, refused, refusedCode);

        const exported = (yield* native(() => logs.until(mentionsInvalidGrant))).join("\n");

        const secrets = [
          privateKey,
          ...privateKey.split("\n").filter((line) => line.length > 40),
          verified.state,
          refused.state,
          verified.code({ subject: "apple-verified-subject" }),
          refusedCode,
          verifierOf(verified.cookie),
          verifierOf(refused.cookie),
          "apple-verified-subject",
          "apple-refused-subject",
        ];

        expect(verified.completed.status).toBe(200);
        expect(secrets.filter((secret) => exported.includes(secret))).toStrictEqual([]);
      })
  );

  test.effect(
    "native Apple completion refuses foreign proofs, and simultaneous completions leave one provider route",
    () =>
      Effect.gen(function* () {
        const at = yield* browserPlatform();
        const value = yield* pairing(at, "app");
        const other = yield* pairing(at, "app");
        const nonce = yield* startNativeApple(at, value);
        const token = yield* appleToken(at, { nonce, subject: "apple-001", scenario: "valid" });
        const attempt = { value, token };

        const refused = yield* Effect.all([
          completeNativeApple(at, {
            token,
            value: { ...value, privateVerifier: other.privateVerifier },
          }),
          completeNativeApple(at, attempt, { origin: browserOrigin }),
          completeNativeApple(at, attempt, { cookie: sessionCookie }),
        ]);

        expect(refused.map(({ status }) => status)).toStrictEqual([400, 403, 403]);
        expect(yield* routes(at)).toStrictEqual([]);
        yield* Effect.all([completeNativeApple(at, attempt), completeNativeApple(at, attempt)], {
          concurrency: "unbounded",
        });
        expect((yield* completeNativeApple(at, attempt)).status).toBe(200);
        expect(yield* routes(at)).toStrictEqual([
          { issuer: "https://appleid.apple.com", subject: "apple-001" },
        ]);
      })
  );

  test.effect("two simultaneous authorizations of one app sheet ticket issue one PKCE cookie", () =>
    Effect.gen(function* () {
      const at = yield* browserPlatform();
      const { ticket } = yield* startSheet(at, "google");

      const replies = yield* Effect.all(
        [authorizeSheet(at, "google", ticket), authorizeSheet(at, "google", ticket)],
        { concurrency: "unbounded" }
      );

      expect(replies.filter((reply) => reply.headers.get("set-cookie") !== null)).toHaveLength(1);
    })
  );

  test.effect(
    "two simultaneous requests for the last global admission slot admit one, after sweeping expired admissions",
    () =>
      Effect.gen(function* () {
        const at = yield* browserPlatform();
        const disclosure = at.get(providerPaths.disclosure);
        expect((yield* disclosure).status).toBe(200);

        yield* directoryRows(
          at.runtime,
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1203) INSERT INTO bootstrap_admissions(scope,expires_at_ms) SELECT 'global',unixepoch()*1000+CASE WHEN i<=5 THEN -1000 ELSE 60000 END FROM n"
        );

        const replies = yield* Effect.all([disclosure, disclosure], { concurrency: "unbounded" });

        expect(
          replies.map(({ status }) => status).toSorted((left, right) => left - right)
        ).toStrictEqual([200, 429]);
        expect(
          yield* directoryRows(
            at.runtime,
            "SELECT COUNT(*) AS count FROM bootstrap_admissions WHERE expires_at_ms<=unixepoch()*1000"
          )
        ).toStrictEqual([{ count: 0 }]);
      })
  );
});
