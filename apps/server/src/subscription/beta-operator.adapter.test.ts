import type { Miniflare } from "miniflare";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { directoryName } from "~/directory/directory-contract";
import { maintenanceName } from "~/maintenance/maintenance-contract";
import { betaProPath } from "~/pro-grants/declarations";
import { admitPurge } from "~/test-support/erasure-purge.test-fixture";
import {
  alice,
  bob,
  history,
  receivedStatus,
  seed,
} from "~/test-support/financial-user-store.test-fixture";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";

const operatorBindings = {
  BETA_PRO_OPERATOR_EMAIL: "beta@example.test",
  BETA_PRO_AUDIENCE: "fixture-beta",
  BILLING_SUPPORT_AUDIENCE: "fixture-support",
  ERASURE_SUPPORT_AUDIENCE: "fixture-erasure",
  SAMPLE_REVIEW_AUDIENCE: "fixture-review",
};

const requestId = (index: number): string => `30000000-0000-4000-8000-00000000000${index}`;

const assertionOf = (runtime: Miniflare, role: string): Effect.Effect<string> =>
  native(() =>
    runtime
      .getBindings<{ FIXTURE_PROVIDER: Fetcher }>("core")
      .then(({ FIXTURE_PROVIDER: signer }) => signer.fetch(`https://fixture.invalid/${role}`))
      .then((response) => response.text())
  );

type CommandInit = Parameters<Miniflare["dispatchFetch"]>[1];

const commandInit = (command: Schema.Json, assertion: string): CommandInit => ({
  method: "POST",
  headers: { "content-type": "application/json", "cf-access-jwt-assertion": assertion },
  body: JSON.stringify(command),
});

const operatorOf = Effect.fnUntraced(function* (runtime: Miniflare) {
  Object.assign(yield* native(() => runtime.getBindings("core")), operatorBindings);
  const beta = yield* assertionOf(runtime, "beta-assertion");

  return Effect.fnUntraced(function* (command: Schema.Json, assertion: string = beta) {
    const response = yield* native(() =>
      runtime.dispatchFetch(
        `https://api.fidyapp.com${betaProPath}`,
        commandInit(command, assertion)
      )
    );

    const text = yield* native(() => response.text());

    return {
      status: response.status,
      body:
        text === ""
          ? null
          : yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text),
    };
  });
});

const Reply = Schema.Struct({ status: Schema.Finite, body: Schema.Json });

const refused = (status: number): typeof Reply.Type => Reply.make({ status, body: null });

const answered = (body: Schema.Json): typeof Reply.Type => Reply.make({ status: 200, body });

const grant = (userId: string, index: number): Schema.Json => ({
  action: "grant",
  userId,
  requestId: requestId(index),
});

const events = "SELECT action,operator,operator_issuer,operator_subject FROM pro_grant_events";

const operatorEvent = {
  action: "grant",
  operator: "beta@example.test",
  operator_issuer: "https://fixture.cloudflareaccess.com",
  operator_subject: "fixture-operator",
};

