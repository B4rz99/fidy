import { tmpdir } from "node:os";
import { Clock, DateTime, Effect, Option, Predicate, Schema } from "effect";
import { InProcessNamespace } from "~/test-support/in-process-objects.test-fixture";

export const instant = Date.parse("2026-03-10T15:00:00.000Z");

const idDigits = 12;

const numbered = (family: string, index: number): string =>
  `${family}-0000-4000-8000-${String(index).padStart(idDigits, "0")}`;

export const transactionId = (index: number): string => numbered("20000000", index);

export const callId = (index: number): string => numbered("30000000", index);

export const groceries = "10000000-0000-4000-8000-000000000012";

export const otherCategory = "10000000-0000-4000-8000-000000000016";

const settled = <A>(run: () => Promise<A>): Effect.Effect<A> =>
  Effect.tryPromise(run).pipe(Effect.orDie);

type EdgeEnvironment = Readonly<Record<string, string | LocalFetcher>>;

type Worker = Readonly<{
  fetch: (
    request: Request,
    environment: LocalEnvironment | EdgeEnvironment,
    context: Readonly<{ waitUntil: () => void }>
  ) => Promise<Response>;
}>;

type LocalFetcher = Readonly<{
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}>;

type LocalNamespace = InProcessNamespace<LocalEnvironment>;

type LocalObject = ConstructorParameters<typeof InProcessNamespace<LocalEnvironment>>[0];

type Handler = (request: Request) => Promise<Response>;

type Interception = (request: Request, forward: Handler) => Promise<Response>;

type Binding = Pick<LocalNamespace, "idFromName"> &
  Readonly<{ getByName: (name: string) => LocalFetcher }>;

type LocalEnvironment = Readonly<Record<string, string | Readonly<{ id: string }> | Binding>>;

export type StoredRow = Readonly<Record<string, SqlStorageValue>>;

const objects = ["UserStore", "Directory", "Maintenance", "Erasure"] as const;

type CoreModule = Readonly<Record<(typeof objects)[number], LocalObject> & { default: Worker }>;

const CoreModule = Schema.declare((module): module is CoreModule =>
  ["default", ...objects].every((name) => Predicate.hasProperty(module, name))
);

const IngressModule = Schema.declare((module): module is Readonly<{ default: Worker }> =>
  Predicate.hasProperty(module, "default")
);

const workersRuntime = new URL("../../tools/cloudflare/workflow-test-runtime.ts", import.meta.url)
  .pathname;

const bundle = (): ReturnType<typeof Bun.build> =>
  Bun.build({
    entrypoints: ["core-worker", "public-worker"].map(
      (name) => new URL(`../workers/${name}.ts`, import.meta.url).pathname
    ),
    target: "bun",
    outdir: `${tmpdir()}/fidy-local-core-${process.pid}`,
    naming: "[name].mjs",
    splitting: true,
    plugins: [
      {
        name: "workers-runtime",
        setup: (build): void => {
          build.onResolve({ filter: /^cloudflare:workers$/u }, () => ({ path: workersRuntime }));
        },
      },
    ],
  });

const load = Effect.fnUntraced(function* <A>(
  { outputs }: Awaited<ReturnType<typeof bundle>>,
  name: string,
  exports: Schema.Codec<A>
) {
  const path = outputs.find((output) => output.path.endsWith(`/${name}.mjs`))?.path ?? name;

  return yield* settled(() => import(path)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(exports)),
    Effect.orDie
  );
});

const workers = settled(bundle).pipe(
  Effect.flatMap((built) =>
    Effect.all({
      core: load(built, "core-worker", CoreModule),
      ingress: load(built, "public-worker", IngressModule),
    })
  ),
  Effect.cached,
  Effect.runSync
);

export type Reply = Readonly<{
  status: number;
  headers: Headers;
  text: string;
  body: Schema.Json;
}>;

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export type Call = Readonly<{ path: string }> &
  Partial<
    Readonly<{
      method: "GET" | "POST" | "PUT" | "DELETE";
      body: Schema.Json;
      retryKey: string;
      headers: Readonly<Record<string, string>>;
    }>
  >;

