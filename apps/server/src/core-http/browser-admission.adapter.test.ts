import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterAll, afterEach, expect, vi } from "vitest";
import { operationCatalog } from "~/api";
import { directoryName } from "~/directory/directory-contract";
import {
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  sharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  InProcessNamespace,
  type InProcessObject,
  isDurableObjectNamespace,
} from "~/test-support/in-process-objects.test-fixture";
import core, { Directory, Erasure, Maintenance, Pricing, UserStore } from "~/workers/core-worker";

const instant = 1_700_000_000_000;

const idleMs = 3_600_000;

const hardMs = 7_776_000_000;

const trialMs = 604_800_000;

const alice = {
  user: "10000000-0000-4000-8000-000000000051",
  session: "10000000-0000-4000-8000-000000000061",
  bearer: "1".repeat(43),
};

const bob = {
  user: "10000000-0000-4000-8000-000000000052",
  session: "10000000-0000-4000-8000-000000000062",
  bearer: "2".repeat(43),
};

type Environment = ConstructorParameters<typeof UserStore>[1] &
  ConstructorParameters<typeof Directory>[1] &
  Parameters<typeof core.fetch>[1];

type Bindings = Readonly<{ DIRECTORY: InProcessNamespace<Environment> }>;

const isEnvironment = <Given extends Bindings>(bindings: Given): bindings is Given & Environment =>
  isDurableObjectNamespace(bindings.DIRECTORY);

type Owner = InProcessObject<Environment>;

type Fleet = Readonly<{
  alice: Owner;
  bob: Owner;
  directory: Owner;
  lostReplies: Set<string>;
  send: (path: string, init?: RequestInit) => Effect.Effect<Response>;
}>;

const seedSession = (
  { directory, owner }: Readonly<{ directory: Owner; owner: Owner }>,
  { user, session, bearer }: typeof alice
): void => {
  const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(bearer).digest()).buffer;
  directory.storage.sql.exec(
    "INSERT INTO session_routes(token_digest,user_id,session_id,reservation_id,hard_expires_at_ms) VALUES(?,?,?,?,?)",
    digest,
    user,
    session,
    "route-" + session,
    instant + hardMs
  );
  owner.storage.sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,trial_started_at_ms,trial_ends_at_ms) VALUES(?,'CO','es-CO','America/Bogota',?,?,?)",
    user,
    instant - trialMs,
    instant - trialMs,
    instant
  );
  owner.storage.sql.exec(
    "INSERT INTO web_sessions(id,pairing_id,user_id,token_digest,created_at_ms,fresh_until_ms,idle_expires_at_ms,hard_expires_at_ms) VALUES(?,?,?,?,?,?,?,?)",
    session,
    "pairing-" + session,
    user,
    digest,
    instant,
    instant + 600_000,
    instant + idleMs,
    instant + hardMs
  );
};

const fleetWithoutGrant = Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"], now: instant });
  const lostReplies = new Set<string>();

  class LossyUserStore extends UserStore {
    override fetch(request: Request): Promise<Response> {
      return super.fetch(request).then((reply) => {
        if (lostReplies.has(new URL(request.url).pathname)) {
          throw new Error("Reply lost after the owner committed");
        }

        return reply;
      });
    }
  }

  const environment = (): Environment => {
    const bindings = {
      BROWSER_ORIGIN: "https://app.fidyapp.com",
      SQLITE_STORE_CAPACITY_BYTES: "1000000000",
      CF_VERSION_METADATA: { id: "fixture" },
      RELEASE_GIT_SHA: "a".repeat(40),
      CONTRACT_DIGEST: "b".repeat(64),
      ...owners,
    };

    if (!isEnvironment(bindings)) throw new Error("Missing owners");

    return bindings;
  };

  const owners = {
    USER_STORE: new InProcessNamespace(LossyUserStore, environment),
    DIRECTORY: new InProcessNamespace(Directory, environment),
    ERASURE: new InProcessNamespace(Erasure, environment),
    MAINTENANCE: new InProcessNamespace(Maintenance, environment),
    PRICING: new InProcessNamespace(Pricing, environment),
  };

  const directory = owners.DIRECTORY.getByName(directoryName);
  const first = owners.USER_STORE.getByName(alice.user);
  const second = owners.USER_STORE.getByName(bob.user);

  yield* Effect.forEach(
    [directory, first, second],
    (owner) => native(() => owner.fetch("https://fixture.invalid/open")),
    { discard: true }
  );
  seedSession({ directory, owner: first }, alice);
  seedSession({ directory, owner: second }, bob);

  const send = (path: string, init: RequestInit = {}): Effect.Effect<Response> =>
    native(() => core.fetch(new Request("https://api.fidyapp.com" + path, init), environment()));

  return { alice: first, bob: second, directory, lostReplies, send } satisfies Fleet;
});

