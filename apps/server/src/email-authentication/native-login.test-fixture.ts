import { Effect, Option, Schema, type Scope } from "effect";
import type { Miniflare } from "miniflare";
import { expect, vi } from "vitest";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import {
  type NativeSubject,
  alice,
  bob,
  seed,
} from "~/test-support/financial-user-store.test-fixture";
import {
  type InProcessPlatform,
  inProcessLoginPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import { native, userStoreOf } from "~/test-support/user-store.test-fixture";
import { NativeLoginEmailWork, loginDeliverUrl } from "./email-authentication-contract";

type Exec = Effect.Success<ReturnType<typeof seed>>["exec"];

type Work = typeof NativeLoginEmailWork.Type;

type Pairing = Effect.Success<ReturnType<typeof browser>["pair"]>;

type Reply = Readonly<{
  status: number;
  body: unknown;
  cookie: Option.Option<string>;
  headers: Pick<Headers, "get">;
}>;

type OwnerRequest = Readonly<{} | { method: "POST"; body: string }>;

type Exchange = (path: string, init: OwnerRequest) => Effect.Effect<Reply>;

type Post = (path: string, data: unknown) => Effect.Effect<Reply>;

const accepted = 202;

const delivered = 204;

const approved = 200;

const codePattern = /[A-Z2-9]{4}(?:-[A-Z2-9]{4}){5}/gu;

export const withWrongSecret = (code: string): string =>
  code.slice(0, -1) + (code.endsWith("A") ? "B" : "A");

const exchangeOf =
  (runtime: Miniflare, own: Readonly<Record<string, string>> = {}): Exchange =>
  (path, init) => {
    const { api, headers } = browser(runtime);

    return native(() =>
      runtime
        .dispatchFetch(api + path, { ...init, headers: { ...headers, ...own } })
        .then((response) =>
          response.json().then((body: unknown) => ({
            status: response.status,
            body,
            cookie: Option.fromNullishOr(response.headers.get("set-cookie")),
            headers: response.headers,
          }))
        )
    );
  };

const postOf =
  (exchange: Exchange): Post =>
  (path, data) =>
    exchange(path, { method: "POST", body: JSON.stringify(data) });

export const codesSentTo =
  (runtime: Miniflare) =>
  (address: string, atLeast = 0): Effect.Effect<ReadonlyArray<string>> =>
    native(() =>
      runtime
        .getBindings<{ FIXTURE_PROVIDER: Fetcher }>("core")
        .then(({ FIXTURE_PROVIDER }) =>
          FIXTURE_PROVIDER.fetch(
            "https://mailbox.fixture.invalid/?" +
              new URLSearchParams({ to: address, atLeast: String(atLeast) }).toString()
          )
        )
        .then((reply) => reply.json())
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.String))),
      Effect.map((mails) => mails.map((mail) => (mail.match(codePattern) ?? []).join(" "))),
      Effect.orDie
    );

export const printed = (value: unknown): string => JSON.stringify(value);

export const capturedLogs = (): ReadonlyArray<unknown> => {
  const logs: Array<unknown> = [];

  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...values: ReadonlyArray<unknown>) => {
      logs.push(values);
    });
  }

  return logs;
};

type Stores = Readonly<{ exec: Exec; directory: Exec; subject: NativeSubject }>;

type Observations = Readonly<{
  proof: (pairing: Pairing) => ReturnType<Exec>;
  handoff: (pairing: Pairing) => ReturnType<Exec>;
  windows: Effect.Effect<ReadonlyArray<unknown>>;
  proofs: Effect.Effect<unknown>;
  mailbox: ReturnType<Exec>;
  routes: ReturnType<Exec>;
}>;

const observationsOf = ({ exec, directory, subject }: Stores): Observations => {
  const used = (store: Exec): Effect.Effect<unknown> =>
    Effect.map(store("SELECT used FROM login_email_window"), (rows) => rows[0]?.["used"] ?? 0);

  return {
    proof: ({ pairingId }) =>
      exec(
        "SELECT state,wrong_attempts AS attempts,length(selector) AS selector,length(digest) AS digest FROM login_email_proofs WHERE pairing_id=?",
        pairingId
      ),
    handoff: ({ pairingId }) =>
      exec(
        "SELECT state,wrong_attempts AS attempts,claim_id AS claim FROM browser_handoffs WHERE pairing_id=?",
        pairingId
      ),
    windows: Effect.all([used(exec), used(directory)]),
    proofs: Effect.map(
      exec("SELECT count(*) AS total FROM login_email_proofs"),
      (rows) => rows[0]?.["total"]
    ),
    mailbox: exec("SELECT normalized_address AS address,revision FROM verified_email_credentials"),
    routes: directory(
      "SELECT normalized_address AS address,revision FROM verified_email_routes WHERE user_id=?",
      subject.user
    ),
  };
};

type LoginJourney = Readonly<{
  start: (pairing: Pairing, email?: string) => Effect.Effect<Reply>;
  complete: (pairing: Pairing, combinedCode: string) => Effect.Effect<Reply>;
  redeem: (pairing: Pairing, cookie?: string) => Effect.Effect<Reply>;
  work: (pairing: Pairing) => Effect.Effect<Work>;
  begin: Effect.Effect<Readonly<{ pairing: Pairing; work: Work }>>;
  issue: Effect.Effect<Readonly<{ pairing: Pairing; work: Work; code: string }>>;
  approve: Effect.Effect<Pairing>;
}>;

