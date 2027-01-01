import * as fc from "fast-check";
import { it } from "@effect/vitest";
import { type Cause, Clock, DateTime, Effect, Option, Schema } from "effect";
import { expect } from "vitest";
import { whatsappSignupDisclosure } from "~/consent/operations";
import { eraseFromDirectory } from "~/directory/erasure.test-fixture";
import { native, userStoreOf } from "~/test-support/user-store.test-fixture";
import { localSignupUrl } from "./onboarding-contract";
import type { FidyObject } from "./in-process-fidy.test-fixture";
import {
  acceptance,
  directoryFault,
  during,
  maintenanceFault,
  openSignup,
  overtaken,
  textOf,
  userFault,
} from "./signup-journey.test-fixture";

type Rows = ReturnType<FidyObject["rows"]>;

type Signup = Effect.Success<ReturnType<typeof openSignup>>;

type Inbound = Parameters<Signup["deliver"]>[0];

type Recovery = Effect.Effect<Option.Option<number>, Cause.UnknownError | Schema.SchemaError>;

const hourMs = 3_600_000;

const dayMs = 24 * hourMs;

const disclosure = whatsappSignupDisclosure();

const invitation = {
  text: disclosure.text,
  buttons: [{ id: "fidy-consent-accept", title: "Acepto" }],
};

const invitationTo = (recipient: string): typeof invitation & Readonly<{ recipient: string }> => ({
  recipient,
  ...invitation,
});

const refusalReply = {
  recipient: "CO.Alice",
  text: "Entendido, no creé tu cuenta. Si cambias de opinión, escríbeme cuando quieras.",
  buttons: [],
};

const withdrawalText: unknown = expect.stringMatching(
  /^Retiraste tu autorización\. .* antes del \d{1,2} de [a-z]+, eliminamos tu cuenta\. /u
);

const withdrawalReply = { recipient: "CO.Alice", text: withdrawalText, buttons: [] };

const lifetime = maintenanceFault("INSERT ON lifetime_registry");

const consentRows = ({ directory }: Signup): Rows =>
  directory.rows(
    "SELECT (SELECT count(*) FROM whatsapp_consent_exchanges) AS exchanges,(SELECT count(*) FROM whatsapp_consent_sends) AS sends,(SELECT count(*) FROM whatsapp_routes) AS routes"
  );

const routesOf = ({ directory }: Signup): Rows =>
  directory.rows(
    "SELECT user_id AS user,committed,confirmed,established FROM whatsapp_routes ORDER BY bsuid"
  );

const established = (user: string): Rows[number] => ({
  user,
  committed: 1,
  confirmed: 1,
  established: 1,
});

const userRows = (signup: Signup, user: string): Rows =>
  signup
    .user(user)
    .rows(
      "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM consent_history) AS consents,(SELECT count(*) FROM whatsapp_notices WHERE kind='Welcome') AS welcomes"
    );

const noUser = [{ users: 0, consents: 0, welcomes: 0 }];

const oneUser = [{ users: 1, consents: 1, welcomes: 1 }];

const welcomesSent = Effect.fn(function* (signup: Signup) {
  return (yield* signup.sent).filter(({ text }) => text?.includes("Prueba: *almuerzo 25 mil*"));
});

const changeDisclosure = ({ directory }: Signup): void => {
  directory.rows(
    "UPDATE whatsapp_consent_exchanges SET disclosure_json=json_set(disclosure_json,'$.revision','earlier')"
  );
};

const retryOf = ({ directory }: Signup): Record<"attempts" | "at", number> => {
  const [route] = directory.rows("SELECT retry_attempts,retry_at_ms FROM whatsapp_routes");

  return { attempts: Number(route?.["retry_attempts"]), at: Number(route?.["retry_at_ms"]) };
};

const reachRetry = Effect.fn(function* (signup: Signup) {
  yield* signup.advance(retryOf(signup).at - (yield* Clock.currentTimeMillis));
});

