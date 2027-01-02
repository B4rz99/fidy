import { it } from "@effect/vitest";
import { Data, Effect, Predicate, Result, Schema } from "effect";
import { Hex } from "effect/encoding";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeEach, expect, vi } from "vitest";
import { webSignupOffer } from "~/consent/operations";
import {
  type ExternalEventRoute,
  bootstrapCompleteUrl,
  directoryName,
  externalLookupUrl,
  externalReserveUrl,
  routeIssuedHeader,
} from "~/directory/directory-contract";
import {
  ErasureHandoff,
  localPurgeUrl,
  participantFenceUrl,
} from "~/erasure-store/erasure-store-contract";
import { localEmailUrl } from "~/ingestion/ingestion-contract";
import {
  maintenanceName,
  ownerCheckUrl,
  retireLifetimeUrl,
} from "~/maintenance/maintenance-contract";
import { ProviderBrowserProof } from "~/provider-authentication/declarations";
import { type BillingRegistration, pricingName } from "~/subscription/subscription-contract";
import { multipartUploads } from "~/ingestion/memory-bucket.test-fixture";
import { InProcessStorage } from "~/test-support/in-process-storage.test-fixture";
import {
  alice,
  bob,
  category,
  transaction,
} from "~/test-support/financial-user-store.test-fixture";
import {
  InProcessNamespace,
  isDurableObjectNamespace,
} from "~/test-support/in-process-objects.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { type WhatsAppLifecycleWork, statusDeliveryUrl } from "~/whatsapp/whatsapp-contract";
import core, { Directory, Erasure, Maintenance, Pricing, UserStore } from "~/workers/core-worker";
import publicWorker from "~/workers/public-worker";
import type { ErasureOperatorAction } from "./erasure-contract";
import { registryBody, registryObject } from "~/erasure/internal/registry-object";
import { ErasureOperatorReceipt, ErasureReceipt } from "./model.pure";

const minute = 60_000;

const day = 86_400_000;

const sqliteNow = new InProcessStorage().sql
  .exec("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER) AS now")
  .one();

const start = Number(sqliteNow.now) - 60 * minute;

const now = (): number => Number(vi.getMockedSystemTime());

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const origin = "https://app.fidyapp.com";

const issuer = "https://erasure-fixture.cloudflareaccess.com";

const registryName = "erasure-registry-v1";

const providerSubject = { issuer: "https://accounts.google.com", subject: "google-alice" };

type Subject = typeof alice;

type Row = Record<string, SqlStorageValue>;

type Stored = Readonly<{
  bytes: Uint8Array;
  etag: string;
  options: R2PutOptions;
}>;

const encoded = (value: unknown): Uint8Array =>
  Predicate.isUint8Array(value) ? value : new TextEncoder().encode(String(value));

const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const digestOf = (text: string): ArrayBuffer =>
  new Uint8Array(Result.getOrThrow(Hex.decode(sha256(text)))).buffer;

type Hold = Readonly<{ reached: Promise<void>; release: () => void }>;

class MemoryBucket {
  readonly objects = new Map<string, Stored>();
  private readonly uploads = multipartUploads({
    land: (write) => this.arrive().then(write),
    write: (key, value, options) => Promise.resolve(this.store(key, value, options)),
  });
  readonly createMultipartUpload = this.uploads.createMultipartUpload;
  readonly resumeMultipartUpload = this.uploads.resumeMultipartUpload;
  private version = 0;
  private arrive: () => Promise<void> = () => Promise.resolve();
  hold(): Hold {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.arrive = (): Promise<void> => {
      reached.resolve();

      return released.promise;
    };

    return { reached: reached.promise, release: released.resolve };
  }
  private view(key: string): Awaited<ReturnType<R2Bucket["get"]>> {
    const stored = this.objects.get(key);

    if (stored === undefined) return null;
    const { bytes, etag, options } = stored;
    const value = new TextDecoder().decode(bytes);
    const object = registryObject({ key, etag, size: bytes.length, uploaded: start });

    return {
      ...registryBody({ object, value }),
      writeHttpMetadata: () => undefined,
      customMetadata: options.customMetadata ?? {},
      checksums: { sha256: digestOf(value), toJSON: () => ({}) },
    };
  }
  put(key: string, value: unknown, options: R2PutOptions = {}): ReturnType<R2Bucket["get"]> {
    return this.arrive().then(() => {
      const absent = Predicate.hasProperty(options.onlyIf, "etagDoesNotMatch");

      const match = Predicate.hasProperty(options.onlyIf, "etagMatches")
        ? options.onlyIf.etagMatches
        : undefined;

      if (absent && this.objects.has(key)) return null;

      if (match !== undefined && this.objects.get(key)?.etag !== match) return null;

      return this.store(key, value, options);
    });
  }
  private store(
    key: string,
    value: unknown,
    options: R2PutOptions
  ): Awaited<ReturnType<R2Bucket["get"]>> {
    this.version += 1;
    this.objects.set(key, { bytes: encoded(value), etag: String(this.version), options });

    return this.view(key);
  }
  head(key: string): ReturnType<R2Bucket["get"]> {
    return Promise.resolve(this.view(key));
  }
  get(key: string): ReturnType<R2Bucket["get"]> {
    return this.head(key);
  }
  delete(keys: string | ReadonlyArray<string>): Promise<void> {
    for (const key of [keys].flat()) this.objects.delete(key);

    return Promise.resolve();
  }
  list({ prefix, limit }: { prefix: string; limit: number }): Promise<object> {
    const objects = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .slice(0, limit)
      .map((key) => ({ key }));

    return Promise.resolve({ objects });
  }
}

type Environment = ConstructorParameters<typeof UserStore>[1] &
  ConstructorParameters<typeof Directory>[1] &
  ConstructorParameters<typeof Erasure>[1] &
  ConstructorParameters<typeof Maintenance>[1] &
  ConstructorParameters<typeof Pricing>[1] &
  Parameters<typeof core.fetch>[1];

const isEnvironment = <Value extends Readonly<{ USER_STORE: unknown }>>(
  value: Value
): value is Value & Environment => value.USER_STORE !== undefined;

const sent = (): Promise<void> => Promise.resolve();

const queue = { send: sent, sendBatch: sent };

const bindings = {
  SQLITE_STORE_CAPACITY_BYTES: "1000000000",
  CF_VERSION_METADATA: { id: "release" },
  BROWSER_ORIGIN: origin,
  CLOUDFLARE_ACCESS_ISSUER: issuer,
  CLOUDFLARE_ACCESS_AUDIENCE: "fixture-support",
  ERASURE_SUPPORT_AUDIENCE: "fixture-erasure",
  SAMPLE_REVIEW_AUDIENCE: "fixture-review",
  GOOGLE_CLIENT_ID: "client",
  GOOGLE_CLIENT_SECRET: "secret",
  GOOGLE_REDIRECT_URI: "https://api.fidyapp.com/providers/google/callback",
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "pub_test_fixture",
  WOMPI_PRIVATE_KEY: "prv_test_fixture",
  WOMPI_INTEGRITY_SECRET: "test_integrity_fixture",
  KAPSO_API_KEY: "fixture",
  RESEND_API_KEY: "fixture",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: "123456789012345",
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "",
  NOTICE_TEMPLATES_JSON: "{}",
  PROACTIVITY_ENABLED: "disabled",
  WEEKLY_SUMMARY_ENABLED: "disabled",
  ASYNC_HEALTH_ENABLED: "disabled",
  BROWSER_PAIRING_EMAIL_QUEUE: queue,
  STATEMENT_EXTRACTION_QUEUE: queue,
  FORWARDED_EMAIL_QUEUE: queue,
  BILLING_COLLECTION_QUEUE: queue,
  CONNECTION_SYNCHRONIZATION_QUEUE: queue,
};

