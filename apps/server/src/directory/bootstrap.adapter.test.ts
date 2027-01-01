import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Deferred, Effect, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { afterEach, expect, vi } from "vitest";
import { webSignupDisclosure, webSignupOffer } from "~/consent/operations";
import { maintenanceName, ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { ProviderBrowserProof } from "~/provider-authentication/declarations";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import {
  InProcessNamespace,
  type InProcessObject,
  isDurableObjectNamespace,
} from "~/test-support/in-process-objects.test-fixture";
import { directoryOf, native, nativeBrowserPlatform } from "~/test-support/user-store.test-fixture";
import core, { Directory, Erasure, Maintenance, UserStore } from "~/workers/core-worker";
import {
  bootstrapCompleteUrl,
  directoryName,
  handoffCancelUrl,
  handoffInspectUrl,
} from "./directory-contract";

const instant = 1_700_000_000_000;

const pollMs = 5_000;

const trialMs = 604_800_000;

const strangerUser = "10000000-0000-4000-8000-000000000099";

const origin = "https://app.fidyapp.com";

type Environment = ConstructorParameters<typeof UserStore>[1] &
  ConstructorParameters<typeof Directory>[1] &
  Parameters<typeof core.fetch>[1];

type Bindings = Readonly<{ DIRECTORY: InProcessNamespace<Environment> }>;

const isEnvironment = <Given extends Bindings>(bindings: Given): bindings is Given & Environment =>
  isDurableObjectNamespace(bindings.DIRECTORY);

type Proof = typeof ProviderBrowserProof.Type;

type Verified = Readonly<{ proof: Proof; attempt: string }>;

type Reply = Readonly<{ status: number; cookie: string; retryAfter: string; body: unknown }>;

type Rows = ReadonlyArray<Record<string, SqlStorageValue>>;

const rowsOf = (
  { storage }: InProcessObject<Environment>,
  sql: string,
  ...bindings: ReadonlyArray<string | number>
): Rows => storage.sql.exec(sql, ...bindings).toArray();

const parseBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const readReply = (response: Response): Effect.Effect<Reply> =>
  native(() => response.text()).pipe(
    Effect.map((text) => ({
      status: response.status,
      cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
      retryAfter: response.headers.get("retry-after") ?? "",
      body: text === "" ? {} : parseBody(text),
    }))
  );

const attemptOf = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ id: Schema.String, user: Schema.NullOr(Schema.String) })])
);

type InProcessUser = InProcessObject<Environment>;

type Answer = Effect.Effect<Reply>;

type Fleet = Readonly<{
  directory: InProcessUser;
  maintenance: InProcessUser;
  user: (id: string) => InProcessUser;
  send: (path: string, init: RequestInit) => Answer;
  post: (path: string, data: unknown) => Answer;
  pair: Effect.Effect<Proof, Schema.SchemaError>;
  verify: (proof: Proof, subject: string) => Effect.Effect<Verified, Schema.SchemaError>;
  verified: (subject: string) => Effect.Effect<Verified, Schema.SchemaError>;
  complete: (signup: Verified) => Answer;
  redeem: (proof: Proof) => Answer;
  cancel: (signup: Verified) => Answer;
  ownerOf: (signup: Verified) => Effect.Effect<InProcessUser, Schema.SchemaError>;
  afterReply: Map<string, Effect.Effect<void>>;
}>;

