import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Option, Schema, type Scope } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import {
  alice,
  bob,
  category,
  grantProcessingForJourney,
  makeNativeTransactionJourney,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import { inProcessUserPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { type InProcessUser, at, json, openUsers } from "./in-process-user.test-fixture";

const morning = "2026-10-14T15:00:00.000Z";

const evening = "2026-10-14T23:00:00.000Z";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(morning) }));

afterEach(() => vi.useRealTimers());

const openUser = (
  ...deployment: Parameters<typeof openUsers>
): Effect.Effect<InProcessUser, never, Scope.Scope> =>
  Effect.flatMap(openUsers(...deployment), (join) => join(alice)).pipe(Effect.orDie);

const uuid = (index: number): string =>
  `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const schedule = uuid(999);

const context = { serviceMarket: "CO", locale: "es-CO", timeZone: "America/Bogota" };

const insight = (
  index: number,
  scheduledAt = morning,
  lifecycleState = "pending"
): Schema.JsonObject => ({
  id: uuid(index),
  kind: "manual-entry-reminder",
  scheduleId: schedule,
  scheduleVersion: 1,
  ...context,
  scheduledAt,
  moneyGroups: [],
  lifecycleState,
});

const stored = (
  user: string,
  index: number,
  scheduledAt = morning
): readonly [string, string, string, string, number, string] => [
  "INSERT INTO insight_events(user_id,id,schedule_id,revision,scheduled_ms,event_json) VALUES(?1,?2,?3,1,?4,?5)",
  user,
  uuid(index),
  schedule,
  Date.parse(scheduledAt),
  json(insight(index, scheduledAt)),
];

const listed = (body: unknown): ReadonlyArray<string> =>
  Schema.decodeUnknownSync(
    Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })
  )(body).data.map(({ id }) => id);

const states = (user: InProcessUser): ReadonlyArray<unknown> =>
  user
    .sql(
      "SELECT json_extract(event_json,'$.lifecycleState') AS state FROM insight_events ORDER BY scheduled_ms,id"
    )
    .map(({ state }) => state);

const count = (user: InProcessUser, from: string): number =>
  user.sql(`SELECT 1 FROM ${from}`).length;

const idIn = (user: InProcessUser, table: string): string =>
  Schema.decodeUnknownSync(Schema.String)(user.sql(`SELECT id FROM ${table}`)[0]?.id);

it.live("lists pending Insights oldest first in pages of 64", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    const oldestFirst = Array.from({ length: 128 }, (_, index) => 500 - index);

    for (const index of oldestFirst.toReversed()) {
      const scheduled = DateTime.subtract(DateTime.makeUnsafe(morning), { seconds: index });
      user.sql(...stored(user.id, index, DateTime.formatIso(scheduled)));
    }

    const first = yield* user.call("GET", "/insights/pending");
    const next = /^<([^>]+)>; rel="next"$/u.exec(Option.getOrThrow(first.link))?.[1];
    const last = yield* user.call("GET", String(next));

    expect([listed(first.body), listed(last.body)]).toEqual([
      oldestFirst.slice(0, 64).map(uuid),
      oldestFirst.slice(64).map(uuid),
    ]);
    expect(last.link).toEqual(Option.none());
  })
);

it.live("hides another User's Insight and answers nothing that cannot be audited", () =>
  Effect.gen(function* () {
    const join = yield* openUsers();
    const user = yield* join(alice);
    const other = yield* join(bob);
    other.sql(...stored(other.id, 1));
    user.sql(...stored(user.id, 2));
    const foreign = `/insights/${uuid(1)}/read`;

    expect((yield* user.call("POST", foreign)).status).toBe(404);
    expect(user.sql("SELECT operation,outcome FROM audit_entries")).toEqual([
      { operation: "insights.markInsightRead", outcome: "not_found" },
    ]);
    user.sql(
      "CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'refused'); END"
    );

    const refused = [
      yield* user.call("POST", foreign),
      yield* user.call("GET", "/insights/pending"),
    ];

    expect(refused.map(({ status }) => status)).toEqual([503, 503]);
    expect(json(refused)).not.toMatch(/not_found|30000000/u);
    expect(states(other)).toEqual(["pending"]);
  })
);

it.live("keeps the exact evidence of one delivery and lets nothing leave dismissed", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    user.sql(...stored(user.id, 1));

    const evidence = {
      sentAt: "2026-10-14T14:59:58.765Z",
      channel: "whatsapp",
      provider: "kapso",
      providerMessageId: "wamid.exact",
    };

    const move = (
      target: string,
      ...body: ReadonlyArray<unknown>
    ): ReturnType<InProcessUser["call"]> =>
      user.call("POST", `/insights/${uuid(1)}/${target}`, ...body);

    expect(yield* move("delivered", evidence)).toMatchObject({
      status: 200,
      body: {
        data: {
          insight: insight(1, morning, "delivered"),
          deliveryAttempt: { ...evidence, insightEventId: uuid(1) },
        },
      },
    });
    expect(listed((yield* user.call("GET", "/insights/pending")).body)).toEqual([]);

    const other = { ...evidence, providerMessageId: "wamid.other" };
    expect((yield* move("delivered", other)).status).toBe(400);
    expect(
      user.sql("SELECT json_extract(receipt_json,'$.providerMessageId') AS id FROM insight_events")
    ).toEqual([{ id: "wamid.exact" }]);

    expect((yield* move("dismissed")).status).toBe(200);

    const refused = [
      yield* move("delivered", evidence),
      yield* move("read"),
      yield* move("dismissed"),
    ];

    expect(refused.map(({ status }) => status)).toEqual([400, 400, 400]);
    expect(states(user)).toEqual(["dismissed"]);
  })
);

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) =>
  test.effect("lets a PAT with read list Insights but not move them, until it is revoked", () =>
    Effect.gen(function* () {
      const db = yield* makeNativeTransactionJourney(undefined, inProcessUserPlatform);
      yield* grantProcessingForJourney(db);
      const token = `fin_abcdefgh_${"x".repeat(43)}`;
      const current = yield* Clock.currentTimeMillis;
      yield* native(() => db.exec(...stored(alice.user, 1)));
      yield* seedNativePAT({ db, userId: alice.user, token, scopes: ["read"], current });

      const call = (method: string, path: string): Effect.Effect<Response> =>
        native(() =>
          db.send(
            new Request(`https://api.fidyapp.com${path}`, {
              method,
              headers: { authorization: `Bearer ${token}` },
            })
          )
        );

      const read = `/insights/${uuid(1)}/read`;
      const pending = yield* call("GET", "/insights/pending");
      expect(listed(yield* native(() => pending.json()))).toEqual([uuid(1)]);
      expect((yield* call("POST", read)).status).toBe(403);
      yield* native(() => db.exec("UPDATE pats SET revoked_at_ms=?", current));

      expect((yield* call("GET", "/insights/pending")).status).toBe(401);
      expect((yield* call("POST", read)).status).toBe(401);
      expect(yield* native(() => db.exec("SELECT event_json FROM insight_events"))).toEqual([
        { event_json: json(insight(1)) },
      ]);
    })
  )
);

