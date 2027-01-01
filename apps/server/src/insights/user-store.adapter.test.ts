import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";
import { DisclosureSnapshot } from "~/consent/declarations";
import { whatsappSignupDisclosure } from "~/consent/operations";
import { IanaTimeZone } from "~/kernel/context.pure";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { newId } from "~/secret-material/secret-material";
import { alice, seed } from "~/test-support/financial-user-store.test-fixture";
import { chatWith, signedWebhook } from "~/test-support/signed-whatsapp.test-fixture";
import {
  native,
  nativeHostedPlatform,
  settledRows,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import { latestReminderOccurrence } from "./decisions.pure";

const caller = "CO.13491208655302741918";

const businessNumber = "123456789012345";

const secret = "callback-fixture-secret";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const Sends = Schema.Array(
  Schema.Struct({
    body: Schema.Struct({
      recipient: Schema.String,
      template: Schema.Struct({ name: Schema.String, components: Schema.Json }),
    }),
  })
);

const hostedUser = Effect.fn(function* (deployment: Readonly<Record<string, string>> = {}) {
  const runtime = yield* (yield* nativeHostedPlatform)(undefined, [], deployment);
  const { exec, directory, user, now } = yield* seed(runtime, alice);

  yield* exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES(?,?,'processing_grant',?,?)",
    newId(),
    alice.user,
    now,
    yield* Schema.encodeEffect(Schema.fromJsonString(DisclosureSnapshot))(
      whatsappSignupDisclosure()
    )
  );
  yield* exec(
    "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_verified_at_ms=?",
    businessNumber,
    caller,
    now
  );
  yield* native(() =>
    directory.exec(
      "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,established) VALUES(?,?,?,'proof',1)",
      businessNumber,
      caller,
      alice.user
    )
  );

  const provider = (yield* native(() =>
    runtime.getDurableObjectNamespace("CONTROL", "hosted-provider")
  )).getByName("provider");

  const signal = (path: string): Effect.Effect<number> =>
    native(() =>
      user
        .fetch(`https://fixture.invalid/${path}`, { method: "POST", body: "" })
        .then((reply) => reply.text().then(() => reply.status))
    );

  const replay = Effect.fn(function* (work: Readonly<{ kind: string; id: string }>) {
    const reply = yield* native(() =>
      user.fetch("https://coordinator/proactivity-work", {
        method: "POST",
        body: json({ version: 1, userId: alice.user, ...work }),
      })
    );

    yield* native(() => reply.text());

    return reply.status;
  });

  const grant = Effect.fn(function* (kind: string) {
    const id = newId();
    yield* exec(
      "INSERT INTO proactive_grants(user_id,kind,id,record_json) VALUES(?,?,?,'{}')",
      alice.user,
      kind,
      id
    );
    yield* exec("INSERT INTO reminder_channels VALUES(?1,?2,?3,?2)", id, businessNumber, caller);

    return id;
  });

  return {
    runtime,
    exec,
    user,
    provider,
    signal,
    replay,
    grant,
    say: (
      content: Readonly<{ text: string }> & Partial<Readonly<{ reply: string }>>
    ): Effect.Effect<number> =>
      chatWith(runtime, { ...content, caller, secret }).pipe(
        Effect.map(({ status }) => status),
        Effect.orDie
      ),
    sends: (atLeast: number): Effect.Effect<typeof Sends.Type> =>
      native(() =>
        provider
          .fetch(`https://fixture.invalid/kapso?recipient=${caller}&atLeast=${atLeast}`)
          .then((reply) => reply.json())
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Sends)), Effect.orDie),
  };
});

type HostedUser = Effect.Success<ReturnType<typeof hostedUser>>;

const optInThroughIngress = Effect.fn(function* (hosted: HostedUser) {
  const { runtime, user, provider, say } = hosted;
  yield* native(() => provider.fetch("https://fixture.invalid/kapso-accept"));
  expect(yield* say({ text: "Activar recordatorios" })).toBe(202);

  const [disclosure] = yield* settledRows(
    user,
    "SELECT correlation,provider_message_id AS id FROM whatsapp_deliveries WHERE family='disclosure' AND state='accepted'"
  );

  const id = String(disclosure?.id);

  const status = {
    phone_number_id: businessNumber,
    conversation: { business_scoped_user_id: caller },
    message: {
      id,
      kapso: {
        direction: "outbound",
        status: "delivered",
        statuses: [
          {
            id,
            status: "delivered",
            timestamp: String(Math.floor((yield* Clock.currentTimeMillis) / 1000)),
            recipient_user_id: caller,
            biz_opaque_callback_data: disclosure?.correlation,
          },
        ],
      },
    },
  };

  const received = yield* signedWebhook(runtime, new TextEncoder().encode(json(status)), {
    secret,
    event: "whatsapp.message.delivered",
  });

  expect(received.status).toBe(200);
  yield* settledRows(user, "SELECT 1 FROM whatsapp_deliveries WHERE state='delivered'");
  expect(yield* say({ text: "Sí", reply: id })).toBe(200);
});

const daily = {
  cadence: { kind: "daily" },
  timeZone: IanaTimeZone.make("America/Bogota"),
} as const;

const lastReminder = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const hour = now.pipe(DateTime.setZoneNamedUnsafe(daily.timeZone), DateTime.getPart("hour"));
  const timing = { hour: hour === 17 || hour === 18 ? 12 : 18, minute: 0 };

  return { timing, due: latestReminderOccurrence({ ...daily, timing, atOrBefore: now }) };
});