export type Credentials = Readonly<Record<string, string>>;

export const requestOf = ({
  credentials,
  ...call
}: Call & Readonly<{ credentials: Credentials }>): Request => {
  const headers = new Headers({
    "cf-connecting-ip": "192.0.2.35",
    ...credentials,
    ...call.headers,
  });

  if (call.retryKey !== undefined) headers.set("fidy-retry-key", call.retryKey);

  if (call.body !== undefined) headers.set("content-type", "application/json");

  return new Request(`https://api.fidyapp.com${call.path}`, {
    method: call.method ?? "GET",
    headers,
    body: call.body === undefined ? null : JSON.stringify(call.body),
  });
};

const appOrigin = "https://app.fidyapp.com";

const context = { waitUntil: (): void => undefined };

const replyOf = Effect.fnUntraced(function* (response: Response) {
  const text = yield* settled(() => response.text());

  return {
    status: response.status,
    headers: response.headers,
    text,
    body: Option.getOrElse(decodeBody(text), () => null),
  } satisfies Reply;
});

type Send = (request: Request) => Effect.Effect<Reply>;

const digest = (text: string): Effect.Effect<ArrayBuffer> =>
  settled(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

type Rows = (
  query: string,
  ...bindings: ReadonlyArray<StoredRow[string]>
) => ReadonlyArray<StoredRow>;

const rowsOf =
  (namespace: LocalNamespace, name: string): Rows =>
  (query, ...bindings) =>
    namespace
      .getByName(name)
      .storage.sql.exec(query, ...bindings)
      .toArray();

type Owner = Readonly<{ id: string; rows: Rows; routes: Rows; send: Send }>;

const callAs =
  ({ rows, send }: Owner, credentials: Credentials) =>
  (call: Call): Effect.Effect<Reply> =>
    Effect.suspend(() => {
      rows("DELETE FROM canonical_request_buckets");

      return send(requestOf({ ...call, credentials }));
    });

const encodeScopes = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Literals(["read", "write"])))
);

const secretLength = 43;

const shortIdLength = 8;

const patLifetimeMs = 604_800_000;

const openAgent = Effect.fnUntraced(function* (
  owner: Owner,
  index: number,
  scopes: ReadonlyArray<"read" | "write">
) {
  const { id, rows, routes } = owner;
  const patId = numbered("d0000000", index);
  const shortId = String(index).padStart(shortIdLength, "p");
  const token = `fin_${shortId}_${"x".repeat(secretLength)}`;
  const tokenDigest = yield* digest(token);
  const issued = yield* Clock.currentTimeMillis;
  rows(
    "INSERT INTO pats(id,user_id,short_id,bearer_digest,recipient_label,scopes_json,lifetime_days,created_at_ms,issued_at_ms,expires_at_ms,request_id) VALUES(?,?,?,?,'agent',?,7,?,?,?,?)",
    patId,
    id,
    shortId,
    tokenDigest,
    encodeScopes(scopes),
    issued,
    issued,
    issued + patLifetimeMs,
    patId
  );
  routes(
    "INSERT INTO pat_routes VALUES (?,?,?,?,?)",
    shortId,
    id,
    patId,
    `route-${patId}`,
    issued + patLifetimeMs
  );

  return { patId, token, call: callAs(owner, { authorization: `Bearer ${token}` }) };
});

export type RetainedFacts = Readonly<{ id: string }> &
  Partial<
    Readonly<{
      amount: string;
      currency: string;
      direction: "inflow" | "outflow";
      categoryId: string;
      counterparty: string;
      notes: string;
      occurredAt: number;
      createdAt: number;
      userDecisions: Readonly<Record<string, boolean>>;
    }>
  >;

const hourMs = 3_600_000;

const retainedDefaults = {
  amount: "45000",
  currency: "COP",
  direction: "outflow",
  categoryId: otherCategory,
  occurredAt: instant - hourMs - hourMs,
  createdAt: instant - hourMs,
  userDecisions: {},
};