type Store = Readonly<{
  storage: Readonly<{
    sql: Readonly<{
      exec: (
        sql: string,
        ...values: ReadonlyArray<SqlStorageValue>
      ) => Readonly<{ toArray: () => ReadonlyArray<Row> }>;
    }>;
  }>;
}>;

const exec = (
  store: Store,
  sql: string,
  ...values: ReadonlyArray<SqlStorageValue>
): ReadonlyArray<Row> => store.storage.sql.exec(sql, ...values).toArray();

const fault = (store: Store, trigger: string): void => {
  exec(store, `CREATE TRIGGER fault ${trigger}; END`);
};

const repair = (store: Store): void => {
  exec(store, "DROP TRIGGER fault");
};

class Fleet {
  readonly users = new InProcessNamespace(UserStore, () => this.environment());
  readonly directories = new InProcessNamespace(Directory, () => this.environment());
  readonly registries = new InProcessNamespace(Erasure, () => this.environment());
  readonly maintenances = new InProcessNamespace(Maintenance, () => this.environment());
  readonly pricings = new InProcessNamespace(Pricing, () => this.environment());
  readonly directory = this.directories.getByName(directoryName);
  readonly registry = this.registries.getByName(registryName);
  readonly maintenance = this.maintenances.getByName(maintenanceName);
  readonly pricing = this.pricings.getByName(pricingName);
  readonly email = new MemoryBucket();
  readonly statements = new MemoryBucket();
  readonly samples = new MemoryBucket();
  reference = "";
  private readonly variables: Readonly<Record<string, string>>;
  constructor(variables: Readonly<Record<string, string>> = {}) {
    this.variables = variables;
  }
  environment(): Environment {
    const value = {
      ...bindings,
      ...this.variables,
      USER_STORE: this.users,
      DIRECTORY: this.directories,
      ERASURE: this.registries,
      MAINTENANCE: this.maintenances,
      PRICING: this.pricings,
      EMAIL_BUCKET: this.email,
      STATEMENT_STAGING_BUCKET: this.statements,
      SAMPLE_BUCKET: this.samples,
    };

    if (!isDurableObjectNamespace(this.users) || !isEnvironment(value)) {
      throw new Error("Incomplete fleet");
    }

    return value;
  }
  user(subject: Subject): ReturnType<Fleet["users"]["getByName"]> {
    return this.users.getByName(subject.user);
  }
  send(path: string, init: RequestInit): Effect.Effect<Response> {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", "192.0.2.1");

    return native(() =>
      publicWorker.fetch(new Request("https://api.fidyapp.com" + path, { ...init, headers }), {
        BROWSER_ORIGIN: origin,
        RELEASE_GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
        LOCAL_CANONICAL_READ_BEARER: "",
        PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
        CORE: {
          fetch: (input: RequestInfo | URL, options?: RequestInit) =>
            core.fetch(new Request(input, options), this.environment()),
        },
      })
    );
  }
  browser(subject: Subject, path: string, body?: unknown): Effect.Effect<Response> {
    return this.send(path, {
      method: body === undefined ? "GET" : "POST",
      headers: browserHeaders(subject),
      body: body === undefined ? null : json(body),
    });
  }
  history(subject: Subject): Effect.Effect<number> {
    return this.browser(subject, "/transactions").pipe(Effect.map(({ status }) => status));
  }
  erase(subject: Subject): Effect.Effect<Response> {
    return this.browser(subject, "/web/privacy/erasure", { confirm: true });
  }
}

const browserHeaders = (subject: Subject): Headers =>
  new Headers({
    origin,
    "content-type": "application/json",
    "Fidy-Session-Binding": subject.session,
    cookie: "__Host-fidy_session=" + subject.bearer,
  });

const addSession = (fleet: Fleet, subject: Subject): void => {
  const digest = digestOf(subject.bearer);
  const hard = start + 90 * day;
  exec(
    fleet.directory,
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES(?,?,?,?,?)",
    digest,
    subject.user,
    subject.session,
    "route-" + subject.session,
    hard
  );
  exec(
    fleet.user(subject),
    "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES(?,?,?,?,?,?,?,?)",
    subject.session,
    "pairing-" + subject.session,
    subject.user,
    digest,
    start,
    start + 10 * minute,
    hard,
    hard
  );
};

const seed = Effect.fn(function* (fleet: Fleet, subject: Subject) {
  const user = fleet.user(subject);
  yield* native(() => user.fetch(ownerCheckUrl, { method: "POST" }));
  yield* native(() => fleet.directory.fetch(ownerCheckUrl, { method: "POST" }));
  exec(
    user,
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?)",
    subject.user,
    start
  );
  exec(user, "INSERT INTO categories VALUES(?,'Otros',1)", category);
  exec(
    user,
    "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES(?,?,'10.00','USD','outflow',?,?,?)",
    transaction,
    subject.user,
    category,
    start,
    start
  );
  exec(
    user,
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',?)",
    subject.user,
    start
  );
  addSession(fleet, subject);
  expect(yield* fleet.history(subject)).toBe(200);
});

const seededFleet = Effect.fn(function* (variables: Readonly<Record<string, string>> = {}) {
  const fleet = new Fleet(variables);
  yield* seed(fleet, alice);
  yield* seed(fleet, bob);

  return fleet;
});

const at = (instant: number): void => {
  vi.setSystemTime(instant);
};

const admit = Effect.fn(function* (fleet: Fleet, subject: Subject = alice) {
  const response = yield* fleet.erase(subject);
  expect(response.status).toBe(202);

  const receipt = yield* Schema.decodeUnknownEffect(ErasureReceipt)(
    yield* native(() => response.json())
  );

  fleet.reference = receipt.reference;

  return receipt;
});

const tick = Effect.fn(function* (fleet: Fleet) {
  at(now() + minute);
  exec(fleet.registry, "UPDATE erasure_cases SET next_check_ms=?", now());
  yield* native(() => fleet.registry.runAlarm());
});

const step = (fleet: Fleet): Effect.Effect<typeof ErasureReceipt.Type.state> =>
  tick(fleet).pipe(Effect.map(() => stateOf(fleet)));

const stateOf = (fleet: Fleet): typeof ErasureReceipt.Type.state =>
  Schema.decodeUnknownSync(ErasureReceipt.fields.state)(
    exec(fleet.registry, "SELECT state FROM erasure_cases WHERE user_id=?", alice.user)[0]?.[
      "state"
    ]
  );

const reach = Effect.fn(function* (fleet: Fleet, state: string) {
  const reached = yield* step(fleet).pipe(
    Effect.repeat({ until: (current) => current === state, times: 12 })
  );

  expect(reached).toBe(state);
});

const scopeOf = (fleet: Fleet): typeof ErasureHandoff.Type =>
  Schema.decodeUnknownSync(ErasureHandoff)(
    exec(
      fleet.registry,
      "SELECT user_id AS userId,reference,requested_at_ms AS requestedAtMs FROM erasure_cases"
    )[0]
  );

const post = (
  target: Readonly<{ fetch: (url: string, init: RequestInit) => Promise<Response> }>,
  url: string,
  body: unknown
): Effect.Effect<Response> =>
  native(() =>
    target.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: json(body),
    })
  );

const postStatus = (...call: Parameters<typeof post>): Effect.Effect<number> =>
  post(...call).pipe(Effect.map(({ status }) => status));

type Outcome = Readonly<{ status: string }> & Partial<Readonly<{ reason: string }>>;

