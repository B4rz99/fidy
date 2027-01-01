import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { type InProcessUser, at, openUsers } from "~/insights/in-process-user.test-fixture";
import { alice } from "~/test-support/financial-user-store.test-fixture";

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
  "Retiraste tu autorización. No trataré datos nuevos ni responderé por este chat. Tu cuenta y tus datos siguen guardados. Para autorizarme de nuevo o eliminar tu cuenta, entra a https://app.fidyapp.com/settings/privacy";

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