const failedCommit = Effect.fn(function* (signup: Signup) {
  const invited = yield* signup.invited;
  expect(yield* during(signup, lifetime, signup.deliver(invited.tap))).toBe(503);

  return { ...invited, user: yield* signup.reservedUser };
});

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const media = { id: "1234567890" };

const firstMessages = {
  text: textOf("hola"),
  photo: { type: "image", image: media },
  "voice note": {
    type: "audio",
    audio: media,
    kapso: { transcript: { text: "almuerzo 25 mil" } },
  },
  "unusable voice note": { type: "audio", audio: media },
  document: { type: "document", document: { ...media, filename: "extracto.pdf" } },
  sticker: { type: "sticker" },
  video: { type: "video" },
  location: { type: "location" },
  "contact card": { type: "contacts" },
  reaction: { type: "reaction" },
};

it.live("answers any first message with one invitation and creates nothing", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const messages = Object.values(firstMessages);

    const statuses = yield* Effect.forEach(messages, (content, index) =>
      signup.send(content, { caller: `CO.Caller${index}` })
    );

    expect(statuses).toEqual(messages.map(() => 200));
    expect(yield* signup.sent).toMatchObject(
      messages.map((_, index) => invitationTo(`CO.Caller${index}`))
    );
    expect(invitation.text).toContain("https://app.fidyapp.com/politica");
    expect(consentRows(signup)).toEqual([{ exchanges: 10, sends: 10, routes: 0 }]);
  })
);

it.live("repeats the invitation until its own button is tapped afterwards from the same chat", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const first = yield* signup.compose(textOf("hola"));
    expect(yield* signup.deliver(first)).toBe(200);
    expect(yield* signup.deliver(first)).toBe(200);
    expect(yield* signup.sent).toMatchObject([invitationTo("CO.Alice")]);
    const reply = (yield* signup.sent)[0]?.id ?? "";

    expect(yield* signup.send(textOf("Acepto"))).toBe(200);
    expect(yield* signup.send(acceptance)).toBe(200);
    expect(yield* signup.send(acceptance, { reply: "wamid.unknown" })).toBe(200);
    const invitations = yield* signup.sent;
    expect(invitations).toMatchObject(Array.from({ length: 4 }, () => invitationTo("CO.Alice")));
    expect(invitations[1]?.text).toContain(
      "Toca «Acepto» para crear tu cuenta. Escribir un mensaje no cuenta como aceptación."
    );

    const early = (yield* Clock.currentTimeMillis) - hourMs;
    expect(yield* signup.send(acceptance, { reply, occurredMs: early })).toBe(409);
    expect(yield* signup.send(acceptance, { reply, endpoint: "8444555566667" })).toBe(409);
    expect(yield* signup.sent).toHaveLength(4);
    expect(consentRows(signup)).toEqual([{ exchanges: 1, sends: 4, routes: 0 }]);

    expect(yield* signup.send(acceptance, { reply })).toBe(200);
    expect(routesOf(signup)).toEqual([established(yield* signup.reservedUser)]);
  })
);

it.live.each([
  { invitations: 1, replies: [refusalReply] },
  { invitations: 6, replies: [] },
])("forgets a signup refused after $invitations invitations", ({ invitations, replies }) =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { id } = yield* signup.invited;
    yield* Effect.replicateEffect(signup.send(textOf("hola")), invitations - 1);
    const refusal = yield* signup.compose(textOf("No acepto"));

    expect(yield* signup.deliver(refusal)).toBe(200);
    expect(yield* signup.deliver(refusal)).toBe(200);
    expect((yield* signup.sent).slice(invitations)).toMatchObject(replies);
    expect(consentRows(signup)).toEqual([{ exchanges: 0, sends: 0, routes: 0 }]);

    yield* signup.advance(dayMs);
    const fresh = yield* signup.invited;
    expect(fresh.id).not.toBe(id);
    expect(yield* signup.send(acceptance, { reply: id })).toBe(200);
    expect((yield* signup.sent).slice(-2)).toMatchObject([
      invitationTo("CO.Alice"),
      invitationTo("CO.Alice"),
    ]);
    expect(routesOf(signup)).toEqual([]);

    expect(yield* signup.send(acceptance, { reply: fresh.id })).toBe(200);
    const owner = yield* signup.reservedUser;
    expect(userRows(signup, owner)).toStrictEqual(oneUser);
    expect(routesOf(signup)).toStrictEqual([established(owner)]);
  })
);