type Evidence = Readonly<{
  reference: string;
  custodian: string;
  evidenceRef: string;
  outcome: Outcome;
}>;

const operate = (
  fleet: Fleet,
  action: "receipt" | "custody-evidence" | "custody-scope",
  input: Readonly<Record<string, string | number | Evidence>> = {}
): Effect.Effect<Response> =>
  post(fleet.registry, "https://coordinator.internal/erasure-" + action, {
    userId: alice.user,
    reference: fleet.reference,
    deadlineMs: now() + 5000,
    authority: {
      permission: "titular.erase",
      operatorRef: "operator",
      expiresAtMs: now() + minute,
    },
    ...input,
  });

const receiptOf = Effect.fn(function* (fleet: Fleet) {
  const response = yield* operate(fleet, "receipt");
  expect(response.status).toBe(200);

  return yield* Schema.decodeUnknownEffect(ErasureOperatorReceipt)(
    yield* native(() => response.json())
  );
});

const evidenceId = (serial: number): string =>
  "30000000-0000-4000-8000-" + String(serial).padStart(12, "0");

const evidence = (
  fleet: Fleet,
  serial: number,
  [custodian, outcome]: readonly [string, Outcome]
): Effect.Effect<number> => {
  const { reference } = fleet;

  return operate(fleet, "custody-evidence", {
    evidence: { reference, custodian, evidenceRef: evidenceId(serial), outcome },
  }).pipe(Effect.map(({ status }) => status));
};

const verified = { status: "Verified" };

const accepted = { status: "Accepted" };

const notApplicable = { status: "NotApplicable" };

const pending = ["Cloudflare", "Kapso", "Meta", "Resend", "Wompi"].map((custodian) => ({
  custodian,
  status: "Pending",
}));

const custodians = (fleet: Fleet): ReadonlyArray<Row> =>
  exec(
    fleet.registry,
    "SELECT custodian,observed_use,status FROM erasure_case_custodians WHERE reference=? ORDER BY custodian",
    fleet.reference
  );

const observed = (fleet: Fleet): ReadonlyArray<unknown> =>
  custodians(fleet)
    .filter((row) => row["observed_use"] === 1)
    .map((row) => row["custodian"]);

const pairProvider = Effect.fn(function* (
  fleet: Fleet,
  intent: "login" | "signup",
  subject: string = providerSubject.subject
) {
  const headers = { origin, "content-type": "application/json" };
  const start = yield* fleet.send("/web/pairings", { method: "POST", headers, body: "{}" });

  const proof = yield* Schema.decodeUnknownEffect(ProviderBrowserProof)(
    yield* native(() => start.json())
  );

  const consent = intent === "signup" ? { consentRevision: webSignupOffer() } : {};

  const begun = yield* fleet.send("/web/providers/google/start", {
    method: "POST",
    headers,
    body: json({ ...proof, intent, ...consent }),
  });

  expect(begun.status).toBe(200);
  exec(
    fleet.directory,
    "UPDATE provider_attempts SET state='verified',issuer=?,subject=? WHERE pairing_id=?",
    providerSubject.issuer,
    subject,
    proof.pairingId
  );

  const browse = (path: string): Effect.Effect<Response> =>
    fleet.send(path, { method: "POST", headers, body: json(proof) });

  return {
    proof,
    complete: browse("/web/providers/google/complete"),
    redeem: browse("/web/pairings/redeem"),
  };
});

const establishProvider = (fleet: Fleet, subject: Subject, name: string): void => {
  exec(
    fleet.directory,
    "INSERT INTO provider_routes VALUES(?,?,?,'original-attempt',1)",
    providerSubject.issuer,
    name,
    subject.user
  );
  exec(
    fleet.user(subject),
    "INSERT INTO provider_credentials VALUES(?,?,?,NULL,?)",
    providerSubject.issuer,
    name,
    subject.user,
    start
  );
};

const signing = generateKeyPair("RS256", { extractable: true });

const assertion = Effect.fn(function* (audience: string) {
  const { privateKey } = yield* native(() => signing);
  const seconds = Math.floor(now() / 1000);

  return yield* native(() =>
    new SignJWT({ type: "app", email: "obarboza@fidyapp.com" })
      .setProtectedHeader({ alg: "RS256", kid: "erasure" })
      .setIssuer(issuer)
      .setAudience([audience])
      .setSubject("operator")
      .setIssuedAt(seconds)
      .setExpirationTime(seconds + 600)
      .sign(privateKey)
  );
});

const operatorRoute = Effect.fn(function* (
  fleet: Fleet,
  audience: string,
  command: typeof ErasureOperatorAction.Encoded
) {
  const token = yield* assertion(audience);

  return yield* fleet.send("/internal/titular-erasure", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-access-jwt-assertion": token },
    body: json(command),
  });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
    new URL(new Request(input).url).pathname === "/cdn-cgi/access/certs"
      ? signing
          .then(({ publicKey }) => exportJWK(publicKey))
          .then((key) => Response.json({ keys: [{ ...key, kid: "erasure", alg: "RS256" }] }))
      : Promise.reject(new Error("Unexpected outbound request"))
  );
});

afterAll(() => {
  vi.useRealTimers();
});

const caseRows = (fleet: Fleet): ReadonlyArray<Row> =>
  exec(
    fleet.registry,
    "SELECT user_id,reference,directory_fenced,pricing_fenced,maintenance_fenced FROM erasure_cases"
  );

const requests = (fleet: Fleet, subject: Subject): ReadonlyArray<Row> =>
  exec(fleet.user(subject), "SELECT id,handoff_due_ms FROM erasure_requests");

it.effect("fences exactly the User who confirms and registers one independent case", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const receipt = yield* admit(fleet);
    expect(receipt).toStrictEqual({
      reference: receipt.reference,
      state: "Draining",
      next: "admitted-work",
    });
    expect(yield* admit(fleet)).toStrictEqual(receipt);
    expect(yield* fleet.history(alice)).toBe(401);
    expect(yield* fleet.history(bob)).toBe(200);
    yield* native(() => fleet.user(alice).runAlarm());
    const fenced = { directory_fenced: 1, pricing_fenced: 1, maintenance_fenced: 1 };
    const record = { user_id: alice.user, reference: receipt.reference };
    yield* step(fleet);
    expect(caseRows(fleet)).toStrictEqual([{ ...record, ...fenced }]);

    for (const owner of [fleet.directory, fleet.pricing]) {
      expect(exec(owner, "SELECT user_id,reference FROM erasure_barriers")).toStrictEqual([record]);
    }
  })
);

it.effect("refuses other sessions and new work of a fenced User", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const other = { ...alice, session: evidenceId(90), bearer: "3".repeat(43) };
    addSession(fleet, other);
    const { reference } = yield* admit(fleet);
    expect((yield* fleet.erase(other)).status).toBe(409);

    yield* Effect.forEach(
      [
        ["/web/hosted-turns", { text: "hola" }, 503],
        ["/web/connections/begin", { attempt: evidenceId(91) }, 404],
      ] as const,
      ([path, body, unfenced]) =>
        Effect.gen(function* () {
          expect((yield* fleet.browser(alice, path, body)).status).toBe(401);
          expect((yield* fleet.browser(bob, path, body)).status).toBe(unfenced);
        })
    );

    expect(requests(fleet, alice).map((row) => row["id"])).toStrictEqual([reference]);
  })
);

