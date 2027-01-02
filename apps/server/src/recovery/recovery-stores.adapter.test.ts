import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Exit, Fiber, Schema } from "effect";
import { Hex } from "effect/encoding";
import { afterAll, expect, vi } from "vitest";
import { DisclosureSnapshot } from "~/consent/model.pure";
import { webSignupDisclosure } from "~/consent/operations";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import {
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  history,
  makeNativeTransactionJourney,
  makeSharedNativeTransactionJourney,
  nativeBrowserWrite,
  receivedStatus,
  sharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import {
  inProcessPlatform,
  type inProcessUserPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import {
  directoryOf,
  native,
  settledCount,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import { BackupRecoveryCode } from "./model.pure";
import { sampleRecoveryCode } from "./recovery";

const Rotated = Schema.Struct({
  data: Schema.Struct({
    status: Schema.Literal("rotated"),
    backupRecoveryCode: BackupRecoveryCode,
  }),
});

const Pairing = Schema.Struct({
  pairingId: Schema.String,
  privateVerifier: Schema.String,
  publicCode: Schema.String,
});

type Journey = Effect.Success<typeof sharedNativeTransactionJourney>;

type Rows = Awaited<ReturnType<Journey["exec"]>>;

const statementsOf =
  (store: Pick<Journey, "exec">) =>
  (...call: Parameters<Journey["exec"]>): Effect.Effect<Rows> =>
    native(() => store.exec(...call));

const digestOf = (code: string): Effect.Effect<string> =>
  native(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(code))).pipe(
    Effect.map((digest) => Hex.encode(new Uint8Array(digest)))
  );

const alarms = { runDue: Effect.void };

const platform: typeof inProcessUserPlatform = Effect.succeed(() =>
  inProcessPlatform.pipe(
    Effect.map(({ runtime, runDueAlarms }) => {
      alarms.runDue = runDueAlarms;

      return runtime;
    })
  )
);

const setupOn = Effect.fn(function* (journey: ReturnType<typeof makeNativeTransactionJourney>) {
  const db = yield* journey;
  const [subject] = db.subjects;

  const user = statementsOf(db);
  const directory = statementsOf(db.directory);

  const store = {
    user,
    directory,
    credential: user(
      "SELECT lower(hex(code_digest)) AS digest,revision FROM backup_recovery_credentials"
    ),
    routes: directory(
      "SELECT lower(hex(code_digest)) AS digest,revision FROM recovery_routes WHERE user_id=?",
      subject.user
    ),
    rotations: user("SELECT state FROM recovery_rotations"),
    audited: user("SELECT operation FROM audit_entries WHERE record_type='security_mutation'"),
    work: native(() => db.checkWork(subject.user)).pipe(
      Effect.andThen(Effect.suspend(() => alarms.runDue)),
      Effect.exit,
      Effect.map(Exit.isSuccess)
    ),
  };

  const code = sampleRecoveryCode();
  const digest = yield* digestOf(code);
  yield* store.user(
    "INSERT INTO backup_recovery_credentials SELECT id,unhex(?),created_at_ms,NULL,1 FROM users",
    digest
  );
  yield* store.directory(
    "INSERT INTO recovery_routes VALUES(unhex(?),?,'first',1,1)",
    digest,
    subject.user
  );
  yield* store.directory("DELETE FROM support_recovery_admissions");

  const rotate = (session: string = subject.session): Effect.Effect<Response> =>
    nativeBrowserWrite(db)(
      { ...subject, session },
      { path: "/recovery/backup-code/rotate", method: "POST" }
    );

  const rotated = Effect.gen(function* () {
    const response = yield* rotate();
    expect(response.status).toBe(200);

    const { data } = yield* Schema.decodeUnknownEffect(Rotated)(
      yield* native(() => response.json())
    );

    return { code: data.backupRecoveryCode, digest: yield* digestOf(data.backupRecoveryCode) };
  });

  return { ...store, db, subject, code, digest, rotate, rotated };
});

const setup = platform.pipe(makeSharedNativeTransactionJourney, setupOn);

const afterDecision = Effect.fn(function* (
  db: Journey,
  decision: "reserve" | "committed",
  act: () => Promise<Rows>
) {
  const directory = yield* directoryOf(db.runtime);
  const send = directory.fetch.bind(directory);
  vi.spyOn(directory, "fetch").mockImplementation((...call) =>
    send(...call).then((reply) =>
      JSON.stringify(call).includes(String.raw`\"decision\":\"${decision}\"`)
        ? act().then(() => reply)
        : reply
    )
  );
});

const support = Effect.gen(function* () {
  const scene = yield* setup;
  const { runtime } = scene.db;
  const web = browser(runtime);

  const { FIXTURE_PROVIDER: provider } = yield* native(() =>
    runtime.getBindings<{ FIXTURE_PROVIDER: Pick<Fetcher, "fetch"> }>("core")
  );

  const assertion = yield* native(() =>
    provider.fetch("https://fixture.invalid/support-assertion").then((reply) => reply.text())
  );

  const pair = Effect.gen(function* () {
    const started = yield* web.post("/web/pairings", {});

    return yield* Schema.decodeUnknownEffect(Pairing)(yield* native(() => started.json()));
  });

  const approve = (
    pairingCode: string,
    code: string = scene.code,
    proof: string = assertion
  ): Effect.Effect<string> =>
    native(() =>
      runtime
        .dispatchFetch("https://api.fidyapp.com/internal/support-recovery", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-access-jwt-assertion": proof },
          body: JSON.stringify({ pairingCode, backupRecoveryCode: code }),
        })
        .then((response) => response.text().then((text) => `${response.status} ${text}`))
    );

  return { ...scene, web, pair, approve };
});

const approved = '200 {"status":"approved"}';

const notApproved = '400 {"status":"not_approved"}';

const insertCase =
  "INSERT INTO support_recovery_cases SELECT ?||value,users.id,?||value,'access','operator',1,?,?,'approved',? FROM users,json_each(?)";

afterAll(closeSharedNativeRuntimes);

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("rotates the code once per fresh Web session request and never renews it", () =>
    Effect.gen(function* () {
      const { db, code, credential, routes, rotate, rotated, user } = yield* setup;
      const freshness = user("SELECT fresh_until_ms FROM web_sessions");
      const before = yield* freshness;
      const first = yield* rotated;
      const second = yield* rotated;

      expect(new Set([code, first.code, second.code]).size).toBe(3);
      expect(yield* credential).toEqual([{ digest: second.digest, revision: 3 }]);
      expect(yield* routes).toEqual([{ digest: second.digest, revision: 3 }]);
      expect(yield* freshness).toEqual(before);
      expect((yield* rotate(db.subjects[1].session)).status).toBe(401);
      vi.spyOn(Date, "now").mockReturnValue((yield* Clock.currentTimeMillis) + 600_000);
      expect((yield* rotate()).status).toBe(403);
      expect(yield* credential).toEqual([{ digest: second.digest, revision: 3 }]);
    })
  );

  test.effect("rotates a code whose route was lost at signup, but not during Erasure", () =>
    Effect.gen(function* () {
      const { directory, rotate, rotated, routes, subject } = yield* setup;
      yield* directory("DELETE FROM recovery_routes WHERE user_id=?", subject.user);
      yield* directory(
        "INSERT INTO erasure_barriers(user_id,reference,requested_at_ms) VALUES(?,'case',1)",
        subject.user
      );
      expect((yield* rotate()).status).toBe(503);
      expect(yield* routes).toEqual([]);

      yield* directory("DELETE FROM erasure_barriers WHERE user_id=?", subject.user);
      const { digest } = yield* rotated;
      expect(yield* routes).toEqual([{ digest, revision: 2 }]);
    })
  );

  test.effect("retires a route the Directory first kept at the next check", () =>
    Effect.gen(function* () {
      const { work, digest, directory, rotated, rotations, routes } = yield* setup;
      yield* directory(
        "CREATE TRIGGER kept_route BEFORE DELETE ON recovery_routes BEGIN SELECT RAISE(ABORT,'kept'); END"
      );
      const next = yield* rotated;

      expect(yield* routes).toHaveLength(2);
      expect(yield* routes).toContainEqual({ digest, revision: 1 });
      expect(yield* rotations).toEqual([{ state: "committed" }]);
      yield* directory("DROP TRIGGER kept_route");
      expect(yield* work).toBe(true);
      expect(yield* routes).toEqual([{ digest: next.digest, revision: 2 }]);
      expect(yield* rotations).toEqual([]);
    })
  );

  test.effect("keeps the old code when its revision changes while the Directory reserves", () =>
    Effect.gen(function* () {
      const { audited, credential, db, digest, rotate } = yield* setup;
      yield* afterDecision(db, "reserve", () =>
        db.exec("UPDATE backup_recovery_credentials SET revision=revision+1")
      );

      expect((yield* rotate()).status).toBe(401);
      expect(yield* credential).toEqual([{ digest, revision: 2 }]);
      expect(yield* audited).toEqual([]);
    })
  );

  test.effect("keeps the old code when the session is revoked while the Directory reserves", () =>
    Effect.gen(function* () {
      const { audited, credential, db, digest, rotate } = yield* setup;
      yield* afterDecision(db, "reserve", () =>
        db.exec("UPDATE web_sessions SET revoked_at_ms=created_at_ms")
      );

      expect((yield* rotate()).status).toBe(401);
      expect(yield* credential).toEqual([{ digest, revision: 1 }]);
      expect(yield* audited).toEqual([]);
    })
  );

  test.effect("keeps the old code when the rotation cannot be audited", () =>
    Effect.gen(function* () {
      const { audited, credential, digest, rotate, user } = yield* setup;
      yield* user(
        "CREATE TRIGGER unaudited BEFORE INSERT ON audit_entries WHEN NEW.record_type='security_mutation' BEGIN SELECT RAISE(ABORT,'unaudited'); END"
      );

      expect((yield* rotate()).status).toBe(503);
      expect(yield* credential).toEqual([{ digest, revision: 1 }]);
      expect(yield* audited).toEqual([]);
    })
  );

  test.effect("settles a rotation whose Directory reply was lost, even after its expiry", () =>
    Effect.gen(function* () {
      const { audited, work, db, directory, rotated, rotations, routes, subject, user } =
        yield* setup;

      yield* afterDecision(db, "committed", () => Promise.reject(new Error("Lost reply")));
      const { digest } = yield* rotated;
      vi.restoreAllMocks();

      expect(yield* rotations).toEqual([{ state: "committed" }]);
      expect(yield* audited).toEqual([{ operation: "recovery.rotateBackupRecoveryCode" }]);
      yield* directory("DELETE FROM recovery_rotations WHERE user_id=?", subject.user);
      yield* user("UPDATE recovery_rotations SET expires_at_ms=1");
      expect(yield* work).toBe(true);
      expect(yield* rotations).toEqual([]);
      expect(yield* routes).toEqual([{ digest, revision: 2 }]);
    })
  );

  test.effect("still rotates after Consent withdrawal and the end of the trial", () =>
    Effect.gen(function* () {
      const { db, rotated, subject, user } = yield* setup;
      const grant = "30000000-0000-4000-8000-000000000000";
      const profile = native(() => db.browser(0, "/user")).pipe(Effect.map(({ status }) => status));
      yield* user(
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) SELECT ?,id,'processing_grant',created_at_ms,? FROM users",
        grant,
        yield* Schema.encodeEffect(Schema.fromJsonString(DisclosureSnapshot))(webSignupDisclosure())
      );
      yield* user(
        "UPDATE users SET trial_started_at_ms=created_at_ms-604800001,trial_ends_at_ms=created_at_ms-1"
      );
      expect(yield* profile).toBe(200);

      const withdrawn = yield* nativeBrowserWrite(db)(subject, {
        path: "/web/consent/withdraw",
        method: "POST",
        body: { confirm: true, decisionReference: grant },
      });

      expect(withdrawn.status).toBe(200);
      expect(yield* profile).toBe(401);
      yield* rotated;
    })
  );

  test.effect("approves with the current code and logs in only the browser that paired", () =>
    Effect.gen(function* () {
      const { approve, pair, web } = yield* support;
      const pairing = yield* pair;
      const { privateVerifier } = yield* pair;

      expect(yield* approve(pairing.publicCode)).toBe(approved);
      const foreign = yield* web.post("/web/pairings/redeem", { ...pairing, privateVerifier });
      const own = yield* web.post("/web/pairings/redeem", pairing);

      expect(foreign.headers.get("set-cookie")).toBeNull();
      expect(own.status).toBe(200);
      expect(own.headers.get("set-cookie")).toMatch(/^__Host-fidy_session=./u);
    })
  );

  test.effect("revokes prior sessions only when the recovery pairing is redeemed", () =>
    Effect.gen(function* () {
      const { approve, pair, web, rotate, user } = yield* support;
      const pairing = yield* pair;

      const active = user(
        "SELECT pairing_id AS pairing FROM web_sessions WHERE revoked_at_ms IS NULL"
      );

      const original = yield* active;

      expect(original).toHaveLength(1);
      expect(yield* approve(pairing.publicCode)).toBe(approved);
      expect(yield* active).toEqual(original);
      expect((yield* web.post("/web/pairings/redeem", pairing)).status).toBe(200);
      expect(yield* active).toEqual([{ pairing: pairing.pairingId }]);
      expect((yield* rotate()).status).toBe(401);
    })
  );

  test.effect(
    "revokes both old sessions before a reserved rotation can commit after recovery",
    () =>
      Effect.gen(function* () {
        const { approve, pair, web, rotate, user, directory, db, subject, credential } =
          yield* support;

        yield* grantProcessingForJourney(db);

        const other = {
          ...subject,
          session: "10000000-0000-4000-8000-000000000099",
          bearer: "z".repeat(43),
        };

        const digest = yield* digestOf(other.bearer);
        yield* user(
          "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) SELECT ?,?,user_id,unhex(?),created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms FROM web_sessions WHERE id=?",
          other.session,
          other.session,
          digest,
          subject.session
        );
        yield* directory(
          "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) SELECT unhex(?),user_id,?,?,hard_expires_at_ms FROM session_routes WHERE session_id=?",
          digest,
          other.session,
          other.session,
          subject.session
        );

        const status = (who: typeof subject): ReturnType<typeof receivedStatus> =>
          receivedStatus(history(db.runtime, who));

        expect(yield* status(other)).toBe(200);
        const pairing = yield* pair;
        yield* approve(pairing.publicCode);
        expect(yield* approve(pairing.publicCode)).toBe(notApproved);
        expect(yield* approve((yield* pair).publicCode)).toBe(notApproved);
        const before = yield* credential;
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<Rows>();
        yield* afterDecision(db, "reserve", () => {
          held.resolve();

          return release.promise;
        });
        const rotation = yield* rotate().pipe(Effect.forkChild);
        yield* native(() => held.promise);

        const redeemed = yield* web
          .post("/web/pairings/redeem", pairing)
          .pipe(Effect.ensuring(Effect.sync(() => release.resolve([]))));

        expect(redeemed.status).toBe(200);
        expect((yield* Fiber.join(rotation)).status).toBe(401);
        expect(yield* credential).toEqual(before);
        expect(yield* status(subject)).toBe(401);
        expect(yield* status(other)).toBe(401);
        expect(yield* status(db.subjects[1])).toBe(200);

        const [active] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ id: Schema.String })])
        )(yield* user("SELECT id FROM web_sessions WHERE revoked_at_ms IS NULL"));

        const bearer = redeemed.headers.get("set-cookie")?.split(";")[0]?.split("=")[1] ?? "";
        expect(yield* status({ ...subject, session: active.id, bearer })).toBe(200);
        expect(yield* user("SELECT count(*) AS total FROM support_recovery_cases")).toEqual([
          { total: 1 },
        ]);
      })
  );

  test.effect("rolls back recovery when a previous session cannot be revoked", () =>
    Effect.gen(function* () {
      const { approve, pair, web, user } = yield* support;
      const pairing = yield* pair;
      const active = user("SELECT id FROM web_sessions WHERE revoked_at_ms IS NULL");
      const original = yield* active;

      expect(yield* approve(pairing.publicCode)).toBe(approved);
      yield* user(
        "CREATE TRIGGER refuse_revoke BEFORE UPDATE OF revoked_at_ms ON web_sessions BEGIN SELECT RAISE(IGNORE); END"
      );
      const failed = yield* web.post("/web/pairings/redeem", pairing);

      expect(failed.headers.get("set-cookie")).toBeNull();
      expect(yield* active).toEqual(original);
      yield* user("DROP TRIGGER refuse_revoke");
      expect((yield* web.post("/web/pairings/redeem", pairing)).status).toBe(200);
    })
  );

  test.effect("binds no pairing for an invalid assertion or a replaced recovery code", () =>
    Effect.gen(function* () {
      const { approve, code, directory, pair, rotated } = yield* support;
      const { pairingId, publicCode } = yield* pair;

      expect(yield* approve(publicCode, code, "invalid")).toBe('401 {"status":"unauthorized"}');
      yield* rotated;
      expect(yield* approve(publicCode)).toBe(notApproved);
      expect(
        yield* directory("SELECT user_id FROM browser_pairings WHERE id=?", pairingId)
      ).toEqual([{ user_id: null }]);
    })
  );

  test.effect("spends the recovery code only with a written Case and only once", () =>
    Effect.gen(function* () {
      const { approve, pair, user } = yield* support;
      const { publicCode } = yield* pair;

      const unused = user(
        "SELECT consumed_at_ms IS NULL AS unused FROM backup_recovery_credentials"
      );

      yield* Effect.forEach(
        ["ABORT,'unwritten'", "IGNORE"],
        Effect.fnUntraced(function* (refusal) {
          yield* user(
            `CREATE TRIGGER unwritten BEFORE INSERT ON support_recovery_cases BEGIN SELECT RAISE(${refusal}); END`
          );
          expect(yield* approve(publicCode)).toMatch(/^503 /u);
          expect(yield* unused).toEqual([{ unused: 1 }]);
          yield* user("DROP TRIGGER unwritten");
        })
      );
      expect(yield* approve(publicCode)).toBe(approved);
      expect(yield* unused).toEqual([{ unused: 0 }]);
      expect(yield* approve((yield* pair).publicCode)).toBe(notApproved);
    })
  );

  test.effect("limits recorded approvals per operator and over all operators", () =>
    Effect.gen(function* () {
      const { approve, directory } = yield* support;
      const own = "fixture-operator";
      const minute = 60_000;

      const attempts = yield* Effect.forEach(
        [
          { earlier: 4, subject: own, age: minute / 2 },
          { earlier: 19, subject: "other", age: minute / 2 },
          { earlier: 99, subject: "other", age: 10 * minute },
          { earlier: 5, subject: own, age: minute + 1 },
          { earlier: 100, subject: "other", age: 60 * minute },
        ],
        Effect.fn(function* ({ earlier, subject, age }) {
          yield* directory("DELETE FROM support_recovery_admissions");
          yield* directory(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO support_recovery_admissions(issuer,subject,admitted_at_ms) SELECT 'https://fixture.cloudflareaccess.com',?,? FROM n",
            earlier,
            subject,
            (yield* Clock.currentTimeMillis) - age
          );
          const first = yield* approve("AAAA-AAAA");
          const second = yield* approve("AAAA-AAAA");

          const recorded = yield* directory(
            "SELECT count(*) AS total FROM support_recovery_admissions"
          );

          return [first.slice(0, 3), second.slice(0, 3), recorded];
        })
      );

      expect(attempts).toEqual([
        ["400", "429", [{ total: 5 }]],
        ["400", "429", [{ total: 20 }]],
        ["400", "429", [{ total: 100 }]],
        ["400", "400", [{ total: 7 }]],
        ["400", "400", [{ total: 2 }]],
      ]);
    })
  );

  test.effect("keeps a closed Case for 24 calendar months and a used code's evidence", () =>
    Effect.gen(function* () {
      const { work, db, user } = yield* setupOn(makeNativeTransactionJourney(undefined, platform));
      const { user: otherUser } = db.subjects[1];

      const other = statementsOf(db.owner(otherUser));

      const closed = Date.UTC(2028, 1, 29, 13, 14, 15, 678);
      const due = Date.UTC(2030, 1, 28, 13, 14, 15, 678);
      const cases = "SELECT closed_at_ms FROM support_recovery_cases ORDER BY 1";
      const later = closed + 1;
      const kept = [{ closed_at_ms: closed }, { closed_at_ms: later }];
      yield* user(insertCase, "case-", "pairing-", closed, closed, closed, "[1]");
      yield* user(insertCase, "next-", "paired-", later, later, later, "[1]");
      yield* other(insertCase, "case-", "pairing-", closed, closed, closed, "[1]");
      yield* user("UPDATE backup_recovery_credentials SET consumed_at_ms=?", closed);
      const clock = vi.spyOn(Date, "now").mockReturnValue(due - 1);

      expect(yield* work).toBe(true);
      expect(yield* user(cases)).toEqual(kept);
      clock.mockReturnValue(due);
      yield* user(
        "CREATE TRIGGER unremoved BEFORE DELETE ON support_recovery_cases BEGIN SELECT RAISE(ABORT,'unremoved'); END"
      );
      expect(yield* work).toBe(false);
      expect(yield* user(cases)).toEqual(kept);
      yield* user("DROP TRIGGER unremoved");
      expect(yield* work).toBe(true);
      expect(yield* user(cases)).toEqual([{ closed_at_ms: later }]);
      expect(yield* other(cases)).toEqual([{ closed_at_ms: closed }]);
      expect(yield* user("SELECT consumed_at_ms FROM backup_recovery_credentials")).toEqual([
        { consumed_at_ms: closed },
      ]);
    })
  );

  test.effect("removes the Cases left over from a full page in a real alarm", () =>
    Effect.gen(function* () {
      const db = yield* sharedNativeTransactionJourney;
      const [{ user }] = db.subjects;
      const closed = Date.UTC(2024, 1, 29);
      const page = `[${Array.from({ length: 33 }, (_, index) => index).join()}]`;
      yield* native(() => db.exec(insertCase, "case-", "pairing-", closed, closed, closed, page));
      expect((yield* native(() => db.checkWork(user))).status).toBe(204);

      expect(
        yield* settledCount(0)(
          yield* userStoreOf(db.runtime)(user),
          "SELECT 1 FROM support_recovery_cases"
        )
      ).toEqual([]);
    })
  );
});
