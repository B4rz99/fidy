import { Clock, Duration, Effect, Predicate, Schema } from "effect";
import { vi } from "vitest";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { whatsappSignupDisclosure } from "~/consent/operations";
import { DisclosureSnapshot } from "~/consent/declarations";
import { newId } from "~/secret-material/secret-material";
import {
  type InProcessCore,
  inProcessCore,
  kapsoWebhookSecret,
  portfolio,
} from "./in-process-core.test-fixture";

const bearerBytes = 32;

const secondMs = 1000;

const refusedStatus = 422;

const acceptedStatus = 204;

const origin = `https://${productionTopology.ingress.hostname}`;

export const others = "10000000-0000-4000-8000-000000000016";

type Row = Readonly<Record<string, SqlStorageValue>>;

type Purpose = "email" | "category" | "layout" | "receipt";

type Query = (sql: string, ...bindings: SqlStorageValue[]) => ReadonlyArray<Row>;

type Exchange = Readonly<{ method: string; body: unknown; headers: Record<string, string> }>;

type Call = (path: string, exchange?: Partial<Exchange>) => Effect.Effect<Response>;

export type InProcessUser = Readonly<{
  user: string;
  session: string;
  bearer: string;
  recipient: string;
  rows: Query;
  app: Call;
  browser: Call;
  whatsApp: (message: Readonly<Record<string, Schema.Json>>) => Effect.Effect<Response>;
  sendEmail: (to: string, original: string) => Effect.Effect<number>;
}>;

export type Journey = InProcessCore &
  Readonly<{
    directoryRows: Query;
    providerRows: Query;
    replies: (purpose: Purpose, contents: ReadonlyArray<unknown>) => void;
    requests: (purpose: Purpose) => ReadonlyArray<string>;
    messages: () => ReadonlyArray<string>;
    join: (options?: Joining) => Effect.Effect<InProcessUser>;
  }>;

type Joining = Partial<Readonly<{ consent: boolean; carrier: "app" | "browser"; phone: boolean }>>;

const promised = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const querying =
  ({ storage }: Pick<InProcessCore["directory"], "storage">): Query =>
  (sql, ...bindings) =>
    storage.sql.exec(sql, ...bindings).toArray();

const encoded = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const disclosure = Schema.encodeSync(Schema.fromJsonString(DisclosureSnapshot))(
  whatsappSignupDisclosure()
);

const bodyOf = (body: unknown): string | Uint8Array<ArrayBuffer> => {
  if (Schema.is(Schema.String)(body)) return body;

  return Predicate.isUint8Array(body) ? Uint8Array.from(body) : encoded(body);
};

const caller =
  (core: InProcessCore, credentials: Readonly<Record<string, string>>): Call =>
  (path, { method, body, headers } = {}) => {
    const url = new URL(path, origin);
    const sent = new Headers({ "CF-Connecting-IP": "192.0.2.1", ...credentials, ...headers });

    if (body === undefined) {
      return promised(() =>
        core.request(new Request(url, { method: method ?? "GET", headers: sent }))
      );
    }

    if (!sent.has("content-type")) sent.set("content-type", "application/json");

    return promised(() =>
      core.request(
        new Request(url, { method: method ?? "POST", headers: sent, body: bodyOf(body) })
      )
    );
  };

const digestOf = (text: string): ArrayBuffer =>
  new Uint8Array(new Bun.CryptoHasher("sha256").update(text).digest()).buffer;

const inbound =
  (core: InProcessCore, recipient: string): InProcessUser["whatsApp"] =>
  (message) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const body = encoded({
        phone_number_id: portfolio,
        conversation: { business_scoped_user_id: recipient },
        message: {
          id: newId(),
          timestamp: String(Math.floor(now / secondMs)),
          from_user_id: recipient,
          ...message,
        },
      });

      return yield* caller(core, {
        "x-webhook-event": "whatsapp.message.received",
        "x-webhook-signature": new Bun.CryptoHasher("sha256", kapsoWebhookSecret)
          .update(body)
          .digest("hex"),
        "x-idempotency-key": newId(),
      })("/providers/kapso/callback", { body });
    });

const delivery =
  (core: InProcessCore): InProcessUser["sendEmail"] =>
  (to, original) =>
    Effect.gen(function* () {
      const bytes = new TextEncoder().encode(original);
      const refusals: string[] = [];

      yield* promised(() =>
        core.email({
          from: "sender@example.com",
          to,
          rawSize: bytes.length,
          raw: new Blob([bytes]).stream(),
          setReject: (reason) => {
            refusals.push(reason);
          },
        })
      );

      return refusals.length > 0 ? refusedStatus : acceptedStatus;
    });

type Identity = Readonly<Pick<InProcessUser, "user" | "session" | "bearer" | "recipient">>;