it.effect("admits only an exact confirmation from a session that is still fresh", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const foreign = { confirm: true, userId: bob.user };
    expect((yield* fleet.browser(alice, "/web/privacy/erasure", foreign)).status).toBe(400);
    at(start + 10 * minute);
    expect((yield* fleet.erase(alice)).status).toBe(401);
    expect([...requests(fleet, alice), ...requests(fleet, bob)]).toStrictEqual([]);
    at(start + 10 * minute - 1);
    expect((yield* fleet.erase(alice)).status).toBe(202);
  })
);

it.effect("repeats a lost handoff until the User has recorded its acknowledgement", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const user = fleet.user(alice);
    fault(fleet.registry, "BEFORE INSERT ON erasure_cases BEGIN SELECT RAISE(ABORT,'lost')");
    const { reference } = yield* admit(fleet);
    yield* native(() => user.runAlarm());
    expect(yield* fleet.history(alice)).toBe(401);
    expect(caseRows(fleet)).toStrictEqual([]);
    expect(requests(fleet, alice)).toStrictEqual([
      { id: reference, handoff_due_ms: start + minute },
    ]);
    repair(fleet.registry);
    fault(
      user,
      "BEFORE UPDATE ON erasure_requests WHEN NEW.handoff_due_ms IS NULL BEGIN SELECT RAISE(ABORT,'lost')"
    );
    at(start + minute);
    yield* native(() => user.runAlarm().catch(() => undefined));
    expect(requests(fleet, alice)).toStrictEqual([
      { id: reference, handoff_due_ms: start + 2 * minute },
    ]);
    const registered = caseRows(fleet).map((row) => row["reference"]);
    expect(registered).toStrictEqual([reference]);
    repair(user);
    at(start + 2 * minute);
    yield* native(() => user.runAlarm());
    expect(requests(fleet, alice)).toStrictEqual([{ id: reference, handoff_due_ms: null }]);
    expect(caseRows(fleet).map((row) => row["reference"])).toStrictEqual(registered);
  })
);

it.effect("shows an operator the receipt of the exact User before the deadline", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const { reference } = yield* admit(fleet);
    yield* native(() => fleet.user(alice).runAlarm());
    expect(yield* receiptOf(fleet)).toStrictEqual({
      reference,
      state: "Draining",
      next: "admitted-work",
      completed: [],
      custodians: pending,
      recoveryUntilMs: null,
    });

    yield* Effect.forEach(
      [
        [{ deadlineMs: now() + 1 }, 200],
        [{ deadlineMs: now() }, 409],
        [{ userId: bob.user }, 409],
      ] as const,
      ([input, status]) =>
        Effect.gen(function* () {
          expect((yield* operate(fleet, "receipt", input)).status).toBe(status);
        })
    );
  })
);

const registration = (subject: Subject, serial: number): typeof BillingRegistration.Encoded => ({
  userId: subject.user,
  operationId: evidenceId(serial),
  admission: {
    kind: "enrollment",
    enrollmentId: evidenceId(serial + 1),
    acceptedPriceId: "22700000-0000-4000-8000-000000000002",
  },
  inputsDigest: "a".repeat(64),
  billingPeriod: "monthly",
  deadlineMs: start + 30 * minute,
});

it.effect("settles the price registrations of a fenced User and refuses new ones", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const held = registration(alice, 10);
    const unknown = registration(alice, 20);

    const register = (input: unknown): Effect.Effect<number> =>
      postStatus(fleet.pricing, "https://pricing.internal/register", input);

    expect(yield* register(held)).toBe(200);
    expect(yield* register(unknown)).toBe(200);
    exec(
      fleet.user(alice),
      "INSERT INTO billing_admissions(operation_id,user_id,subject_id,request) VALUES(?,?,?,?)",
      evidenceId(10),
      alice.user,
      evidenceId(11),
      json(held)
    );
    yield* admit(fleet);
    yield* native(() => fleet.user(alice).runAlarm());
    yield* step(fleet);
    yield* native(() => fleet.pricing.runAlarm());

    const outcomes = (): ReadonlyArray<unknown> =>
      exec(fleet.pricing, "SELECT outcome FROM price_registrations ORDER BY operation_id").map(
        (row) => row["outcome"]
      );

    expect(outcomes()).toStrictEqual(["cancelled", null]);
    expect(
      yield* postStatus(fleet.pricing, "https://pricing.internal/ack", {
        request: unknown,
        outcome: "committed",
      })
    ).toBe(204);
    expect(outcomes()).toStrictEqual(["cancelled", "committed"]);
    expect(yield* register(held)).toBe(410);
    expect(yield* register(registration(bob, 30))).toBe(200);
  })
);

const wompiRoute = (subject: Subject, serial: number): typeof ExternalEventRoute.Encoded => ({
  kind: "wompi",
  endpoint: "sandbox",
  lookup: "fidy-" + evidenceId(serial),
  userId: subject.user,
  operationId: evidenceId(serial),
  family: "billing",
});

const reserve = (fleet: Fleet, route: unknown): Effect.Effect<number> =>
  native(() =>
    fleet.directory.fetch(externalReserveUrl, {
      method: "POST",
      headers: { [routeIssuedHeader]: String(now()) },
      body: json(route),
    })
  ).pipe(Effect.map(({ status }) => status));

it.effect("fences external routes in the Directory only for the exact User and reference", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    yield* admit(fleet);
    yield* native(() => fleet.user(alice).runAlarm());
    const scope = scopeOf(fleet);

    const fence = (input: unknown): Effect.Effect<number> =>
      postStatus(fleet.directory, participantFenceUrl, input);

    expect(yield* fence({ ...scope, userId: bob.user })).toBe(409);
    expect(yield* fence(scope)).toBe(204);
    expect(yield* reserve(fleet, wompiRoute(alice, 40))).toBe(409);
    expect(yield* reserve(fleet, wompiRoute(bob, 41))).toBe(204);
  })
);

it.effect("cancels the unfinished browser signup of a fenced User", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const { user, session } = alice;
    establishProvider(fleet, alice, providerSubject.subject);
    establishProvider(fleet, bob, "google-bob");
    const ready = yield* pairProvider(fleet, "signup");
    const unfenced = yield* pairProvider(fleet, "signup", "google-bob");
    expect((yield* ready.complete).status).toBe(200);
    expect((yield* unfenced.complete).status).toBe(200);
    fault(fleet.user(alice), "BEFORE INSERT ON browser_handoffs BEGIN SELECT RAISE(ABORT,'lost')");
    const unfinished = yield* pairProvider(fleet, "signup");
    expect((yield* unfinished.complete).status).toBe(503);
    repair(fleet.user(alice));

    const [attempt] = exec(
      fleet.directory,
      "SELECT id FROM provider_attempts WHERE pairing_id=?",
      unfinished.proof.pairingId
    );

    exec(
      fleet.directory,
      "UPDATE provider_routes SET creation_attempt=?,established=0 WHERE user_id=?",
      attempt?.id ?? null,
      user
    );
    yield* admit(fleet);
    expect((yield* unfinished.complete).status).toBe(400);
    const refused = yield* ready.redeem;
    expect([refused.status, refused.headers.get("set-cookie")]).toStrictEqual([400, null]);
    const redeemed = yield* unfenced.redeem;
    expect([redeemed.status, redeemed.headers.has("set-cookie")]).toStrictEqual([200, true]);
    yield* native(() => fleet.user(alice).runAlarm());
    yield* step(fleet);
    yield* native(() => fleet.directory.runAlarm());
    expect(
      exec(
        fleet.directory,
        "SELECT state FROM provider_attempts WHERE pairing_id=?",
        unfinished.proof.pairingId
      )
    ).toStrictEqual([{ state: "cancelled" }]);
    expect(
      exec(
        fleet.directory,
        "SELECT subject,creation_attempt FROM provider_routes WHERE user_id=?",
        user
      )
    ).toStrictEqual([{ subject: providerSubject.subject, creation_attempt: attempt?.id }]);
    expect(exec(fleet.user(alice), "SELECT id FROM web_sessions")).toStrictEqual([{ id: session }]);
  })
);

