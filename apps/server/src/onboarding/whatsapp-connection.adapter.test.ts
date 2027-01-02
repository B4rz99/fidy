import { it } from "@effect/vitest";
import { Clock, Effect, Option } from "effect";
import { Hex } from "effect/encoding";
import { expect } from "vitest";
import { whatsappConnectDisclosure, whatsappSignupDisclosure } from "~/consent/operations";
import { eraseFromDirectory } from "~/directory/erasure.test-fixture";
import { storeReadinessUrl } from "~/runtime/sqlite/sqlite-contract";
import { digestBytes } from "~/secret-material/secret-material";
import { erasureRegistryOf, native } from "~/test-support/user-store.test-fixture";
import {
  type WebUser,
  acceptance,
  connectMessage,
  openConnectionJourney,
  photo,
  typed,
  unconnected,
} from "./connection-journey.test-fixture";
import type { FidyObject } from "./in-process-fidy.test-fixture";

type Journey = Effect.Success<ReturnType<typeof openConnectionJourney>>;

const caller = "CO.Ana";

const other = "CO.Beto";

const codeLifetimeMs = 600_000;

const abandonedMs = 3_600_000;

const retryMs = 60_000;

const trialMs = 604_800_000;

const invitation = whatsappConnectDisclosure();

const codeRefused =
  "Ese código no sirve: ya se usó o venció. Crea uno nuevo en la web de Fidy con «Conectar WhatsApp».";

const confirmOnWeb =
  "Listo. Vuelve a la web de Fidy y confirma que este es tu WhatsApp para terminar de conectarlo.";

const connectionExpired =
  "Tu código para conectar WhatsApp venció, así que no lo conecté. Crea uno nuevo en la web de Fidy con «Conectar WhatsApp».";

const phoneMissing =
  "No pude conectar este WhatsApp porque WhatsApp no me compartió su número, y lo necesito para que confirmes en la web de Fidy que es el tuyo.";

const alreadyConnected =
  "Este WhatsApp ya está conectado a una cuenta de Fidy, así que no lo conecté a otra.";

const declined = "Entendido, no conecté este WhatsApp.";

const connected = { status: 200, body: { status: "connected" } };

const expired = { status: 409, body: { status: "expired" } };

const confirming = { status: "confirming", phoneSuffix: "4567" };

const says = (to: string, text: string): ReadonlyArray<unknown> => [{ to, text }];