const cookie = "__Host-fidy_session=" + alice.bearer;

const mounted = { cookie, "fidy-session-binding": alice.session };

const listings = [
  "/pats",
  "/subscription/offers",
  "/subscription/status",
  "/recurring-plans?month=2023-11",
  "/categories",
  "/dashboard/catalog",
  "/budget-status?timeZone=America%2FBogota",
  "/ingestion/review-workspace",
  "/ingestion/review-workspace/context",
];

const everyListing = (answer: string): Record<string, string> =>
  Object.fromEntries(listings.map((path) => [path, answer]));

const described = ({ status, headers }: Response): string => {
  const retry = headers.get("retry-after");

  return retry === null ? `${status}` : `${status} after ${retry}`;
};

const answers = (
  { send }: Fleet,
  headers: Record<string, string>
): Effect.Effect<Record<string, string>> =>
  Effect.forEach(listings, (path) =>
    send(path, { headers }).pipe(Effect.map((reply): [string, string] => [path, described(reply)]))
  ).pipe(Effect.map((entries) => Object.fromEntries<string>(entries)));

const recordTables = [
  "audit_entries",
  "canonical_request_buckets",
  "commercial_allowance_consumptions",
  "web_sessions",
  "hosted_turns",
  "hosted_transcript",
];

type Records = Readonly<Record<string, ReadonlyArray<Record<string, SqlStorageValue>>>>;

const recordsOf = ({ storage }: Owner): Records =>
  Object.fromEntries(
    recordTables.map((table) => [table, storage.sql.exec(`SELECT * FROM ${table}`).toArray()])
  );

const records = (fleet: Fleet): ReadonlyArray<Records> => [
  recordsOf(fleet.alice),
  recordsOf(fleet.bob),
];

const change = (owner: Owner, sql: string, ...bindings: ReadonlyArray<string | number>): void => {
  owner.storage.sql.exec(sql, ...bindings);
};

const grant = ({ alice: owner }: Fleet): void => {
  change(
    owner,
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',?)",
    alice.user,
    instant - 2
  );
};

const openFleet = fleetWithoutGrant.pipe(Effect.tap((fleet) => Effect.sync(() => grant(fleet))));

const withdraw = ({ alice: owner }: Fleet): void => {
  change(
    owner,
    "INSERT INTO consent_history(id,user_id,record_type,grant_record_id,session_id,occurred_at_ms) VALUES('20000000-0000-4000-8000-000000000001',?,'processing_withdrawal','grant',?,?)",
    alice.user,
    alice.session,
    instant - 1
  );
};

afterEach(() => {
  vi.useRealTimers();
});

afterAll(closeSharedNativeRuntimes);

const foreignCredentials: ReadonlyArray<Record<string, string>> = [
  { ...mounted, authorization: "Bearer invalid" },
  { cookie, "fidy-session-binding": "" },
  { cookie },
  { cookie, "fidy-session-binding": bob.session },
  { "fidy-session-binding": alice.session },
];

it.effect("refuses every listing without the browser's own bound cookie and records nothing", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const before = records(fleet);

    const refused = yield* Effect.forEach(foreignCredentials, (headers) => answers(fleet, headers));

    expect(refused).toEqual(Array.from({ length: 5 }, () => everyListing("401")));
    expect(records(fleet)).toEqual(before);
  })
);

it.effect.each([
  {
    ended: "revoked",
    end: (fleet: Fleet): void =>
      change(fleet.alice, "UPDATE web_sessions SET revoked_at_ms=?", instant),
  },
  {
    ended: "idle-expired",
    end: (fleet: Fleet): void =>
      change(fleet.alice, "UPDATE web_sessions SET idle_expires_at_ms=?", instant),
  },
  { ended: "withdrawn from Processing Consent", end: withdraw },
])("refuses every listing to a session that is $ended and records nothing", ({ end }) =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    end(fleet);
    const before = records(fleet);

    expect(yield* answers(fleet, mounted)).toEqual(everyListing("401"));
    expect(records(fleet)).toEqual(before);
  })
);