const opened = Effect.fn(function* (fleet: Fleet) {
  const receipt = yield* admit(fleet);
  yield* native(() => fleet.user(alice).runAlarm());

  return receipt;
});

const drains = Effect.fn(function* (fleet: Fleet) {
  yield* step(fleet);
  yield* step(fleet);
  expect(yield* step(fleet)).toBe("Draining");
});

const tables = (fleet: Fleet): ReadonlyArray<unknown> =>
  exec(
    fleet.user(alice),
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  );

it.effect("holds an ambiguous sent BillingAttempt until support confirms no charge", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const user = fleet.user(alice);
    exec(user, "INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", alice.user);
    exec(user, "INSERT INTO payment_sources(id,subscription_id) VALUES('source','subscription')");
    exec(
      user,
      "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,collection_state,collection_sent_at_ms) VALUES('attempt','subscription','source','sent',?)",
      start
    );
    yield* opened(fleet);
    yield* drains(fleet);
    exec(user, "UPDATE billing_attempts SET no_charge_confirmed_at_ms=?", start);
    expect(yield* step(fleet)).toBe("Sealing");
    expect(exec(user, "SELECT state FROM erasure_requests")).toStrictEqual([{ state: "Sealing" }]);
    expect(observed(fleet)).toStrictEqual(["Cloudflare", "Wompi"]);
  })
);

it.effect("seals all five custodians or none", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    yield* opened(fleet);
    fault(
      fleet.registry,
      "BEFORE INSERT ON erasure_case_custodians WHEN NEW.custodian='Resend' BEGIN SELECT RAISE(IGNORE)"
    );
    yield* drains(fleet);
    expect(custodians(fleet)).toStrictEqual([]);
    repair(fleet.registry);
    expect(yield* step(fleet)).toBe("Sealing");
    expect(custodians(fleet).map((row) => row["custodian"])).toStrictEqual(
      pending.map(({ custodian }) => custodian)
    );
    yield* reach(fleet, "ExternalPending");
  })
);

it.effect("resumes every phase whose acknowledgement was lost and purges only the exact case", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    yield* opened(fleet);
    yield* step(fleet);
    const scope = scopeOf(fleet);

    const purge = (subject: Subject, input: unknown): Effect.Effect<number> =>
      postStatus(fleet.user(subject), localPurgeUrl, input);

    const lose = Effect.fn(function* (state: string, earlier: string) {
      fault(
        fleet.registry,
        `BEFORE UPDATE OF state ON erasure_cases WHEN NEW.state='${state}' BEGIN SELECT RAISE(ABORT,'lost')`
      );
      expect(yield* step(fleet)).toBe(earlier);
      repair(fleet.registry);
      fleet.registry.evict();
      fleet.user(alice).evict();
      expect(stateOf(fleet)).toBe(earlier);
      expect(scopeOf(fleet)).toStrictEqual(scope);
    });

    yield* lose("Sealing", "Draining");
    expect(yield* step(fleet)).toBe("Sealing");
    expect(yield* purge(alice, scope)).toBe(409);
    yield* lose("Erasing", "Sealing");
    expect(yield* step(fleet)).toBe("Erasing");
    expect(yield* purge(alice, { ...scope, reference: evidenceId(1) })).toBe(409);
    expect(yield* purge(bob, scope)).toBe(409);
    expect(exec(fleet.user(alice), "SELECT id FROM users")).toStrictEqual([{ id: alice.user }]);
    yield* lose("ExternalPending", "Erasing");
    expect(tables(fleet)).toStrictEqual([]);
    expect(yield* purge(alice, scope)).toBe(204);
    expect(yield* step(fleet)).toBe("ExternalPending");
    expect(yield* purge(alice, scope)).toBe(409);
    expect(yield* fleet.history(bob)).toBe(200);
  })
);

const evictedStatus = (fleet: Fleet, url: string, init: RequestInit): Effect.Effect<number> => {
  fleet.user(alice).evict();

  return native(() => fleet.user(alice).fetch(url, init)).pipe(Effect.map(({ status }) => status));
};

it.effect("keeps the erased User empty and still owes the shared classes and custodians", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const { reference } = yield* opened(fleet);
    yield* reach(fleet, "ExternalPending");
    const receipt = yield* receiptOf(fleet);
    expect(receipt).toStrictEqual({
      reference,
      state: "ExternalPending",
      next: "provider-evidence",
      completed: ["transactions", "memory", "consent"],
      custodians: pending,
      recoveryUntilMs: now() + 30 * day,
    });
    expect(
      exec(fleet.directory, "SELECT session_id FROM session_routes WHERE user_id=?", alice.user)
    ).toStrictEqual([{ session_id: alice.session }]);

    const statuses = yield* Effect.forEach(
      [
        ["https://user.invalid/transactions", { headers: browserHeaders(alice) }],
        [localEmailUrl, { method: "POST", body: "{}" }],
        [bootstrapCompleteUrl, { method: "POST", body: "{}" }],
      ] as const,
      ([url, init]) => evictedStatus(fleet, url, init)
    );

    expect(statuses).toStrictEqual([401, 401, 401]);
    expect(yield* fleet.history(alice)).toBe(401);
    expect(tables(fleet)).toStrictEqual([]);
    expect(exec(fleet.user(bob), "SELECT id,amount FROM transactions")).toStrictEqual([
      { id: transaction, amount: "10.00" },
    ]);
  })
);

it.effect("waits until the Directory has released every in-flight media slot", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const slots = Array.from({ length: 33 }, (_, index) => index + 1);
    slots.forEach((slot) => {
      exec(
        fleet.user(alice),
        "INSERT INTO media_capacity_receipts(id,user_id,portfolio,message,input_digest,accepted_at_ms,expires_at_ms,due_ms,state,capacity_slot,capacity_generation) VALUES(?1,?2,'portfolio',?1,'digest',?3,?4,?4,'storing',?5,0)",
        evidenceId(slot),
        alice.user,
        start,
        start + day,
        slot
      );
      exec(
        fleet.directory,
        "INSERT OR REPLACE INTO media_capacity_slots(slot,generation,receipt,expires_at_ms,state) VALUES(?,1,?,?,'outstanding')",
        slot,
        evidenceId(slot),
        start + day
      );
    });
    fault(
      fleet.directory,
      "BEFORE UPDATE ON media_capacity_slots BEGIN SELECT RAISE(ABORT,'lost')"
    );
    yield* opened(fleet);
    yield* drains(fleet);
    repair(fleet.directory);
    yield* reach(fleet, "ExternalPending");
    expect(
      exec(
        fleet.directory,
        "SELECT count(*) AS held FROM media_capacity_slots WHERE receipt IS NOT NULL"
      )
    ).toStrictEqual([{ held: 0 }]);
  })
);

const anonymousSample = {
  serviceMarket: "CO",
  sourceFormat: "notification-email",
  sourceProvider: "cloudflare-email",
  parserRevision: "cloudflare-mime-v1",
  anonymizationRevision: "structural-tags-v1",
  structure: { table: 1, tr: 1, td: 2, p: 0, span: 0, div: 0 },
};

const sampleArtifact = json(anonymousSample);