const retain = ({ id, rows }: Owner, facts: ReadonlyArray<RetainedFacts>): void => {
  rows(
    `INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,notes,occurred_at_ms,created_at_ms,user_decisions)
     SELECT value->>'id',?,value->>'amount',value->>'currency',value->>'direction',value->>'counterparty',value->>'categoryId',value->>'notes',value->>'occurredAt',value->>'createdAt',value->'userDecisions' FROM json_each(?)`,
    id,
    JSON.stringify(facts.map((fact) => ({ ...retainedDefaults, ...fact })))
  );
};

export type Attestation = Readonly<{ transaction: string }> &
  Partial<Readonly<{ kind: "manual" | "statement-line"; timeZone: string; createdAt: number }>>;

const attest = ({ id, rows }: Owner, attestation: Attestation): void => {
  rows(
    `INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms)
     SELECT 'attestation-'||count(*),?,?,?,'CO','es-CO',?,'manual-v1',? FROM source_attestations`,
    id,
    attestation.transaction,
    attestation.kind ?? "manual",
    attestation.timeZone ?? "America/Bogota",
    attestation.createdAt ?? instant
  );
};

const storedTables = `SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'
  AND name NOT LIKE 'store_migration%' AND name<>'canonical_request_buckets' ORDER BY name`;

type StoredState = Readonly<Record<string, ReadonlyArray<StoredRow>>>;

const stateOf =
  ({ rows }: Owner) =>
  (...ignored: ReadonlyArray<string>): StoredState =>
    Object.fromEntries(
      rows(storedTables)
        .flatMap(({ name }) => (Predicate.isString(name) ? [name] : []))
        .filter((name) => !ignored.includes(name))
        .map((name) => [name, rows(`SELECT * FROM "${name}"`)])
    );

const sessionLifetimeMs = 7_776_000_000;

const freshSessionMs = 600_000;

const seedSession = Effect.fnUntraced(function* ({ id, rows, routes }: Owner, index: number) {
  const session = numbered("b0000000", index);
  const bearer = String(index).padStart(secretLength, "s");
  const bearerDigest = yield* digest(bearer);
  const now = yield* Clock.currentTimeMillis;
  routes(
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES (?,?,?,?,?)",
    bearerDigest,
    id,
    session,
    `route-${session}`,
    now + sessionLifetimeMs
  );
  rows(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES (?,'CO','es-CO','America/Bogota',?)",
    id,
    now
  );
  rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES(?1,?1,'processing_grant',?2)",
    id,
    now
  );
  rows(
    "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES (?,?,?,?,?,?,?,?)",
    session,
    numbered("c0000000", index),
    id,
    bearerDigest,
    now,
    now + freshSessionMs,
    now + hourMs,
    now + sessionLifetimeMs
  );
  rows("INSERT INTO categories VALUES (?,'Otros',1),(?,'Mercado',2)", otherCategory, groceries);

  return {
    session,
    credentials: {
      origin: appOrigin,
      "fidy-session-binding": session,
      cookie: `__Host-fidy_session=${bearer}`,
    },
  };
});

const auditRows =
  "SELECT record_type,operation,outcome FROM audit_entries WHERE record_type<>'request_admission' ORDER BY rowid";

const directoryName = "directory-v1";

type Intercepted = Readonly<{ binding: Binding; intercept: (next: Interception) => void }>;

const intercepted = (namespace: LocalNamespace): Intercepted => {
  let interception: Interception = (request, forward) => forward(request);

  return {
    binding: {
      idFromName: (name) => namespace.idFromName(name),
      getByName: (name) => ({
        fetch: (input, init) =>
          interception(new Request(input, init), (request) =>
            namespace.getByName(name).fetch(request)
          ),
      }),
    },
    intercept: (next): void => {
      interception = next;
    },
  };
};

const open = (namespace: LocalNamespace, name: string): Promise<Response> =>
  namespace.getByName(name).fetch("https://object.internal/");

type LocalObjects = Readonly<
  Record<"stores" | "directory" | "maintenance" | "erasure", LocalNamespace>
>;