const fail = (owner: FidyObject, name: string, event: string): void => {
  owner.rows(`CREATE TRIGGER ${name} BEFORE ${event} BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
};

const recover = (owner: FidyObject, name: string): void => {
  owner.rows(`DROP TRIGGER ${name}`);
};

const fence = (directory: FidyObject, user: string): void => {
  directory.rows(
    "INSERT INTO erasure_barriers(user_id,reference,requested_at_ms) VALUES(?,'20000000-0000-4000-8000-000000000001',1)",
    user
  );
};

const reserveRoute = ({ fidy }: Journey): void => {
  fidy.directory.rows(
    "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id) SELECT portfolio,bsuid,user_id,id FROM whatsapp_consent_exchanges"
  );
};

const contentsOf = (owner: FidyObject): string =>
  JSON.stringify(
    owner
      .rows("SELECT name FROM sqlite_schema WHERE type='table'")
      .map((table) => owner.rows("SELECT * FROM " + JSON.stringify(table["name"])))
  );

it.live("connects the WhatsApp that sent the code once its User confirms it on the web", () =>
  Effect.gen(function* () {
    const { fidy, signUp, say, accept, routes } = yield* openConnectionJourney();
    const signedUpAt = yield* Clock.currentTimeMillis;
    const web = yield* signUp("ana");
    yield* fidy.advance(1000);
    const { code, expiresAt } = yield* web.issued;

    expect(expiresAt).toBe(signedUpAt + 1000 + codeLifetimeMs);
    expect(yield* web.standing).toEqual({ status: "waiting", expiresAt });
    expect(yield* say(caller, connectMessage(code))).toEqual(says(caller, invitation.text));
    expect(yield* accept(caller, { message: "wamid.acepto" })).toEqual(says(caller, confirmOnWeb));
    expect(yield* web.standing).toEqual(confirming);
    expect(yield* web.records).toEqual({ ...unconnected, notices: ["TrialPeriodEnding"] });

    const digest = Hex.encode(yield* digestBytes(new TextEncoder().encode(code)));

    for (const stored of [fidy.directory, web.store].map(contentsOf)) {
      expect(stored).toContain(digest);
      expect(stored).not.toContain(code);
    }

    const acceptedAt = yield* Clock.currentTimeMillis;
    yield* fidy.advance(1000);

    expect(yield* web.decide("confirm")).toEqual(connected);
    expect(yield* web.standing).toEqual({ status: "connected" });
    expect(yield* web.issue).toEqual({ status: 409, body: { status: "connected" } });
    expect(yield* web.records).toEqual({
      identities: [caller],
      consents: ["processing_grant", "whatsapp_grant"],
      notices: ["TrialPeriodEnding", "WhatsAppConnected"],
      settlements: [],
    });
    expect(yield* routes).toEqual([{ user: web.user, caller, established: 1 }]);
    expect(
      web.store.rows(
        "SELECT trial_started_at_ms,trial_ends_at_ms,whatsapp_portfolio_id,whatsapp_endpoint,whatsapp_phone,whatsapp_verified_at_ms FROM users"
      )
    ).toEqual([
      {
        trial_started_at_ms: signedUpAt,
        trial_ends_at_ms: signedUpAt + trialMs,
        whatsapp_portfolio_id: "123456789012345",
        whatsapp_endpoint: "123456789012345",
        whatsapp_phone: "+573001234567",
        whatsapp_verified_at_ms: acceptedAt,
      },
    ]);
    expect(
      web.store.rows(
        "SELECT json_extract(disclosure_json,'$.revision') AS revision,json_extract(disclosure_json,'$.contentSha256') AS digest,disclosure_message_id,decision_message_id FROM consent_history WHERE record_type='whatsapp_grant'"
      )
    ).toEqual([
      {
        revision: invitation.revision,
        digest: invitation.contentSha256,
        disclosure_message_id: "wamid.outbound-1",
        decision_message_id: "wamid.acepto",
      },
    ]);
  })
);

it.live("lets only the session that issued the code see and decide the connection", () =>
  Effect.gen(function* () {
    const { webUser, openSession, accepted, routes } = yield* openConnectionJourney();
    const web = yield* webUser;
    const strangers = [yield* openSession(web.user), yield* webUser];
    yield* accepted(web, caller);

    yield* Effect.forEach(
      strangers,
      Effect.fnUntraced(function* (stranger) {
        expect(yield* stranger.standing).toEqual({ status: "expired" });
        expect(yield* stranger.decide("confirm")).toEqual(expired);
        expect(yield* stranger.decide("reject")).toEqual(expired);
        expect(yield* stranger.records).toEqual(unconnected);
      }),
      { discard: true }
    );

    expect(yield* web.standing).toEqual(confirming);
    expect(yield* routes).toEqual([]);
  })
);

it.live("forgets a WhatsApp that its User rejects and invites it to sign up afterwards", () =>
  Effect.gen(function* () {
    const journey = yield* openConnectionJourney();
    const web = yield* journey.webUser;
    yield* journey.accepted(web, caller);
    reserveRoute(journey);

    expect(yield* web.decide("reject")).toEqual({ status: 200, body: { status: "cancelled" } });
    expect(yield* web.standing).toEqual({ status: "expired" });
    expect(yield* web.records).toEqual(unconnected);
    expect(yield* journey.routes).toEqual([]);
    expect(yield* journey.say(caller, typed("hola"))).toEqual(
      says(caller, whatsappSignupDisclosure().text)
    );
  })
);

it.live("keeps the reserved route when a rejection meets the erasure barrier", () =>
  Effect.gen(function* () {
    const journey = yield* openConnectionJourney({ userSchema: "migrated" });
    const web = yield* journey.webUser;
    yield* journey.accepted(web, caller);
    reserveRoute(journey);
    fence(journey.fidy.directory, web.user);

    expect(yield* web.decide("reject")).toEqual({ status: 200, body: { status: "cancelled" } });
    expect(yield* journey.routes).toEqual([{ user: web.user, caller, established: 0 }]);
  })
);

it.live("refuses the confirmation from the instant the code expires", () =>
  Effect.gen(function* () {
    const { webUser, accepted, advanceTo, routes } = yield* openConnectionJourney();
    const web = yield* webUser;
    const { expiresAt } = yield* accepted(web, caller);

    yield* advanceTo(expiresAt - 1);
    expect(yield* web.standing).toEqual(confirming);
    yield* advanceTo(expiresAt);
    expect(yield* web.standing).toEqual({ status: "expired" });
    expect(yield* web.decide("confirm")).toEqual(expired);
    expect(yield* web.records).toEqual(unconnected);
    expect(yield* routes).toEqual([]);
  })
);

it.live("refuses unknown, replaced, withdrawn, claimed, used and expired codes", () =>
  Effect.gen(function* () {
    const { webUser, say, accept, advanceTo, exchanges, routes } = yield* openConnectionJourney();

    const web = yield* webUser;

    const refuses = Effect.fn(function* (sender: string, code: string) {
      expect(yield* say(sender, connectMessage(code))).toEqual(says(sender, codeRefused));
      expect(yield* exchanges).not.toContain(sender);
    });

    yield* refuses("CO.Unknown", "A".repeat(26));

    const replaced = yield* web.issued;
    const withdrawn = yield* web.issued;
    yield* refuses("CO.Replaced", replaced.code);
    expect(yield* web.decide("withdraw")).toEqual({ status: 200, body: { status: "withdrawn" } });
    expect(yield* web.standing).toEqual({ status: "expired" });
    yield* refuses("CO.Withdrawn", withdrawn.code);

    const claimed = yield* web.issued;
    yield* say(caller, connectMessage(claimed.code));
    yield* refuses("CO.Claimed", claimed.code);
    expect(yield* say(caller, connectMessage(claimed.code))).toEqual(says(caller, invitation.text));

    const late = yield* webUser;
    const { code, expiresAt } = yield* late.issued;

    yield* accept(caller);
    expect(yield* web.decide("confirm")).toEqual(connected);
    yield* refuses("CO.Used", claimed.code);

    yield* advanceTo(expiresAt);
    yield* refuses("CO.Expired", code);

    expect(yield* late.records).toEqual(unconnected);
    expect(yield* routes).toEqual([{ user: web.user, caller, established: 1 }]);
  })
);

it.live("refuses an acceptance whose code was withdrawn while the Directory was unavailable", () =>
  Effect.gen(function* () {
    const { fidy, webUser, say, accept, exchanges } = yield* openConnectionJourney();
    const web = yield* webUser;
    const { code } = yield* web.issued;
    yield* say(caller, connectMessage(code));
    fail(fidy.directory, "outage", "DELETE ON whatsapp_connect_codes");
    yield* web.decide("withdraw");
    recover(fidy.directory, "outage");

    expect(yield* accept(caller)).toEqual(says(caller, codeRefused));
    expect(yield* exchanges).toEqual([]);
    expect(yield* say(other, connectMessage(code))).toEqual(says(other, codeRefused));
    expect(yield* web.standing).toEqual({ status: "expired" });
    expect(yield* web.records).toEqual(unconnected);
  })
);

it.live("stores nothing of a WhatsApp accepted after its User withdrew the Consent", () =>
  Effect.gen(function* () {
    const { webUser, say, accept, routes } = yield* openConnectionJourney();
    const web = yield* webUser;
    const { code } = yield* web.issued;

    expect(yield* web.withdrawConsent).toMatchObject({ status: 200 });
    yield* say(caller, connectMessage(code));

    expect(yield* accept(caller)).toEqual(says(caller, codeRefused));
    expect(web.store.rows("SELECT phone,phone_suffix FROM whatsapp_connections")).toEqual([
      { phone: null, phone_suffix: null },
    ]);
    expect(yield* web.records).toMatchObject({ identities: [null], settlements: [] });
    expect(yield* routes).toEqual([]);
  })
);

it.live("connects nothing when its User withdraws the Consent before confirming", () =>
  Effect.gen(function* () {
    const { webUser, accepted, routes } = yield* openConnectionJourney();
    const web = yield* webUser;
    yield* accepted(web, caller);
    yield* web.withdrawConsent;

    expect(yield* web.decide("confirm")).toEqual({ status: 409, body: { status: "expired" } });
    expect(yield* web.records).toEqual({
      ...unconnected,
      consents: ["processing_grant", "processing_withdrawal"],
    });
    expect(web.store.rows("SELECT whatsapp_phone FROM users")).toEqual([{ whatsapp_phone: null }]);
    expect(yield* routes).toEqual([]);
  })
);

it.live("refuses a code from a WhatsApp that already belongs to a User", () =>
  Effect.gen(function* () {
    const { webUser, say, accepted, routes } = yield* openConnectionJourney();
    const member = yield* webUser;
    yield* accepted(member, caller);
    yield* member.decide("confirm");
    const web = yield* webUser;
    const { code } = yield* web.issued;

    expect(yield* say(caller, connectMessage(code))).toEqual(says(caller, alreadyConnected));
    expect(yield* web.standing).toEqual({ status: "already_connected" });
    expect(yield* web.decide("confirm")).toEqual(expired);
    expect(yield* web.records).toEqual(unconnected);
    expect(yield* member.standing).toEqual({ status: "connected" });
    expect(yield* routes).toEqual([{ user: member.user, caller, established: 1 }]);
  })
);

it.live("issues codes only while the session is fresh", () =>
  Effect.gen(function* () {
    const { fidy, webUser } = yield* openConnectionJourney();
    const web = yield* webUser;
    yield* fidy.advance(codeLifetimeMs - 1);
    const { expiresAt } = yield* web.issued;
    yield* fidy.advance(1);

    expect(yield* web.issue).toEqual({ status: 403, body: { status: "stale" } });
    expect(yield* web.standing).toEqual({ status: "waiting", expiresAt });
  })
);

const expiry = ({ advanceTo }: Journey, expiresAt: number): Effect.Effect<void> =>
  advanceTo(expiresAt);

const revision = ({ fidy }: Journey): Effect.Effect<void> =>
  Effect.sync(() => {
    fidy.directory.rows(
      "UPDATE whatsapp_consent_exchanges SET disclosure_json=json_set(disclosure_json,'$.revision','whatsapp-connect-2026-01-01')"
    );
  });

it.live.each([
  [
    "the code of an invited caller expired",
    false,
    expiry,
    [acceptance, acceptance, typed("hola"), photo],
  ],
  ["the disclosure of an invited caller changed", false, revision, [acceptance, acceptance]],
  ["the web never confirmed an accepted caller", true, expiry, [typed("hola"), acceptance]],
] as const)(
  "tells the caller that the connection expired after %s",
  ([, accepts, lapse, contents]) =>
    Effect.gen(function* () {
      const journey = yield* openConnectionJourney();
      const { webUser, say, accept, routes } = journey;
      const web = yield* webUser;
      const { code, expiresAt } = yield* web.issued;
      const users = web.store.rows("SELECT * FROM users");
      yield* say(caller, connectMessage(code));

      if (accepts) yield* accept(caller);
      yield* lapse(journey, expiresAt);

      const replies = yield* Effect.forEach(contents, (content) =>
        content === acceptance ? accept(caller) : say(caller, content)
      );

      expect(replies).toEqual(contents.map(() => says(caller, connectionExpired)));

      expect(yield* web.records).toEqual(unconnected);
      expect(web.store.rows("SELECT * FROM users")).toEqual(users);
      expect(yield* routes).toEqual([]);
    })
);

it.live.each([
  { limit: "below", sends: 0, reply: says(caller, declined) },
  { limit: "at", sends: 999, reply: [] },
])(
  "keeps only the send limits of a caller who refuses a connection $limit the shared limit",
  ({ sends, reply }) =>
    Effect.gen(function* () {
      const { fidy, webUser, say, exchanges, routes } = yield* openConnectionJourney();
      const web = yield* webUser;
      const { code } = yield* web.issued;
      fidy.directory.rows(
        "WITH RECURSIVE n(i) AS(VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO bootstrap_admissions(scope,expires_at_ms) SELECT 'whatsapp-sends',4102444800000 FROM n WHERE ?>0",
        sends,
        sends
      );
      yield* say(caller, connectMessage(code));

      expect(yield* say(caller, typed("No acepto"))).toEqual(reply);
      expect(yield* say(caller, typed("No acepto"))).toEqual([]);
      expect(yield* web.standing).toEqual({ status: "declined" });
      expect(yield* web.records).toEqual(unconnected);
      expect(yield* exchanges).toEqual([]);
      expect(yield* routes).toEqual([]);
      expect(
        fidy.directory.rows(
          "SELECT bsuid FROM whatsapp_consent_sends WHERE bsuid IS NOT NULL UNION ALL SELECT bsuid FROM whatsapp_connect_codes WHERE bsuid IS NOT NULL"
        )
      ).toEqual([]);

      const { expiresAt } = yield* web.issued;
      expect(yield* web.standing).toEqual({ status: "waiting", expiresAt });
    })
);

it.live.each([
  ["sends the code", true],
  ["accepts", false],
] as const)("refuses a caller whose phone number is withheld when it %s", ([, atCode]) =>
  Effect.gen(function* () {
    const { webUser, say, accept, exchanges, routes } = yield* openConnectionJourney();
    const web = yield* webUser;
    const { code } = yield* web.issued;
    const sent = yield* say(caller, connectMessage(code), { withheldPhone: atCode });
    const answer = atCode ? sent : yield* accept(caller, { withheldPhone: true });

    expect(answer).toEqual(says(caller, phoneMissing));
    expect(yield* web.standing).toEqual({ status: "phone_missing" });
    expect(yield* web.decide("confirm")).toEqual(expired);
    expect(yield* web.records).toEqual(unconnected);
    expect(yield* exchanges).toEqual([]);
    expect(yield* routes).toEqual([]);
  })
);

const eraseUser = "INSERT INTO erasure_requests(id,user_id,state)";

const startErasure = (_: FidyObject, { store, user }: WebUser): void => {
  store.rows(eraseUser + " VALUES('erase',?,'Draining')", user);
};

const eraseWhileAttaching = (_: FidyObject, { store }: WebUser): void => {
  store.rows(
    `CREATE TRIGGER erase AFTER DELETE ON whatsapp_connections BEGIN ${eraseUser} VALUES('erase',OLD.user_id,'Draining'); END`
  );
};

it.live.each([
  ["the User store", startErasure],
  ["the Directory", (directory: FidyObject, { user }: WebUser): void => fence(directory, user)],
  ["the User store during the confirmation", eraseWhileAttaching],
] as const)("attaches nothing once erasure started in %s", ([, erase]) =>
  Effect.gen(function* () {
    const { fidy, webUser, accepted, routes } = yield* openConnectionJourney({
      userSchema: "migrated",
    });

    const web = yield* webUser;
    yield* accepted(web, caller);
    erase(fidy.directory, web);

    expect((yield* web.decide("confirm")).status).not.toBe(200);
    expect(yield* web.records).toEqual(unconnected);
    expect(yield* routes).toEqual([]);
  })
);

it.live("erases one User's code and exchange from the Directory and keeps another User's", () =>
  Effect.gen(function* () {
    const { fidy, webUser, say, exchanges } = yield* openConnectionJourney({
      userSchema: "migrated",
    });

    const erased = yield* webUser;
    const kept = yield* webUser;
    yield* say(caller, connectMessage((yield* erased.issued).code));
    yield* say(other, connectMessage((yield* kept.issued).code));
    const registry = yield* erasureRegistryOf(fidy.runtime);
    yield* native(() => registry.fetch(storeReadinessUrl));

    expect((yield* eraseFromDirectory(fidy.runtime, erased.user)).status).toBe(200);
    expect(yield* exchanges).toEqual([other]);
    expect(fidy.directory.rows("SELECT user_id FROM whatsapp_connect_codes")).toEqual([
      { user_id: kept.user },
    ]);
  })
);

it.live("removes an abandoned connection one hour after its code expired", () =>
  Effect.gen(function* () {
    const { webUser, advanceTo } = yield* openConnectionJourney();
    const web = yield* webUser;
    yield* web.store.alarm;
    const { expiresAt } = yield* web.issued;
    const due = expiresAt + abandonedMs;
    const left = (): number => web.store.rows("SELECT 1 FROM whatsapp_connections").length;

    expect(yield* web.store.scheduledAlarm).toEqual(Option.some(due));
    yield* advanceTo(due - 1);
    yield* web.store.alarm;
    expect(left()).toBe(1);
    expect(yield* web.store.scheduledAlarm).toEqual(Option.some(due));
    yield* advanceTo(due);
    yield* web.store.alarm;
    expect(left()).toBe(0);
  })
);

const byAlarm = ({ store }: WebUser): WebUser["store"]["alarm"] => store.alarm;

const byNewCode = ({ issue }: WebUser): WebUser["issue"] => issue;

it.live.each([
  ["the identity", "a new code", "UPDATE ON users", byNewCode],
  ["the ConsentRecord", "the alarm", "INSERT ON consent_history", byAlarm],
  ["the Notice", "the alarm", "INSERT ON notices", byAlarm],
  [
    "the settlement",
    "the alarm",
    "INSERT ON whatsapp_connection_settlements WHEN NEW.protocol='committed'",
    byAlarm,
  ],
] as const)(
  "undoes a confirmation that cannot write %s and releases its route by %s",
  ([, , write, settle]) =>
    Effect.gen(function* () {
      const { fidy, webUser, accepted, routes, exchanges } = yield* openConnectionJourney();
      const web = yield* webUser;
      yield* accepted(web, caller);
      fail(web.store, "write", write);
      fail(fidy.directory, "release", "DELETE ON whatsapp_routes");

      expect(yield* web.decide("confirm")).toEqual({
        status: 503,
        body: { status: "unavailable" },
      });
      recover(web.store, "write");
      yield* web.store.alarm;
      expect(yield* web.records).toEqual({ ...unconnected, settlements: ["cancelled"] });
      expect(yield* routes).toEqual([{ user: web.user, caller, established: 0 }]);

      recover(fidy.directory, "release");
      yield* settle(web);
      expect(yield* web.records).toEqual(unconnected);
      expect(yield* routes).toEqual([]);
      expect(yield* exchanges).toEqual([]);
      expect((yield* web.issue).status).toBe(200);
    })
);

const connectWithoutRoute = Effect.fn(function* ({ fidy, webUser, accepted }: Journey) {
  const web = yield* webUser;
  yield* accepted(web, caller);
  fail(fidy.directory, "establish", "UPDATE OF established ON whatsapp_routes");
  expect(yield* web.decide("confirm")).toEqual(connected);

  return web;
});

const committed = {
  identities: [caller],
  consents: ["processing_grant", "whatsapp_grant"],
  notices: ["WhatsAppConnected"],
  settlements: ["committed"],
};

const loseRoute = "DELETE FROM whatsapp_routes";

it.live.each([
  ["cannot establish the route", "SELECT 1", "UPDATE ON whatsapp_routes", "ABORT,'unavailable'"],
  ["cannot restore the lost route", loseRoute, "INSERT ON whatsapp_routes", "ABORT,'unavailable'"],
  ["does not establish the lost route", loseRoute, "UPDATE ON whatsapp_routes", "IGNORE"],
] as const)(
  "keeps a confirmed connection while the Directory %s, until an alarm settles it",
  ([, lose, event, failure]) =>
    Effect.gen(function* () {
      const journey = yield* openConnectionJourney();
      const { directory } = journey.fidy;
      const web = yield* connectWithoutRoute(journey);
      expect(yield* web.records).toEqual(committed);
      recover(directory, "establish");
      directory.rows(lose);
      directory.rows(`CREATE TRIGGER outage BEFORE ${event} BEGIN SELECT RAISE(${failure}); END`);

      yield* web.store.alarm;
      expect(yield* web.records).toEqual(committed);
      const retry = Option.getOrThrow(yield* web.store.scheduledAlarm);
      expect(retry).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + retryMs);

      recover(directory, "outage");
      yield* web.store.alarm;
      expect(yield* web.records).toEqual({ ...committed, settlements: [] });
      expect(yield* web.standing).toEqual({ status: "connected" });
      expect(yield* journey.routes).toEqual([{ user: web.user, caller, established: 1 }]);
    })
);

it.live("detaches the identity when another User took it before the route was established", () =>
  Effect.gen(function* () {
    const journey = yield* openConnectionJourney();
    const { directory } = journey.fidy;
    const web = yield* connectWithoutRoute(journey);
    const holder = "10000000-0000-4000-8000-000000000052";
    directory.rows("UPDATE whatsapp_routes SET user_id=?,attempt_id='holder'", holder);
    recover(directory, "establish");
    yield* web.store.alarm;

    expect(yield* web.records).toMatchObject({ identities: [null], settlements: [] });
    expect(web.store.rows("SELECT whatsapp_phone FROM users")).toEqual([{ whatsapp_phone: null }]);
    expect(yield* web.standing).toEqual({ status: "expired" });
    expect(yield* journey.routes).toEqual([{ user: holder, caller, established: 0 }]);
  })
);
