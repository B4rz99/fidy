import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { browserLoginApprovalMessage } from "./declarations";
import { eraseFromDirectory } from "~/directory/erasure.test-fixture";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { chatWith } from "~/test-support/signed-whatsapp.test-fixture";
import { native, nativeBrowserPlatform } from "~/test-support/user-store.test-fixture";
import {
  type SentButton,
  appFixtureUsers,
  prepareFixtureUser,
  sentWhatsAppMessages,
  tapButton,
} from "~/web-session/app-login.test-fixture";

const { alice, bob } = appFixtureUsers;

const otherEndpoint = "8444555566667";

const prompt = (code: string): string =>
  `Permitir el acceso a tu cuenta de Fidy en el dispositivo que muestra el código «${code}». Toca el número que ves en esa pantalla.`;

const approved = { body: "Listo. Ya puedes volver a Fidy.", buttons: [] };

const refused = { body: "Listo, no permití el acceso.", buttons: [] };

const limited = {
  body: "Hiciste varios intentos seguidos. Espera unos minutos y vuelve a intentarlo.",
  buttons: [],
};

const Pairing = Schema.Struct({
  pairingId: Schema.String,
  privateVerifier: Schema.String,
  publicCode: Schema.String,
  confirmationNumber: Schema.Finite,
});

type Pairing = typeof Pairing.Type;

const storeClock = "SELECT CAST(unixepoch('subsec')*1000 AS INTEGER) AS now";

type Options = Omit<Parameters<typeof chatWith>[1], "caller" | "text">;

const statusOf = (
  response: Readonly<{ status: number; arrayBuffer: () => Promise<ArrayBuffer> }>
): Effect.Effect<number> =>
  Effect.as(
    native(() => response.arrayBuffer()),
    response.status
  );

type Exec = (query: string, ...bindings: Array<string | number>) => Effect.Effect<void>;

const loginJourney = Effect.fn(function* (runtime: Miniflare, exec: Exec) {
  const web = browser(runtime);

  const start = Effect.gen(function* () {
    const started = yield* web.post("/web/pairings", {});

    return yield* Schema.decodeUnknownEffect(Pairing)(yield* native(() => started.json()));
  });

  const ask = Effect.fn(function* (caller: string, { publicCode }: Pairing, options: Options = {}) {
    return yield* statusOf(
      yield* chatWith(runtime, {
        ...options,
        caller,
        text: browserLoginApprovalMessage(publicCode),
      })
    );
  });

  const sent = sentWhatsAppMessages(runtime);

  const numbers = Effect.map(sent, (messages) =>
    messages.flatMap(({ buttons }) => (buttons.length === 0 ? [] : [buttons]))
  );

  const tap = Effect.fn(function* (caller: string, button: SentButton, options: Options = {}) {
    return yield* statusOf(yield* tapButton(runtime, button, { ...options, caller }));
  });

  const choose = Effect.fn(function* ({ confirmationNumber }: Pairing, matching: boolean) {
    const [buttons = []] = (yield* numbers).slice(-1);
    const button = buttons.find(({ title }) => (title === String(confirmationNumber)) === matching);

    if (button === undefined) return yield* Effect.die("No number was offered");

    return button;
  });

  const redeem = Effect.fn(function* ({ pairingId, privateVerifier }: Pairing) {
    const response = yield* web.post("/web/pairings/redeem", { pairingId, privateVerifier });
    const cookie = response.headers.get("set-cookie")?.startsWith("__Host-fidy_session=") ?? false;
    yield* exec("UPDATE browser_pairings SET last_poll_ms=NULL WHERE id=?", pairingId);

    return { status: yield* statusOf(response), cookie };
  });

  const expire = Effect.fn(function* ({ pairingId }: Pairing) {
    const now = yield* Clock.currentTimeMillis;
    yield* exec("UPDATE browser_pairings SET expires_at_ms=? WHERE id=?", now - 5000, pairingId);

    return now;
  });

  yield* Effect.void;

  return { start, ask, sent, numbers, tap, choose, redeem, expire };
});