const openUser = Effect.fnUntraced(function* (
  { stores, directory }: LocalObjects,
  send: Send,
  index: number
) {
  const id = numbered("a0000000", index);
  yield* settled(() => Promise.all([open(directory, directoryName), open(stores, id)]));
  const rows = rowsOf(stores, id);
  const owner = { id, rows, routes: rowsOf(directory, directoryName), send };
  const { session, credentials } = yield* seedSession(owner, index);

  return {
    id,
    session,
    credentials,
    rows,
    call: callAs(owner, credentials),
    state: stateOf(owner),
    audits: (): ReadonlyArray<StoredRow> => rows(auditRows),
    retain: (...facts: ReadonlyArray<RetainedFacts>): void => retain(owner, facts),
    attest: (attestation: Attestation): void => attest(owner, attestation),
    evict: (): void => stores.getByName(id).evict(),
    owner,
  };
});

const defaultCeiling = "1000000000";

type Assembly = Readonly<{
  objects: LocalObjects;
  send: Send;
  interceptDirectory: Intercepted["intercept"];
  interceptMaintenance: Intercepted["intercept"];
}>;

const assemble = ({ core, ingress }: Effect.Success<typeof workers>, ceiling: string): Assembly => {
  const namespace = (
    construct: LocalObject,
    schema?: ConstructorParameters<typeof InProcessNamespace<LocalEnvironment>>[2]
  ): LocalNamespace =>
    new InProcessNamespace<LocalEnvironment>(construct, () => environment, schema);

  const objects = {
    stores: namespace(core.UserStore, "copied"),
    directory: namespace(core.Directory, "copied"),
    maintenance: namespace(core.Maintenance),
    erasure: namespace(core.Erasure),
  };

  const directory = intercepted(objects.directory);
  const maintenance = intercepted(objects.maintenance);

  const environment = {
    BROWSER_ORIGIN: appOrigin,
    CF_VERSION_METADATA: { id: "local" },
    SQLITE_STORE_CAPACITY_BYTES: ceiling,
    USER_STORE: objects.stores,
    DIRECTORY: directory.binding,
    MAINTENANCE: maintenance.binding,
    ERASURE: objects.erasure,
  } satisfies LocalEnvironment;

  const coreFetcher: LocalFetcher = {
    fetch: (input, init) => core.default.fetch(new Request(input, init), environment, context),
  };

  const edge = {
    BROWSER_ORIGIN: appOrigin,
    PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
    CORE: coreFetcher,
  };

  const send: Send = (request) =>
    settled(() => ingress.default.fetch(request, edge, context)).pipe(Effect.flatMap(replyOf));

  return {
    objects,
    send,
    interceptDirectory: directory.intercept,
    interceptMaintenance: maintenance.intercept,
  };
};

export const openCore = Effect.fnUntraced(function* (ceiling: string = defaultCeiling) {
  const { objects, send, ...interceptions } = assemble(yield* workers, ceiling);
  let users = 0;
  let agents = 0;

  return {
    ...objects,
    ...interceptions,
    send,
    user: (): ReturnType<typeof openUser> => Effect.suspend(() => openUser(objects, send, ++users)),
    agent: (
      user: Readonly<{ owner: Owner }>,
      ...scopes: ReadonlyArray<"read" | "write">
    ): ReturnType<typeof openAgent> =>
      Effect.suspend(() => openAgent(user.owner, ++agents, scopes)),
  };
});

export type LocalCore = Effect.Success<ReturnType<typeof openCore>>;

export type LocalUser = Effect.Success<ReturnType<LocalCore["user"]>>;

const Identified = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

export const createdId = (reply: Reply): string =>
  Schema.decodeUnknownSync(Identified)(reply.body).data.id;

export type Fields = Readonly<Record<string, Schema.Json>>;

export type Child = Readonly<{ operation: string; input: Schema.Json }>;

type Target = number | string;

const idOf = (target: Target): string =>
  Predicate.isNumber(target) ? transactionId(target) : target;

const pairInput = (first: Target, second: Target): Schema.Json => ({
  payload: { firstTransactionId: idOf(first), secondTransactionId: idOf(second) },
});