const storageOf = (
  runtime: Miniflare,
  type: "Directory" | "Maintenance",
  name: string
): Effect.Effect<Awaited<ReturnType<Miniflare["unsafeGetDurableObjectStorage"]>>> =>
  native(() => runtime.unsafeGetDurableObjectStorage("core", type, { name }));

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("lets only the beta operator grant, and refuses it once erasure started", () =>
    Effect.gen(function* () {
      const { runtime } = yield* inProcessPlatform;
      const owner = yield* seed(runtime, alice, false);
      yield* owner.exec(
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',?)",
        alice.user,
        owner.now
      );
      const operate = yield* operatorOf(runtime);

      const others = [
        "support-assertion",
        "reviewer-assertion",
        "erasure-assertion",
        "beta-assertion?scenario=unassigned",
      ];

      const assertions = yield* Effect.forEach(others, (role) => assertionOf(runtime, role));
      expect(
        yield* Effect.forEach(assertions, (assertion) => operate(grant(alice.user, 1), assertion))
      ).toStrictEqual(others.map(() => refused(401)));
      expect(yield* operate(grant(alice.user, 1), "")).toStrictEqual(refused(401));
      expect(yield* owner.exec(events)).toStrictEqual([]);

      expect(yield* operate(grant(alice.user, 1))).toStrictEqual(
        answered({ userId: alice.user, action: "grant" })
      );
      expect(yield* owner.exec(events)).toStrictEqual([operatorEvent]);

      expect(yield* receivedStatus(history(runtime, alice))).toBe(200);
      expect((yield* admitPurge(runtime)).status).toBe(202);
      expect(yield* operate(grant(alice.user, 2))).toStrictEqual(refused(404));
      expect(
        yield* operate({ action: "revoke", userId: alice.user, requestId: requestId(3) })
      ).toStrictEqual(refused(404));
      expect(yield* owner.exec(events)).toStrictEqual([operatorEvent]);
      expect(yield* receivedStatus(history(runtime, alice))).toBe(401);
    })
  );

  test.effect("lists the Users whose latest decision is a grant page by page", () =>
    Effect.gen(function* () {
      const { runtime } = yield* inProcessPlatform;
      yield* seed(runtime, alice, false);
      const operate = yield* operatorOf(runtime);
      const registry = yield* storageOf(runtime, "Maintenance", maintenanceName);
      yield* operate(grant(alice.user, 1));
      yield* native(() =>
        registry.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<15) INSERT INTO lifetime_registry(user_id,retired,erasure_reference) SELECT printf('10000000-0000-4000-8000-%012d',900+i),1,'case-'||i FROM n"
        )
      );
      expect(yield* operate({ action: "list" })).toStrictEqual(
        answered({ entries: [{ userId: alice.user, action: "grant" }], next: null })
      );

      yield* seed(runtime, bob, false);
      yield* operate(grant(bob.user, 2));
      const next = { after: 16, through: 17 };
      expect(yield* operate({ action: "list" })).toStrictEqual(
        answered({ entries: [{ userId: alice.user, action: "grant" }], next })
      );
      expect(yield* operate({ action: "list", cursor: next })).toStrictEqual(
        answered({ entries: [{ userId: bob.user, action: "grant" }], next: null })
      );

      yield* operate({ action: "revoke", userId: alice.user, requestId: requestId(3) });
      expect(yield* operate({ action: "list" })).toStrictEqual(answered({ entries: [], next }));

      yield* native(() => registry.exec("ALTER TABLE lifetime_registry RENAME TO offline"));
      expect(yield* operate({ action: "list" })).toStrictEqual(refused(503));
    })
  );

  test.effect("resolves a mailbox that the Directory and its User agree on", () =>
    Effect.gen(function* () {
      const { runtime } = yield* inProcessPlatform;
      const owner = yield* seed(runtime, alice, false);
      const operate = yield* operatorOf(runtime);
      const directory = yield* storageOf(runtime, "Directory", directoryName);
      const resolve = operate({ action: "resolve", email: "  Ana@Example.TEST " });
      yield* owner.exec(
        "INSERT INTO verified_email_credentials(user_id,normalized_address,revision,verified_at_ms) VALUES(?,'ana@example.test',2,1)",
        alice.user
      );
      expect(yield* resolve).toStrictEqual(refused(404));

      yield* native(() =>
        directory.exec(
          "INSERT INTO verified_email_routes VALUES('ana@example.test',?,?,1)",
          alice.user,
          alice.session
        )
      );
      expect(yield* resolve).toStrictEqual(refused(404));

      yield* native(() => directory.exec("UPDATE verified_email_routes SET revision=2"));
      expect(yield* resolve).toStrictEqual(answered({ userId: alice.user, revision: 2 }));

      yield* owner.exec("UPDATE verified_email_credentials SET revision=3");
      expect(
        yield* operate({
          action: "grant",
          userId: alice.user,
          requestId: requestId(1),
          mailbox: { email: "ana@example.test", revision: 2 },
        })
      ).toStrictEqual(refused(404));
      expect(yield* owner.exec(events)).toStrictEqual([]);
    })
  );
});
