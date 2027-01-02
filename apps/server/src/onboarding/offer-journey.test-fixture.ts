import { Clock, Effect, Option, Schema } from "effect";
import { expect } from "vitest";
import { dayMs, hourMs } from "~/kernel/time.pure";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { newId } from "~/secret-material/secret-material";
import {
  type InboundContent,
  chatWith,
  inboundWith,
  signedWebhook,
} from "~/test-support/signed-whatsapp.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { type Fidy, type FidyObject, openFidy } from "./in-process-fidy.test-fixture";

export const caller = "CO.Offers";

const endpoint = "123456789012345";

const status = { ok: 200, accepted: 202 };

const secondMs = 1000;

const betweenMessagesMs = 2 * secondMs;

const bearerLength = 43;

export const freshSessionMs = 600_000;

const sessionLifetimeMs = 7_776_000_000;

const Button = Schema.Struct({ id: Schema.String, title: Schema.String });

type Button = typeof Button.Type;

const Sent = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    body: Schema.Struct({
      text: Schema.optionalKey(Schema.Struct({ body: Schema.String })),
      interactive: Schema.optionalKey(
        Schema.Struct({
          action: Schema.Struct({ buttons: Schema.Array(Schema.Struct({ reply: Button })) }),
        })
      ),
    }),
  })
);

const Routes = Schema.Tuple([Schema.Struct({ user_id: Schema.String })]);

const Answers = Schema.Array(Schema.Struct({ answer: Schema.String }));

const Accepted = Schema.Tuple([Schema.Struct({ correlation: Schema.String, id: Schema.String })]);

type Tool = Readonly<{ name: string; arguments: string }>;

type Control = (path: string, tools?: ReadonlyArray<Tool>) => Effect.Effect<Response>;

export type OfferJourney = Readonly<{
  fidy: Fidy;
  userId: string;
  user: FidyObject;
  signedUpAt: number;
  control: Control;
  sent: Effect.Effect<ReadonlyArray<string>, Schema.SchemaError>;
  buttons: Effect.Effect<ReadonlyArray<Button>, Schema.SchemaError>;
  templates: Effect.Effect<ReadonlyArray<string>, Schema.SchemaError>;
  tap: (button: Button) => Effect.Effect<Reply, Schema.SchemaError>;
  workAt: (instant: number) => Effect.Effect<void>;
  work: Effect.Effect<void>;
  inspected: Effect.Effect<Option.Option<number>>;
  admit: (text: string, tools?: ReadonlyArray<Tool>) => Effect.Effect<void, Schema.SchemaError>;
  answer: Effect.Effect<string, Schema.SchemaError>;
  answerTo: (
    text: string,
    tools?: ReadonlyArray<Tool>
  ) => Effect.Effect<string, Schema.SchemaError>;
}>;

export type WebSession = Readonly<{ bearer: string; binding: string }>;

type Reply = Effect.Success<ReturnType<typeof chatWith>>;

type WebCall = Readonly<{ path: string; body: unknown }> & Partial<Readonly<{ origin: string }>>;

type Web = Readonly<{
  get: (path: string) => Effect.Effect<Reply>;
  post: (call: WebCall) => Effect.Effect<Reply>;
}>;

export const webOf =
  ({ runtime }: Fidy) =>
  (session: WebSession): Web => {
    const url = (path: string): string => `https://${productionTopology.ingress.hostname}${path}`;

    const headers = {
      origin: browserOrigins.production,
      "content-type": "application/json",
      "CF-Connecting-IP": "192.0.2.1",
      "Fidy-Session-Binding": session.binding,
      cookie: "__Host-fidy_session=" + session.bearer,
    };

    return {
      get: (path) => native(() => runtime.dispatchFetch(url(path), { headers })),
      post: ({ path, body, origin = headers.origin }) =>
        native(() =>
          runtime.dispatchFetch(url(path), {
            method: "POST",
            headers: { ...headers, origin },
            body: JSON.stringify(body),
          })
        ),
    };
  };

