import { Clock, Effect, Option, Schema } from "effect";
import { vi } from "vitest";
import { TranscriptText } from "~/agent/model.pure";
import { DisclosureSnapshot } from "~/consent/declarations";
import { whatsappSignupDisclosure } from "~/consent/operations";
import {
  UserId,
  WhatsAppBusinessPhoneNumberId,
  WhatsAppBusinessPortfolioId,
  WhatsAppBusinessScopedUserId,
} from "~/identity/model.pure";
import type { ProactivityDeliveryWork } from "./insights-contract";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { WhatsAppProviderMessageId } from "~/provider-evidence/model.pure";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { newId } from "~/secret-material/secret-material";
import { type NativeSubject, seed } from "~/test-support/financial-user-store.test-fixture";
import type { InProcessObject } from "~/test-support/in-process-objects.test-fixture";
import {
  type InProcessPlatform,
  inProcessPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  DeliveredObservation,
  WhatsAppLifecycleWork,
  WhatsAppTurnAdmission,
  statusDeliveryUrl,
} from "~/whatsapp/whatsapp-contract";

export const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const template = (name: string, body: string): string =>
  json({ name, language: "es", approval: "approved", body });

const settings = {
  OPENAI_API_KEY: "fixture-openai",
  HOSTED_AI_MODEL: "gpt-6-luna",
  NOTICE_TEMPLATES_JSON: "{}",
  PROACTIVITY_ENABLED: "enabled",
  WEEKLY_SUMMARY_ENABLED: "enabled",
  PROACTIVITY_ASK_AFTER: "1",
  PROACTIVITY_PAUSE_AFTER: "1",
  PROACTIVITY_TEMPLATE_JSON: template("fidy_reminder", "Fidy te avisa: {{1}} Más en Fidy."),
  WEEKLY_QUESTION_TEMPLATE_JSON: template(
    "fidy_weekly_question",
    "Fidy te avisa: {{1}} Más en Fidy."
  ),
  WEEKLY_SUMMARY_TEMPLATE_JSON: template(
    "fidy_weekly_summary",
    "Tu resumen semanal: {{1}} Consulta tus movimientos en Fidy."
  ),
};

const businessPhoneNumberId = WhatsAppBusinessPhoneNumberId.make("987654321012345");

const portfolioId = WhatsAppBusinessPortfolioId.make("123456789012345");

const readSend = Schema.decodeUnknownSync(
  Schema.Struct({
    recipient: Schema.String,
    text: Schema.OptionFromOptionalKey(Schema.Struct({ body: Schema.String })),
    template: Schema.OptionFromOptionalKey(
      Schema.Struct({ name: Schema.String, components: Schema.Json })
    ),
  })
);

type SentMessage = Readonly<{ id: string; to: string; kind: string; text: string }>;

const hostedAnswer = {
  choices: [{ message: { role: "assistant", content: "Listo." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
};

const providers =
  (sent: Array<SentMessage>) =>
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);

    if (new URL(request.url).hostname !== "api.kapso.ai") {
      return Promise.resolve(Response.json(hostedAnswer));
    }

    return request.json().then((body: unknown) => {
      const message = readSend(body);
      const id = `wamid.sent-${sent.length + 1}`;

      sent.push({
        id,
        to: message.recipient,
        ...Option.match(message.template, {
          onNone: () => ({
            kind: "text",
            text: Option.getOrThrow(message.text).body,
          }),
          onSome: ({ name, components }) => ({ kind: name, text: json(components) }),
        }),
      });

      return Response.json({ messaging_product: "whatsapp", messages: [{ id }] });
    });
  };

const routeProviders = Effect.fn(function* (sent: Array<SentMessage>) {
  const installed = globalThis.fetch;

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Object.assign(globalThis, { fetch: installed });
    })
  );
  Object.assign(globalThis, { fetch: providers(sent) });
});

export const at = (instant: string): Effect.Effect<void> =>
  Effect.sync(() => {
    vi.setSystemTime(instant);
  });

type Opened = Readonly<{
  platform: InProcessPlatform;
  sent: ReadonlyArray<SentMessage>;
  queued: Array<ProactivityDeliveryWork>;
}>;

