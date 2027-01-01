import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { expect } from "vitest";
import { BrowserLoginPrivateVerifier } from "~/browser-login/model.pure";
import {
  capturedLogs,
  loginWorld,
  printed,
  secondLoginUser,
  withWrongSecret,
} from "./native-login.test-fixture";

const hour = 3_600_000;

const refusing = (event: string, when = "1"): string =>
  `CREATE TRIGGER fault BEFORE ${event} WHEN ${when} BEGIN SELECT RAISE(IGNORE); END`;

const awaitingProof = { state: "awaiting_proof", attempts: 0, selector: 9, digest: 32 };

const withoutCode = { attempts: 0, selector: null, digest: null };

const wrongVerifier = BrowserLoginPrivateVerifier.make("w".repeat(43));

it.live("answers every pending start alike and charges one inside the cooldown", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const pairing = yield* user.pair;
    const unknown = yield* user.start(pairing, "nobody@example.test");
    expect((yield* user.start({ ...pairing, privateVerifier: wrongVerifier })).status).toBe(400);
    expect([yield* user.proofs, yield* user.windows]).toEqual([0, [0, 0]]);

    const known = yield* user.start(pairing);
    const again = yield* user.start(pairing);
    expect((yield* user.start({ ...pairing, privateVerifier: wrongVerifier })).status).toBe(400);

    for (const reply of [unknown, known, again]) {
      expect(reply.status).toBe(202);
      expect(reply.body).toEqual({ status: "pending", retryAfterSeconds: 60 });
      expect(reply.headers.get("cache-control")).toBe("no-store");
    }

    expect([yield* user.proofs, yield* user.windows]).toEqual([1, [1, 1]]);
  })
);

it.live.each([
  {
    fault: "the mailbox changes during the shared allowance",
    directory: "CREATE TABLE revoke_on_allowance AS SELECT user_id FROM verified_email_routes",
    status: 202,
    charges: 1,
    bound: true,
  },
  {
    fault: "the Directory route is stale",
    directory: "UPDATE verified_email_routes SET revision=2",
    status: 202,
    charges: 0,
    bound: false,
  },
  {
    fault: "the shared allowance reply is lost",
    directory: "CREATE TABLE lose_next_allowance(x)",
    status: 503,
    charges: 1,
    bound: true,
  },
  {
    fault: "the proof cannot be written",
    store: refusing("INSERT ON login_email_proofs"),
    status: 503,
    charges: 1,
    bound: true,
  },
])("admits nothing when $fault", ({ directory, store, status, charges, bound }) =>
  Effect.gen(function* () {
    const { world, user } = yield* loginWorld;
    const pairing = yield* user.pair;
    yield* directory === undefined ? user.exec(store) : user.directory(directory);
    expect((yield* user.start(pairing)).status).toBe(status);
    yield* world.runDueAlarms;
    expect([yield* user.proofs, yield* user.windows, world.offers]).toEqual([0, [0, charges], []]);
    expect(yield* user.codes()).toEqual([]);
    expect(
      yield* user.directory("SELECT user_id IS NOT NULL AS bound FROM browser_pairings")
    ).toEqual([{ bound: Number(bound) }]);

    if (status === 202) return;
    yield* user.exec("DROP TRIGGER IF EXISTS fault");
    expect((yield* user.start(pairing)).status).toBe(202);
    expect(yield* user.windows).toEqual([1, 2]);
    yield* user.deliver(yield* user.work(pairing));
    expect(yield* user.codes()).toHaveLength(1);
  })
);

it.live("renews an expired window at 1 without moving the other one", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const later = user.now + hour / 2;
    const read = "SELECT used,reset_at_ms AS reset FROM login_email_window";
    const inAnHour: unknown = expect.closeTo(user.now + hour, -5);

    yield* Effect.forEach(
      [
        [user.exec, 5, user.directory],
        [user.directory, 1000, user.exec],
      ] as const,
      Effect.fnUntraced(function* ([expired, limit, live]) {
        yield* expired("INSERT OR REPLACE INTO login_email_window VALUES(1,?,?)", user.now, limit);
        yield* live("INSERT OR REPLACE INTO login_email_window VALUES(1,?,2)", later);
        yield* user.begin;
        expect(yield* expired(read)).toEqual([{ used: 1, reset: inAnHour }]);
        expect(yield* live(read)).toEqual([{ used: 3, reset: later }]);
      }),
      { discard: true }
    );
  })
);