export const seedWebSession = Effect.fn(function* (
  fidy: Fidy,
  userId: string,
  bearer: string = "1".repeat(bearerLength)
) {
  const session: WebSession = { bearer, binding: newId() };
  const now = yield* Clock.currentTimeMillis;

  const digest = yield* native(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(session.bearer))
  );

  fidy.directory.rows(
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES(?,?,?,?,?)",
    digest,
    userId,
    session.binding,
    "route-" + session.binding,
    now + sessionLifetimeMs
  );
  fidy
    .user(userId)
    .rows(
      "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES(?,?,?,?,?,?,?,?)",
      session.binding,
      newId(),
      userId,
      digest,
      now,
      now + freshSessionMs,
      now + hourMs,
      now + sessionLifetimeMs
    );

  return session;
});

export const expense = (amount: string): Tool => ({
  name: "transactions__createTransaction",
  arguments: JSON.stringify({
    payload: {
      direction: "outflow",
      money: { amount, currency: "COP" },
      occurredAt: "2026-10-10T17:00:00Z",
    },
  }),
});

const controlOf =
  ({ provider }: Fidy): Control =>
  (path, tools) =>
    native(() =>
      provider.fetch(
        tools === undefined
          ? new Request("https://fixture.invalid" + path)
          : new Request("https://fixture.invalid" + path, {
              method: "POST",
              body: JSON.stringify(tools),
            })
      )
    );

const recorded = <Body extends Schema.Top>(
  control: Control,
  path: string,
  schema: Body
): Effect.Effect<Body["Type"], Schema.SchemaError, Body["DecodingServices"]> =>
  control(path).pipe(
    Effect.flatMap((response) => native(() => response.json())),
    Effect.flatMap(Schema.decodeUnknownEffect(schema))
  );

const tapOf =
  (fidy: Fidy, reply: string) =>
  (button: Button): Effect.Effect<Reply, Schema.SchemaError> => {
    const content: InboundContent = {
      type: "interactive",
      interactive: { type: "button_reply", button_reply: button },
    };

    return Effect.andThen(
      fidy.advance(betweenMessagesMs),
      inboundWith(fidy.runtime, { caller, content, reply })
    );
  };

const signUp = Effect.fn(function* (fidy: Fidy, control: Control) {
  yield* chatWith(fidy.runtime, { caller, text: "hola" });
  const [invitation] = yield* recorded(control, "/kapso", Sent);

  const accepted = yield* tapOf(
    fidy,
    invitation?.id ?? ""
  )({ id: "fidy-consent-accept", title: "Acepto" });

  expect(accepted.status).toBe(status.ok);

  const [{ user_id: userId }] = yield* Schema.decodeUnknownEffect(Routes)(
    fidy.directory.rows("SELECT user_id FROM whatsapp_routes")
  );

  return userId;
});

const alarmsDue = (user: FidyObject): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* Effect.orDie(user.alarm);
    yield* user.settled;
    const now = yield* Clock.currentTimeMillis;

    if (Option.exists(yield* user.scheduledAlarm, (at) => at <= now)) yield* alarmsDue(user);
  });

const workOf = (fidy: Fidy, user: FidyObject): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* alarmsDue(user);

    if (fidy.queued("WEEKLY_DELIVERY_QUEUE").length > 0) {
      yield* fidy.drain("WEEKLY_DELIVERY_QUEUE");
      yield* user.settled;
    }
  });