const reminders = "recordatorios";

it.live(
  "reads an Insight and changes its reminder in one batch, keeping the Insight's version",
  () =>
    Effect.gen(function* () {
      const user = yield* openUser();
      expect(yield* user.call("GET", "/insights/reminder")).toMatchObject({
        status: 200,
        body: { data: null },
      });
      yield* user.optIn(reminders);
      user.sql(...stored(user.id, 1));

      const changed = {
        cadence: { kind: "weekdays" },
        timing: { hour: 12, minute: 30 },
        timeZone: "America/Bogota",
      };

      const batch = yield* user.call("POST", "/operations/atomic-batch", {
        calls: [
          {
            callId: uuid(2),
            operation: "insights.markInsightRead",
            input: { params: { id: uuid(1) } },
          },
          {
            callId: uuid(3),
            operation: "insights.updateReminderSchedule",
            input: { payload: { ...changed, expectedVersion: 1 } },
          },
        ],
      });

      expect(batch.status).toBe(200);
      expect((yield* user.call("GET", "/insights/reminder")).body).toMatchObject({
        data: { ...changed, version: 2, nextScheduledAt: "2026-10-14T17:30:00.000Z" },
      });
      expect(user.sql("SELECT revision,event_json FROM insight_events")).toEqual([
        { revision: 1, event_json: json(insight(1, morning, "read")) },
      ]);
    })
);