const setup = Effect.gen(function* () {
  const { runtime, objects } = yield* inProcessPlatform;
  yield* prepareFixtureUser(runtime, alice);
  yield* prepareFixtureUser(runtime, bob);
  const { sql } = objects.Directory.getByName("directory-v1").storage;

  const rows = (
    query: string,
    ...bindings: Array<string | number>
  ): ReadonlyArray<Record<string, SqlStorageValue>> => sql.exec(query, ...bindings).toArray();

  const exec: Exec = (query, ...bindings) =>
    Effect.asVoid(Effect.sync(() => rows(query, ...bindings)));

  return { runtime, objects, sql, rows, ...(yield* loginJourney(runtime, exec)) };
});

const pending = { status: 202, cookie: false };

const authenticated = { status: 200, cookie: true };

const invalid = { status: 400, cookie: false };

it.live(
  "approves a Browser Login pairing once the caller taps the matching confirmation number, answering each redelivery once",
  () =>
    Effect.gen(function* () {
      const { start, ask, sent, tap, choose, redeem } = yield* setup;
      const pairing = yield* start;
      expect(yield* ask(alice.caller, pairing, { message: "wamid.ask" })).toBe(200);
      expect(yield* ask(alice.caller, pairing, { message: "wamid.ask" })).toBe(200);
      const [offer] = yield* sent;
      expect(yield* sent).toHaveLength(1);
      expect(offer?.body).toBe(prompt(pairing.publicCode));
      expect(new Set(offer?.buttons.map(({ title }) => title)).size).toBe(3);
      expect(offer?.buttons.map(({ title }) => title)).toContain(
        String(pairing.confirmationNumber)
      );
      expect(yield* redeem(pairing)).toEqual(pending);
      const matching = yield* choose(pairing, true);
      expect(yield* tap(alice.caller, matching, { message: "wamid.tap" })).toBe(200);
      expect(yield* tap(alice.caller, matching, { message: "wamid.tap" })).toBe(200);
      expect((yield* sent).slice(1)).toEqual([approved]);
      expect(yield* redeem(pairing)).toEqual(authenticated);
    })
);

it.live("keeps the WhatsApp number it knows from a login without one or after a withdrawal", () =>
  Effect.gen(function* () {
    const { runtime, objects, start, ask, tap, choose } = yield* setup;
    const { sql } = objects.UserStore.getByName(alice.userId).storage;

    const numberAfter = Effect.fn(function* (options: Options) {
      const pairing = yield* start;
      expect(yield* ask(alice.caller, pairing)).toBe(200);
      const matching = yield* choose(pairing, true);
      expect(yield* tap(alice.caller, matching, options)).toBe(200);

      return sql.exec("SELECT whatsapp_phone AS phone FROM users").one();
    });

    expect(yield* numberAfter({ phone: "573001234567" })).toEqual({ phone: "+573001234567" });
    expect(yield* numberAfter({ withheldPhone: true })).toEqual({ phone: "+573001234567" });
    expect(yield* numberAfter({ phone: "573007654321" })).toEqual({ phone: "+573007654321" });

    yield* statusOf(yield* chatWith(runtime, { caller: alice.caller, text: "No acepto" }));

    expect(yield* numberAfter({ phone: "573009998877" })).toEqual({ phone: "+573007654321" });
  })
);

it.live(
  "ends the Browser Login when another number is tapped and ignores the matching number afterwards",
  () =>
    Effect.gen(function* () {
      const { start, ask, sent, tap, choose, redeem } = yield* setup;
      const pairing = yield* start;
      yield* ask(alice.caller, pairing);
      const other = yield* choose(pairing, false);
      const matching = yield* choose(pairing, true);
      expect(yield* tap(alice.caller, other)).toBe(200);
      expect((yield* sent).slice(1)).toEqual([refused]);
      expect(yield* redeem(pairing)).toEqual(invalid);
      yield* tap(alice.caller, matching);
      expect((yield* sent).slice(1)).toEqual([refused]);
      expect(yield* redeem(pairing)).toEqual(invalid);
    })
);

