import { Config, Data, Deferred, Effect, Predicate, Schema } from "effect";
import { vi } from "vitest";
import { DisclosureSnapshot } from "~/consent/declarations";
import { Sha256Digest } from "~/consent/model.pure";
import { whatsappSignupDisclosure } from "~/consent/operations";
import { Notice } from "~/notices/model.pure";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { newId } from "~/secret-material/secret-material";
import { alice, bob } from "~/test-support/financial-user-store.test-fixture";
import {
  InProcessNamespace,
  type InProcessObject,
} from "~/test-support/in-process-objects.test-fixture";
import core, {
  Directory,
  Erasure,
  Maintenance,
  Pricing,
  UserStore,
} from "~/test-support/settled-worker.test-fixture";
import { native, userStoreImageVariable } from "~/test-support/user-store.test-fixture";
import { WhatsAppTurnAdmission } from "~/whatsapp/whatsapp-contract";
import publicWorker from "~/workers/public-worker";
import { HostedTurnProcessing, HostedTurnProposal } from "./declarations";
import { TranscriptText } from "./model.pure";
import { HostedProviderControl } from "./provider.test-fixture";

export { alice, bob };

type Subject = typeof alice;

type CoreEnvironment = Parameters<typeof core.fetch>[1];

type UserEnvironment = ConstructorParameters<typeof UserStore>[1];

type PublicEnvironment = Parameters<typeof publicWorker.fetch>[1];

type ProviderEnvironment = ConstructorParameters<typeof HostedProviderControl>[1];

type SharedEnvironment = CoreEnvironment &
  UserEnvironment &
  ConstructorParameters<typeof Directory>[1] &
  ConstructorParameters<typeof Erasure>[1] &
  ConstructorParameters<typeof Maintenance>[1] &
  ConstructorParameters<typeof Pricing>[1];

const accepted = 202;

const sessionLifetimeMs = 7_776_000_000;

const idleSessionMs = 3_600_000;

const freshSessionMs = 600_000;

export const turnInstant = Date.parse("2026-12-10T15:00:00Z");

export const whatsappSender = {
  portfolio: "123456789012345",
  bsuid: "CO.13491208655302741918",
  endpoint: "987654321012345",
} as const;

const isSharedEnvironment = (value: unknown): value is SharedEnvironment =>
  Predicate.hasProperty(value, "USER_STORE") && Predicate.hasProperty(value, "DIRECTORY");

const isPublicEnvironment = (value: unknown): value is PublicEnvironment =>
  Predicate.hasProperty(value, "CORE");

const isProviderEnvironment = (value: unknown): value is ProviderEnvironment =>
  Predicate.hasProperty(value, "INGRESS");

const checked =
  <Value>(is: (value: unknown) => value is Value) =>
  (value: unknown): Value => {
    if (!is(value)) throw new Error("The in-process environment is incomplete");

    return value;
  };

const storeImage = Effect.runSync(
  Config.String(userStoreImageVariable).pipe(
    Effect.flatMap((path) => native(() => Bun.file(path).text())),
    Effect.orDie,
    Effect.cached
  )
);

const consent = Schema.encodeSync(Schema.fromJsonString(DisclosureSnapshot))(
  whatsappSignupDisclosure()
);

class TurnRefused extends Data.TaggedError("TurnRefused")<{ status: number; body: string }> {}

export type FixtureCall = Readonly<{ name: string; arguments: Schema.Json }>;

type Variables = Readonly<Record<string, string | WorkerVersionMetadata>>;

type Exec = (sql: string, ...bindings: ReadonlyArray<SqlStorageValue>) => ReadonlyArray<unknown>;

type Ingress = (request: Request) => Promise<Response>;

type Post = (path: string, body: unknown, subject?: Subject) => Effect.Effect<Response>;

type Store = InProcessObject<SharedEnvironment>;

const fakeTime = Effect.acquireRelease(
  Effect.sync(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: turnInstant });
  }),
  () =>
    Effect.sync(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    })
);

const deploymentVariables = (
  image: string,
  deployment: Readonly<Record<string, string>>,
  without: ReadonlyArray<string>
): Variables =>
  Object.fromEntries(
    Object.entries({
      FIXTURE_USER_STORE_IMAGE: image,
      BROWSER_ORIGIN: browserOrigins.production,
      CF_VERSION_METADATA: { id: "in-process", tag: "", timestamp: "" },
      SQLITE_STORE_CAPACITY_BYTES: "1000000000",
      OPENAI_API_KEY: "fixture-openai",
      HOSTED_AI_MODEL: "gpt-6-luna",
      KAPSO_API_KEY: "test-kapso-key",
      WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "",
      WHATSAPP_BUSINESS_PORTFOLIO_ID: whatsappSender.portfolio,
      ...deployment,
    }).filter(([name]) => !without.includes(name))
  );

