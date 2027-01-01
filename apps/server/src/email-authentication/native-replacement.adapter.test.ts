import { it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { expect, vi } from "vitest";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { directoryOf, native } from "~/test-support/user-store.test-fixture";
import { localIdentityCommitUrl } from "~/directory/directory-contract";
import {
  capturedLogs,
  loginWorld,
  printed,
  replacementOf,
  secondLoginUser,
  withWrongSecret,
} from "./native-login.test-fixture";

const candidate = "new@example.test";

const invalid = 400;

const stale = 401;

const loseFreshness =
  "UPDATE web_sessions SET created_at_ms=created_at_ms-600000,fresh_until_ms=fresh_until_ms-600000,hard_expires_at_ms=hard_expires_at_ms-600000";

const revokeSession = "UPDATE web_sessions SET revoked_at_ms=1";

const onProof = (change: string): string =>
  `CREATE TRIGGER fault AFTER UPDATE ON email_replacements WHEN NEW.state='proven' BEGIN ${change}; END`;

const requested = Effect.gen(function* () {
  const { world, user } = yield* loginWorld;
  yield* user.ask(candidate);
  yield* world.runDueAlarms;
  const [code = ""] = yield* user.codes(candidate);

  return { world, user, code };
});

it.live("ID-03 ID-04 ID-05 replaces the mailbox once with the exact candidate and its code", () =>
  Effect.gen(function* () {
    const { world, user } = yield* loginWorld;
    const other = yield* secondLoginUser(world);

    yield* user.checkOwner;
    yield* other.checkOwner;

    const profiles = Effect.all([
      user.exec("SELECT * FROM users"),
      other.exec("SELECT * FROM users"),
    ]);

    const before = yield* profiles;
    expect(before).toMatchObject([[{ id: user.subject.user }], [{ id: other.subject.user }]]);
    const peer = [{ address: other.address, revision: 1 }];

    const unchanged = Effect.gen(function* () {
      expect(yield* profiles).toStrictEqual(before);
      expect(yield* other.mailbox).toStrictEqual(peer);
      expect(yield* other.routes).toStrictEqual(peer);
    });

    yield* Effect.forEach(
      [" New@Example.TEST ", candidate],
      Effect.fnUntraced(function* (spelling) {
        const { status, body } = yield* user.ask(spelling);
        expect(status).toBe(200);
        expect(body).toEqual({ data: { status: "pending" }, next: [] });
        yield* world.runDueAlarms;
      }),
      { discard: true }
    );

    const [code = "", ...others] = yield* user.codes(candidate);
    expect(others).toEqual([]);
    yield* unchanged;
    const refused = yield* other.verify(candidate, code);
    expect(refused.status).toBe(invalid);
    yield* unchanged;
    const mismatch = yield* user.verify("another@example.test", code);
    expect(mismatch.status).toBe(invalid);
    expect(refused.body).toStrictEqual(mismatch.body);
    yield* unchanged;
    expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 1 }]);
    const { status, body } = yield* user.verify(candidate, code);
    expect(status).toBe(200);
    expect(body).toEqual({ data: { status: "replaced" }, next: [] });
    const reused = yield* user.verify(candidate, code);
    expect(reused.status).toBe(invalid);
    expect(reused.body).toStrictEqual(refused.body);
    yield* unchanged;

    yield* Effect.forEach(
      [user.mailbox, user.routes],
      Effect.fnUntraced(function* (observed) {
        expect(yield* observed).toEqual([{ address: candidate, revision: 2 }]);
      }),
      { discard: true }
    );
  })
);

it.live.each([
  { change: "the replacement expired", store: "UPDATE email_replacements SET expires_at_ms=1" },
  {
    change: "another User owns the candidate",
    directory: `INSERT INTO verified_email_routes VALUES('${candidate}','other','other',1)`,
  },
  { change: "the session was revoked", store: revokeSession, status: stale },
  { change: "the session is no longer fresh", store: loseFreshness, status: stale },
  {
    change: "the session is revoked after the proof",
    store: onProof(revokeSession),
    status: stale,
  },
  {
    change: "the session loses freshness after the proof",
    store: onProof(loseFreshness),
    status: stale,
  },
  {
    change: "an erasure request appears after the proof",
    store: onProof(
      "INSERT INTO erasure_requests(id,user_id,state) SELECT id,id,'pending' FROM users"
    ),
    status: stale,
  },
])("keeps the prior mailbox when $change", ({ store, directory, status = invalid }) =>
  Effect.gen(function* () {
    const { user, code } = yield* requested;
    yield* directory === undefined ? user.exec(store) : user.directory(directory);
    expect((yield* user.verify(candidate, code)).status).toBe(status);

    yield* Effect.forEach(
      [user.mailbox, user.routes],
      Effect.fnUntraced(function* (observed) {
        expect(yield* observed).toEqual([{ address: user.address, revision: 1 }]);
      }),
      { discard: true }
    );
  })
);

