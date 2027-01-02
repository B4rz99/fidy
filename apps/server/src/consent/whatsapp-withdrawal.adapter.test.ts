import { it } from "@effect/vitest";
import { Clock, Effect, Option, Schema } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { whatsappSignupDisclosure } from "./operations";
import { type InProcessUser, at, openUsers } from "~/insights/in-process-user.test-fixture";
import { alice, bob } from "~/test-support/financial-user-store.test-fixture";

const signedUpAt = "2026-10-14T15:00:00.000Z";

const later = "2026-10-14T15:05:00.000Z";

const accepted = 202;

const userActionRequired = 403;

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(signedUpAt) }));

afterEach(() => vi.useRealTimers());

const openUser = Effect.gen(function* () {
  const join = yield* openUsers();
  const user = yield* join(alice);
  yield* at(later);

  return user;
}).pipe(Effect.orDie);

const withdrawals = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.sql(
    "SELECT decision_message_id AS message,occurred_at_ms AS at FROM consent_history WHERE record_type='processing_withdrawal'"
  );

const turns = (user: InProcessUser): number => user.sql("SELECT 1 FROM hosted_turns").length;

const confirmation =
  "Retiraste tu autorización. No trataré datos nuevos ni responderé por este chat. Si no vuelves a autorizar antes del 13 de noviembre, eliminamos tu cuenta. Para autorizarme de nuevo o eliminarla ya, entra a app.fidyapp.com/settings/privacy";

it.live.each(["No acepto", " no  ACEPTO. ", "No autorizo"])(
  "withdraws Consent once when an existing User writes %j",
  (text) =>
    Effect.gen(function* () {
      const user = yield* openUser;

      expect(yield* user.say(text, "wamid.refusal")).toBe(accepted);
      expect(yield* user.say(text, "wamid.refusal")).toBe(accepted);

      expect(withdrawals(user)).toEqual([{ message: "wamid.refusal", at: Date.parse(later) }]);
      expect(user.sent("text").map((message) => message.text)).toEqual([confirmation]);
      expect(turns(user)).toBe(0);
      expect(yield* user.say("almuerzo 25 mil")).toBe(userActionRequired);
      expect((yield* user.call("GET", "/web/consent")).body).toMatchObject({ status: "Revoked" });
    })
);

it.live.each(["No", "Rechazo", "No acepto pagar 20 mil"])(
  "treats %j from an existing User as an ordinary message",
  (text) =>
    Effect.gen(function* () {
      const user = yield* openUser;
      yield* user.say(text);

      expect(withdrawals(user)).toEqual([]);
      expect(turns(user)).toBe(1);
    })
);

it.live("ignores a refusal older than the latest acceptance", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    yield* user.say("No acepto", "wamid.first");
    yield* at("2026-10-14T15:10:00.000Z");
    yield* user.renew;
    yield* user.say("No acepto", "wamid.first");
    yield* at("2026-10-14T15:09:00.000Z");
    yield* user.say("No acepto", "wamid.delayed");

    expect(withdrawals(user)).toHaveLength(1);

    yield* at("2026-10-14T15:11:00.000Z");
    yield* user.say("No acepto", "wamid.second");

    expect(withdrawals(user)).toHaveLength(2);
  })
);

it.live("does not take the refusal of another question as a withdrawal", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    yield* user.say("Activar recordatorios");
    yield* user.work;
    const offer = user.last("fidy_reminder");
    yield* user.delivered(offer);
    yield* user.say("No acepto");
    yield* user.reply("No acepto", offer);

    expect(withdrawals(user)).toEqual([]);
  })
);

it.live("answers a pending confirmation before it withdraws Consent", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    yield* user.say("Olvida mi alquiler");
    user.sql(
      "INSERT INTO hosted_confirmations(issued_turn,operation,input_json,command,effect,revision,expires_ms) SELECT id,'memory.forget','{}','CONFIRMAR','Olvidar','1',? FROM hosted_turns",
      Date.parse("2026-10-14T15:15:00.000Z")
    );
    yield* user.say("No acepto");
    expect(withdrawals(user)).toEqual([]);

    yield* at("2026-10-14T15:15:00.000Z");
    yield* user.say("No acepto");
    expect(withdrawals(user)).toHaveLength(1);
  })
);

it.live("withdraws through the button of the disclosure the User accepted", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.sql(
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_message_id) VALUES('connected',?,'whatsapp_grant',?,'wamid.disclosure')",
      user.id,
      Date.parse(signedUpAt)
    );
    yield* user.say("Activar recordatorios");
    yield* user.reply("No acepto", { id: "wamid.disclosure", to: "", kind: "text", text: "" });

    expect(withdrawals(user)).toHaveLength(1);
  })
);