export const transactions = {
  capture: (payload: Schema.Json): Child => ({
    operation: "transactions.createTransaction",
    input: { payload },
  }),
  correct: (target: Target, expectedRevision: number, changes: Fields): Child => ({
    operation: "transactions.updateTransaction",
    input: { params: { id: idOf(target) }, payload: { expectedRevision, changes } },
  }),
  correctAll: (
    members: ReadonlyArray<readonly [target: Target, expectedRevision: number]>,
    changes: Fields
  ): Child => ({
    operation: "transactions.updateTransactions",
    input: {
      payload: {
        transactions: members.map(([target, expectedRevision]) => ({
          id: idOf(target),
          expectedRevision,
        })),
        changes,
      },
    },
  }),
  remove: (target: Target): Child => ({
    operation: "transactions.deleteTransaction",
    input: { params: { id: idOf(target) } },
  }),
  link: (first: Target, second: Target): Child => ({
    operation: "transactions.linkTransactions",
    input: pairInput(first, second),
  }),
  unlink: (first: Target, second: Target): Child => ({
    operation: "transactions.unlinkTransactions",
    input: pairInput(first, second),
  }),
};

export const memories = {
  remember: (text: string): Child => ({
    operation: "memory.remember",
    input: { payload: { text } },
  }),
  revise: (id: string, text: string): Child => ({
    operation: "memory.revise",
    input: { params: { id }, payload: { text } },
  }),
  forget: (id: string): Child => ({ operation: "memory.forget", input: { params: { id } } }),
};

export const rules = {
  create: (keyword: string): Child => ({
    operation: "categories.createKeywordRule",
    input: { payload: { keyword, categoryId: groceries } },
  }),
  update: (id: string, keyword: string): Child => ({
    operation: "categories.updateKeywordRule",
    input: { params: { id }, payload: { keyword, categoryId: groceries } },
  }),
  remove: (id: string): Child => ({
    operation: "categories.deleteKeywordRule",
    input: { params: { id } },
  }),
};

const routes = {
  "transactions.createTransaction": ["POST", ""],
  "transactions.updateTransaction": ["PUT", ""],
  "transactions.updateTransactions": ["POST", "/corrections"],
  "transactions.deleteTransaction": ["DELETE", ""],
  "transactions.linkTransactions": ["POST", "/link"],
  "transactions.unlinkTransactions": ["POST", "/unlink"],
} as const;

const TransactionInput = Schema.Struct({
  operation: Schema.Literals([
    "transactions.createTransaction",
    "transactions.updateTransaction",
    "transactions.updateTransactions",
    "transactions.deleteTransaction",
    "transactions.linkTransactions",
    "transactions.unlinkTransactions",
  ]),
  input: Schema.Struct({
    params: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
    payload: Schema.optionalKey(Schema.Json),
  }),
});

const alone = (child: Child): Call => {
  const { operation, input } = Schema.decodeUnknownSync(TransactionInput)(child);
  const [method, suffix] = routes[operation];
  const path = `/transactions${suffix}${input.params === undefined ? "" : `/${input.params.id}`}`;

  return input.payload === undefined ? { path, method } : { path, method, body: input.payload };
};

const batchOf = (calls: Schema.Json): Call => ({
  path: "/operations/atomic-batch",
  method: "POST",
  body: { calls },
});

const numberedCalls = (children: ReadonlyArray<Child>): ReadonlyArray<Fields> =>
  children.map((child, index) => ({ callId: callId(index + 1), ...child }));

const batch = (...children: ReadonlyArray<Child>): Call => batchOf(numberedCalls(children));

export type Fault = Readonly<{ write: string; when: string; raise: string }>;

const during = <A>(
  user: LocalUser,
  { write, when, raise }: Fault,
  work: Effect.Effect<A>
): Effect.Effect<A> =>
  Effect.sync(() =>
    user.rows(
      `CREATE TRIGGER planted_outage BEFORE ${write} WHEN ${when} BEGIN SELECT RAISE(${raise}); END`
    )
  ).pipe(
    Effect.andThen(work),
    Effect.tap(() => Effect.sync(() => user.rows("DROP TRIGGER planted_outage")))
  );