it.live("replaces the code on a resend after the cooldown", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const { pairing, work, code } = yield* user.issue;
    yield* user.exec("UPDATE login_email_proofs SET requested_at_ms=requested_at_ms-60000");
    expect((yield* user.start(pairing)).status).toBe(202);
    const resent = yield* user.work(pairing);
    expect(resent.id).not.toBe(work.id);
    expect(yield* user.deliver(work)).toBe(204);
    expect(yield* user.codes()).toEqual([code]);
    yield* user.deliver(resent);
    const [, latest = ""] = yield* user.codes();
    expect((yield* user.complete(pairing, code)).status).toBe(400);
    expect((yield* user.complete(pairing, latest)).status).toBe(200);
  })
);

it.live("rechecks the mailbox, pairing, proof and erasure before it sends", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;

    yield* Effect.forEach(
      [
        ["UPDATE browser_handoffs SET state='invalidated'"],
        ["UPDATE browser_handoffs SET expires_at_ms=1"],
        ["UPDATE login_email_proofs SET expires_at_ms=1"],
        [
          "UPDATE verified_email_credentials SET revision=2",
          "UPDATE verified_email_credentials SET revision=1",
        ],
        [
          "INSERT INTO erasure_requests(id,user_id,state) SELECT id,id,'pending' FROM users",
          "SELECT 1",
        ],
      ] as const,
      Effect.fnUntraced(function* ([change, undo]) {
        const { pairing, work } = yield* user.begin;
        yield* user.exec(change);
        expect(yield* user.deliver(work), change).toBe(204);
        expect(yield* user.codes(), change).toEqual([]);
        expect(yield* user.proof(pairing), change).toEqual([{ state: "rejected", ...withoutCode }]);
        yield* user.exec(undo ?? "SELECT 1");
      }),
      { discard: true }
    );
  })
);

it.live("keeps a usable code only when the provider accepted the mail", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;

    yield* Effect.forEach(
      [
        ["lost@example.test", { state: "ambiguous", ...withoutCode }, 400],
        ["limited@example.test", { state: "rejected", ...withoutCode }, 400],
        [user.address, awaitingProof, 200],
      ] as const,
      Effect.fnUntraced(function* ([address, proof, status]) {
        yield* user.exec("UPDATE verified_email_credentials SET normalized_address=?", address);
        yield* user.directory("UPDATE verified_email_routes SET normalized_address=?", address);
        const pairing = yield* user.pair;
        yield* user.start(pairing, address);
        yield* user.deliver(yield* user.work(pairing));
        const [code = "", ...others] = yield* user.codes(address);
        expect(others).toEqual([]);
        expect(yield* user.proof(pairing), address).toEqual([proof]);
        expect(yield* user.handoff(pairing)).toMatchObject([{ state: "pending_approval" }]);
        expect(yield* user.mailbox).toEqual([{ address, revision: 1 }]);
        expect((yield* user.complete(pairing, code)).status, address).toBe(status);
      }),
      { discard: true }
    );
  })
);

it.live("sends once and voids the code when settling fails or the mailbox is revoked", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;

    yield* Effect.forEach(
      [
        {
          fault:
            "CREATE TRIGGER fault BEFORE UPDATE ON login_email_proofs WHEN NEW.state='awaiting_proof' BEGIN SELECT RAISE(ABORT,'fault'); END",
          status: 503,
          state: "sending",
        },
        {
          fault:
            "CREATE TRIGGER fault AFTER UPDATE ON login_email_proofs WHEN NEW.state='sending' BEGIN UPDATE verified_email_credentials SET revision=2; END",
          status: 204,
          state: "awaiting_proof",
        },
      ].entries(),
      Effect.fnUntraced(function* ([index, { fault, status, state }]) {
        const { pairing, work } = yield* user.begin;
        yield* user.exec(fault);
        expect(yield* user.deliver(work)).toBe(status);
        yield* user.exec("DROP TRIGGER fault");
        yield* user.deliver(work);
        const codes = yield* user.codes();
        expect(codes).toHaveLength(index + 1);
        expect(yield* user.proof(pairing)).toMatchObject([{ state }]);
        expect((yield* user.complete(pairing, codes.at(-1) ?? "")).status).toBe(400);
      }),
      { discard: true }
    );
  })
);