it.live("sends a caller at most six invitations a day", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const hello = signup.send(textOf("hola"));

    expect(yield* Effect.replicateEffect(hello, 7)).toEqual([200, 200, 200, 200, 200, 200, 429]);
    yield* signup.advance(23 * hourMs);
    expect(yield* hello).toBe(429);
    expect(yield* signup.sent).toHaveLength(6);
    expect(yield* signup.send(textOf("hola"), { caller: "CO.Bob" })).toBe(200);
    yield* signup.advance(hourMs);
    expect(yield* hello).toBe(200);
  })
);

it.live("stops inviting once every caller together used the shared send window", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    signup.directory.rows(
      "WITH RECURSIVE n(i) AS(VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<999) INSERT INTO bootstrap_admissions(scope,expires_at_ms) SELECT 'whatsapp-sends',4102444800000 FROM n"
    );

    expect(yield* signup.send(textOf("hola"))).toBe(200);
    expect(yield* signup.send(textOf("hola"), { caller: "CO.Bob" })).toBe(429);
    expect(yield* signup.sent).toMatchObject([invitationTo("CO.Alice")]);
  })
);

it.live.each([
  { delivery: "uncertain", control: "/kapso-outage", statuses: [503, 200] },
  { delivery: "rejected", control: "/kapso-reject", statuses: [200, 409] },
])("never sends an invitation again once its delivery was $delivery", ({ control, statuses }) =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    yield* signup.control(control);
    const hello = yield* signup.compose(textOf("hola"));

    expect([yield* signup.deliver(hello), yield* signup.deliver(hello)]).toEqual(statuses);
    expect(yield* signup.sent).toMatchObject([]);
    expect(routesOf(signup)).toEqual([]);
  })
);

it.live("removes an expired exchange with its sends when another caller writes", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    yield* signup.send(textOf("hola"));
    yield* signup.advance(dayMs - 4000);

    const callers = (): Rows =>
      signup.directory.rows(
        "SELECT (SELECT group_concat(bsuid) FROM whatsapp_consent_exchanges) AS exchanges,(SELECT group_concat(bsuid) FROM whatsapp_consent_sends) AS sends"
      );

    yield* signup.send(textOf("hola"), { caller: "CO.Bob" });
    expect(callers()).toEqual([{ exchanges: "CO.Alice,CO.Bob", sends: "CO.Alice,CO.Bob" }]);
    yield* signup.send(textOf("hola"), { caller: "CO.Bob" });
    expect(callers()).toEqual([{ exchanges: "CO.Bob", sends: "CO.Bob,CO.Bob" }]);
  })
);