const reminder = "fidy_reminder";

it.live("offers no delivery when erasure starts as the reminder is created", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    yield* user.optIn(reminders);
    user.sql(
      "CREATE TRIGGER erase AFTER INSERT ON insight_events BEGIN INSERT INTO erasure_requests(id,user_id,state) VALUES('erase',NEW.user_id,'Draining'); END"
    );
    yield* at(evening);
    yield* user.work;

    expect(count(user, "erasure_requests")).toBe(1);
    expect(user.sql("SELECT offer_ms FROM reminder_deliveries")).toEqual([
      { offer_ms: Date.parse(evening) },
    ]);
    expect(count(user, "whatsapp_deliveries WHERE family='proactivity'")).toBe(0);
    expect(user.sent(reminder)).toHaveLength(1);
  })
);

it.live.each([
  { when: "after an alarm", alarms: true },
  { when: "before the next alarm", alarms: false },
])("skips a reminder due without Consent that returns $when", ({ alarms }) =>
  Effect.gen(function* () {
    const user = yield* openUser();
    yield* user.optIn(reminders);
    yield* user.withdraw;
    yield* at("2026-10-14T23:30:00.000Z");
    yield* Effect.when(user.work, Effect.succeed(alarms));
    yield* user.renew;
    yield* at("2026-10-14T23:31:00.000Z");
    yield* user.work;

    expect(count(user, "insight_events")).toBe(0);
    expect((yield* user.call("GET", "/insights/reminder")).body).toMatchObject({
      data: { nextScheduledAt: "2026-10-15T23:00:00.000Z" },
    });
    yield* at("2026-10-15T23:00:00.000Z");
    yield* user.work;
    expect(user.sent(reminder)).toHaveLength(2);
  })
);

it.live("counts each verified delivery once and asks one question after the third", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    yield* user.optIn(reminders);

    yield* Effect.forEach(
      [14, 15, 16],
      Effect.fnUntraced(function* (day, index) {
        yield* at(`2026-10-${day}T23:00:00.000Z`);
        yield* user.work;
        expect(user.sent(reminder)).toHaveLength(index + 2);
        const message = user.last(reminder);
        yield* user.delivered(message);
        yield* user.delivered(message);
        expect(user.sql("SELECT unanswered FROM reminder_attention")).toEqual([
          { unanswered: index + 1 },
        ]);
      })
    );
    yield* user.work;
    yield* at("2026-10-17T23:00:00.000Z");
    yield* user.work;

    const [, ...messages] = user.sent(reminder);
    expect(
      messages.map(({ text }) => /Recuerda registrar|«Sí» para continuar/u.exec(text)?.[0])
    ).toEqual([
      "Recuerda registrar",
      "Recuerda registrar",
      "Recuerda registrar",
      "«Sí» para continuar",
    ]);
    expect(count(user, "proactive_transcript")).toBe(3);
  })
);