const lostAudit = (operation: string): Fault => ({
  write: "INSERT ON audit_entries",
  when: `NEW.operation='${operation}'`,
  raise: "IGNORE",
});

export const withdrawConsent = (user: LocalUser): void => {
  user.rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('withdrawal',?,'processing_withdrawal',?)",
    user.id,
    instant
  );
};

export const hour = 3_600_000;

export const at = (offset: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(instant + offset));

export const cop = (amount: string): Schema.Json => ({ amount, currency: "COP" });

const record = (index: number, facts: Fields = {}): Schema.Json => ({
  id: transactionId(index),
  money: cop("45000"),
  direction: "outflow",
  categoryId: otherCategory,
  occurredAt: at(-hour - hour),
  createdAt: at(-hour),
  revision: 0,
  ...facts,
});

const read = (index: number): Call => ({ path: `/transactions/${transactionId(index)}` });

const list: Call = { path: "/transactions" };

const query = (path: string, values: Readonly<Record<string, string>>): Call => ({
  path: `${path}?${new URLSearchParams(values).toString()}`,
});

const search = (values: Readonly<Record<string, string>>): Call =>
  query("/transactions/search", values);

type AuditRow = Readonly<{ record_type: string; operation: string; outcome: string }>;

const sessionAudit = (operation: string, outcome = "success"): AuditRow => ({
  record_type: "session_call",
  operation,
  outcome,
});

const patAudit = (operation: string, outcome = "accepted"): AuditRow => ({
  record_type: "credential_call",
  operation,
  outcome,
});

const succeeded = (data: Schema.Json, next: Schema.Json = []): Schema.Json => ({
  data,
  next,
});

const failed = (code: string, message: string): Schema.Json => ({
  error: { code, message },
  next: [],
});

export const invalid = (message: string): Schema.Json => ({
  error: { code: "validation_failed", message, fields: [] },
  next: [],
});

export const bearerOf = (user: LocalUser): string =>
  user.credentials.cookie.replace("__Host-fidy_session=", "");

export const ids = (...indexes: ReadonlyArray<number>): ReadonlyArray<string> =>
  indexes.map(transactionId);

export const facts = (user: LocalUser): ReadonlyArray<StoredRow> =>
  user.rows(
    "SELECT id,amount,currency,direction,counterparty,category_id,notes,occurred_at_ms,created_at_ms,revision,user_decisions,deleted_at_ms FROM transactions ORDER BY id"
  );

export const decisions = (user: LocalUser): ReadonlyArray<StoredRow> =>
  user.rows(
    "SELECT first_transaction_id,second_transaction_id,state,visible_transaction_id,decided_at_ms FROM transaction_reconciliation_decisions ORDER BY first_transaction_id"
  );

const projectedColumns =
  "id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision";

export const projection = (user: LocalUser): ReadonlyArray<StoredRow> =>
  user.rows(`SELECT ${projectedColumns} FROM transaction_projection_leaf ORDER BY id`);

export const effectiveSource = (user: LocalUser): ReadonlyArray<StoredRow> =>
  user.rows(`SELECT ${projectedColumns} FROM transaction_effective_source ORDER BY id`);

const continued = (
  operation: "transactions.listTransactions" | "transactions.searchTransactions",
  values: Readonly<Record<string, string>>
): Schema.Json => [
  {
    tool: operation,
    args: { query: values },
    hint: "Continue browsing the next page of your FinancialRecord.",
  },
];

export const attestations = (user: LocalUser): ReadonlyArray<StoredRow> =>
  user.rows("SELECT * FROM source_attestations ORDER BY id");

type PairDecision = Readonly<{
  first_transaction_id: string;
  second_transaction_id: string;
  state: string;
  visible_transaction_id: SqlStorageValue;
  decided_at_ms: number;
}>;