it.live("accepts the code only from the session that asked for the replacement", () =>
  Effect.gen(function* () {
    const { world, user, code } = yield* requested;
    const { cookie } = yield* user.redeem(yield* user.approve);
    const [pair = ""] = Option.getOrThrow(cookie).split(";");

    const { binding } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ binding: Schema.String })
    )((yield* user.binding(pair)).body);

    const second = replacementOf({
      runtime: world.runtime,
      subject: {
        user: user.subject.user,
        session: binding,
        bearer: pair.slice(pair.indexOf("=") + 1),
      },
    });

    expect((yield* second.verify(candidate, code)).status).toBe(invalid);
    expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 1 }]);
    expect((yield* user.verify(candidate, code)).status).toBe(200);
  })
);

it.live("counts no attempt against a changed mailbox revision", () =>
  Effect.gen(function* () {
    const { user, code } = yield* requested;
    yield* user.exec("UPDATE verified_email_credentials SET revision=2");

    yield* Effect.forEach(
      [code, withWrongSecret(code)],
      Effect.fnUntraced(function* (attempt) {
        expect((yield* user.verify(candidate, attempt)).status).toBe(invalid);
      }),
      { discard: true }
    );

    expect(yield* user.exec("SELECT wrong_attempts AS attempts FROM email_replacements")).toEqual([
      { attempts: 0 },
    ]);
    expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 2 }]);
  })
);

it.live("keeps the prior mailbox when the replacement expires at the commit", () =>
  Effect.gen(function* () {
    const { world, user, code } = yield* requested;
    const [row] = yield* user.exec("SELECT expires_at_ms AS expiry FROM email_replacements");
    const store = world.objects.UserStore.getByName(user.subject.user);
    const fetch = store.fetch.bind(store);
    let commits = 0;

    vi.spyOn(store, "fetch").mockImplementation((input, init) => {
      if (input !== localIdentityCommitUrl) return fetch(input, init);
      commits += 1;
      const clock = vi.spyOn(Date, "now").mockReturnValue(Number(row?.["expiry"]));

      return fetch(input, init).finally(() => clock.mockRestore());
    });
    expect((yield* user.verify(candidate, code)).status).toBe(invalid);
    expect(commits).toBe(1);

    yield* Effect.forEach(
      [user.mailbox, user.routes],
      Effect.fnUntraced(function* (observed) {
        expect(yield* observed).toEqual([{ address: user.address, revision: 1 }]);
      }),
      { discard: true }
    );
  })
);

it.live("lets the same code work again after the audit entry could not be written", () =>
  Effect.gen(function* () {
    const { user, code } = yield* requested;
    yield* user.exec(
      "CREATE TRIGGER fault BEFORE INSERT ON audit_entries WHEN NEW.outcome='replaced' BEGIN SELECT RAISE(IGNORE); END"
    );
    expect((yield* user.verify(candidate, code)).status).toBe(503);
    expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 1 }]);
    yield* user.exec("DROP TRIGGER fault");
    expect((yield* user.verify(candidate, code)).status).toBe(200);
    expect(yield* user.mailbox).toEqual([{ address: candidate, revision: 2 }]);
  })
);

it.live("reports a replacement as unconfirmed when the old route cannot be retired", () =>
  Effect.gen(function* () {
    const { world, user, code } = yield* requested;
    yield* user.directory(
      "CREATE TRIGGER fault BEFORE DELETE ON verified_email_routes BEGIN SELECT RAISE(IGNORE); END"
    );
    expect((yield* user.verify(candidate, code)).status).toBe(503);
    expect(yield* user.mailbox).toEqual([{ address: candidate, revision: 2 }]);
    expect((yield* user.verify(candidate, code)).status).toBe(invalid);
    yield* user.directory("DROP TRIGGER fault");
    yield* user.directory("UPDATE identity_replacements SET retry_at_ms=1 WHERE state='reserved'");
    const directory = yield* directoryOf(world.runtime);
    yield* native(() => directory.fetch(ownerCheckUrl, { method: "POST" }));
    yield* world.runDueAlarms;
    expect(yield* user.routes).toStrictEqual([{ address: candidate, revision: 2 }]);
    expect(yield* user.mailbox).toStrictEqual([{ address: candidate, revision: 2 }]);
  })
);