it.live.each([
  {
    command: "el resumen semanal",
    kind: "weekly-summary",
    template: "fidy_weekly_question",
    choice: "weekly",
    schedules: [{ weekday: 0, hour: 18, version: 1, next: "2026-10-18T23:00:00.000Z" }],
  },
  {
    command: "los recordatorios",
    kind: "manual-entry-reminder",
    template: reminder,
    choice: "p:manual-entry-reminder",
    schedules: [{ weekday: "daily", hour: 18, version: 1, next: evening }],
  },
  {
    command: "alertas de presupuesto",
    kind: "budget-threshold",
    template: reminder,
    choice: "p:budget-threshold",
    schedules: [],
  },
  {
    command: "avisos de cargos recurrentes",
    kind: "new-recurring-series",
    template: reminder,
    choice: "p:new-recurring-series",
    schedules: [],
  },
])(
  "grants $kind once, only by a reply to its delivered disclosure",
  ({ command, kind, template, choice, schedules }) =>
    Effect.gen(function* () {
      const user = yield* openUser();
      expect(yield* user.say(`Activar ${command}`)).toBe(202);
      yield* user.work;
      yield* user.work;
      expect(user.sent(template)).toHaveLength(1);
      const disclosure = user.last(template);
      const early = `${choice}:${idIn(user, "reminder_disclosures")}:accept`;
      expect(yield* user.say(early)).toBe(422);
      expect(count(user, "proactive_grants")).toBe(0);

      yield* user.delivered(disclosure);
      expect(yield* user.reply("Sí", disclosure, "wamid.accepted")).toBe(200);
      expect(yield* user.reply("Sí", disclosure, "wamid.accepted")).toBe(200);
      expect(
        user.sql(
          "SELECT g.kind,json_extract(g.record_json,'$.evidence.disclosureMessage.providerMessageId') AS disclosure,json_extract(g.record_json,'$.evidence.decisionMessage.providerMessageId') AS decision,c.bsuid,c.endpoint FROM proactive_grants g JOIN reminder_channels c ON c.grant_id=g.id"
        )
      ).toEqual([
        {
          kind,
          disclosure: disclosure.id,
          decision: "wamid.accepted",
          bsuid: user.bsuid,
          endpoint: "987654321012345",
        },
      ]);
      expect(
        user.sql(
          `SELECT coalesce(json_extract(s,'$.timing.weekday'),json_extract(s,'$.cadence.kind')) AS weekday,json_extract(s,'$.timing.hour') AS hour,json_extract(s,'$.version') AS version,json_extract(s,'$.nextScheduledAt') AS next
           FROM (SELECT snapshot_json AS s FROM reminder_schedules UNION ALL SELECT snapshot_json FROM weekly_schedules)`
        )
      ).toEqual(schedules);
    })
);

it.live("revokes only the kind a choice names and leaves the hosted Turn to ordinary text", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    const offer = yield* user.optIn(reminders);
    const live = "proactive_grants WHERE revoked_at_ms IS NULL";
    const wrongKind = `p:budget-threshold:${idIn(user, "reminder_disclosures")}:revoke`;

    expect(yield* user.say(wrongKind)).toBe(422);
    expect(count(user, live)).toBe(1);
    expect(yield* user.reply("Desactivar", offer)).toBe(200);
    expect(count(user, live)).toBe(0);
    expect(count(user, "hosted_turns")).toBe(0);

    expect(yield* user.say("¿Cuánto gasté?")).toBe(202);
    yield* user.work;
    const answer = user.last("text");
    yield* user.delivered(answer);
    yield* user.delivered(answer);
    expect(user.sql("SELECT state,answer FROM hosted_turns")).toEqual([
      { state: "completed", answer: "Listo." },
    ]);
    expect(count(user, "hosted_transcript WHERE entry_json LIKE '%Listo.%'")).toBe(1);
  })
);

const spend = Effect.fn(function* (user: InProcessUser, amount: string, currency: string = "COP") {
  const created = yield* user.call("POST", "/transactions", {
    money: { amount, currency },
    categoryId: category,
    direction: "outflow",
    occurredAt: DateTime.formatIso(yield* DateTime.now),
  });

  expect(created.status).toBe(201);
});

const createBudget = Effect.fn(function* (user: InProcessUser) {
  const budget = {
    categoryId: category,
    cap: { amount: "100", currency: "COP" },
    month: "2020-01",
  };

  expect((yield* user.call("POST", "/budgets", budget)).status).toBe(201);
});

it.live("sends one message when a Budget crosses 80% and 100% at once", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    yield* user.optIn("alertas de presupuesto");
    yield* createBudget(user);
    yield* spend(user, "120");
    yield* user.work;
    expect(user.sent(reminder)).toHaveLength(2);
    const alert = user.last(reminder);
    expect(alert.text).toContain("Alcanzaste el 80% y el 100%.");
    expect(states(user)).toEqual(["pending", "pending"]);

    yield* user.delivered(alert);
    expect(states(user)).toEqual(["delivered", "delivered"]);
    expect(count(user, "proactive_transcript")).toBe(1);
  })
);

const confirm = (
  user: InProcessUser,
  [counterparty, confirmedAt, kind = "eligible"]: readonly [string, string, kind?: string]
): void => {
  const ids = { id: newId(), seriesId: newId() };

  user.sql(
    "INSERT INTO recurring_series VALUES(?1,?2,'COP',?3,'{}','[]','{}',1,?4,?5,?6,?7,0,(SELECT count(*)+1 FROM recurring_series))",
    user.id,
    ids.seriesId,
    counterparty,
    ids.id,
    Date.parse(confirmedAt),
    json(context),
    json({
      ...ids,
      counterparty,
      confirmedAt,
      money: { amount: "44900", currency: "COP" },
      cadence: { kind: "monthly" },
      announcement: { kind, reason: "backfill" },
    })
  );
};