type CoreObjects = Readonly<{
  environment: () => SharedEnvironment;
  store: (subject: Subject) => Store;
  directory: Store;
}>;

const coreObjects = (variables: Variables): CoreObjects => {
  const environment = (): SharedEnvironment =>
    checked(isSharedEnvironment)({ ...namespaces, ...variables });

  const namespaces = {
    USER_STORE: new InProcessNamespace<SharedEnvironment>(UserStore, environment, "copied"),
    DIRECTORY: new InProcessNamespace<SharedEnvironment>(Directory, environment, "copied"),
    ERASURE: new InProcessNamespace<SharedEnvironment>(Erasure, environment),
    MAINTENANCE: new InProcessNamespace<SharedEnvironment>(Maintenance, environment),
    PRICING: new InProcessNamespace<SharedEnvironment>(Pricing, environment),
  };

  return {
    environment,
    store: (subject) => namespaces.USER_STORE.getByName(subject.user),
    directory: namespaces.DIRECTORY.getByName("directory-v1"),
  };
};

const publicIngress =
  (environment: () => SharedEnvironment): Ingress =>
  (request) =>
    publicWorker.fetch(
      request,
      checked(isPublicEnvironment)({
        BROWSER_ORIGIN: browserOrigins.production,
        PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
        CORE: {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            core.fetch(new Request(input, init), environment()),
        },
      })
    );

export type FixtureReply =
  | ReadonlyArray<FixtureCall>
  | Readonly<{ says: string }>
  | Readonly<{ repeats: FixtureCall }>
  | "stops"
  | "fails"
  | "hangs";