it.live(
  "creates one User with a trial, a ConsentRecord and one welcome from the tapped button",
  () =>
    Effect.gen(function* () {
      const signup = yield* openSignup();
      const { id, tap } = yield* signup.invited;
      expect(yield* signup.deliver(tap)).toBe(200);
      const user = yield* signup.reservedUser;
      const store = signup.user(user);

      expect(routesOf(signup)).toEqual([established(user)]);
      expect(
        store.rows(
          "SELECT id,whatsapp_portfolio_id AS portfolio,whatsapp_bsuid AS caller,whatsapp_endpoint AS endpoint,whatsapp_phone AS phone,trial_ends_at_ms-trial_started_at_ms AS trial,trial_started_at_ms AS started FROM users"
        )
      ).toEqual([
        {
          id: user,
          portfolio: "123456789012345",
          caller: "CO.Alice",
          endpoint: "123456789012345",
          phone: "+573001234567",
          trial: 168 * hourMs,
          started: yield* Clock.currentTimeMillis,
        },
      ]);
      expect(
        store.rows(
          "SELECT user_id AS user,record_type AS type,json_extract(disclosure_json,'$.revision') AS revision,disclosure_message_id AS invitation,decision_message_id AS decision FROM consent_history"
        )
      ).toEqual([
        {
          user,
          type: "processing_grant",
          revision: disclosure.revision,
          invitation: id,
          decision: tap.message,
        },
      ]);
      expect(
        store.rows(
          "SELECT (SELECT count(*) FROM provider_credentials) AS providers,(SELECT count(*) FROM backup_recovery_credentials) AS recoveries,(SELECT count(*) FROM transactions) AS transactions"
        )
      ).toEqual([{ providers: 0, recoveries: 0, transactions: 0 }]);

      yield* store.alarm;
      expect(yield* welcomesSent(signup)).toMatchObject([{ recipient: "CO.Alice", buttons: [] }]);

      expect(yield* signup.deliver(tap)).toBe(200);
      expect(yield* signup.send(acceptance, { reply: id })).toBe(200);
      expect(yield* signup.sent).toHaveLength(2);
      expect(userRows(signup, user)).toEqual(oneUser);
      expect(routesOf(signup)).toEqual([established(user)]);
      expect(yield* signup.send(textOf("almuerzo 25 mil"))).toBe(202);
    })
);

it.live(
  "ID-06 invites a caller who taps someone else's invitation and keeps it for its recipient",
  () =>
    Effect.gen(function* () {
      const signup = yield* openSignup();
      const { id, tap } = yield* signup.invited;
      const stolen = { reply: id, caller: "CO.Bob" };

      expect(yield* signup.send(acceptance, stolen)).toBe(200);
      expect(yield* signup.send(acceptance, stolen)).toBe(200);
      expect((yield* signup.sent).slice(1)).toMatchObject([
        invitationTo("CO.Bob"),
        invitationTo("CO.Bob"),
      ]);
      expect(routesOf(signup)).toEqual([]);

      expect(yield* signup.deliver({ ...tap, occurredMs: yield* Clock.currentTimeMillis })).toBe(
        200
      );
      expect(signup.directory.rows("SELECT bsuid,established FROM whatsapp_routes")).toEqual([
        { bsuid: "CO.Alice", established: 1 },
      ]);
      const owner = yield* signup.reservedUser;
      expect(userRows(signup, owner)).toStrictEqual(oneUser);
      expect(routesOf(signup)).toStrictEqual([established(owner)]);
    })
);

it.live.each([
  {
    reason: "disclosure revision changed",
    change: "disclosure_json=json_set(disclosure_json,'$.revision','earlier')",
  },
  {
    reason: "disclosure text drifted",
    change: "disclosure_json=json_set(disclosure_json,'$.text','earlier')",
  },
  { reason: "exchange expired", change: "expires_at_ms=created_at_ms" },
])("asks again when the $reason before the tap", ({ change }) =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { id } = yield* signup.invited;
    signup.directory.rows("UPDATE whatsapp_consent_exchanges SET " + change);

    expect(yield* signup.send(acceptance, { reply: id })).toBe(200);
    expect(yield* signup.sent).toMatchObject([invitationTo("CO.Alice"), invitationTo("CO.Alice")]);
    expect(consentRows(signup)).toEqual([{ exchanges: 1, sends: 1, routes: 0 }]);

    const reply = (yield* signup.sent)[1]?.id ?? "";
    expect(yield* signup.send(acceptance, { reply })).toBe(200);
    expect(userRows(signup, yield* signup.reservedUser)).toEqual(oneUser);
  })
);

it.live("refuses messages written before the exchange expired but delivered afterwards", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { id } = yield* signup.invited;
    yield* signup.advance(dayMs - hourMs);
    const tap = yield* signup.compose(acceptance, { reply: id });
    const text = yield* signup.compose(textOf("hola"));
    yield* signup.advance(hourMs);

    expect([yield* signup.deliver(tap), yield* signup.deliver(text)]).toEqual([409, 409]);
    expect(yield* signup.sent).toHaveLength(1);
    expect(routesOf(signup)).toEqual([]);
  })
);

