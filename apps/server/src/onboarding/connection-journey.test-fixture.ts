import { Clock, Effect, Schema } from "effect";
import { productionTopology } from "~/runtime/runtime-contract";
import { storeReadinessUrl } from "~/runtime/sqlite/sqlite-contract";
import { digestBytes, newId } from "~/secret-material/secret-material";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import { type InboundContent, inboundWith } from "~/test-support/signed-whatsapp.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { type Fidy, type FidyObject, openFidy } from "./in-process-fidy.test-fixture";

const messageGapMs = 2000;

const sessionBearerLength = 43;

const Sent = Schema.Struct({
  id: Schema.String,
  body: Schema.Struct({
    recipient: Schema.String,
    text: Schema.optionalKey(Schema.Struct({ body: Schema.String })),
    interactive: Schema.optionalKey(
      Schema.Struct({ body: Schema.Struct({ text: Schema.String }) })
    ),
  }),
});

const trialLengthMs = 604_800_000;

const freshSessionMs = 600_000;

const sessionLifetimeMs = 7_776_000_000;

const Owned = Schema.Struct({ session_id: Schema.String, user_id: Schema.String });

const Granted = Schema.Struct({ decisionReference: Schema.String });

const Issued = Schema.Struct({ code: Schema.String, expiresAt: Schema.Int });

type Session = Readonly<{ id: string; cookie: string }>;

type Answer = Readonly<{ status: number; body: unknown }>;

type SessionCalls = Readonly<{
  issue: Effect.Effect<Answer>;
  standing: Effect.Effect<unknown>;
  decide: (decision: "confirm" | "reject" | "withdraw") => Effect.Effect<Answer>;
  withdrawConsent: Effect.Effect<Answer, Schema.SchemaError>;
}>;

type Records = Readonly<
  Record<"identities" | "consents" | "notices" | "settlements", ReadonlyArray<unknown>>
>;

export type WebUser = SessionCalls &
  Readonly<{
    user: string;
    store: FidyObject;
    issued: Effect.Effect<typeof Issued.Type, Schema.SchemaError>;
    records: Effect.Effect<Records>;
  }>;

export const typed = (body: string): InboundContent => ({ type: "text", text: { body } });

export const connectMessage = (code: string): InboundContent => typed("Conectar WhatsApp " + code);

export const acceptance: InboundContent = {
  type: "interactive",
  interactive: {
    type: "button_reply",
    button_reply: { id: "fidy-consent-accept", title: "Acepto" },
  },
};

export const photo: InboundContent = { type: "image", image: { id: "media_fidy_example_1" } };

const messages = Effect.fn(function* (fidy: Fidy) {
  const response = yield* native(() =>
    fidy.provider.fetch(new Request("https://fixture.invalid/kapso"))
  );

  const sent = yield* Schema.decodeUnknownEffect(Schema.Array(Sent))(
    yield* native(() => response.json())
  );

  return sent.map(({ id, body }) => ({
    id,
    to: body.recipient,
    text: body.interactive?.body.text ?? body.text?.body ?? "",
    invites: body.interactive !== undefined,
  }));
});

const sessionCalls = (fidy: Fidy, session: Session): SessionCalls => {
  const call = (
    path: string,
    init: Parameters<Fidy["runtime"]["dispatchFetch"]>[1]
  ): Effect.Effect<Answer> =>
    native(() =>
      fidy.runtime
        .dispatchFetch(`https://${productionTopology.ingress.hostname}${path}`, {
          ...init,
          headers: {
            origin: "https://app.fidyapp.com",
            "content-type": "application/json",
            "Fidy-Session-Binding": session.id,
            cookie: session.cookie,
          },
        })
        .then((response) =>
          response.json().then((value: unknown) => ({ status: response.status, body: value }))
        )
    );

  const post = (path: string, body: unknown): Effect.Effect<Answer> =>
    call(path, { method: "POST", body: JSON.stringify(body) });

  return {
    issue: post("/web/whatsapp/connection", {}),
    standing: Effect.map(post("/web/whatsapp/connection/standing", {}), ({ body }) => body),
    decide: (decision) => post("/web/whatsapp/connection/decision", { decision }),
    withdrawConsent: Effect.gen(function* () {
      const { body } = yield* call("/web/consent", { method: "GET" });
      const { decisionReference } = yield* Schema.decodeUnknownEffect(Granted)(body);

      return yield* post("/web/consent/withdraw", { confirm: true, decisionReference });
    }),
  };
};

const recordsOf = (store: FidyObject): Records => ({
  identities: store.rows("SELECT whatsapp_bsuid FROM users").map((row) => row["whatsapp_bsuid"]),
  consents: store
    .rows("SELECT record_type FROM consent_history ORDER BY rowid")
    .map((row) => row["record_type"]),
  notices: store.rows("SELECT kind FROM whatsapp_notices").map((row) => row["kind"]),
  settlements: store
    .rows("SELECT protocol FROM whatsapp_connection_settlements")
    .map((row) => row["protocol"]),
});