const decideSample = (
  fleet: Fleet,
  serial: number,
  [phase, text]: readonly ["approved" | "published" | "removing", string]
): string => {
  const id = evidenceId(serial);
  exec(
    fleet.user(alice),
    "INSERT INTO ingest_sample_decisions(candidate_id,user_id,revision,digest,issuer,operator,decided_at_ms,sample_id,artifact,phase,due_ms) VALUES(?,?,1,?,'issuer','operator',?,?,?,?,?)",
    "candidate-" + id,
    alice.user,
    sha256(text),
    start,
    id,
    phase === "approved" ? text : null,
    phase,
    phase === "published" ? null : start
  );

  return id;
};

it.effect("cancels an issued sample upload so that nothing of it lands", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const key = "samples/" + decideSample(fleet, 60, ["approved", sampleArtifact]);
    const held = fleet.samples.hold();
    const publishing = fleet.user(alice).runAlarm();
    yield* native(() => held.reached);
    expect(
      exec(fleet.user(alice), "SELECT count(*) AS held FROM ingest_sample_reservations")
    ).toStrictEqual([{ held: 1 }]);
    yield* opened(fleet);
    yield* reach(fleet, "ExternalPending");
    held.release();
    yield* native(() => Promise.allSettled([publishing]));
    expect(fleet.samples.objects.has(key)).toBe(false);
  })
);

it.effect("keeps a published anonymous sample and removes one that is not anonymous", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const personal = json({ ...anonymousSample, sender: "alice" });
    const safe = decideSample(fleet, 61, ["published", sampleArtifact]);
    const unsafe = decideSample(fleet, 62, ["published", personal]);
    const customMetadata = { purpose: "anonymous-ingest-sample" };
    yield* native(() => fleet.samples.put("samples/" + safe, sampleArtifact, { customMetadata }));
    yield* native(() => fleet.samples.put("samples/" + unsafe, personal, { customMetadata }));
    const published = fleet.samples.objects.get("samples/" + safe);
    fault(
      fleet.user(alice),
      "BEFORE UPDATE ON ingest_sample_decisions WHEN NEW.phase='removing' BEGIN SELECT RAISE(IGNORE)"
    );
    yield* opened(fleet);
    yield* drains(fleet);
    expect(exec(fleet.user(alice), "SELECT sample_cursor FROM erasure_requests")).toStrictEqual([
      { sample_cursor: safe },
    ]);
    repair(fleet.user(alice));
    yield* reach(fleet, "ExternalPending");
    expect([...fleet.samples.objects]).toStrictEqual([["samples/" + safe, published]]);
  })
);

const sentMail = Array.from({ length: 17 }, (_, index) => ({
  work_id: evidenceId(100 + index),
  requested_at_ms: start - index - 1,
}));

const addProof = (
  user: Store,
  ordinal: number,
  proof: Readonly<{ work_id: string; requested_at_ms: number; state: string }> &
    Readonly<{ selector: string; delivery_key: string; expires_at_ms: number }>
): void => {
  const pairing = "mail-" + String(ordinal);
  exec(
    user,
    "INSERT INTO browser_handoffs(id,pairing_id,user_id,ordinal,verifier_digest,expires_at_ms,wrong_attempts,minimum_poll_seconds,outcome,state) VALUES(?,?,?,?,'digest',?,0,5,'pending','pending_approval')",
    "handoff-" + pairing,
    pairing,
    alice.user,
    ordinal,
    proof.expires_at_ms
  );
  exec(
    user,
    "INSERT INTO login_email_proofs(pairing_id,work_id,address,revision,generation,requested_at_ms,expires_at_ms,offer_at_ms,state,selector,delivery_key) VALUES(?,?,'alice@example.com',1,1,?,?,?,?,nullif(?,''),nullif(?,''))",
    pairing,
    proof.work_id,
    proof.requested_at_ms,
    proof.expires_at_ms,
    start,
    proof.state,
    proof.selector,
    proof.delivery_key
  );
};

it.effect("hands every sent login and replacement mail to the registry, also after expiry", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const user = fleet.user(alice);
    sentMail.forEach((mail, index) => {
      const ambiguous = index === 0 || index === 16;
      addProof(user, 100 + index, {
        ...mail,
        state: ambiguous ? "ambiguous" : "approved",
        selector: ambiguous ? "" : "selector-" + String(index),
        delivery_key: ambiguous ? "delivery" : "",
        expires_at_ms: index < 3 ? start + 2 * minute : start + day,
      });
    });
    addProof(user, 200, {
      work_id: evidenceId(200),
      requested_at_ms: start,
      state: "rejected",
      selector: "",
      delivery_key: "",
      expires_at_ms: start + day,
    });
    const replacement = { work_id: evidenceId(150), requested_at_ms: start - 40 };
    yield* opened(fleet);
    expect(exec(user, "SELECT observed_custody FROM erasure_requests")).toStrictEqual([
      { observed_custody: '{"whatsapp":0,"wompi":0,"resend":1}' },
    ]);
    exec(
      user,
      "INSERT INTO email_replacements(user_id,work_id,session_id,prior_key,revision,candidate,created_at_ms,expires_at_ms,state,public_code) VALUES(?,?,?,'prior',1,'new@example.com',?,?,'awaiting_proof','code')",
      alice.user,
      replacement.work_id,
      alice.session,
      replacement.requested_at_ms,
      start + 2 * minute
    );
    at(start + 2 * minute);
    yield* native(() => user.runAlarm());
    expect(
      exec(user, "SELECT work_id,requested_at_ms FROM erasure_expired_mail ORDER BY work_id")
    ).toStrictEqual([...sentMail.slice(0, 3), replacement]);

    const received = (): ReadonlyArray<Row> =>
      exec(
        fleet.registry,
        "SELECT work_id,requested_at_ms FROM erasure_resend_scope ORDER BY work_id"
      );

    yield* Effect.forEach(["RAISE(ABORT,'lost')", "RAISE(IGNORE)"], (outcome) =>
      Effect.gen(function* () {
        fault(
          fleet.registry,
          `BEFORE INSERT ON erasure_resend_scope WHEN NEW.work_id='${evidenceId(103)}' BEGIN SELECT ${outcome}`
        );
        yield* drains(fleet);
        expect(received()).toStrictEqual([]);
        repair(fleet.registry);
      })
    );

    yield* reach(fleet, "ExternalPending");
    expect(received()).toStrictEqual([...sentMail, replacement]);
    expect(custodians(fleet).find((row) => row["custodian"] === "Resend")).toStrictEqual({
      custodian: "Resend",
      observed_use: 1,
      status: "Pending",
    });
    expect(tables(fleet)).toStrictEqual([]);
  })
);

const storeOriginals = (bucket: MemoryBucket, keys: ReadonlyArray<string>): Effect.Effect<void> =>
  Effect.forEach(keys, (key) => native(() => bucket.put(key, "original")), { discard: true });