const journeyOf = ({
  runtime,
  stores: { exec, subject },
  address,
  deliver,
}: Readonly<{
  runtime: Miniflare;
  stores: Stores;
  address: string;
  deliver: (work: Work) => Effect.Effect<number>;
}>): LoginJourney => {
  const send = postOf(exchangeOf(runtime));

  const start: LoginJourney["start"] = (pairing, email = address) =>
    send("/web/email/authentication/start", { ...pairing, email });

  const complete: LoginJourney["complete"] = (pairing, combinedCode) =>
    send("/web/email/authentication/complete", { ...pairing, combinedCode });

  const work: LoginJourney["work"] = ({ pairingId }) =>
    exec("SELECT work_id AS id FROM login_email_proofs WHERE pairing_id=?", pairingId).pipe(
      Effect.flatMap((rows) =>
        Schema.decodeUnknownEffect(NativeLoginEmailWork)({
          kind: "browser-pairing-email",
          version: 2,
          userId: subject.user,
          id: rows[0]?.["id"],
        })
      ),
      Effect.orDie
    );

  const begin = Effect.gen(function* () {
    const pairing = yield* Effect.orDie(browser(runtime).pair);
    expect((yield* start(pairing)).status).toBe(accepted);

    return { pairing, work: yield* work(pairing) };
  });

  const issue = Effect.gen(function* () {
    const begun = yield* begin;
    expect(yield* deliver(begun.work)).toBe(delivered);

    return { ...begun, code: (yield* codesSentTo(runtime)(address)).at(-1) ?? "" };
  });

  const approve = Effect.gen(function* () {
    const { pairing, code } = yield* issue;
    expect((yield* complete(pairing, code)).status).toBe(approved);

    return pairing;
  });

  return {
    start,
    complete,
    redeem: (pairing, cookie = "") =>
      postOf(exchangeOf(runtime, { cookie }))("/web/pairings/redeem", pairing),
    work,
    begin,
    issue,
    approve,
  };
};

type ReplacementJourney = Readonly<{
  ask: (candidateEmail: string) => Effect.Effect<Reply>;
  verify: (candidateEmail: string, combinedCode: string) => Effect.Effect<Reply>;
}>;

export const replacementOf = ({
  runtime,
  subject,
}: Readonly<{ runtime: Miniflare; subject: NativeSubject }>): ReplacementJourney => {
  const send = postOf(
    exchangeOf(runtime, {
      cookie: `__Host-fidy_session=${subject.bearer}`,
      "Fidy-Session-Binding": subject.session,
    })
  );

  return {
    ask: (candidateEmail) => send("/email/replacement", { candidateEmail }),
    verify: (candidateEmail, combinedCode) =>
      send("/web/email/replacement/verify", { candidateEmail, combinedCode }),
  };
};

type LoginUser = Stores &
  Observations &
  LoginJourney &
  ReplacementJourney &
  Readonly<{
    pair: Effect.Effect<Pairing>;
    address: string;
    now: number;
    codes: (address?: string, atLeast?: number) => Effect.Effect<ReadonlyArray<string>>;
    deliver: (work: Work) => Effect.Effect<number>;
    checkOwner: Effect.Effect<number>;
    binding: (cookie: string) => Effect.Effect<Reply>;
  }>;

export const loginUser = Effect.fn(function* (
  runtime: Miniflare,
  subject: NativeSubject = alice,
  address: string = "owner@example.test"
) {
  const owner = yield* seed(runtime, subject, false);
  const store = yield* userStoreOf(runtime)(subject.user);
  const directory: Exec = (...args) => native(() => owner.directory.exec(...args));
  const stores = { exec: owner.exec, directory, subject };

  yield* owner.exec(
    "INSERT INTO verified_email_credentials VALUES(?,?,1,?)",
    subject.user,
    address,
    owner.now
  );
  yield* directory(
    "INSERT INTO verified_email_routes VALUES(?,?,?,1)",
    address,
    subject.user,
    subject.session
  );

  const postToOwner = (url: string, init: {} | { body: string }): Effect.Effect<number> =>
    native(() => store.fetch(url, { method: "POST", ...init }).then((reply) => reply.status));

  const deliver: LoginUser["deliver"] = (work) =>
    postToOwner(loginDeliverUrl, { body: JSON.stringify(work) });

  const user: LoginUser = {
    ...stores,
    ...observationsOf(stores),
    ...journeyOf({ runtime, stores, address, deliver }),
    ...replacementOf({ runtime, subject }),
    pair: Effect.orDie(browser(runtime).pair),
    address,
    now: owner.now,
    codes: (recipient = address, atLeast = 0) => codesSentTo(runtime)(recipient, atLeast),
    deliver,
    checkOwner: postToOwner(ownerCheckUrl, {}),
    binding: (cookie) => exchangeOf(runtime, { cookie })("/web/session/binding", {}),
  };

  return user;
});

export const loginWorld: Effect.Effect<
  Readonly<{ world: InProcessPlatform; user: LoginUser; forgetAlarm: Effect.Effect<void> }>,
  never,
  Scope.Scope
> = Effect.gen(function* () {
  const world = yield* inProcessLoginPlatform;

  return {
    world,
    user: yield* loginUser(world.runtime),
    forgetAlarm: Effect.sync(() => {
      world.objects.UserStore.getByName(alice.user).storage.alarm = Option.none();
    }),
  };
});

export const secondLoginUser = (world: InProcessPlatform): Effect.Effect<LoginUser> =>
  loginUser(world.runtime, bob, "other@example.test");