const sessionRows = (
  core: InProcessCore,
  { user, session, bearer }: Identity,
  { now, carrier }: Readonly<{ now: number; carrier: string }>
): void => {
  const digest = digestOf(bearer);
  const lasts = now + Duration.toMillis("90 days");
  const { sql } = core.user(user).storage;

  core.directory.storage.sql.exec(
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms,carrier) VALUES (?,?,?,?,?,?)",
    digest,
    user,
    session,
    "route-" + session,
    lasts,
    carrier
  );
  sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES (?,'CO','es-CO','America/Bogota',?)",
    user,
    now
  );
  sql.exec(
    "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES (?,?,?,?,?,?,?,?)",
    session,
    newId(),
    user,
    digest,
    now,
    now + Duration.toMillis("10 minutes"),
    now + Duration.toMillis("30 days"),
    lasts
  );
  sql.exec("INSERT INTO categories VALUES (?,'Otros',1)", others);
};

const phoneRows = (core: InProcessCore, { user, recipient }: Identity, now: number): void => {
  const { sql } = core.user(user).storage;

  core.directory.storage.sql.exec(
    "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,established) VALUES(?,?,?,?,1)",
    portfolio,
    recipient,
    user,
    "contact-" + user
  );
  sql.exec(
    "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_verified_at_ms=? WHERE id=?",
    portfolio,
    recipient,
    now,
    user
  );
};

const windowLeadMs = 3_600_000;

export const openWindow = ({
  user,
  instant,
}: Readonly<{ user: InProcessUser; instant: number }>): void => {
  const [session, turn] = [newId(), newId()];
  user.rows(
    "UPDATE users SET whatsapp_verified_at_ms=? WHERE id=?",
    instant - windowLeadMs,
    user.user
  );
  user.rows(
    "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) VALUES(?,?,'{}',?,?)",
    session,
    user.user,
    instant,
    instant
  );
  user.rows(
    "INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state) VALUES(?,?,?,?,?,'hola','completed')",
    turn,
    user.user,
    session,
    instant,
    instant
  );
  user.rows(
    "INSERT INTO hosted_whatsapp_inbound(turn_id,user_id,portfolio,bsuid,message,endpoint,occurred_ms,correlation) VALUES(?,?,?,?,?,?,?,?)",
    turn,
    user.user,
    portfolio,
    user.recipient,
    "wamid." + turn,
    portfolio,
    instant,
    turn
  );
};

const opened = (object: Pick<InProcessCore["directory"], "fetch">): Promise<Response> =>
  object.fetch("https://fixture.invalid/open");

const joining = (core: InProcessCore): Journey["join"] =>
  Effect.fn(function* ({ consent = true, carrier = "app", phone = false } = {}) {
    const user = newId();

    const identity = {
      user,
      session: newId(),
      bearer: crypto.getRandomValues(new Uint8Array(bearerBytes)).toBase64({
        alphabet: "base64url",
        omitPadding: true,
      }),
      recipient: "CO." + user.replaceAll("-", ""),
    };

    const store = core.user(user);
    yield* promised(() => Promise.all([opened(store), opened(core.directory)]));
    const now = yield* Clock.currentTimeMillis;
    sessionRows(core, identity, { now, carrier });

    if (phone) phoneRows(core, identity, now);

    if (consent) {
      store.storage.sql.exec(
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES(?,?,'processing_grant',?,?)",
        newId(),
        user,
        now,
        disclosure
      );
    }

    return {
      ...identity,
      rows: querying(store),
      app: caller(core, { authorization: "Bearer " + identity.bearer }),
      browser: caller(core, {
        origin: browserOrigins.production,
        cookie: "__Host-fidy_session=" + identity.bearer,
        "Fidy-Session-Binding": identity.session,
      }),
      whatsApp: inbound(core, identity.recipient),
      sendEmail: delivery(core),
    };
  });

export const startJourney = (overrides?: Readonly<Record<string, string>>): Journey => {
  const core = inProcessCore(overrides);
  const providerRows = querying(core.provider);
  vi.stubGlobal("fetch", core.outbound);

  const prepare = (purpose: Purpose, kind: "replies" | "requests"): string => {
    const [table, column] = [
      `${purpose}_model_${kind}`,
      kind === "replies" ? "content" : "body",
    ] as const;

    core.provider.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${table}(${column} TEXT NOT NULL)`);

    return table;
  };

  return {
    ...core,
    directoryRows: querying(core.directory),
    providerRows,
    replies: (purpose, contents): void => {
      const table = prepare(purpose, "replies");
      core.provider.storage.sql.exec(`DELETE FROM ${table}`);

      for (const content of contents) {
        core.provider.storage.sql.exec(`INSERT INTO ${table} VALUES(?)`, encoded(content));
      }
    },
    requests: (purpose) =>
      providerRows(`SELECT body FROM ${prepare(purpose, "requests")}`).map(({ body }) =>
        String(body)
      ),
    messages: (): ReadonlyArray<string> => {
      const known = providerRows(
        "SELECT 1 FROM sqlite_schema WHERE name='email_provider_requests'"
      ).length;

      return known === 0
        ? []
        : providerRows(
            "SELECT detail FROM email_provider_requests WHERE kind='whatsapp' ORDER BY id"
          ).map(({ detail }) => String(detail));
    },
    join: joining(core),
  };
};