const openFleet = Effect.sync((): Fleet => {
  vi.useFakeTimers({ toFake: ["Date"], now: instant });
  const afterReply: Fleet["afterReply"] = new Map();

  const observed = (request: Request, reply: Promise<Response>): Promise<Response> => {
    const work = afterReply.get(request.url) ?? Effect.void;
    afterReply.delete(request.url);

    return reply.then((response) => work.pipe(Effect.as(response), Effect.runPromise));
  };

  class ObservedDirectory extends Directory {
    override fetch(request: Request): Promise<Response> {
      return observed(request, super.fetch(request));
    }
  }

  class ObservedUserStore extends UserStore {
    override fetch(request: Request): Promise<Response> {
      return observed(request, super.fetch(request));
    }
  }

  const environment = (): Environment => {
    const bindings = {
      BROWSER_ORIGIN: origin,
      SQLITE_STORE_CAPACITY_BYTES: "1000000000",
      CF_VERSION_METADATA: { id: "fixture" },
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "fixture",
      GOOGLE_REDIRECT_URI: "https://api.fidyapp.com/providers/google/callback",
      ...owners,
    };

    if (!isEnvironment(bindings)) throw new Error("Missing owners");

    return bindings;
  };

  const owners = {
    USER_STORE: new InProcessNamespace(ObservedUserStore, environment),
    DIRECTORY: new InProcessNamespace(ObservedDirectory, environment),
    ERASURE: new InProcessNamespace(Erasure, environment),
    MAINTENANCE: new InProcessNamespace(Maintenance, environment),
  };

  const directory = owners.DIRECTORY.getByName(directoryName);
  const user = (id: string): InProcessUser => owners.USER_STORE.getByName(id);

  const send = (path: string, init: RequestInit): Effect.Effect<Reply> =>
    native(() =>
      core.fetch(new Request("https://api.fidyapp.com" + path, init), environment())
    ).pipe(Effect.flatMap(readReply));

  const post = (path: string, data: unknown): Effect.Effect<Reply> =>
    send(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-provider-source": "a".repeat(64) },
      body: JSON.stringify(data),
    });

  const pair = post("/web/pairings", {}).pipe(
    Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(ProviderBrowserProof)(body))
  );

  const attempt = ({ pairingId }: Proof): ReturnType<typeof attemptOf> =>
    attemptOf(
      rowsOf(
        directory,
        "SELECT a.id,p.user_id AS user FROM provider_attempts a JOIN browser_pairings p ON p.id=a.pairing_id WHERE p.id=?",
        pairingId
      )
    );

  const verify = Effect.fnUntraced(function* (proof: Proof, subject: string) {
    const started = yield* post("/web/providers/google/start", {
      ...proof,
      intent: "signup",
      consentRevision: webSignupOffer(),
    });

    expect(started.status).toBe(200);
    rowsOf(
      directory,
      "UPDATE provider_attempts SET state='verified',issuer='https://accounts.google.com',subject=? WHERE pairing_id=?",
      subject,
      proof.pairingId
    );
    const [{ id }] = yield* attempt(proof);

    return { proof, attempt: id } satisfies Verified;
  });

  return {
    directory,
    maintenance: owners.MAINTENANCE.getByName(maintenanceName),
    user,
    send,
    post,
    pair,
    afterReply,
    verified: (subject: string) => Effect.flatMap(pair, (proof) => verify(proof, subject)),
    verify,
    complete: ({ proof }: Verified) => post("/web/providers/google/complete", proof),
    redeem: (proof: Proof) => post("/web/pairings/redeem", proof),
    cancel: ({ attempt: body }: Verified) =>
      native(() => directory.fetch(handoffCancelUrl, { method: "POST", body })).pipe(
        Effect.flatMap(readReply)
      ),
    ownerOf: ({ proof }: Verified) =>
      attempt(proof).pipe(Effect.map(([{ user: id }]) => user(id ?? "unbound"))),
  };
});

const anyCode: unknown = expect.any(String);

const sessionOf = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ id: Schema.String })]));

const created = { status: "created", backupRecoveryCode: anyCode };

const routes = "SELECT subject,established FROM provider_routes ORDER BY subject";

const signupRecords =
  "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM provider_credentials) AS credentials,(SELECT count(*) FROM consent_history) AS consents";

const noSignup = [{ users: 0, credentials: 0, consents: 0 }];

afterEach(() => {
  vi.useRealTimers();
});