it.live("recovers a lost offer and keeps secrets out of rows, work and logs", () =>
  Effect.gen(function* () {
    const logs = capturedLogs();
    const { world, user, forgetAlarm } = yield* loginWorld;
    const { pairing, work } = yield* user.begin;
    yield* forgetAlarm;
    yield* world.runDueAlarms;
    expect(world.offers).toEqual([]);
    expect(yield* user.checkOwner).toBe(204);
    yield* world.runDueAlarms;
    expect(world.offers).toMatchObject([work]);
    yield* user.deliver(work);
    const [code = "", ...others] = yield* user.codes();
    expect(others).toEqual([]);

    const kept = printed([yield* user.exec("SELECT * FROM login_email_proofs"), world.offers]);
    expect((yield* user.complete(pairing, code)).status).toBe(200);
    const logged = printed(logs);

    expect(kept).toContain(work.id);
    expect(logged).toContain("emailAuthentication.processPairingDelivery");

    for (const secret of [code, code.slice(10), pairing.privateVerifier]) {
      expect(kept).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }

    expect(logged).not.toContain(user.address);
  })
);

it.live("accepts a code only for its own pairing, verifier and mailbox revision", () =>
  Effect.gen(function* () {
    const { world, user } = yield* loginWorld;
    const other = yield* secondLoginUser(world);
    const mine = yield* user.issue;
    const theirs = yield* other.issue;
    const setRevision = "UPDATE verified_email_credentials SET revision=?";
    const wrongProof = { ...mine.pairing, privateVerifier: wrongVerifier };

    expect((yield* user.complete(mine.pairing, theirs.code)).status).toBe(400);
    expect((yield* user.complete(theirs.pairing, mine.code)).status).toBe(400);
    expect((yield* user.complete(wrongProof, mine.code)).status).toBe(400);
    yield* user.exec(setRevision, 2);
    expect((yield* user.complete(mine.pairing, mine.code)).status).toBe(400);
    expect((yield* user.complete(mine.pairing, withWrongSecret(mine.code))).status).toBe(400);
    yield* user.exec(setRevision, 1);
    expect(yield* user.proof(mine.pairing)).toEqual([awaitingProof]);
    expect(yield* other.proof(theirs.pairing)).toEqual([awaitingProof]);
    expect((yield* user.complete(mine.pairing, mine.code)).status).toBe(200);
    expect((yield* user.complete(theirs.pairing, theirs.code)).status).toBe(200);
  })
);

it.live("refuses a code whose proof expires while it is hashed", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const { pairing, code } = yield* user.issue;
    yield* user.exec("UPDATE browser_handoffs SET expires_at_ms=expires_at_ms+?", hour);
    yield* user.exec("CREATE TABLE hash_deadline(reached)");

    yield* Effect.forEach(
      [code, withWrongSecret(code)],
      Effect.fnUntraced(function* (attempt) {
        expect((yield* user.complete(pairing, attempt)).status).toBe(400);
      }),
      { discard: true }
    );

    expect(yield* user.exec("SELECT reached FROM hash_deadline")).toHaveLength(2);
    expect(yield* user.proof(pairing)).toEqual([awaitingProof]);
    expect(yield* user.handoff(pairing)).toMatchObject([{ state: "pending_approval" }]);
    expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 1 }]);
    yield* user.exec("DROP TABLE hash_deadline");
    expect((yield* user.complete(pairing, code)).status).toBe(200);
  })
);

it.live("rolls the approval back when the proof cannot be consumed", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const { pairing, code } = yield* user.issue;
    yield* user.exec(refusing("UPDATE ON login_email_proofs", "NEW.state='approved'"));
    expect(yield* user.complete(pairing, code)).toMatchObject({
      status: 503,
      cookie: Option.none(),
    });
    expect(yield* user.proof(pairing)).toEqual([awaitingProof]);
    expect(yield* user.handoff(pairing)).toMatchObject([{ state: "pending_approval" }]);
    yield* user.exec("DROP TRIGGER fault");
    expect((yield* user.complete(pairing, code)).status).toBe(200);
    expect((yield* user.complete(pairing, code)).status).toBe(400);
    expect((yield* user.redeem(pairing)).status).toBe(200);
  })
);

it.live("closes a pairing after five wrong verifiers, before and after approval", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const unbound = yield* user.pair;
    const approved = yield* user.approve;

    yield* Effect.forEach(
      [unbound, approved],
      Effect.fnUntraced(function* (pairing) {
        yield* Effect.forEach(
          [...Array.from({ length: 5 }, () => wrongVerifier), pairing.privateVerifier],
          Effect.fnUntraced(function* (privateVerifier) {
            const reply = yield* user.redeem({ ...pairing, privateVerifier });
            expect(reply).toMatchObject({ status: 400, cookie: Option.none() });
          }),
          { discard: true }
        );
      }),
      { discard: true }
    );

    expect(
      yield* user.directory(
        "SELECT wrong_attempts AS attempts,user_id AS user FROM browser_pairings WHERE id=?",
        unbound.pairingId
      )
    ).toEqual([{ attempts: 5, user: null }]);
    expect(yield* user.handoff(approved)).toMatchObject([{ state: "invalidated", attempts: 5 }]);
    expect(yield* user.exec("SELECT id FROM web_sessions")).toEqual([{ id: user.subject.session }]);
  })
);