const scriptedReply = (reply: FixtureReply, round: number): Promise<Response> | Response => {
  if (reply === "hangs") return Promise.withResolvers<Response>().promise;

  if (reply === "fails") return new Response(null, { status: 500 });

  const said = reply === "stops" ? { says: "Listo." } : reply;

  const asked = "says" in said ? [] : said;

  const calls = "repeats" in asked ? [asked.repeats, asked.repeats] : asked;

  const choice =
    "says" in said
      ? { message: { role: "assistant", content: said.says }, finish_reason: "stop" }
      : {
          message: {
            role: "assistant",
            content: null,
            tool_calls: calls.map((call, index) => ({
              id: "repeats" in said ? "repeated" : `round-${round}-${index}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          },
          finish_reason: "tool_calls",
        };

  return Response.json({
    choices: [choice],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  });
};

type Provider = Readonly<{
  provider: InProcessObject<ProviderEnvironment>;
  control: (path: string, body?: Schema.Json) => Effect.Effect<Response>;
  modelCalls: (calls: ReadonlyArray<FixtureCall>) => Effect.Effect<Response>;
  modelReplies: (replies: ReadonlyArray<FixtureReply>) => void;
  inferenceStarted: Effect.Effect<void>;
  modelRequests: ReadonlyArray<Pick<Request, "text">>;
}>;

const startProvider = (ingress: Ingress): Provider => {
  const started = Deferred.makeUnsafe<void>();
  const modelRequests: Array<Pick<Request, "text">> = [];
  const script: Array<FixtureReply> = [];

  const provider = new InProcessNamespace<ProviderEnvironment>(HostedProviderControl, () =>
    checked(isProviderEnvironment)({ INGRESS: { fetch: ingress } })
  ).getByName("provider");

  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);

    if (new URL(request.url).hostname === "api.openai.com") {
      modelRequests.push(request.clone());
      Deferred.doneUnsafe(started, Effect.void);
      const reply = script.shift();

      if (reply !== undefined) return Promise.resolve(scriptedReply(reply, script.length));
    }

    return provider.fetch(request);
  });

  const control = (path: string, body?: Schema.Json): Effect.Effect<Response> =>
    native(() =>
      provider.fetch(
        "https://fixture.invalid/" + path,
        body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }
      )
    );

  return {
    provider,
    control,
    modelRequests,
    modelReplies: (replies): void => {
      script.push(...replies);
    },
    inferenceStarted: Deferred.await(started),
    modelCalls: (calls) =>
      control(
        "tools",
        calls.map((call) => ({ name: call.name, arguments: JSON.stringify(call.arguments) }))
      ),
  };
};

const rows =
  (object: Store): Exec =>
  (sql, ...bindings) =>
    object.storage.sql.exec(sql, ...bindings).toArray();

const open = (object: Store): Effect.Effect<void> =>
  native(() => object.fetch("https://user.invalid/none")).pipe(Effect.asVoid);

const seedSession = Effect.fn(function* (subject: Subject, store: Store, directory: Store) {
  const exec = rows(store);

  const digest = yield* native(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(subject.bearer))
  );

  rows(directory)(
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES (?,?,?,?,?)",
    digest,
    subject.user,
    subject.session,
    "route-" + subject.session,
    turnInstant + sessionLifetimeMs
  );
  exec(
    "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES (?,?,?,?,?,?,?,?)",
    subject.session,
    newId(),
    subject.user,
    digest,
    turnInstant,
    turnInstant + freshSessionMs,
    turnInstant + idleSessionMs,
    turnInstant + sessionLifetimeMs
  );
});

const seed = Effect.fn(function* (subject: Subject, store: Store, directory: Store) {
  const exec = rows(store);
  yield* open(store);

  exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES (?,'CO','es-CO','America/Bogota',?)",
    subject.user,
    turnInstant
  );
  yield* seedSession(subject, store, directory);
  exec("INSERT INTO categories VALUES (?,'Otros',1)", "10000000-0000-4000-8000-000000000016");
  exec("INSERT INTO categories VALUES (?,'Mercado',2)", "10000000-0000-4000-8000-000000000012");
});

type Browser = Readonly<{
  send: (
    target: Readonly<{ path: string; method: string }>,
    body?: unknown,
    subject?: Subject
  ) => Effect.Effect<Response>;
  post: Post;
}>;

const browser = (ingress: Ingress): Browser => {
  const send = (
    { path, method }: Readonly<{ path: string; method: string }>,
    body?: unknown,
    subject: Subject = alice
  ): Effect.Effect<Response> =>
    native(() =>
      ingress(
        new Request(`https://${productionTopology.ingress.hostname}${path}`, {
          method,
          headers: {
            origin: browserOrigins.production,
            cookie: "__Host-fidy_session=" + subject.bearer,
            "Fidy-Session-Binding": subject.session,
            "content-type": "application/json",
            "cf-connecting-ip": "192.0.2.35",
          },
          body: body === undefined ? null : JSON.stringify(body),
        })
      )
    );

  return {
    send,
    post: (path, body, subject) =>
      send({ path: "/web/hosted-turns" + path, method: "POST" }, body, subject),
  };
};

const decoded =
  <Value, Encoded>(schema: Schema.Codec<Value, Encoded>) =>
  (response: Response): Effect.Effect<Value> =>
    native(() => response.text()).pipe(
      Effect.flatMap((body) =>
        response.status === accepted
          ? Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(Effect.orDie)
          : Effect.die(new TurnRefused({ status: response.status, body }))
      )
    );

type Proposal = typeof HostedTurnProposal.Type;

type Conversation = Readonly<{
  start: (text?: string) => Effect.Effect<string>;
  runAlarm: Effect.Effect<void>;
  proposal: (turnId: string) => Effect.Effect<Proposal>;
  deliver: (turnId: string, receipt: string) => Effect.Effect<Response>;
  answer: (text?: string) => Effect.Effect<Proposal>;
  converse: (text?: string) => Effect.Effect<Proposal>;
}>;

const conversation = (post: Post, store: Store): Conversation => {
  const start = (text = "Consulta el saldo."): Effect.Effect<string> =>
    post("", { text }).pipe(
      Effect.flatMap(decoded(HostedTurnProcessing)),
      Effect.map(({ turnId }) => turnId)
    );

  const runAlarm = native(() => store.runAlarm()).pipe(Effect.asVoid);

  const proposal = (turnId: string): Effect.Effect<Proposal> =>
    post("/progress", { turnId }).pipe(Effect.flatMap(decoded(HostedTurnProposal)));

  const deliver = (turnId: string, receipt: string): Effect.Effect<Response> =>
    post("/delivery", { turnId, receipt });

  const answer = Effect.fn(function* (text?: string) {
    const turnId = yield* start(text);
    yield* runAlarm;

    return yield* proposal(turnId);
  });

  const converse = (text?: string): Effect.Effect<Proposal> =>
    answer(text).pipe(Effect.tap((reply) => deliver(reply.turnId, reply.receipt)));

  return { start, runAlarm, proposal, deliver, answer, converse };
};

type WhatsAppMessage = Readonly<{ message: string; reply: string; at: number }>;

type WhatsApp = Readonly<{
  verifyWhatsApp: () => void;
  receiveWhatsApp: (text: string, message?: Partial<WhatsAppMessage>) => Effect.Effect<Response>;
}>;

const whatsapp = (store: Store, directory: Store): WhatsApp => {
  const verifyWhatsApp = (): void => {
    rows(store)(
      "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_endpoint=?,whatsapp_verified_at_ms=? WHERE id=?",
      whatsappSender.portfolio,
      whatsappSender.bsuid,
      whatsappSender.endpoint,
      turnInstant,
      alice.user
    );
    rows(directory)(
      "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,established) VALUES(?,?,?,'fixture',1)",
      whatsappSender.portfolio,
      whatsappSender.bsuid,
      alice.user
    );
  };

  const receiveWhatsApp = Effect.fn(function* (
    text: string,
    { message = newId(), reply, at = turnInstant }: Partial<WhatsAppMessage> = {}
  ) {
    const quoted = reply === undefined ? {} : { replyToMessageId: reply };

    const event = yield* Schema.decodeEffect(WhatsAppTurnAdmission)({
      userId: alice.user,
      portfolioId: whatsappSender.portfolio,
      bsuid: whatsappSender.bsuid,
      businessPhoneNumberId: whatsappSender.endpoint,
      messageId: message,
      occurredAtMs: at,
      receivedAtMs: at,
      text,
      ...quoted,
    }).pipe(Effect.flatMap(Schema.encodeEffect(WhatsAppTurnAdmission)), Effect.orDie);

    return yield* native(() =>
      store.fetch("https://user.invalid/hosted-turn/whatsapp", {
        method: "POST",
        body: JSON.stringify(event),
      })
    );
  });

  return { verifyWhatsApp, receiveWhatsApp };
};

export const hostedTurns = Effect.fn(function* ({
  deployment = {},
  without = [],
  held = false,
}: Partial<
  Readonly<{
    deployment: Readonly<Record<string, string>>;
    without: ReadonlyArray<string>;
    held: boolean;
  }>
> = {}) {
  yield* fakeTime;

  const { environment, store, directory } = coreObjects(
    deploymentVariables(yield* storeImage, deployment, without)
  );

  const ingress = publicIngress(environment);
  const provider = startProvider(ingress);
  const client = browser(ingress);

  const grantConsent = (subject: Subject = alice): void => {
    rows(store(subject))(
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES(?,?,'processing_grant',?,?)",
      newId(),
      subject.user,
      turnInstant,
      consent
    );
  };

  yield* open(directory);
  yield* Effect.forEach([alice, bob], (subject) => seed(subject, store(subject), directory), {
    discard: true,
  });
  grantConsent();

  if (!held) yield* provider.control("release");

  return {
    ...provider,
    ...client,
    ...conversation(client.post, store(alice)),
    ...whatsapp(store(alice), directory),
    user: store(alice),
    exec: rows(store(alice)),
    execFor: (subject: Subject): Exec => rows(store(subject)),
    execDirectory: rows(directory),
    grantConsent,
    replaceBrowser: Effect.gen(function* () {
      const replacement = { ...alice, session: newId(), bearer: "3".repeat(alice.bearer.length) };
      rows(store(alice))(
        "UPDATE web_sessions SET revoked_at_ms=? WHERE id=?",
        turnInstant,
        alice.session
      );
      yield* seedSession(replacement, store(alice), directory);

      return replacement;
    }),
    advance: (milliseconds: number): Effect.Effect<void> =>
      native(() => vi.advanceTimersByTimeAsync(milliseconds)).pipe(Effect.asVoid),
  };
});

const noticeRetentionMs = 604_800_000;

const sha256HexLength = 64;

export const unseenNotice = "20000000-0000-4000-8000-000000000001";

export const markSeen: FixtureCall = {
  name: "notices__markNoticesSeen",
  arguments: { payload: { ids: [unseenNotice] } },
};

export const keepUnseenNotice = Effect.fn(function* ({ exec }: Readonly<{ exec: Exec }>) {
  const notice = yield* Schema.encodeEffect(Schema.fromJsonString(Notice))(
    Notice.cases.UnsupportedSender.make({
      digest: Sha256Digest.make("a".repeat(sha256HexLength)),
      text: TranscriptText.make("No reconozco ese remitente."),
    })
  );

  exec(
    "INSERT INTO whatsapp_notices(id,user_id,kind,natural_key,notice_json,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,outcome) VALUES(?,?,'UnsupportedSender','sender',?,'sender',?,?,?,?,'unreachable')",
    unseenNotice,
    alice.user,
    notice,
    turnInstant,
    turnInstant,
    turnInstant,
    turnInstant + noticeRetentionMs
  );
});