const evaluateSeries = Effect.fnUntraced(function* (user: InProcessUser) {
  user.sql(
    "UPDATE transaction_projection_state SET fact_revision=1,first_captured_at_ms=0,time_zone='America/Bogota'"
  );
  user.sql(
    "INSERT INTO recurring_evaluation_records(user_id,kind,id,group_key,cursor_id,revision,phase,evaluated_revision,first_captured_at_ms,time_zone) VALUES(?,'progress','progress','','',1,'complete',1,0,'America/Bogota') ON CONFLICT DO NOTHING",
    user.id
  );
  user.sql(
    "UPDATE recurring_evaluation_records SET evaluated_at_ms=?",
    yield* Clock.currentTimeMillis
  );
  yield* user.checkWork;
  yield* user.work;
});

const Report = Schema.Struct({
  data: Schema.Struct({
    payload: Schema.Struct({ items: Schema.Array(Schema.Struct({ counterparty: Schema.String })) }),
  }),
});

it.live("reports the eligible confirmations of a closed day and none for a day it missed", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    yield* user.optIn("avisos de cargos recurrentes");
    confirm(user, ["Spotify", "2026-10-14T16:00:00.000Z"]);
    confirm(user, ["Netflix", "2026-10-15T04:59:59.999Z"]);
    confirm(user, ["Arriendo", "2026-10-14T18:00:00.000Z", "suppressed"]);
    confirm(user, ["Claro", "2026-10-14T17:00:00.000Z"]);
    confirm(user, ["Mañana", "2026-10-15T05:00:00.000Z"]);
    yield* at("2026-10-15T04:59:59.999Z");
    yield* evaluateSeries(user);
    expect(count(user, "insight_events")).toBe(0);
    yield* at("2026-10-15T14:00:00.000Z");
    yield* evaluateSeries(user);

    expect(user.sent(reminder)).toHaveLength(2);
    const event_id = idIn(user, "insight_events");
    yield* evaluateSeries(user);
    expect(user.sql("SELECT event_id FROM recurring_digest_days")).toEqual([{ event_id }]);
    expect(count(user, "insight_events")).toBe(1);
    const report = yield* user.call("GET", `/insights/recurring/${event_id}`);
    const { data } = yield* Schema.decodeUnknownEffect(Report)(report.body);
    expect(data.payload.items.map(({ counterparty }) => counterparty)).toEqual([
      "Claro",
      "Netflix",
      "Spotify",
    ]);
    yield* user.delivered(user.last(reminder));
    expect(states(user)).toEqual(["delivered"]);

    yield* at("2026-10-16T13:00:00.000Z");
    yield* user.withdraw;
    yield* at("2026-10-16T15:00:00.000Z");
    yield* user.renew;
    yield* evaluateSeries(user);
    expect(user.sql("SELECT event_id FROM recurring_digest_days ORDER BY from_ms")).toEqual([
      { event_id },
      { event_id: null },
    ]);
    expect(user.sent(reminder)).toHaveLength(2);
  })
);

const summary = "fidy_weekly_summary";

const question = "fidy_weekly_question";