it.live("lets only the newest of two approved pairings sign in", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const older = yield* user.approve;
    const newest = yield* user.approve;

    expect(yield* user.redeem(older)).toMatchObject({ status: 400, cookie: Option.none() });
    expect((yield* user.redeem(newest)).status).toBe(200);
  })
);

it.live("slows eager polling down until the code is accepted", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const { pairing, code } = yield* user.issue;
    expect((yield* user.redeem(pairing)).status).toBe(202);
    const eager = yield* user.redeem(pairing);
    expect(eager.status).toBe(429);
    expect(Number(eager.headers.get("retry-after"))).toBeGreaterThan(5);
    expect((yield* user.complete(pairing, code)).status).toBe(200);
    expect((yield* user.redeem(pairing)).status).toBe(200);
  })
);

const anyDigest: unknown = expect.stringMatching(/^[0-9A-F]{64}$/u);

const rival = {
  digest: anyDigest,
  user: "rival",
  session: "rival",
  reservation: "rival",
  expires: 4_102_444_800_000,
  carrier: "browser",
};

it.live.each([
  { fault: "the session insert is ignored", store: refusing("INSERT ON web_sessions") },
  {
    fault: "the session insert aborts",
    store:
      "CREATE TRIGGER fault BEFORE INSERT ON web_sessions BEGIN SELECT RAISE(ABORT,'fault'); END",
  },
  {
    fault: "the registration reply is lost",
    directory: "CREATE TABLE lose_registration_ack(x)",
  },
  {
    fault: "another User holds the session route",
    directory:
      "CREATE TRIGGER fault BEFORE INSERT ON session_routes WHEN NEW.reservation_id<>'rival' BEGIN INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES(NEW.token_digest,'rival','rival','rival',4102444800000); END",
    rivals: [rival],
  },
])("leaves the pairing ready when $fault", ({ store, directory, rivals = [] }) =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const pairing = yield* user.approve;
    yield* directory === undefined ? user.exec(store) : user.directory(directory);
    expect(yield* user.redeem(pairing)).toMatchObject({ status: 503, cookie: Option.none() });
    expect(yield* user.handoff(pairing)).toEqual([{ state: "ready", attempts: 0, claim: null }]);
    expect(yield* user.exec("SELECT id FROM web_sessions")).toEqual([{ id: user.subject.session }]);

    const routes = user.directory(
      "SELECT hex(token_digest) AS digest,user_id AS user,session_id AS session,reservation_id AS reservation,hard_expires_at_ms AS expires,carrier FROM session_routes ORDER BY session_id"
    );

    const [own, ...others] = yield* routes;
    expect(own).toMatchObject({ user: user.subject.user, session: user.subject.session });
    expect(others).toEqual(rivals);
    yield* user.exec("DROP TRIGGER IF EXISTS fault");
    yield* user.directory("DROP TRIGGER IF EXISTS fault");
    const retried = yield* user.redeem(pairing);
    expect(retried.status).toBe(200);
    expect(printed(retried.cookie)).toContain("__Host-fidy_session=");
    expect(yield* routes).toEqual(expect.arrayContaining(others));
  })
);

it.live("keeps one session when its commit acknowledgement is lost", () =>
  Effect.gen(function* () {
    const { user } = yield* loginWorld;
    const pairing = yield* user.approve;
    yield* user.exec("CREATE TABLE lose_session_commit_ack(x)");
    expect(yield* user.redeem(pairing)).toMatchObject({ status: 503, cookie: Option.none() });
    expect(yield* user.redeem(pairing)).toMatchObject({ status: 400, cookie: Option.none() });

    const sessions = yield* user.exec(
      "SELECT id,hex(token_digest) AS digest FROM web_sessions WHERE id<>?",
      user.subject.session
    );

    expect(sessions).toHaveLength(1);
    expect(
      yield* user.directory(
        "SELECT session_id AS id,hex(token_digest) AS digest FROM session_routes WHERE session_id<>?",
        user.subject.session
      )
    ).toEqual(sessions);
  })
);