it.effect("creates the User on verified signup and signs in only on redemption", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const proof = yield* fleet.pair;

    expect(yield* fleet.redeem(proof)).toMatchObject({ status: 202, cookie: "" });
    const signup = yield* fleet.verify(proof, "ana");
    expect(yield* fleet.complete(signup)).toEqual({
      status: 200,
      cookie: "",
      retryAfter: "",
      body: created,
    });
    expect(yield* fleet.complete(signup)).toMatchObject({
      status: 200,
      body: { status: "approved" },
    });
    vi.setSystemTime(instant + pollMs);
    const { status, cookie } = yield* fleet.redeem(proof);
    expect(status).toBe(200);
    expect(cookie).toMatch(/^__Host-fidy_session=[\w-]{43}$/u);

    const owner = yield* fleet.ownerOf(signup);
    const [{ id: session }] = yield* sessionOf(rowsOf(owner, "SELECT id FROM web_sessions"));
    expect(
      rowsOf(
        owner,
        "SELECT lifetime_registered AS registered,trial_started_at_ms AS starts,trial_ends_at_ms AS ends FROM users"
      )
    ).toEqual([{ registered: 1, starts: instant, ends: instant + trialMs }]);
    expect(
      yield* fleet.send("/web/session/binding?context=transactions", {
        headers: { cookie, origin },
      })
    ).toMatchObject({
      status: 200,
      body: {
        binding: session,
        initial: {
          status: "Granted",
          profile: { data: { serviceMarket: "CO" } },
          transactions: { page: { data: [] } },
        },
      },
    });
    expect(
      rowsOf(owner, "SELECT session_id,record_type,operation FROM audit_entries ORDER BY rowid")
    ).toEqual([
      { session_id: session, record_type: "identity_read", operation: null },
      {
        session_id: session,
        record_type: "session_call",
        operation: "transactions.listTransactions",
      },
    ]);

    const logout = yield* fleet.send("/web/session/logout", {
      method: "POST",
      headers: { cookie, origin, "fidy-session-binding": session },
    });

    expect(logout.status).toBe(204);
    expect(yield* fleet.send("/web/session/binding", { headers: { cookie } })).toMatchObject({
      status: 200,
      body: { binding: null },
    });
  })
);

it.effect("refuses a signup that was shown the policy published before the current one", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const offered = Schema.decodeUnknownEffect(Schema.Struct({ revision: Schema.String }));

    const offer = fleet
      .send("/web/providers/disclosure", { headers: { "x-provider-source": "a".repeat(64) } })
      .pipe(Effect.flatMap(({ body }) => offered(body)));

    const start = Effect.fnUntraced(function* (consentRevision: string) {
      const proof = yield* fleet.pair;

      return yield* fleet.post("/web/providers/google/start", {
        ...proof,
        intent: "signup",
        consentRevision,
      });
    });

    const { revision } = yield* offer;
    const earlier = revision.replace(webSignupDisclosure().policy.contentSha256, "b".repeat(64));

    expect((yield* start(earlier)).status).toBe(400);
    expect(rowsOf(fleet.directory, "SELECT id FROM provider_attempts")).toEqual([]);
    expect((yield* start(revision)).status).toBe(200);
  })
);

it.effect("refuses a signup whose accepted disclosure changed within its revision", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const signup = yield* fleet.verified("ana");
    rowsOf(
      fleet.directory,
      "UPDATE provider_attempts SET disclosure=json_set(disclosure,'$.text','Another text')"
    );

    expect((yield* fleet.complete(signup)).status).toBe(400);
    expect(rowsOf(fleet.directory, routes)).toEqual([]);
  })
);

it.effect(
  "gives one User to two first signups of a subject and signs in the later browser once",
  () =>
    Effect.gen(function* () {
      const fleet = yield* openFleet;
      const older = yield* fleet.verified("ana");
      const later = yield* fleet.verified("ana");
      const other = yield* fleet.verified("beto");

      expect((yield* fleet.complete(older)).body).toEqual(created);
      expect((yield* fleet.complete(later)).body).toEqual({ status: "approved" });
      expect((yield* fleet.complete(other)).body).toEqual(created);
      expect(yield* fleet.ownerOf(later)).toBe(yield* fleet.ownerOf(older));
      expect(yield* fleet.ownerOf(other)).not.toBe(yield* fleet.ownerOf(older));
      expect((yield* fleet.redeem(older.proof)).status).toBe(400);
      expect(
        yield* fleet.redeem({ ...other.proof, privateVerifier: later.proof.privateVerifier })
      ).toMatchObject({ status: 400, cookie: "" });
      expect((yield* fleet.redeem(later.proof)).status).toBe(200);
      vi.setSystemTime(instant + 60_000);
      expect((yield* fleet.redeem(later.proof)).status).toBe(400);
    })
);

type Interruption = Readonly<{ repair: () => void }>;

const interrupt = (owner: InProcessObject<Environment>, event: string): Interruption => {
  rowsOf(
    owner,
    `CREATE TRIGGER interrupted BEFORE ${event} BEGIN SELECT RAISE(ABORT,'interrupted'); END`
  );

  return {
    repair: (): void => {
      rowsOf(owner, "DROP TRIGGER interrupted");
    },
  };
};