it.live("records the first expense sentence as the User's first Transaction", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { user } = yield* signup.signedUp;
    const occurredAt = DateTime.formatIso(yield* DateTime.now);

    const payload = {
      direction: "outflow",
      money: { amount: "25000", currency: "COP" },
      occurredAt,
      notes: "Almuerzo",
    };

    yield* signup.control("/tools", {
      method: "POST",
      body: json([{ name: "transactions__createTransaction", arguments: json({ payload }) }]),
    });

    expect(yield* signup.send(textOf("almuerzo 25 mil"))).toBe(202);
    yield* signup.user(user).alarm;
    yield* signup.user(user).settled;
    expect(
      signup.user(user).rows("SELECT amount,currency,direction,notes FROM transactions")
    ).toEqual([{ amount: "25000", currency: "COP", direction: "outflow", notes: "Almuerzo" }]);
  })
);

it.live("completes a tap once by redelivery after each write of the signup failed", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { tap } = yield* signup.invited;

    yield* Effect.forEach(
      ["INSERT ON whatsapp_routes", "UPDATE OF decision ON whatsapp_consent_exchanges"],
      Effect.fnUntraced(function* (event) {
        expect(yield* during(signup, directoryFault(event), signup.deliver(tap)), event).toBe(503);
        expect(routesOf(signup), event).toEqual([]);
      })
    );

    const commit = directoryFault("UPDATE OF committed ON whatsapp_routes");
    expect(yield* during(signup, commit, signup.deliver(tap))).toBe(503);
    const user = yield* signup.reservedUser;

    yield* Effect.forEach(
      [
        lifetime,
        userFault({ user, event: "INSERT ON consent_history" }),
        userFault({ user, event: "INSERT ON whatsapp_notices" }),
      ],
      Effect.fnUntraced(function* (fault) {
        expect(yield* during(signup, fault, signup.deliver(tap)), fault.event).toBe(503);
        expect(userRows(signup, user), fault.event).toEqual(noUser);
        expect(routesOf(signup), fault.event).toEqual([
          { user, committed: 1, confirmed: 0, established: 0 },
        ]);
      })
    );

    expect(yield* signup.deliver(tap)).toBe(200);
    expect(yield* signup.deliver(tap)).toBe(200);
    expect(routesOf(signup)).toEqual([established(user)]);
    expect(userRows(signup, user)).toEqual(oneUser);
    yield* signup.user(user).alarm;
    expect(yield* welcomesSent(signup)).toHaveLength(1);
    expect(yield* signup.sent).toHaveLength(2);
  })
);

const confirmation = directoryFault("UPDATE OF confirmed ON whatsapp_routes");

it.live("keeps the User that a redelivered tap created while the first tap was waiting", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { tap } = yield* signup.invited;
    const statuses: Array<number> = [];

    yield* overtaken(
      signup,
      Effect.map(during(signup, confirmation, signup.deliver(tap)), (status) =>
        statuses.push(status)
      )
    );
    statuses.push(yield* signup.deliver(tap));

    expect(statuses).toEqual([503, 200]);
    const user = yield* signup.reservedUser;
    expect(routesOf(signup)).toEqual([established(user)]);
    expect(userRows(signup, user)).toEqual(oneUser);
  })
);

it.live.each([
  { next: "almuerzo 25 mil", consents: 1, replies: [] },
  {
    next: "No acepto",
    consents: 2,
    replies: [withdrawalReply],
  },
])("connects «$next» to the User whose creation reply was lost", ({ next, consents, replies }) =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { tap } = yield* signup.invited;
    expect(yield* during(signup, confirmation, signup.deliver(tap))).toBe(503);
    const user = yield* signup.reservedUser;
    expect(userRows(signup, user)).toEqual(oneUser);

    const message = yield* signup.compose(textOf(next));
    expect(yield* signup.deliver(message)).toBe(202);
    expect(yield* signup.deliver(message)).toBe(202);
    expect(routesOf(signup)).toEqual([established(user)]);
    expect(userRows(signup, user)).toMatchObject([{ users: 1, consents }]);
    expect(yield* signup.sent).toMatchObject([invitationTo("CO.Alice"), ...replies]);
  })
);