const auditedReads = (owner: Owner): ReadonlyArray<Record<string, SqlStorageValue>> =>
  owner.storage.sql
    .exec(
      "SELECT session_id,operation,outcome FROM audit_entries WHERE record_type='session_call' ORDER BY rowid"
    )
    .toArray();

const operationAt = (path: string): (typeof operationCatalog.operations)[number] => {
  const operation = operationCatalog.operations.find(
    ({ method, route }) => method === "GET" && route === path.split("?")[0]
  );

  if (operation === undefined) throw new Error("Unknown listing " + path);

  return operation;
};

const successfulCalls = (paths: ReadonlyArray<string>): ReturnType<typeof auditedReads> =>
  paths.map((path) => ({
    session_id: alice.session,
    operation: operationAt(path).id,
    outcome: "success",
  }));

it.effect("serves every listing in its published shape without charging the allowance", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const other = recordsOf(fleet.bob);
    change(fleet.alice, "UPDATE web_sessions SET idle_expires_at_ms=?", instant + 1);
    change(
      fleet.alice,
      "INSERT INTO categories VALUES('10000000-0000-4000-8000-0000000000ff','Desconocida',99)"
    );

    const served = [...listings, "/subscription/upgrade-url", "/quota"];

    yield* Effect.forEach(
      served,
      Effect.fnUntraced(function* (path) {
        change(fleet.alice, "DELETE FROM canonical_request_buckets");
        const reply = yield* fleet.send(path, { headers: mounted });
        const body = yield* native(() => reply.text());

        expect({
          path,
          status: reply.status,
          limit: reply.headers.get("fidy-canonical-limit"),
          remaining: reply.headers.get("fidy-canonical-remaining"),
        }).toEqual({ path, status: 200, limit: "50", remaining: "50" });
        expect(body).not.toContain("Desconocida");
        yield* Schema.decodeEffect(Schema.fromJsonString(operationAt(path).success), {
          onExcessProperty: "error",
        })(body);
      }),
      { discard: true }
    );

    expect(auditedReads(fleet.alice)).toEqual(successfulCalls(served));
    expect(recordsOf(fleet.alice)).toMatchObject({ commercial_allowance_consumptions: [] });
    expect(recordsOf(fleet.bob)).toEqual(other);
  })
);

it.effect("asks a User over the request burst to wait and records nothing", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    change(
      fleet.alice,
      "INSERT INTO canonical_request_buckets VALUES(?,?)",
      "user:" + alice.user,
      instant + 60_000
    );
    const before = records(fleet);

    expect(yield* answers(fleet, mounted)).toEqual(everyListing("429 after 1"));
    expect(records(fleet)).toEqual(before);
  })
);

it.effect("answers unavailable and records nothing when the audit entry cannot be stored", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    change(
      fleet.alice,
      "CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'refused'); END"
    );
    const before = records(fleet);

    expect(yield* answers(fleet, mounted)).toEqual(everyListing("503"));
    expect(records(fleet)).toEqual(before);
  })
);

it.effect("answers unavailable without running twice when the owner's reply is lost", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    listings.forEach((path) => fleet.lostReplies.add(operationAt(path).route));

    expect(yield* answers(fleet, mounted)).toEqual(everyListing("503"));
    expect(auditedReads(fleet.alice)).toEqual(successfulCalls(listings));
    expect(recordsOf(fleet.alice)).toMatchObject({ commercial_allowance_consumptions: [] });
  })
);

it.effect("refuses a mounted cookie with another binding at Core before any work", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const before = records(fleet);

    const requests = [
      ["GET", "/oauth/authorize"],
      ["POST", "/providers/kapso/callback"],
      ["POST", "/web/subscription/payment-enrollments/prepare"],
      ["POST", "/web/hosted-turns"],
      ["GET", "/user"],
      ["GET", "/health"],
      ["POST", "/internal/titular-erasure"],
    ] as const;

    const refusals = yield* Effect.forEach(
      requests,
      Effect.fnUntraced(function* ([method, path]) {
        const headers = { cookie, "fidy-session-binding": bob.session };
        const reply = yield* fleet.send(path, { method, headers });

        const body = yield* native(() => reply.text());

        return `${path} ${reply.status} ${body.includes('"code":"unauthenticated"')}`;
      })
    );

    expect(refusals).toEqual(requests.map(([, path]) => `${path} 401 true`));
    expect(records(fleet)).toEqual(before);
    expect((yield* fleet.send("/health", { headers: mounted })).status).toBe(200);
  })
);