it.effect("frees a subject for another signup only when its failed reservation is cancelled", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const failed = yield* fleet.verified("ana");
    const competing = yield* fleet.verified("ana");
    const registration = interrupt(fleet.maintenance, "INSERT ON lifetime_registry");

    expect((yield* fleet.complete(failed)).status).toBe(503);
    registration.repair();
    const owner = yield* fleet.ownerOf(failed);
    const commit = interrupt(owner, "INSERT ON backup_recovery_credentials");
    expect((yield* fleet.complete(failed)).status).toBe(503);
    expect(rowsOf(owner, signupRecords)).toEqual(noSignup);
    commit.repair();
    expect((yield* fleet.complete(competing)).status).toBe(503);

    expect((yield* fleet.cancel(failed)).body).toEqual({ outcome: "cancelled" });
    expect((yield* fleet.complete(failed)).status).toBe(400);
    expect(rowsOf(owner, signupRecords)).toEqual(noSignup);
    expect((yield* fleet.complete(competing)).body).toEqual(created);
  })
);

it.effect("recovers the acknowledgement of a committed User through cancellation", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const signup = yield* fleet.verified("ana");
    const acknowledgement = interrupt(fleet.directory, "UPDATE OF established ON provider_routes");

    expect((yield* fleet.complete(signup)).status).toBe(503);
    expect(rowsOf(fleet.directory, routes)).toEqual([{ subject: "ana", established: 0 }]);
    acknowledgement.repair();
    expect((yield* fleet.cancel(signup)).body).toEqual({ outcome: "committed" });
    expect(rowsOf(fleet.directory, "SELECT acknowledged FROM provider_attempts")).toEqual([
      { acknowledged: 1 },
    ]);
    expect(rowsOf(fleet.directory, routes)).toEqual([{ subject: "ana", established: 1 }]);
    expect((yield* fleet.complete(signup)).body).toEqual({ status: "approved" });
  })
);

it.effect.each([
  {
    settlement: "forgets an interrupted signup",
    store: "maintenance" as const,
    event: "INSERT ON lifetime_registry",
    remaining: [],
    kept: [{ users: 0, evidence: 0 }],
    next: created,
  },
  {
    settlement: "keeps the User whose signup reply was lost",
    store: "directory" as const,
    event: "INSERT ON recovery_routes",
    remaining: [{ subject: "ana", established: 1 }],
    kept: [{ users: 1, evidence: 1 }],
    next: { status: "approved" },
  },
])("$settlement once its pairing expires", ({ store, event, remaining, kept, next }) =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const signup = yield* fleet.verified("ana");
    const interruption = interrupt(fleet[store], event);
    expect((yield* fleet.complete(signup)).status).toBe(503);
    interruption.repair();
    const owner = yield* fleet.ownerOf(signup);

    const [pairing] = rowsOf(
      fleet.directory,
      "SELECT expires_at_ms AS expiry FROM browser_pairings"
    );

    const expiry = Number(pairing?.["expiry"]);
    const attempts = "SELECT id FROM provider_attempts";
    vi.setSystemTime(expiry - 1);
    yield* native(() => fleet.directory.runAlarm());
    expect(rowsOf(fleet.directory, attempts)).toEqual([{ id: signup.attempt }]);

    vi.setSystemTime(expiry);
    yield* native(() => fleet.directory.runAlarm());
    expect(rowsOf(fleet.directory, attempts)).toEqual([]);
    expect(rowsOf(fleet.directory, routes)).toEqual(remaining);
    expect(
      rowsOf(
        owner,
        "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM browser_handoffs WHERE evidence_json IS NOT NULL) AS evidence"
      )
    ).toEqual(kept);
    expect((yield* fleet.complete(yield* fleet.verified("ana"))).body).toEqual(next);
  })
);