it.live("records nothing once Erasure starts", () =>
  Effect.gen(function* () {
    const user = yield* openUser;
    user.sql(
      "INSERT INTO erasure_requests(id,user_id,state) VALUES('erase',?,'Draining')",
      user.id
    );
    yield* user.say("No acepto");

    expect(withdrawals(user)).toEqual([]);
    expect(user.sent("text")).toEqual([]);
  })
);

const withdrawnAt = "2026-10-14T15:05:00.000Z";

const lastMoment = "2026-11-13T15:04:59.999Z";

const deadline = "2026-11-13T15:05:00.000Z";

const ruleReachedAt = "2026-11-02T10:00:00.000Z";

const ruleDeadline = "2026-12-02T10:00:00.000Z";

const renewedAt = "2026-11-10T15:00:00.000Z";

const withdrawnAgainAt = "2026-11-12T15:00:00.000Z";

const secondDeadline = "2026-12-12T15:00:00.000Z";

const openPair = Effect.gen(function* () {
  const join = yield* openUsers();
  const user = yield* join(alice);
  const other = yield* join(bob);
  yield* at(withdrawnAt);

  return { user, other };
}).pipe(Effect.orDie);

const Standing = Schema.Struct({
  status: Schema.String,
  decisionReference: Schema.optionalKey(Schema.String),
  withdrawal: Schema.NullOr(
    Schema.Struct({ reference: Schema.String, occurredAtMs: Schema.Int, erasesAtMs: Schema.Int })
  ),
});

const standingOf = Effect.fn(function* (user: InProcessUser) {
  const answer = yield* user.call("GET", "/web/consent");
  expect(answer.status).toBe(200);

  return yield* Schema.decodeUnknownEffect(Standing)(answer.body);
}, Effect.orDie);

const withdrawOnWeb = Effect.fn(function* (user: InProcessUser) {
  const { decisionReference } = yield* standingOf(user);

  const answer = yield* user.call("POST", "/web/consent/withdraw", {
    confirm: true,
    decisionReference,
  });

  expect(answer.status).toBe(200);

  return yield* Schema.decodeUnknownEffect(Standing)(answer.body);
}, Effect.orDie);

const freshRenewal = Effect.fn(function* (user: InProcessUser) {
  const { withdrawal } = yield* standingOf(user);
  const [grant] = user.sql("SELECT id FROM consent_history WHERE record_type='processing_grant'");
  user.sql(
    "UPDATE web_sessions SET created_at_ms=?1,fresh_until_ms=?1+600000,idle_expires_at_ms=?1+7776000000,hard_expires_at_ms=?1+7776000000",
    yield* Clock.currentTimeMillis
  );

  return {
    confirm: true,
    withdrawalReference: withdrawal?.reference,
    authorizationReference: grant?.["id"],
    disclosureSha256: whatsappSignupDisclosure().contentSha256,
  };
}, Effect.orDie);

const renewOnWeb = Effect.fn(function* (user: InProcessUser) {
  const renewal = yield* freshRenewal(user);

  return (yield* user.call("POST", "/web/consent/renew", renewal)).status;
}, Effect.orDie);

const erasures = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.sql("SELECT requested_at_ms AS at,session_id AS session FROM erasure_requests");

it.live.each([
  { from: "the web", withdraw: withdrawOnWeb },
  {
    from: "WhatsApp",
    withdraw: (user: InProcessUser): ReturnType<typeof withdrawOnWeb> =>
      user.say("No acepto").pipe(Effect.andThen(standingOf(user))),
  },
])("erases a User exactly 30 days after they withdraw from $from and nobody else", ({ withdraw }) =>
  Effect.gen(function* () {
    const { user, other } = yield* openPair;
    expect((yield* withdraw(user)).withdrawal).toMatchObject({
      occurredAtMs: Date.parse(withdrawnAt),
      erasesAtMs: Date.parse(deadline),
    });
    expect(yield* user.scheduled).toEqual(Option.some(Date.parse(deadline)));

    yield* at(lastMoment);
    expect(yield* user.alarm).toEqual(Option.some(Date.parse(deadline)));
    expect(erasures(user)).toEqual([]);
    expect((yield* standingOf(user)).status).toBe("Revoked");

    yield* at(deadline);
    yield* user.work;
    expect(erasures(user)).toEqual([{ at: Date.parse(deadline), session: null }]);
    expect((yield* user.call("GET", "/web/consent")).status).toBe(401);
    expect(erasures(other)).toEqual([]);
    expect((yield* standingOf(other)).status).toBe("Granted");
  })
);