type Store = Pick<InProcessObject<never>, "fetch" | "runAlarm" | "storage">;

type Row = Readonly<Record<string, SqlStorageValue>>;

type Sql = (query: string, ...values: ReadonlyArray<SqlStorageValue>) => ReadonlyArray<Row>;

const bsuidLength = 20;

const joinStore = Effect.fn(function* ({ platform }: Opened, subject: NativeSubject) {
  const { now } = yield* seed(platform.runtime, subject, false);
  const store: Store = platform.objects.UserStore.getByName(subject.user);

  const bsuid = WhatsAppBusinessScopedUserId.make(`CO.${subject.bearer.slice(0, bsuidLength)}`);

  const sql: Sql = (query, ...values) => store.storage.sql.exec(query, ...values).toArray();

  sql(
    "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_verified_at_ms=?",
    portfolioId,
    bsuid,
    now
  );
  sql("UPDATE web_sessions SET idle_expires_at_ms=hard_expires_at_ms");
  sql(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES(?,?,'processing_grant',?,?)",
    newId(),
    subject.user,
    now,
    yield* Schema.encodeEffect(Schema.fromJsonString(DisclosureSnapshot))(
      whatsappSignupDisclosure()
    )
  );

  const post = (url: string, body: string): Effect.Effect<number> =>
    native(() => store.fetch(url, { method: "POST", body }).then(({ status }) => status));

  return { store, sql, post, userId: UserId.make(subject.user), bsuid };
});

type Joined = Effect.Success<ReturnType<typeof joinStore>>;

const receive = Effect.fn(function* (
  { post, userId, bsuid }: Joined,
  inbound: Readonly<{ text: string; message: string; replyTo: Option.Option<string> }>
) {
  const now = yield* Clock.currentTimeMillis;

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(WhatsAppTurnAdmission))({
    userId,
    portfolioId,
    bsuid,
    businessPhoneNumberId,
    messageId: WhatsAppProviderMessageId.make(inbound.message),
    occurredAtMs: now,
    receivedAtMs: now,
    replyToMessageId: Option.map(inbound.replyTo, (id) => WhatsAppProviderMessageId.make(id)),
    sandboxPhone: Option.none(),
    text: TranscriptText.make(inbound.text),
  });

  return yield* post("https://user.invalid/hosted-turn/whatsapp", body);
}, Effect.orDie);

const Delivery = Schema.Tuple([
  Schema.Struct({
    operationId: DeliveredObservation.fields.operationId,
    family: DeliveredObservation.fields.family,
    correlationToken: WhatsAppLifecycleWork.fields.correlationToken,
  }),
]);

const deliver = Effect.fn(function* ({ sql, post, userId, bsuid }: Joined, { id }: SentMessage) {
  const now = yield* Clock.currentTimeMillis;

  const [{ correlationToken, ...delivery }] = yield* Schema.decodeUnknownEffect(Delivery)(
    sql(
      "SELECT operation_id AS operationId,family,correlation AS correlationToken FROM whatsapp_deliveries WHERE provider_message_id=?",
      id
    )
  );

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(DeliveredObservation))({
    ...delivery,
    userId,
    evidence: WhatsAppLifecycleWork.make({
      portfolio: portfolioId,
      correlationToken,
      businessPhoneNumberId,
      providerMessageId: WhatsAppProviderMessageId.make(id),
      recipientUserId: bsuid,
      outcome: "delivered",
      occurredAtMs: now,
      receivedAtMs: now,
    }),
  });

  return yield* post(statusDeliveryUrl, body);
}, Effect.orDie);

const maximumAlarms = 8;

const runWork = Effect.fn(function* ({ platform, queued }: Opened, { store, post }: Joined) {
  yield* platform.runDueAlarms.pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(queued.splice(0), (job) =>
          post("https://coordinator/proactivity-work", json(job))
        )
      )
    ),
    Effect.andThen(Clock.currentTimeMillis),
    Effect.repeat({
      while: (now) => Option.exists(store.storage.alarm, (due) => due <= now),
      times: maximumAlarms,
    })
  );
});

const checkWork = Effect.fn(function* ({ store }: Joined) {
  yield* native(() => store.fetch(ownerCheckUrl, { method: "POST" }));
});