const reportDelivered = Effect.fn(function* (fidy: Fidy, user: FidyObject) {
  const [{ correlation, id }] = yield* Schema.decodeUnknownEffect(Accepted)(
    user.rows(
      "SELECT correlation,provider_message_id AS id FROM whatsapp_deliveries WHERE family='hosted' AND state='accepted'"
    )
  );

  const observation = {
    id,
    status: "delivered",
    timestamp: String((yield* Clock.currentTimeMillis) / secondMs),
    recipient_user_id: caller,
    biz_opaque_callback_data: correlation,
  };

  const webhook = {
    phone_number_id: endpoint,
    conversation: { business_scoped_user_id: caller },
    message: {
      id,
      kapso: { direction: "outbound", status: "delivered", statuses: [observation] },
    },
  };

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(webhook);

  const observed = yield* signedWebhook(fidy.runtime, new TextEncoder().encode(body), {
    secret: "test-kapso-secret",
    event: "whatsapp.message.delivered",
  });

  expect(observed.status).toBe(status.ok);
  yield* fidy.drain("HOSTED_WHATSAPP_QUEUE");
});

const conversation = (
  fidy: Fidy,
  user: FidyObject,
  control: Control
): Pick<OfferJourney, "admit" | "answer" | "answerTo"> => {
  const admit: OfferJourney["admit"] = Effect.fn(function* (text, tools = []) {
    yield* fidy.advance(betweenMessagesMs);
    yield* control("/tools", tools);
    expect((yield* chatWith(fidy.runtime, { caller, text })).status).toBe(status.accepted);
    yield* user.settled;
  });

  const answer = Effect.suspend(() =>
    Schema.decodeUnknownEffect(Answers)(
      user.rows("SELECT answer FROM hosted_turns ORDER BY rowid DESC LIMIT 1")
    )
  ).pipe(Effect.map(([latest]) => latest?.answer ?? ""));

  const answerTo: OfferJourney["answerTo"] = Effect.fn(function* (text, tools) {
    yield* admit(text, tools);
    yield* control("/kapso-accept");
    yield* workOf(fidy, user);
    yield* reportDelivered(fidy, user);

    return yield* answer;
  });

  return { admit, answer, answerTo };
};

export const openOfferJourney = Effect.fn(function* (
  utcHour: number,
  bindings: Readonly<Record<string, string>> = {}
) {
  const fidy = yield* openFidy({ bindings });
  const control = controlOf(fidy);
  const opened = yield* Clock.currentTimeMillis;
  const signedUpAt = opened - (opened % dayMs) + dayMs + utcHour * hourMs;
  yield* fidy.advance(signedUpAt - betweenMessagesMs - opened);
  const userId = yield* signUp(fidy, control);
  const user = fidy.user(userId);
  const work = workOf(fidy, user);
  yield* control("/release");
  yield* control("/kapso-accept");
  yield* work;

  const journey: OfferJourney = {
    fidy,
    userId,
    user,
    signedUpAt,
    control,
    ...conversation(fidy, user, control),
    sent: Effect.map(recorded(control, "/kapso", Sent), (messages) =>
      messages.map(({ body }) => body.text?.body ?? "")
    ),
    buttons: Effect.map(recorded(control, "/kapso", Sent), (messages) =>
      (messages.at(-1)?.body.interactive?.action.buttons ?? []).map(({ reply }) => reply)
    ),
    templates: recorded(control, "/templates", Schema.Array(Schema.String)),
    tap: (button) =>
      recorded(control, "/kapso", Sent).pipe(
        Effect.flatMap((messages) => tapOf(fidy, messages.at(-1)?.id ?? "")(button))
      ),
    workAt: (instant) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => fidy.advance(instant - now)),
        Effect.andThen(work)
      ),
    work,
    inspected: native(() => user.fetch(ownerCheckUrl, { method: "POST" })).pipe(
      Effect.andThen(user.scheduledAlarm)
    ),
  };

  return journey;
});

export const trialDays = 7;

export const subscribe = ({ user, userId, signedUpAt }: OfferJourney): void => {
  user.rows("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", userId);
  user.rows(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_environment,wompi_source_id) VALUES('source','subscription','card','sandbox',78001)"
  );
  user.rows(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,paid_starts_at_ms,paid_ends_at_ms,wompi_environment) VALUES('paid','subscription','source',?,?,'sandbox')",
    signedUpAt,
    signedUpAt + trialDays * dayMs
  );
  user.rows("UPDATE subscriptions SET current_paid_attempt_id='paid'");
};