it.effect("purges the private originals of the User once every external writer has settled", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const user = fleet.user(alice);
    const prefix = "users/" + alice.user + "/";
    const foreign = "users/" + bob.user + "/original";
    const originals = Array.from({ length: 33 }, (_, index) => prefix + String(index));

    yield* storeOriginals(fleet.email, [foreign, ...originals]);
    yield* storeOriginals(fleet.statements, [foreign, ...originals]);

    exec(
      user,
      "INSERT INTO original_writers(nonce,bucket,object_key) VALUES('writer','email',?)",
      prefix + "late"
    );
    yield* opened(fleet);
    yield* native(() =>
      fleet.email.put(prefix + "late", "alice", { customMetadata: { writer: "earlier" } })
    );
    yield* drains(fleet);

    const sample = decideSample(fleet, 63, ["removing", sampleArtifact]);
    exec(user, "INSERT INTO ingest_sample_reservations(nonce,sample_id) VALUES('nonce',?)", sample);
    yield* native(() =>
      fleet.email.put(prefix + "late", "alice", { customMetadata: { writer: "writer" } })
    );
    yield* drains(fleet);
    expect(exec(user, "SELECT nonce FROM original_writers")).toStrictEqual([]);

    exec(
      user,
      "INSERT INTO whatsapp_deliveries(user_id,family,operation_id,endpoint,correlation,portfolio,bsuid,content_digest,state,started_ms) VALUES(?,'hosted','turn','endpoint','correlation','portfolio','bsuid','digest','ambiguous',?)",
      alice.user,
      start
    );
    yield* native(() =>
      fleet.samples.put("samples/" + sample, "nonce", {
        customMetadata: { purpose: "sample-placeholder", nonce: "nonce" },
      })
    );
    yield* drains(fleet);
    expect(exec(user, "SELECT nonce FROM ingest_sample_reservations")).toStrictEqual([]);

    exec(user, "UPDATE whatsapp_deliveries SET state='delivered'");
    yield* reach(fleet, "ExternalPending");
    expect([...fleet.samples.objects.keys()]).toStrictEqual([]);
    expect([...fleet.statements.objects.keys()]).toStrictEqual([foreign]);
    expect([...fleet.email.objects.keys()].filter((key) => key.startsWith("users/"))).toStrictEqual(
      [foreign]
    );
    expect(observed(fleet)).toStrictEqual(["Cloudflare", "Kapso", "Meta"]);
  })
);

const LifecycleWire = Data.taggedEnum<typeof WhatsAppLifecycleWork.Encoded>();

it.effect("stops waiting for a WhatsApp reply whose receipt arrived after its deadline", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const user = fleet.user(alice);
    const portfolio = "123456789012345";
    const endpoint = "987654321012345";
    const operationId = evidenceId(70);
    const correlationToken = evidenceId(71);
    exec(
      user,
      "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid='CO.Alice',whatsapp_verified_at_ms=?",
      portfolio,
      start
    );
    exec(
      user,
      "INSERT INTO whatsapp_deliveries(user_id,family,operation_id,endpoint,correlation,portfolio,bsuid,content_digest,state,started_ms,original_deadline_ms) VALUES(?,'hosted',?,?,?,?,'CO.Alice','digest','ambiguous',?,?)",
      alice.user,
      operationId,
      endpoint,
      correlationToken,
      portfolio,
      start,
      start + minute
    );
    yield* opened(fleet);
    yield* drains(fleet);

    const received = yield* post(user, statusDeliveryUrl, {
      userId: alice.user,
      operationId,
      family: "hosted",
      evidence: LifecycleWire.WhatsAppLifecycleEvent({
        portfolio,
        correlationToken,
        businessPhoneNumberId: endpoint,
        providerMessageId: "wamid.late",
        recipientUserId: "CO.Alice",
        outcome: "delivered",
        occurredAtMs: start + 1,
        receivedAtMs: now(),
      }),
    });

    expect(received.status).toBe(204);
    expect(exec(user, "SELECT state FROM whatsapp_deliveries")).toStrictEqual([
      { state: "ambiguous" },
    ]);
    yield* reach(fleet, "ExternalPending");
  })
);

it.effect("stops waiting for an interrupted Wompi source request once its enrollment is over", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const deadline = start + 15 * minute;
    exec(
      fleet.user(alice),
      "INSERT INTO payment_enrollments(id,user_id,environment,method,price_id,prepared_at_ms,deadline_ms,state,source_creation) VALUES('enrollment',?,'sandbox','card','price',?,?,'creating','issued')",
      alice.user,
      start,
      deadline
    );
    yield* opened(fleet);
    at(deadline - 2 * minute - 1);
    yield* drains(fleet);
    expect(now()).toBe(deadline + minute - 1);
    yield* reach(fleet, "ExternalPending");
    expect(
      exec(
        fleet.registry,
        "SELECT observed_use,status FROM erasure_case_custodians WHERE custodian='Wompi'"
      )
    ).toStrictEqual([{ observed_use: 1, status: "Pending" }]);
  })
);

const scopePage = (fleet: Fleet, custodian: string): Effect.Effect<Response> =>
  operate(fleet, "custody-scope", { custodian, after: 0 });

const evidenceRows = (fleet: Fleet): ReadonlyArray<Row> =>
  exec(
    fleet.registry,
    "SELECT id,custodian,status,recorded_at_ms FROM erasure_case_evidence ORDER BY id"
  );

const attempts = Effect.fn(function* (
  fleet: Fleet,
  calls: ReadonlyArray<readonly [number, string, Outcome, number]>
) {
  const replies = yield* Effect.forEach(calls, ([serial, custodian, outcome]) =>
    evidence(fleet, serial, [custodian, outcome])
  );

  expect(replies).toStrictEqual(calls.map(([, , , status]) => status));
});

it.effect("commits custody evidence with its status and never contradicts it", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    addProof(fleet.user(alice), 100, {
      work_id: evidenceId(100),
      requested_at_ms: start,
      state: "ambiguous",
      selector: "",
      delivery_key: "delivery",
      expires_at_ms: start + day,
    });
    yield* opened(fleet);
    yield* reach(fleet, "ExternalPending");

    yield* Effect.forEach(
      ["UPDATE OF status ON erasure_case_custodians", "UPDATE OF next_check_ms ON erasure_cases"],
      (lost) =>
        Effect.gen(function* () {
          fault(fleet.registry, `BEFORE ${lost} BEGIN SELECT RAISE(IGNORE)`);
          expect(yield* evidence(fleet, 1, ["Wompi", accepted])).toBe(409);
          repair(fleet.registry);
          expect(evidenceRows(fleet)).toStrictEqual([]);
        })
    );

    const recorded = now();

    yield* attempts(fleet, [[1, "Wompi", accepted, 202]]);
    at(recorded + minute);
    yield* attempts(fleet, [
      [1, "Wompi", accepted, 202],
      [1, "Wompi", verified, 409],
      [1, "Kapso", accepted, 409],
      [2, "Wompi", verified, 202],
      [3, "Kapso", verified, 202],
      [7, "Kapso", accepted, 409],
      [4, "Cloudflare", notApplicable, 409],
      [5, "Resend", notApplicable, 409],
      [6, "Meta", notApplicable, 202],
    ]);
    expect(evidenceRows(fleet)).toStrictEqual([
      { id: evidenceId(1), custodian: "Wompi", status: "Accepted", recorded_at_ms: recorded },
      {
        id: evidenceId(2),
        custodian: "Wompi",
        status: "Verified",
        recorded_at_ms: recorded + minute,
      },
      {
        id: evidenceId(3),
        custodian: "Kapso",
        status: "Verified",
        recorded_at_ms: recorded + minute,
      },
      {
        id: evidenceId(6),
        custodian: "Meta",
        status: "NotApplicable",
        recorded_at_ms: recorded + minute,
      },
    ]);
  })
);