const initialContext = (
  { send }: Fleet,
  headers: Record<string, string>
): Effect.Effect<Readonly<{ status: number; body: unknown }>> =>
  send("/web/session/binding?context=application", {
    headers: { origin: "https://app.fidyapp.com", ...headers },
  }).pipe(
    Effect.flatMap((reply) =>
      native(() => reply.json()).pipe(
        Effect.map((body: unknown) => ({ status: reply.status, body }))
      )
    )
  );

it.effect("tells an application by cookie alone when Processing Consent is absent", () =>
  Effect.gen(function* () {
    const fleet = yield* fleetWithoutGrant;
    const before = recordsOf(fleet.alice);

    expect(yield* initialContext(fleet, { cookie })).toMatchObject({
      status: 200,
      body: { binding: alice.session, initial: { status: "Missing", withdrawal: null } },
    });
    grant(fleet);
    withdraw(fleet);
    expect(yield* initialContext(fleet, { cookie })).toMatchObject({
      status: 200,
      body: {
        binding: alice.session,
        initial: {
          status: "Revoked",
          withdrawal: {
            reference: "20000000-0000-4000-8000-000000000001",
            occurredAtMs: instant - 1,
          },
        },
      },
    });
    expect(
      yield* initialContext(fleet, { cookie, "fidy-session-binding": bob.session })
    ).toMatchObject({ status: 401 });
    change(fleet.alice, "DELETE FROM canonical_request_buckets");
    expect(recordsOf(fleet.alice)).toEqual(before);
    expect(() => {
      change(fleet.alice, "UPDATE consent_history SET occurred_at_ms=occurred_at_ms+1");
    }).toThrowError("consent_immutable");
    expect(() => {
      change(fleet.alice, "DELETE FROM consent_history");
    }).toThrowError("consent_history_retention_required");
  })
);

it.effect("refuses a malformed hosted request on the invocation clock without a record", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;

    expect(
      fleet.alice.storage.sql
        .exec("SELECT hard_expires_at_ms<unixepoch()*1000 AS expired FROM web_sessions")
        .one()
    ).toEqual({ expired: 1 });
    const before = records(fleet);

    yield* Effect.forEach(
      ["", "/progress", "/delivery"],
      Effect.fnUntraced(function* (path) {
        const reply = yield* fleet.send("/web/hosted-turns" + path, {
          method: "POST",
          headers: { ...mounted, origin: "https://app.fidyapp.com" },
          body: "{}",
        });

        expect({
          status: reply.status,
          cache: reply.headers.get("cache-control"),
          body: yield* native(() => reply.json()),
        }).toEqual({ status: 400, cache: "no-store", body: { status: "validation_failed" } });
      }),
      { discard: true }
    );

    expect(records(fleet)).toEqual(before);
  })
);

const deployedListings = Effect.gen(function* () {
  const {
    browser,
    owner,
    send,
    subjects: [own, other],
  } = yield* sharedNativeTransactionJourney.pipe(Effect.tap(grantProcessingForJourney));

  yield* native(() =>
    owner(own.user).exec(
      "UPDATE users SET trial_started_at_ms=created_at_ms-604800000,trial_ends_at_ms=created_at_ms"
    )
  );

  const served = yield* Effect.forEach(listings, (path) =>
    native(() => browser(0, path)).pipe(
      Effect.map((reply): [string, string] => [path, described(reply)])
    )
  );

  const foreign = new Request("https://api.fidyapp.com/pats", {
    headers: {
      origin: "https://app.fidyapp.com",
      cookie: "__Host-fidy_session=" + own.bearer,
      "fidy-session-binding": other.session,
    },
  });

  return {
    served: Object.fromEntries<string>(served),
    foreign: described(yield* native(() => send(foreign))),
  };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("serves every listing through the deployed Workers to its own browser only", () =>
    Effect.gen(function* () {
      expect(yield* deployedListings).toEqual({ served: everyListing("200"), foreign: "401" });
    })
  );
});