it.live("creates no User for a caller who refuses after a failed «Acepto», not even later", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { user } = yield* failedCommit(signup);

    const [reserved] = signup.directory.rows(
      "SELECT json_object('user',user_id,'caller',json_object('portfolio',portfolio,'bsuid',bsuid,'endpoint',endpoint),'phoneNumber',NULL,'consent',json_object('exchange',id,'disclosure',disclosure_json,'disclosureMessage',disclosure_message,'decisionMessage',decision_message,'decidedAt',decided_at_ms,'receivedAt',decision_received_at_ms)) AS body FROM whatsapp_consent_exchanges"
    );

    const body = yield* Schema.decodeUnknownEffect(Schema.String)(reserved?.["body"]);
    const refusal = yield* signup.compose(textOf("No acepto"));

    expect(yield* signup.deliver(refusal)).toBe(200);
    expect(yield* signup.deliver(refusal)).toBe(200);
    expect(yield* signup.sent).toMatchObject([invitationTo("CO.Alice"), refusalReply]);
    expect(consentRows(signup)).toEqual([{ exchanges: 0, sends: 0, routes: 0 }]);

    const store = yield* userStoreOf(signup.runtime)(user);
    const late = yield* native(() => store.fetch(localSignupUrl, { method: "POST", body }));
    expect(late.status).toBe(409);
    expect(userRows(signup, user)).toEqual(noUser);
  })
);

it.live("retries a failed commit by alarm, later each time, until the User has its route", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { user } = yield* failedCommit(signup);

    const failRetry = Effect.fn(function* (fault: Parameters<typeof during>[1]) {
      yield* during(signup, fault, signup.directory.alarm);
      const retry = retryOf(signup);
      expect(retry.at).toBeGreaterThan(yield* Clock.currentTimeMillis);
      expect(yield* signup.directory.scheduledAlarm).toEqual(Option.some(retry.at));

      return retry.attempts;
    });

    yield* reachRetry(signup);
    expect(yield* failRetry(userFault({ user, event: "INSERT ON consent_history" }))).toBe(1);
    expect(userRows(signup, user)).toEqual(noUser);
    yield* signup.directory.alarm;
    expect(userRows(signup, user)).toEqual(noUser);

    yield* signup.advance(dayMs);
    expect(yield* failRetry(confirmation)).toBe(2);
    expect(userRows(signup, user)).toEqual(oneUser);

    yield* reachRetry(signup);
    yield* signup.directory.alarm;
    expect(routesOf(signup)).toEqual([established(user)]);
    expect(userRows(signup, user)).toEqual(oneUser);
  })
);

it.live("releases a reservation whose disclosure changed and asks the caller again", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { tap, user } = yield* failedCommit(signup);
    changeDisclosure(signup);

    expect(yield* signup.deliver(tap)).toBe(200);
    expect(yield* signup.sent).toMatchObject([invitationTo("CO.Alice"), invitationTo("CO.Alice")]);
    expect(consentRows(signup)).toEqual([{ exchanges: 1, sends: 1, routes: 0 }]);
    expect(userRows(signup, user)).toEqual(noUser);
  })
);

it.live("releases by alarm a reservation whose disclosure changed", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { user } = yield* failedCommit(signup);
    changeDisclosure(signup);
    yield* reachRetry(signup);
    yield* signup.directory.alarm;

    expect(consentRows(signup)).toEqual([{ exchanges: 0, sends: 0, routes: 0 }]);
    expect(userRows(signup, user)).toEqual(noUser);
  })
);

it.live("establishes by alarm the route of a User created before the disclosure changed", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { tap } = yield* signup.invited;
    yield* during(signup, confirmation, signup.deliver(tap));
    const user = yield* signup.reservedUser;
    changeDisclosure(signup);
    yield* reachRetry(signup);
    yield* signup.directory.alarm;

    expect(routesOf(signup)).toEqual([established(user)]);
    expect(userRows(signup, user)).toEqual(oneUser);
  })
);