it.effect("lets a User whose signup lost its recovery route rotate the BackupRecoveryCode", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const signup = yield* fleet.verified("ana");
    const interruption = interrupt(fleet.directory, "INSERT ON recovery_routes");
    expect((yield* fleet.complete(signup)).status).toBe(503);
    interruption.repair();
    expect((yield* fleet.complete(signup)).body).toEqual({ status: "approved" });

    const { cookie } = yield* fleet.redeem(signup.proof);
    const owner = yield* fleet.ownerOf(signup);
    const [{ id: session }] = yield* sessionOf(rowsOf(owner, "SELECT id FROM web_sessions"));

    expect(
      yield* fleet.send("/recovery/backup-code/rotate", {
        method: "POST",
        headers: { cookie, origin, "fidy-session-binding": session },
      })
    ).toMatchObject({
      status: 200,
      body: { data: { status: "rotated", backupRecoveryCode: anyCode } },
    });
  })
);

it.effect.each([
  {
    outcome: "cancelled",
    during: handoffInspectUrl,
    completion: 400,
    retry: 400,
    users: 0,
    remaining: [],
  },
  {
    outcome: "committed",
    during: bootstrapCompleteUrl,
    completion: 200,
    retry: 200,
    users: 1,
    remaining: [{ subject: "ana", established: 1 }],
  },
])(
  "agrees everywhere that a signup is $outcome when its cancellation overtakes it",
  ({ outcome, during, completion, retry, users, remaining }) =>
    Effect.gen(function* () {
      const fleet = yield* openFleet;
      const signup = yield* fleet.verified("ana");
      const cancelled = yield* Deferred.make<Reply>();
      fleet.afterReply.set(
        during,
        fleet.cancel(signup).pipe(Effect.flatMap((reply) => Deferred.succeed(cancelled, reply)))
      );

      expect((yield* fleet.complete(signup)).status).toBe(completion);
      expect((yield* Deferred.await(cancelled)).body).toEqual({ outcome });
      expect((yield* fleet.complete(signup)).status).toBe(retry);
      expect(rowsOf(yield* fleet.ownerOf(signup), "SELECT id FROM users")).toHaveLength(users);
      expect(rowsOf(fleet.directory, routes)).toEqual(remaining);
    })
);

it.effect("refuses a handoff at a User store that does not own it", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const signup = yield* fleet.verified("ana");
    yield* fleet.complete(signup);
    const stranger = fleet.user(strangerUser);

    const reply = yield* native(() =>
      stranger.fetch(bootstrapCompleteUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...signup.proof, id: signup.attempt }),
      })
    );

    expect(reply.status).toBe(400);
    expect(rowsOf(stranger, "SELECT id FROM browser_handoffs")).toEqual([]);
  })
);

it.effect("slows down early polls and locks only the pairing that saw five wrong verifiers", () =>
  Effect.gen(function* () {
    const fleet = yield* openFleet;
    const approved = yield* fleet.verified("ana");
    yield* fleet.complete(approved);
    const polled = yield* fleet.pair;
    const guessed = yield* fleet.pair;
    const wrong = { ...guessed, privateVerifier: polled.privateVerifier };

    const attempts =
      "SELECT wrong_attempts AS wrong,expires_at_ms AS expires FROM browser_pairings WHERE id=?";

    const [before] = rowsOf(fleet.directory, attempts, guessed.pairingId);

    expect((yield* fleet.redeem(polled)).status).toBe(202);
    const refusals = yield* Effect.replicateEffect(fleet.redeem(wrong), 4);
    expect((yield* fleet.redeem(guessed)).status).toBe(202);
    vi.setSystemTime(instant + pollMs - 1);
    expect(yield* fleet.redeem(polled)).toMatchObject({ status: 429, retryAfter: "6" });

    vi.setSystemTime(instant + pollMs);
    const last = yield* fleet.redeem(wrong);
    expect(
      [...refusals, last].map(({ status, retryAfter, cookie }) => ({ status, retryAfter, cookie }))
    ).toEqual(Array.from({ length: 5 }, () => ({ status: 400, retryAfter: "", cookie: "" })));
    expect(rowsOf(fleet.directory, attempts, guessed.pairingId)).toEqual([{ ...before, wrong: 5 }]);
    expect((yield* fleet.redeem(guessed)).status).toBe(400);
    const redeemed = yield* fleet.redeem(approved.proof);
    expect(redeemed.status).toBe(200);
    expect(redeemed.cookie).toMatch(/^__Host-fidy_session=/u);
  })
);