it.live("erases a withdrawal from before the rule 30 days after the rule reached its store", () =>
  Effect.gen(function* () {
    const { user } = yield* openPair;
    yield* withdrawOnWeb(user);
    user.sql("DROP TRIGGER credential_consent_immutable");
    user.sql(
      "UPDATE consent_history SET erasure_from_ms=? WHERE record_type='processing_withdrawal'",
      Date.parse(ruleReachedAt)
    );

    expect((yield* standingOf(user)).withdrawal).toMatchObject({
      occurredAtMs: Date.parse(withdrawnAt),
      erasesAtMs: Date.parse(ruleDeadline),
    });

    yield* at(deadline);
    yield* user.work;
    expect(erasures(user)).toEqual([]);

    yield* at(ruleDeadline);
    yield* user.work;
    expect(erasures(user)).toEqual([{ at: Date.parse(ruleDeadline), session: null }]);
  })
);

it.live("keeps one ErasureRequest when the alarm runs again after the deadline", () =>
  Effect.gen(function* () {
    const { user } = yield* openPair;
    yield* withdrawOnWeb(user);
    yield* at(deadline);
    yield* user.work;
    const first = user.sql("SELECT id,requested_at_ms FROM erasure_requests");
    expect(first).toHaveLength(1);
    expect(user.sql("SELECT handoff_due_ms AS due FROM erasure_requests")).toEqual([{ due: null }]);

    yield* at("2026-11-13T15:05:30.000Z");
    yield* user.alarm;
    expect(yield* user.alarm).toEqual(Option.none());
    expect(user.sql("SELECT id,requested_at_ms FROM erasure_requests")).toEqual(first);
  })
);

it.live("leaves the ErasureRequest a User made before the deadline as it was", () =>
  Effect.gen(function* () {
    const { user } = yield* openPair;
    yield* withdrawOnWeb(user);
    user.sql(
      "INSERT INTO erasure_requests(id,user_id,state,requested_at_ms,session_id) VALUES('erase',?,'Draining',?,?)",
      user.id,
      Date.parse(withdrawnAt),
      alice.session
    );
    yield* at(deadline);
    yield* user.work;
    expect(erasures(user)).toEqual([{ at: Date.parse(withdrawnAt), session: alice.session }]);
  })
);

it.live("counts 30 days from the latest withdrawal once the User authorizes again", () =>
  Effect.gen(function* () {
    const { user } = yield* openPair;
    yield* withdrawOnWeb(user);
    yield* at(renewedAt);
    expect(yield* renewOnWeb(user)).toBe(200);
    yield* at(withdrawnAgainAt);
    expect((yield* withdrawOnWeb(user)).withdrawal?.erasesAtMs).toBe(Date.parse(secondDeadline));

    yield* at(deadline);
    yield* user.work;
    yield* at("2026-12-12T14:59:59.999Z");
    yield* user.alarm;
    expect(erasures(user)).toEqual([]);

    yield* at(secondDeadline);
    yield* user.work;
    expect(erasures(user)).toEqual([{ at: Date.parse(secondDeadline), session: null }]);
  })
);

it.live("keeps a User who authorizes again before the deadline", () =>
  Effect.gen(function* () {
    const { user } = yield* openPair;
    yield* withdrawOnWeb(user);
    yield* at(lastMoment);
    expect(yield* renewOnWeb(user)).toBe(200);
    yield* at(deadline);
    yield* user.work;
    expect(erasures(user)).toEqual([]);
    expect((yield* standingOf(user)).status).toBe("Granted");
  })
);

const meetDeadline = Effect.gen(function* () {
  const { user } = yield* openPair;
  yield* withdrawOnWeb(user);
  yield* at(deadline);
  const renewal = yield* freshRenewal(user);

  return { user, renew: user.call("POST", "/web/consent/renew", renewal) };
});

it.live("keeps the data when a renewal commits at the deadline before the alarm", () =>
  Effect.gen(function* () {
    const { user, renew } = yield* meetDeadline;
    expect((yield* renew).status).toBe(200);
    yield* user.alarm;
    expect(erasures(user)).toEqual([]);
    expect((yield* standingOf(user)).status).toBe("Granted");
  })
);

it.live("refuses a renewal once the alarm has started the erasure at the deadline", () =>
  Effect.gen(function* () {
    const { user, renew } = yield* meetDeadline;
    yield* user.alarm;
    expect(erasures(user)).toHaveLength(1);
    expect((yield* renew).status).toBe(401);
    expect(
      user.sql("SELECT 1 FROM consent_history WHERE record_type='processing_renewal'")
    ).toEqual([]);
  })
);