it.live("keeps and defers a committed route whose accepted exchange disappeared", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { user } = yield* failedCommit(signup);
    signup.directory.rows("DELETE FROM whatsapp_consent_exchanges");
    yield* reachRetry(signup);
    yield* signup.directory.alarm;

    expect(routesOf(signup)).toEqual([{ user, committed: 1, confirmed: 0, established: 0 }]);
    expect(retryOf(signup).attempts).toBe(1);
    expect(retryOf(signup).at).toBeGreaterThan(yield* Clock.currentTimeMillis);
  })
);

it.live.each([
  {
    recovery: "redelivery",
    recover: ({ deliver }: Signup, tap: Inbound): Recovery => Effect.asSome(deliver(tap)),
    answer: Option.some(200),
  },
  {
    recovery: "alarm",
    recover: ({ directory }: Signup): Recovery => Effect.as(directory.alarm, Option.none<number>()),
    answer: Option.none(),
  },
])(
  "holds the welcome until the Directory recovers by $recovery, even past the exchange's expiry",
  ({ recover, answer }) =>
    Effect.gen(function* () {
      const signup = yield* openSignup();
      const { id } = yield* signup.invited;
      yield* signup.advance(2 * hourMs);
      const tap = yield* signup.compose(acceptance, { reply: id });
      const route = directoryFault("UPDATE OF established ON whatsapp_routes");

      expect(yield* during(signup, route, signup.deliver(tap))).toBe(200);
      const user = yield* signup.reservedUser;
      yield* signup.user(user).alarm;
      expect(routesOf(signup)).toEqual([{ user, committed: 1, confirmed: 1, established: 0 }]);
      expect(yield* signup.sent).toHaveLength(1);

      yield* signup.advance(23 * hourMs);

      expect(yield* recover(signup, tap)).toEqual(answer);

      expect(routesOf(signup)).toEqual([established(user)]);
      yield* signup.user(user).alarm;
      yield* signup.user(user).alarm;
      expect(yield* welcomesSent(signup)).toHaveLength(1);
      expect(yield* signup.sent).toHaveLength(2);
      expect(yield* signup.send(textOf("almuerzo 25 mil"))).toBe(202);
      expect(userRows(signup, user)).toEqual(oneUser);
    })
);

it.live("never sends a welcome again once its send started", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup();
    const { user } = yield* signup.signedUp;
    const store = signup.user(user);
    yield* during(
      signup,
      userFault({ user, event: "UPDATE OF outcome ON whatsapp_notices" }),
      store.alarm
    );
    expect(yield* welcomesSent(signup)).toHaveLength(1);

    yield* signup.advance(hourMs);
    yield* store.alarm;
    yield* signup.advance(hourMs);
    yield* store.alarm;
    expect(yield* welcomesSent(signup)).toHaveLength(1);
    expect(store.rows("SELECT outcome FROM whatsapp_notices WHERE kind='Welcome'")).toEqual([
      { outcome: "ambiguous" },
    ]);
  })
);

it.live.each([
  {
    event: "Processing Consent was withdrawn",
    outcome: null,
    sql: "INSERT INTO consent_history(user_id,record_type,grant_record_id,occurred_at_ms) SELECT user_id,'processing_withdrawal',id,occurred_at_ms+1 FROM consent_history",
  },
  {
    event: "erasure started",
    outcome: "withdrawn",
    sql: "INSERT INTO erasure_requests(id,user_id,state,requested_at_ms) SELECT 'erasure',id,'Draining',created_at_ms FROM users",
  },
])("does not send a due Notice after $event", ({ outcome, sql }) =>
  Effect.gen(function* () {
    const signup = yield* openSignup({ userSchema: "migrated" });
    const { user } = yield* signup.signedUp;
    signup.user(user).rows(sql);
    yield* signup.user(user).alarm;

    expect(yield* signup.sent).toHaveLength(1);
    expect(
      signup.user(user).rows("SELECT outcome FROM whatsapp_notices WHERE kind='Welcome'")
    ).toEqual([{ outcome }]);
  })
);