const storageOf =
  (runtime: Miniflare) =>
  (owner: "Directory" | "Maintenance" | "UserStore", name: string) =>
  (sql: string, ...bindings: ReadonlyArray<string | number>): Effect.Effect<unknown> =>
    native(() => runtime.unsafeGetDurableObjectStorage("core", owner, { name })).pipe(
      Effect.flatMap((storage) => native(() => storage.exec(sql, ...bindings)))
    );

const raceCancellation = Effect.fnUntraced(function* (runtime: Miniflare, subject: string) {
  const web = browser(runtime);
  const directory = storageOf(runtime)("Directory", directoryName);
  const { proof, attempt } = yield* web.verified(subject);
  const complete = web.post("/web/providers/google/complete", proof);

  const cancel = directoryOf(runtime).pipe(
    Effect.flatMap((owner) =>
      native(() => owner.fetch(handoffCancelUrl, { method: "POST", body: attempt }))
    ),
    Effect.flatMap((reply) => native(() => reply.json())),
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Struct({ outcome: Schema.Literals(["committed", "cancelled"]) })
      )
    )
  );

  const maintenance = storageOf(runtime)("Maintenance", maintenanceName);
  yield* maintenance(
    "CREATE TRIGGER interrupted BEFORE INSERT ON lifetime_registry BEGIN SELECT RAISE(ABORT,'interrupted'); END"
  );
  expect((yield* complete).status).toBe(503);
  yield* maintenance("DROP TRIGGER interrupted");

  const [{ outcome }] = yield* Effect.all([cancel, complete], { concurrency: 2 });
  const retry = yield* complete;

  const [{ user }] = yield* attemptOf(
    yield* directory(
      "SELECT a.id,p.user_id AS user FROM provider_attempts a JOIN browser_pairings p ON p.id=a.pairing_id WHERE a.id=?",
      attempt
    )
  );

  return {
    outcome,
    retry: retry.status,
    users: yield* storageOf(runtime)("UserStore", user ?? "unbound")(
      "SELECT count(*) AS count FROM users"
    ),
    routes: yield* directory(
      "SELECT count(*) AS count FROM provider_routes WHERE subject=?",
      subject
    ),
  };
});

const agreed = {
  committed: { outcome: "committed", retry: 200, users: [{ count: 1 }], routes: [{ count: 1 }] },
  cancelled: { outcome: "cancelled", retry: 400, users: [{ count: 0 }], routes: [{ count: 0 }] },
};

const checkDirectory = (runtime: Miniflare): Effect.Effect<string> =>
  directoryOf(runtime).pipe(
    Effect.flatMap((owner) => native(() => owner.fetch(ownerCheckUrl, { method: "POST" }))),
    Effect.map(({ headers }) => headers.get("fidy-alarm-repaired") ?? "")
  );

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("signs up through Google and settles concurrent requests once", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      const web = browser(runtime);
      const { proof } = yield* web.verified("ana");
      const completed = yield* web.post("/web/providers/google/complete", proof);
      expect(yield* native(() => completed.json())).toEqual(created);

      const redemptions = yield* Effect.replicateEffect(
        web.post("/web/pairings/redeem", proof),
        2,
        { concurrency: 2 }
      );

      expect(redemptions.map(({ status }) => status).toSorted((one, two) => one - two)).toEqual([
        200, 400,
      ]);
      expect(
        redemptions.map(({ status, headers }) => headers.has("set-cookie") === (status === 200))
      ).toEqual([true, true]);

      const race = yield* raceCancellation(runtime, "beto");
      expect(race).toEqual(agreed[race.outcome]);
    })
  );

  test.effect("arms an alarm for a committed WhatsApp route unless its User is being erased", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      expect(yield* checkDirectory(runtime)).toBe("0");
      const directory = storageOf(runtime)("Directory", directoryName);
      yield* directory(
        "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,committed,retry_at_ms) VALUES('portfolio','caller',?,'attempt',1,4102444800000)",
        strangerUser
      );
      yield* directory(
        "INSERT INTO erasure_barriers(user_id,reference,requested_at_ms) VALUES(?,'case',1)",
        strangerUser
      );
      expect(yield* checkDirectory(runtime)).toBe("0");
      yield* directory("DELETE FROM erasure_barriers");
      expect(yield* checkDirectory(runtime)).toBe("1");
      expect(yield* checkDirectory(runtime)).toBe("0");
    })
  );
});