it.live("asks after one unanswered weekly summary, pauses after the next and says so once", () =>
  Effect.gen(function* () {
    const user = yield* openUser({ PROACTIVITY_ENABLED: "disabled" });
    expect(yield* user.say("Activar recordatorios")).toBe(422);
    yield* user.optIn("resumen semanal", question);
    yield* spend(user, "10");
    yield* at("2026-10-17T15:00:00.000Z");
    yield* user.withdraw;
    yield* at("2026-10-18T23:00:00.000Z");
    yield* user.work;
    yield* at("2026-10-19T15:00:00.000Z");
    yield* user.renew;
    yield* user.work;
    expect(user.sent(summary)).toEqual([]);

    yield* spend(user, "7", "USD");
    yield* spend(user, "20.25");
    yield* spend(user, "3", "EUR");
    yield* at("2026-10-25T23:00:00.000Z");
    yield* user.work;
    expect(user.last(summary).text.match(/COP|EUR|USD/gu)).toEqual(["COP", "EUR", "USD"]);
    expect(user.sent(question)).toHaveLength(1);
    yield* user.delivered(user.last(summary));
    yield* user.work;
    expect(user.sent(question)).toHaveLength(2);
    yield* user.delivered(user.last(question));

    yield* spend(user, "5");
    yield* at("2026-11-01T23:00:00.000Z");
    yield* user.work;
    expect(user.sent(summary)).toHaveLength(2);
    yield* user.delivered(user.last(summary));
    yield* spend(user, "6");
    yield* at("2026-11-08T23:00:00.000Z");
    yield* user.work;
    expect([user.sent(summary).length, user.sent(question).length]).toEqual([2, 2]);

    const answered = Effect.fn(function* (text: string) {
      yield* user.say(text);
      yield* user.work;
      const answer = user.last("text");
      const untold = count(user, "weekly_attention WHERE notice_delivered=0");
      yield* user.delivered(answer);

      return {
        ...answer,
        untold: [untold, count(user, "weekly_attention WHERE notice_delivered=0")],
      };
    });

    const paused = yield* answered("Hola");
    expect(paused.text).toMatch(/^Pausé tus resúmenes semanales .+\n\nListo\./u);
    expect(paused.untold).toEqual([1, 0]);
    expect(yield* answered("Gracias")).toMatchObject({ text: "Listo.", untold: [0, 0] });
  })
);

const opportunities = (user: InProcessUser): ReturnType<InProcessUser["sql"]> =>
  user.sql(
    "SELECT kind,source,next_ms,offer_id IS NOT NULL AS offered FROM category_opportunities"
  );

it.live("offers Budget alerts once, at 09:00 after the User's next message", () =>
  Effect.gen(function* () {
    const user = yield* openUser();
    const night = "2026-10-15T03:00:00.000Z";
    yield* at(night);
    yield* createBudget(user);
    yield* user.work;
    expect(opportunities(user)).toMatchObject([
      { kind: "budget-threshold", next_ms: null, offered: 0 },
    ]);

    yield* user.say("Hola");
    yield* user.work;
    expect(user.sql("SELECT bsuid,observed_ms FROM insight_contacts")).toEqual([
      { bsuid: user.bsuid, observed_ms: Date.parse(night) },
    ]);
    expect(opportunities(user)).toMatchObject([
      { next_ms: Date.parse("2026-10-15T14:00:00.000Z"), offered: 0 },
    ]);

    const offersAt = (instant: string): Effect.Effect<number> =>
      at(instant).pipe(
        Effect.andThen(user.work),
        Effect.map(() => user.sent(reminder).length)
      );

    expect(yield* offersAt("2026-10-15T13:59:59.000Z")).toBe(0);
    expect(yield* offersAt("2026-10-15T14:00:00.000Z")).toBe(1);
    expect(yield* offersAt("2026-10-15T14:20:00.000Z")).toBe(1);
    expect(count(user, "proactive_grants")).toBe(0);
  })
);

it.live("offers recurring alerts once, only to the User who writes after the detection", () =>
  Effect.gen(function* () {
    const join = yield* openUsers();
    const user = yield* join(alice);
    const other = yield* join(bob);
    confirm(user, ["Netflix", morning]);
    confirm(other, ["Netflix", morning]);
    yield* evaluateSeries(user);
    expect(user.sent(reminder)).toEqual([]);

    yield* Effect.forEach(
      [
        ["wamid.first", "2026-10-14T16:00:00.000Z"],
        ["wamid.later", "2026-10-14T16:30:00.000Z"],
      ] as const,
      Effect.fnUntraced(function* ([message, instant]) {
        yield* at(instant);
        yield* user.say("Hola", message);
        yield* user.work;
        expect(user.sent(reminder)).toHaveLength(1);
        expect(opportunities(user)).toMatchObject([
          { kind: "new-recurring-series", source: "wamid.first" },
        ]);
      })
    );
    yield* evaluateSeries(other);
    expect(other.sent(reminder)).toEqual([]);
    expect(opportunities(other)).toEqual([]);
  })
);