const decision = (
  [first, second]: readonly [first: number, second: number],
  visible: ReadonlyArray<number>,
  decidedAt: number
): PairDecision => ({
  first_transaction_id: transactionId(first),
  second_transaction_id: transactionId(second),
  state: visible.length === 0 ? "keep-separate" : "linked",
  visible_transaction_id: ids(...visible)[0] ?? null,
  decided_at_ms: decidedAt,
});

const Facts = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

const Corrections = Schema.Array(
  Schema.Struct({
    transaction_id: Schema.String,
    previous_revision: Schema.Int,
    changed_fields: Schema.String.pipe(Schema.Array, Schema.fromJsonString),
    before_facts: Facts,
    after_facts: Facts,
    corrected_at_ms: Schema.Int,
  })
);

export const corrections = (user: LocalUser): typeof Corrections.Type =>
  Schema.decodeUnknownSync(Corrections)(
    user.rows(
      "SELECT transaction_id,previous_revision,changed_fields,before_facts,after_facts,corrected_at_ms FROM transaction_corrections ORDER BY transaction_id,previous_revision"
    )
  );

const userDecisions = (user: LocalUser, id: string): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Struct({ user_decisions: Facts }))(
    user.rows("SELECT user_decisions FROM transactions WHERE id=?", id)[0]
  ).user_decisions;

const abandonProjection = (user: LocalUser, readiness: string): void => {
  user.rows("UPDATE transaction_projection_state SET readiness='dirty'");
  ["leaf", "bucket", "digit", "references"].forEach((part) =>
    user.rows(`DELETE FROM transaction_projection_${part}`)
  );
  user.rows("UPDATE transaction_projection_state SET readiness=?", readiness);
};

export const batchOperation = "operations.executeAtomicBatch";

export type RefusalFacts = readonly [
  code: string,
  message: string,
  ...next: ReadonlyArray<Schema.Json>,
];

const childRefusal = (
  failedCallIndex: number,
  operation: string,
  [code, message, ...next]: RefusalFacts
): Schema.Json => ({
  error: { code, message, failedCallIndex, operation, fields: [] },
  next,
});

const firstRule = 700;

const onlyMemory = 600;

export const retainRules = (user: LocalUser, ...keywords: ReadonlyArray<string>): void => {
  keywords.forEach((keyword, index) =>
    user.rows(
      "INSERT INTO keyword_rules VALUES (?,?,?,?,'co-1',?,?)",
      transactionId(firstRule + index),
      user.id,
      keyword,
      groceries,
      instant - hour,
      instant - hour
    )
  );
};

export const retainMemory = (user: LocalUser): string => {
  const id = transactionId(onlyMemory);
  user.rows("INSERT INTO memories VALUES (?,?,'ahorro',?,?)", id, user.id, instant, instant);

  return id;
};

export const expected = {
  record,
  succeeded,
  failed,
  childRefusal,
  continued,
  sessionAudit,
  patAudit,
  decision,
};

export const stored = { userDecisions, abandonProjection };

export const faults = { during, lostAudit };

export const calls = { read, list, query, search, alone, batch, batchOf, numberedCalls };

const invalidInput = invalid("Invalid canonical operation input.");

const invalidQuery = invalid("Transaction unavailable.");

const stale = "The Transaction changed since it was read. Re-read it and retry the correction.";

const missing = failed("not_found", "Transaction unavailable.");

const unavailable = failed("unavailable", "The operation is unavailable. Retry later.");

const unauthenticated = failed(
  "unauthenticated",
  "Present a currently authorized credential and retry."
);

const scopeMissing = failed("scope_missing", "This credential lacks the required operation scope.");

const consentWithdrawn = failed(
  "user_action_required",
  "Return to Fidy to review your withdrawn Consent."
);

const pairPolicy =
  "Only two different Transactions with equal Currency, exact amount, and the same direction can describe one purchase.";

const alreadyLinked = "One of the Transactions is already linked to another Transaction.";

const notLinked = "That exact Transaction pair is not currently linked.";

export const bodies = {
  invalidInput,
  invalidQuery,
  missing,
  unavailable,
  unauthenticated,
  scopeMissing,
  consentWithdrawn,
};

export const messages = { stale, pairPolicy, alreadyLinked, notLinked };