it.effect("names an unresolved custodian to a signed operator after thirty days", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    const { reference } = yield* opened(fleet);
    yield* reach(fleet, "ExternalPending");
    const unresolved = { status: "Unresolved", reason: "retention-conflict" };
    expect(yield* evidence(fleet, 1, ["Kapso", unresolved])).toBe(202);

    yield* Effect.forEach(["Meta", "Resend", "Wompi"], (custodian, index) =>
      Effect.gen(function* () {
        expect(yield* evidence(fleet, 2 + index, [custodian, notApplicable])).toBe(202);
      })
    );

    yield* step(fleet);
    at(start + 31 * day);
    expect(yield* evidence(fleet, 5, ["Cloudflare", verified])).toBe(202);
    expect(yield* step(fleet)).toBe("ExternalPending");
    const recorded = evidenceRows(fleet);
    fleet.registry.evict();
    expect(yield* evidence(fleet, 1, ["Kapso", unresolved])).toBe(202);
    expect(yield* step(fleet)).toBe("ExternalPending");
    expect(evidenceRows(fleet)).toStrictEqual(recorded);
    const command = { userId: alice.user, reference };
    const shown = yield* operatorRoute(fleet, "fixture-erasure", { action: "Receipt", ...command });
    expect(shown.status).toBe(200);

    const receipt = yield* Schema.decodeUnknownEffect(ErasureOperatorReceipt)(
      yield* native(() => shown.json())
    );

    expect([receipt.state, receipt.custodians]).toStrictEqual([
      "ExternalPending",
      [
        { custodian: "Cloudflare", ...verified },
        { custodian: "Kapso", ...unresolved },
        { custodian: "Meta", ...notApplicable },
        { custodian: "Resend", ...notApplicable },
        { custodian: "Wompi", ...notApplicable },
      ],
    ]);
    expect(
      (yield* operatorRoute(fleet, "fixture-erasure", { action: "Continue", ...command })).status
    ).toBe(202);
    const shared = new Fleet({ SAMPLE_REVIEW_AUDIENCE: "fixture-erasure" });
    expect(
      (yield* operatorRoute(shared, "fixture-erasure", { action: "Receipt", ...command })).status
    ).toBe(401);
  })
);

const retryIdentityRelease = Effect.fn(function* (fleet: Fleet) {
  fault(
    fleet.registry,
    "BEFORE UPDATE OF identity_released ON erasure_cases BEGIN SELECT RAISE(ABORT,'lost')"
  );
  yield* step(fleet);
  expect((yield* receiptOf(fleet)).completed).not.toContain("identity");
  repair(fleet.registry);
  fleet.registry.evict();
  fleet.directory.evict();
  yield* step(fleet);
  const released = yield* receiptOf(fleet);
  expect(released.completed).toContain("identity");
  const finalEvidence = evidenceRows(fleet);
  fleet.registry.evict();
  expect(yield* step(fleet)).toBe("Complete");
  expect(yield* receiptOf(fleet)).toStrictEqual(released);
  expect(evidenceRows(fleet)).toStrictEqual(finalEvidence);
  expect(tables(fleet)).toStrictEqual([]);
});

it.effect("completes an erasure, releases the identity and forgets the case after its term", () =>
  Effect.gen(function* () {
    const fleet = yield* seededFleet();
    establishProvider(fleet, alice, providerSubject.subject);
    const mail = { workId: evidenceId(100), requestedAtMs: start };
    addProof(fleet.user(alice), 100, {
      work_id: mail.workId,
      requested_at_ms: mail.requestedAtMs,
      state: "approved",
      selector: "selector",
      delivery_key: "",
      expires_at_ms: start + day,
    });
    const route = wompiRoute(alice, 40);
    const lookup = { kind: "wompi", endpoint: "sandbox", lookup: route.lookup };
    const lookupStatus = postStatus(fleet.directory, externalLookupUrl, lookup);
    expect(yield* reserve(fleet, route)).toBe(204);
    const { reference } = yield* opened(fleet);
    yield* reach(fleet, "ExternalPending");
    const purged = yield* receiptOf(fleet);
    expect(observed(fleet)).toStrictEqual(["Cloudflare", "Resend"]);

    const blocked = yield* pairProvider(fleet, "signup");
    expect((yield* blocked.complete).status).toBe(400);
    const wompiScope = yield* scopePage(fleet, "Wompi");
    const resendScope = yield* scopePage(fleet, "Resend");
    expect([
      yield* native(() => wompiScope.json()),
      yield* native(() => resendScope.json()),
    ]).toStrictEqual([
      { entries: [{ endpoint: "sandbox", lookup: route.lookup }], next: null },
      { entries: [mail], next: null },
    ]);
    expect(
      (yield* operate(fleet, "custody-scope", {
        custodian: "Wompi",
        after: 0,
        deadlineMs: now(),
      })).status
    ).toBe(409);

    yield* step(fleet);
    expect(yield* lookupStatus).toBe(200);

    expect(yield* evidence(fleet, 90, ["Wompi", accepted])).toBe(202);
    const pendingEvidence = evidenceRows(fleet);
    fleet.registry.evict();
    fleet.directory.evict();
    expect(yield* evidence(fleet, 90, ["Wompi", accepted])).toBe(202);
    expect(yield* step(fleet)).toBe("ExternalPending");
    expect(evidenceRows(fleet)).toStrictEqual(pendingEvidence);
    expect(yield* lookupStatus).toBe(200);
    expect((yield* receiptOf(fleet)).completed).not.toContain("billing");

    yield* Effect.forEach(["Kapso", "Meta", "Resend", "Wompi"], (custodian, index) =>
      Effect.gen(function* () {
        expect(yield* evidence(fleet, 1 + index, [custodian, verified])).toBe(202);
      })
    );

    expect((yield* scopePage(fleet, "Wompi")).status).toBe(409);
    yield* step(fleet);
    yield* step(fleet);
    expect(yield* lookupStatus).toBe(404);
    const cleaned = yield* receiptOf(fleet);
    expect([
      cleaned.completed.includes("billing"),
      cleaned.completed.includes("identity"),
    ]).toStrictEqual([true, false]);
    const recovery = Number(cleaned.recoveryUntilMs);
    expect(recovery).toBeGreaterThan(Number(purged.recoveryUntilMs));
    at(recovery - 1);
    expect(yield* evidence(fleet, 5, ["Cloudflare", verified])).toBe(409);
    at(recovery);
    expect(yield* evidence(fleet, 5, ["Cloudflare", verified])).toBe(202);
    yield* reach(fleet, "Complete");
    const complete = yield* receiptOf(fleet);
    expect([complete.state, complete.next]).toStrictEqual(["Complete", "none"]);

    yield* retryIdentityRelease(fleet);
    const again = yield* pairProvider(fleet, "signup");
    expect((yield* again.complete).status).toBe(200);
    const [signedUp] = exec(fleet.directory, "SELECT user_id FROM provider_routes");

    const retire = (user: unknown): Effect.Effect<number> =>
      native(() =>
        fleet.maintenance.fetch(retireLifetimeUrl, {
          method: "POST",
          headers: { "fidy-user-id": String(user), "fidy-erasure-reference": reference },
        })
      ).pipe(Effect.map(({ status }) => status));

    expect(signedUp?.["user_id"]).not.toBe(alice.user);
    expect(yield* retire(signedUp?.["user_id"])).toBe(409);
    expect(yield* retire(alice.user)).toBe(204);
    yield* step(fleet);

    const lifetimes = (): ReadonlyArray<unknown> =>
      exec(
        fleet.maintenance,
        "SELECT user_id FROM lifetime_registry ORDER BY registered_ms,user_id"
      ).map((row) => row["user_id"]);

    expect(lifetimes()).toStrictEqual([alice.user, bob.user, signedUp?.["user_id"]]);
    at(start + 90 * day - 1 - minute);
    yield* step(fleet);
    expect((yield* operate(fleet, "receipt", { reference })).status).toBe(200);
    at(start + 90 * day - minute);
    yield* tick(fleet);
    expect((yield* operate(fleet, "receipt", { reference })).status).toBe(409);
    expect(lifetimes()).toStrictEqual([bob.user, signedUp?.["user_id"]]);
  })
);