it.live.each([
  { tapper: bob.caller, endpoint: undefined },
  { tapper: alice.caller, endpoint: otherEndpoint },
])(
  "refuses the matching number tapped by $tapper through endpoint $endpoint and keeps the pairing pending for its caller",
  ({ tapper, endpoint }) =>
    Effect.gen(function* () {
      const { start, ask, sent, tap, choose, redeem } = yield* setup;
      const pairing = yield* start;
      yield* ask(alice.caller, pairing);
      const matching = yield* choose(pairing, true);
      expect(yield* tap(tapper, matching, endpoint === undefined ? {} : { endpoint })).toBe(409);
      expect(yield* sent).toHaveLength(1);
      expect(yield* redeem(pairing)).toEqual(pending);
      expect(yield* tap(alice.caller, matching)).toBe(200);
      expect((yield* sent).slice(1)).toEqual([approved]);
      expect(yield* redeem(pairing)).toEqual(authenticated);
    })
);

it.live("refuses a tap on a code that expired after its confirmation request", () =>
  Effect.gen(function* () {
    const { start, ask, sent, tap, choose, redeem, expire } = yield* setup;
    const pairing = yield* start;
    yield* ask(alice.caller, pairing);
    const matching = yield* choose(pairing, true);
    yield* expire(pairing);
    expect(yield* tap(alice.caller, matching)).toBe(409);
    expect(yield* sent).toHaveLength(1);
    expect(yield* redeem(pairing)).toEqual(invalid);
  })
);

it.live.each([
  { case: "sent after the expiry", sentBefore: false },
  { case: "sent before the expiry but delivered after it", sentBefore: true },
])("refuses a confirmation request for a code that has expired when $case", ({ sentBefore }) =>
  Effect.gen(function* () {
    const { start, ask, sent, rows, expire } = yield* setup;
    const pairing = yield* start;
    const now = yield* expire(pairing);
    expect(yield* ask(alice.caller, pairing, sentBefore ? { occurredMs: now - 10_000 } : {})).toBe(
      409
    );
    expect(yield* sent).toEqual([]);
    expect(rows("SELECT id FROM channel_confirmations")).toEqual([]);
  })
);

it.live("offers the same three numbers to every request for one pairing in a drawn order", () =>
  Effect.gen(function* () {
    const { start, ask, numbers } = yield* setup;
    const pairing = yield* start;
    yield* Effect.forEach([alice, bob, alice, bob, alice, bob, alice, bob, alice, bob], (user) =>
      ask(user.caller, pairing)
    );
    const offers = (yield* numbers).map((buttons) => buttons.map(({ title }) => title));
    expect(offers).toHaveLength(10);
    expect(new Set(offers.map((offer) => offer.toSorted().join()))).toHaveLength(1);
    expect(new Set(offers.map((offer) => offer.join())).size).toBeGreaterThan(1);
  })
);

it.live(
  "tells a User once that five confirmation requests are enough, counting codes that have since expired",
  () =>
    Effect.gen(function* () {
      const { start, ask, sent, numbers, expire } = yield* setup;
      const first = yield* start;
      yield* Effect.forEach([1, 2, 3, 4], () => ask(alice.caller, first));
      yield* expire(first);
      const second = yield* start;
      expect(yield* ask(alice.caller, second)).toBe(200);
      expect(yield* numbers).toHaveLength(5);
      expect(yield* ask(alice.caller, second)).toBe(200);
      expect((yield* sent).slice(5)).toEqual([limited]);
      expect(yield* ask(alice.caller, second)).toBe(429);
      expect(yield* ask(alice.caller, second)).toBe(429);
      expect(yield* sent).toHaveLength(6);
      expect(yield* ask(bob.caller, second)).toBe(200);
      expect((yield* sent)[6]?.body).toBe(prompt(second.publicCode));
    })
);

it.live(
  "refuses a confirmation request without storing it when the WhatsApp send limit is spent",
  () =>
    Effect.gen(function* () {
      const { start, ask, sent, sql, rows } = yield* setup;
      const pairing = yield* start;
      const now = yield* Clock.currentTimeMillis;
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO bootstrap_admissions(scope,expires_at_ms) SELECT 'whatsapp-sends',? FROM n",
        now + 600_000
      );
      expect(yield* ask(alice.caller, pairing)).toBe(429);
      expect(yield* sent).toEqual([]);
      expect(rows("SELECT id FROM channel_confirmations")).toEqual([]);
    })
);