export const unconnected: Records = {
  identities: [null],
  consents: ["processing_grant"],
  notices: [],
  settlements: [],
};

const webUser = (fidy: Fidy, user: string, session: Session): WebUser => {
  const store = fidy.user(user);
  const calls = sessionCalls(fidy, session);

  return {
    ...calls,
    user,
    store,
    issued: Effect.flatMap(calls.issue, ({ body }) => Schema.decodeUnknownEffect(Issued)(body)),
    records: Effect.sync(() => recordsOf(store)),
  };
};

const signUp = Effect.fn(function* (fidy: Fidy, subject: string) {
  const web = browser(fidy.runtime);
  const { proof } = yield* web.verified(subject);
  yield* web.post("/web/providers/google/complete", proof);
  const redeemed = yield* web.post("/web/pairings/redeem", proof);
  const cookie = redeemed.headers.get("set-cookie")?.split(";")[0] ?? "";

  const [route] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Owned]))(
    fidy.directory.rows("SELECT session_id,user_id FROM session_routes")
  );

  return webUser(fidy, route.user_id, { id: route.session_id, cookie });
});

const openSession = Effect.fn(function* (fidy: Fidy, user: string) {
  const id = newId();
  const bearer = id.replaceAll("-", "").padEnd(sessionBearerLength, "0");
  const digest = new Uint8Array(yield* digestBytes(new TextEncoder().encode(bearer))).buffer;
  const now = yield* Clock.currentTimeMillis;
  const hardExpiry = now + sessionLifetimeMs;
  fidy
    .user(user)
    .rows(
      "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES(?,?,?,?,?,?,?,?)",
      id,
      id,
      user,
      digest,
      now,
      now + freshSessionMs,
      hardExpiry,
      hardExpiry
    );
  fidy.directory.rows(
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES(?,?,?,?,?)",
    digest,
    user,
    id,
    id,
    hardExpiry
  );

  return webUser(fidy, user, { id, cookie: "__Host-fidy_session=" + bearer });
});

const seedUser = Effect.fn(function* (fidy: Fidy) {
  const user = newId();
  const store = fidy.user(user);
  const now = yield* Clock.currentTimeMillis;
  yield* native(() => fidy.directory.fetch(storeReadinessUrl));
  yield* native(() => store.fetch(ownerCheckUrl, { method: "POST" }));
  store.rows(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,trial_started_at_ms,trial_ends_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?,?,?)",
    user,
    now,
    now,
    now + trialLengthMs
  );
  store.rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('web',?,'processing_grant',?)",
    user,
    now
  );
  yield* native(() => store.fetch(ownerCheckUrl, { method: "POST" }));

  return yield* openSession(fidy, user);
});

export const openConnectionJourney = Effect.fn(function* (
  overrides: Parameters<typeof openFidy>[0] = {}
) {
  const fidy = yield* openFidy(overrides);

  const say = Effect.fn(function* (
    caller: string,
    content: InboundContent,
    options: Partial<Omit<Parameters<typeof inboundWith>[1], "content" | "caller">> = {}
  ) {
    const before = (yield* messages(fidy)).length;
    yield* fidy.advance(messageGapMs);
    yield* inboundWith(fidy.runtime, { caller, content, ...options });

    return (yield* messages(fidy)).slice(before).map(({ to, text }) => ({ to, text }));
  });

  const accept = Effect.fn(function* (caller: string, options: Parameters<typeof say>[2] = {}) {
    const invitation = (yield* messages(fidy)).findLast(
      ({ to, invites }) => invites && to === caller
    );

    return yield* say(caller, acceptance, { reply: invitation?.id ?? "", ...options });
  });

  const advanceTo = Effect.fn(function* (instant: number) {
    yield* fidy.advance(instant - (yield* Clock.currentTimeMillis));
  });

  const accepted = Effect.fn(function* (web: WebUser, caller: string) {
    const issued = yield* web.issued;
    yield* say(caller, connectMessage(issued.code));
    yield* accept(caller);

    return issued;
  });

  return {
    fidy,
    signUp: (subject: string): ReturnType<typeof signUp> => signUp(fidy, subject),
    webUser: seedUser(fidy),
    openSession: (user: string): ReturnType<typeof openSession> => openSession(fidy, user),
    routes: Effect.sync(() =>
      fidy.directory.rows("SELECT user_id AS user,bsuid AS caller,established FROM whatsapp_routes")
    ),
    exchanges: Effect.sync(() =>
      fidy.directory
        .rows("SELECT bsuid FROM whatsapp_consent_exchanges ORDER BY rowid")
        .map((row) => row["bsuid"])
    ),
    say,
    accept,
    accepted,
    advanceTo,
  };
});