it.live(
  "removes an expired WhatsApp connection with its phone evidence unless it is attached",
  () =>
    Effect.gen(function* () {
      const signup = yield* openSignup();
      const { user } = yield* signup.signedUp;
      const store = signup.user(user);
      store.rows(
        "INSERT INTO whatsapp_connections(user_id,session_id,code_digest,expires_at_ms,exchange_id,portfolio,bsuid,endpoint,phone_suffix,disclosure_json,decision_message) VALUES(?,'session',?,?,'exchange','portfolio','CO.Alice','endpoint','4567','{}','decision')",
        user,
        "a".repeat(64),
        yield* Clock.currentTimeMillis
      );
      yield* signup.advance(2 * hourMs);
      yield* store.alarm;
      const connections = "SELECT phone_suffix FROM whatsapp_connections";
      expect(store.rows(connections)).toEqual([{ phone_suffix: "4567" }]);

      store.rows(
        "UPDATE users SET whatsapp_portfolio_id=NULL,whatsapp_bsuid=NULL,whatsapp_endpoint=NULL,whatsapp_verified_at_ms=NULL"
      );
      yield* store.alarm;
      expect(store.rows(connections)).toEqual([]);
    })
);

it.live("erases a User's accepted exchange and sends and keeps another caller's", () =>
  Effect.gen(function* () {
    const signup = yield* openSignup({ userSchema: "migrated" });
    const { user } = yield* signup.signedUp;
    expect(yield* signup.send(textOf("Conectar WhatsApp " + "A".repeat(26)))).toBe(200);
    yield* signup.send(textOf("hola"), { caller: "CO.Bob" });

    expect((yield* eraseFromDirectory(signup.runtime, user)).status).toBe(200);
    expect(
      signup.directory.rows(
        "SELECT bsuid FROM whatsapp_consent_exchanges UNION ALL SELECT bsuid FROM whatsapp_consent_sends"
      )
    ).toEqual([{ bsuid: "CO.Bob" }, { bsuid: "CO.Bob" }]);
  })
);

const noRoute = (signup: Signup): void => {
  expect(routesOf(signup)).toEqual([]);
};

const forgotten = (signup: Signup): void => {
  expect(consentRows(signup)).toEqual([{ exchanges: 0, sends: 0, routes: 0 }]);
};

const histories = await fc.sample(
  fc.record({
    decision: fc.constantFrom("decline", "expire", "grant"),
    copies: fc.integer({ min: 1, max: 3 }),
    delay: fc.integer({ min: 1, max: 1800 }),
  }),
  { seed: 2808, numRuns: 12 }
);

it.live.each(histories)(
  "retains only authorized history on $decision with $copies deliveries after $delay seconds",
  ({ decision, copies, delay }) =>
    Effect.gen(function* () {
      const signup = yield* openSignup();
      const { tap } = yield* signup.invited;
      yield* signup.advance(delay * 1000);

      if (decision === "expire") {
        yield* signup.advance(dayMs);
        yield* Effect.replicateEffect(signup.deliver(tap), copies);
        noRoute(signup);

        return;
      }

      const refusal = yield* signup.compose(textOf("No acepto"));

      if (decision === "decline") {
        yield* Effect.replicateEffect(signup.deliver(refusal), copies);
        forgotten(signup);
        yield* signup.deliver(tap);
        noRoute(signup);

        return;
      }

      yield* signup.deliver(tap);
      const user = yield* signup.reservedUser;
      expect(userRows(signup, user)).toEqual(oneUser);
      yield* signup.advance(2000);
      const withdrawal = yield* signup.compose(textOf("No acepto"));
      yield* Effect.replicateEffect(signup.deliver(withdrawal), copies);
      yield* signup.deliver(tap);
      expect(userRows(signup, user)).toMatchObject([{ users: 1, consents: 2 }]);
      expect(signup.user(user).rows("SELECT id FROM hosted_turns")).toEqual([]);
    })
);