it.live("sends a replacement once after a lost hint and keeps it out of the logs", () =>
  Effect.gen(function* () {
    const logs = capturedLogs();
    const { world, user, forgetAlarm } = yield* loginWorld;

    yield* Effect.forEach(
      [
        ["lost@example.test", invalid],
        ["limited@example.test", invalid],
        [
          "unsettled@example.test",
          invalid,
          "CREATE TRIGGER fault BEFORE UPDATE ON email_replacements WHEN NEW.state='awaiting_proof' BEGIN SELECT RAISE(ABORT,'fault'); END",
        ],
        [candidate, 200],
      ] as const,
      Effect.fnUntraced(function* ([address, status, fault = "SELECT 1"]) {
        yield* user.exec(fault);
        yield* user.ask(address);
        yield* forgetAlarm;
        yield* world.runDueAlarms;
        expect(yield* user.codes(address), address).toEqual([]);

        yield* Effect.forEach(
          ["delivers", "repeats"],
          Effect.fnUntraced(function* (_check) {
            yield* user.checkOwner;
            yield* Effect.exit(world.runDueAlarms);
          }),
          { discard: true }
        );

        const [code = "", ...others] = yield* user.codes(address);
        expect(others, address).toEqual([]);
        yield* user.exec("DROP TRIGGER IF EXISTS fault");
        expect((yield* user.verify(address, code)).status, address).toBe(status);
        const logged = printed(logs);
        expect(logged).toContain("emailAuthentication.processPairingDelivery");
        expect(logged).not.toContain(code);
        expect(logged).not.toContain(address);

        if (status === invalid) yield* user.exec("DELETE FROM email_replacements");
      }),
      { discard: true }
    );
  })
);

it.live("sends nothing for a replacement that lapsed before its claim", () =>
  Effect.gen(function* () {
    const { world, user } = yield* loginWorld;

    yield* Effect.forEach(
      ["UPDATE email_replacements SET expires_at_ms=1", revokeSession],
      Effect.fnUntraced(function* (change) {
        yield* user.ask(candidate);
        expect(
          yield* user.exec(
            "SELECT 1 AS admitted FROM email_replacements WHERE state='awaiting_delivery'"
          )
        ).toHaveLength(1);
        yield* user.exec(change);
        yield* world.runDueAlarms;
        expect(yield* user.codes(candidate), change).toEqual([]);
        expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 1 }]);
      }),
      { discard: true }
    );
  })
);

it.live("closes a proof after five wrong codes and a User after five deliveries", () =>
  Effect.gen(function* () {
    const { world, user, code } = yield* requested;

    yield* Effect.forEach(
      [...Array.from({ length: 5 }, () => withWrongSecret(code)), code],
      Effect.fnUntraced(function* (attempt) {
        expect((yield* user.verify(candidate, attempt)).status).toBe(invalid);
      }),
      { discard: true }
    );

    yield* user.ask(candidate);
    yield* world.runDueAlarms;
    expect((yield* user.verify(candidate, code)).status).toBe(invalid);
    expect(
      yield* user.exec("SELECT state,wrong_attempts AS attempts FROM email_replacements")
    ).toEqual([{ state: "awaiting_proof", attempts: 0 }]);

    yield* Effect.forEach(
      [3, 4, 5, 5],
      Effect.fnUntraced(function* (mails) {
        yield* user.exec("UPDATE email_replacements SET state='rejected'");
        expect((yield* user.ask(candidate)).status).toBe(200);
        yield* world.runDueAlarms;
        expect(yield* user.codes(candidate)).toHaveLength(mails);
      }),
      { discard: true }
    );

    const [limit] = yield* user.exec("SELECT reset_at_ms AS reset FROM email_replacement_limits");
    expect(limit?.["reset"]).toBeCloseTo(user.now + 86_400_000, -5);
    expect(yield* user.mailbox).toEqual([{ address: user.address, revision: 1 }]);
  })
);