const recordConsent = Effect.fn(function* (joined: Joined, change: string) {
  joined.sql(
    `INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,grant_record_id,withdrawal_id,disclosure_json)
     SELECT ?1,user_id,?2,?3,id,(SELECT id FROM consent_history WHERE record_type='processing_withdrawal' AND ?2='processing_renewal' ORDER BY rowid DESC LIMIT 1),disclosure_json
     FROM consent_history WHERE record_type='processing_grant'`,
    newId(),
    change,
    yield* Clock.currentTimeMillis
  );
  yield* checkWork(joined);
});

const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

const request = Effect.fn(function* (
  runtime: InProcessPlatform["runtime"],
  subject: NativeSubject,
  [method, path, ...body]: readonly [string, string, ...ReadonlyArray<unknown>]
) {
  const reply = yield* native(() =>
    runtime.dispatchFetch(
      new URL(path, `https://${productionTopology.ingress.hostname}`).toString(),
      {
        method,
        headers: {
          origin: browserOrigins.production,
          cookie: `__Host-fidy_session=${subject.bearer}`,
          "Fidy-Session-Binding": subject.session,
          "content-type": "application/json",
          "cf-connecting-ip": "192.0.2.35",
        },
        body: body.length === 0 ? null : json(body[0]),
      }
    )
  );

  return {
    status: reply.status,
    link: Option.fromNullOr(reply.headers.get("link")),
    body: yield* parse(yield* native(() => reply.text())),
  };
}, Effect.orDie);

const joinUser = Effect.fn(function* (opened: Opened, subject: NativeSubject) {
  const joined = yield* joinStore(opened, subject);
  const work = runWork(opened, joined);

  const say = (text: string, message: string = newId()): Effect.Effect<number> =>
    receive(joined, { text, message, replyTo: Option.none() });

  const reply = (text: string, to: SentMessage, message = newId()): Effect.Effect<number> =>
    receive(joined, { text, message, replyTo: Option.some(to.id) });

  const delivered = (message: SentMessage): Effect.Effect<number> => deliver(joined, message);

  const sent = (kind: string): ReadonlyArray<SentMessage> =>
    opened.sent.filter((message) => message.kind === kind && message.to === joined.bsuid);

  const last = (kind: string): SentMessage =>
    Option.getOrThrow(Option.fromUndefinedOr(sent(kind).at(-1)));

  const optIn = Effect.fn(function* (command: string, kind: string = "fidy_reminder") {
    yield* say(`Activar ${command}`);
    yield* work;
    const offer = last(kind);
    yield* delivered(offer);
    yield* reply("Sí", offer);

    return offer;
  });

  return {
    id: subject.user,
    bsuid: joined.bsuid,
    sql: joined.sql,
    work,
    say,
    reply,
    delivered,
    sent,
    last,
    optIn,
    alarm: native(() => joined.store.runAlarm()).pipe(Effect.map(() => joined.store.storage.alarm)),
    scheduled: Effect.sync(() => joined.store.storage.alarm),
    checkWork: checkWork(joined),
    withdraw: recordConsent(joined, "processing_withdrawal"),
    renew: recordConsent(joined, "processing_renewal"),
    call: (...call: Parameters<typeof request>[2]): ReturnType<typeof request> =>
      request(opened.platform.runtime, subject, call),
  };
});

export type InProcessUser = Effect.Success<ReturnType<typeof joinUser>>;

export const openUsers = Effect.fn(function* (deployment: Partial<typeof settings> = {}) {
  const platform = yield* inProcessPlatform;
  const sent: Array<SentMessage> = [];
  const queued: Array<ProactivityDeliveryWork> = [];
  yield* routeProviders(sent);

  Object.assign(yield* native(() => platform.runtime.getBindings("core")), settings, deployment, {
    WEEKLY_DELIVERY_QUEUE: {
      send: (job: ProactivityDeliveryWork): Promise<void> =>
        Promise.resolve().then(() => {
          queued.push(job);
        }),
    },
  });

  return (subject: NativeSubject): ReturnType<typeof joinUser> =>
    joinUser({ platform, sent, queued }, subject);
});