it.live(
  "erases a User's confirmation requests and login admissions, refusing that User's new requests",
  () =>
    Effect.gen(function* () {
      const { runtime, start, ask, rows } = yield* setup;
      const pairing = yield* start;
      yield* ask(alice.caller, pairing);
      yield* ask(bob.caller, pairing);
      expect((yield* eraseFromDirectory(runtime, alice.userId)).status).toBe(200);
      expect(rows("SELECT user_id FROM channel_confirmations")).toEqual([{ user_id: bob.userId }]);
      expect(rows("SELECT scope FROM bootstrap_admissions WHERE scope LIKE 'login:%'")).toEqual([
        { scope: "login:" + bob.userId },
      ]);
      expect(yield* ask(alice.caller, pairing)).toBe(503);
      expect(rows("SELECT user_id FROM channel_confirmations")).toEqual([{ user_id: bob.userId }]);
    })
);

it.live(
  "keeps the pairing pending when the UserStore cannot record the approval until the tap is redelivered",
  () =>
    Effect.gen(function* () {
      const { objects, start, ask, sent, tap, choose, redeem } = yield* setup;
      const pairing = yield* start;
      yield* ask(alice.caller, pairing);
      const matching = yield* choose(pairing, true);
      const { sql } = objects.UserStore.getByName(alice.userId).storage;
      sql.exec(
        "CREATE TRIGGER lost_handoff BEFORE INSERT ON browser_handoffs BEGIN SELECT RAISE(ABORT,'lost'); END"
      );
      expect(yield* tap(alice.caller, matching, { message: "wamid.tap" })).toBe(503);
      expect(yield* sent).toHaveLength(1);
      expect(yield* redeem(pairing)).toEqual(pending);
      sql.exec("DROP TRIGGER lost_handoff");
      expect(yield* tap(alice.caller, matching, { message: "wamid.tap" })).toBe(200);
      expect((yield* sent).slice(1)).toEqual([approved]);
      expect(yield* redeem(pairing)).toEqual(authenticated);
    })
);

it.live(
  "records the last deletion in the erasure barrier of a User whose only trace is a login admission",
  () =>
    Effect.gen(function* () {
      const { runtime, sql, rows } = yield* setup;
      const [clock] = rows(storeClock);
      const now = Number(clock?.["now"]);
      const userId = "24000000-0000-4000-8000-000000000599";
      sql.exec(
        "INSERT INTO bootstrap_admissions(scope,expires_at_ms) VALUES(?,?)",
        "login:" + userId,
        now + 600_000
      );
      expect((yield* eraseFromDirectory(runtime, userId)).status).toBe(200);

      const [barrier] = rows(
        "SELECT last_erased_at_ms AS at FROM erasure_barriers WHERE user_id=?",
        userId
      );

      expect(Number(barrier?.["at"])).toBeGreaterThanOrEqual(now);
    })
);

const StoreClock = Schema.NonEmptyArray(Schema.Struct({ now: Schema.Finite }));

const simultaneousTaps = Effect.gen(function* () {
  const runtime = yield* (yield* nativeBrowserPlatform)();
  yield* prepareFixtureUser(runtime, alice);

  const directory = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "Directory", { name: "directory-v1" })
  );

  const exec: Exec = Effect.fn(function* (query, ...bindings) {
    yield* native(() => directory.exec(query, ...bindings));
  });

  const { start, ask, sent, tap, choose, redeem } = yield* loginJourney(runtime, exec);

  const pairing = yield* start;

  const [{ now }] = yield* native(() => directory.exec(storeClock)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StoreClock))
  );

  const sentNow = { occurredMs: now };
  yield* ask(alice.caller, pairing, sentNow);
  const matching = yield* choose(pairing, true);
  const other = yield* choose(pairing, false);
  yield* Effect.all([tap(alice.caller, matching, sentNow), tap(alice.caller, other, sentNow)], {
    concurrency: "unbounded",
  });
  const replies = (yield* sent).slice(1);
  expect(replies).toHaveLength(1);
  expect(yield* redeem(pairing)).toEqual(
    replies[0]?.body === approved.body ? authenticated : invalid
  );
  expect([approved, refused]).toContainEqual(replies[0]);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "lets exactly one of the matching and another number tapped at the same moment decide the Browser Login",
    () => simultaneousTaps
  );
});