const dayMs = 86_400_000;

const minuteMs = 60_000;

const uncertainReminder = Effect.gen(function* () {
  const hosted = yield* hostedUser();
  const { runtime, exec, user, signal, replay, sends } = hosted;
  yield* optInThroughIngress(hosted);
  const { timing, due } = yield* lastReminder;
  yield* signal(`set-opportunity-clock?now=${due.epochMilliseconds + minuteMs}`);
  yield* exec(
    "UPDATE reminder_schedules SET next_at_ms=?,snapshot_json=json_set(snapshot_json,'$.timing.hour',?,'$.nextScheduledAt',?)",
    due.epochMilliseconds,
    timing.hour,
    DateTime.formatIso(due)
  );
  const owner = yield* userStoreOf(runtime)(alice.user);
  yield* native(() => owner.fetch(ownerCheckUrl, { method: "POST" }));

  const [delivery] = yield* settledRows(
    user,
    "SELECT d.id,d.deadline_ms FROM reminder_deliveries d JOIN whatsapp_deliveries w ON w.operation_id=d.id WHERE w.state='ambiguous'"
  );

  expect(delivery?.deadline_ms).toBe(due.epochMilliseconds + dayMs);
  const work = { kind: "proactivity-delivery", id: String(delivery?.id) };
  expect(yield* replay(work)).toBe(200);
  yield* exec("UPDATE proactive_grants SET revoked_at_ms=?", due.epochMilliseconds);
  expect(yield* replay(work)).toBe(200);

  const [, reminder, ...others] = yield* sends(2);
  expect(reminder?.body).toMatchObject({ recipient: caller, template: { name: "fidy_reminder" } });
  expect(json(reminder)).toContain("Recuerda registrar tus movimientos manuales");
  expect(others).toEqual([]);
});

const context = { version: 1, enabled: true, serviceMarket: "CO", locale: "es-CO" };

const due = "2026-10-14T23:00:00.000Z";

const revokedBeforeSend = Effect.gen(function* () {
  const { exec, user, signal, replay, grant, sends } = yield* hostedUser();
  const id = newId();

  yield* exec(
    "INSERT INTO reminder_schedules(user_id,id,revision,snapshot_json,next_at_ms,grant_id) VALUES(?,?,1,?,?,?)",
    alice.user,
    id,
    json({
      ...daily,
      ...context,
      id,
      timing: { hour: 18, minute: 0 },
      nextScheduledAt: due,
    }),
    Date.parse(due),
    yield* grant("manual-entry-reminder")
  );
  yield* exec(
    "CREATE TRIGGER keep_from_queue AFTER INSERT ON reminder_deliveries BEGIN UPDATE reminder_deliveries SET offer_ms=NEW.deadline_ms WHERE id=NEW.id; END"
  );
  yield* exec(
    "CREATE TRIGGER revoke_when_reserved AFTER UPDATE OF spend_ready ON reminder_deliveries BEGIN UPDATE proactive_grants SET revoked_at_ms=1; END"
  );
  const now = Date.parse(due) + minuteMs;
  yield* signal("hold-alarm");
  yield* signal(`set-opportunity-clock?now=${now}`);
  yield* signal(`clocked-alarm?now=${now}`);
  const delivery = yield* settledRows(user, "SELECT id FROM reminder_deliveries");

  expect(yield* replay({ kind: "proactivity-delivery", id: String(delivery[0]?.id) })).toBe(503);
  expect(
    yield* exec(
      "SELECT w.state,w.route_ready,g.revoked_at_ms FROM whatsapp_deliveries w JOIN reminder_deliveries d ON d.id=w.operation_id JOIN proactive_grants g ON g.id=d.grant_id"
    )
  ).toEqual([{ state: "staged", route_ready: 1, revoked_at_ms: 1 }]);
  expect(yield* sends(0)).toEqual([]);
});

const sunday = "2023-11-19T23:00:00.000Z";

const weeklySummary = Effect.gen(function* () {
  const { exec, user, signal, grant, sends } = yield* hostedUser({
    PROACTIVITY_ENABLED: "disabled",
    WEEKLY_SUMMARY_ENABLED: "enabled",
  });

  const id = newId();
  yield* exec(
    "INSERT INTO weekly_schedules(user_id,id,revision,grant_id,snapshot_json,next_ms) VALUES(?,?,1,?,?,?)",
    alice.user,
    id,
    yield* grant("weekly-summary"),
    json({
      ...context,
      id,
      timeZone: "America/Bogota",
      timing: { weekday: 0, hour: 18, minute: 0 },
      nextScheduledAt: sunday,
    }),
    Date.parse(sunday)
  );
  const now = Date.parse(sunday) + minuteMs;
  yield* signal("hold-alarm");
  yield* signal(`set-opportunity-clock?now=${now}`);
  yield* signal(`clocked-alarm?now=${now}`);
  yield* settledRows(user, "SELECT 1 FROM whatsapp_deliveries WHERE state='ambiguous'");

  const [summary, ...others] = yield* sends(1);
  expect(summary?.body).toMatchObject({
    recipient: caller,
    template: { name: "fidy_weekly_summary" },
  });
  expect(json(summary)).toContain("salidas 9007199254740993,15");
  expect(others).toEqual([]);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "sends one due reminder after a signed opt-in and never resends an uncertain one",
    () => uncertainReminder
  );

  test.effect(
    "sends nothing when Consent ends between reservation and send",
    () => revokedBeforeSend
  );

  test.effect("sends the weekly summary while other reminders are disabled", () => weeklySummary);
});
