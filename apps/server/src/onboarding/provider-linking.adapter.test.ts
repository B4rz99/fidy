import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Hex } from "effect/encoding";
import { expect } from "vitest";
import { browserLoginApprovalMessage } from "~/browser-login/declarations";
import { BackupRecoveryCode } from "~/recovery/model.pure";
import { recoveryCodeDigest } from "~/recovery/recovery";
import {
  browser,
  chatWith,
  linkingBrowser,
  loginOnlyBrowser,
} from "~/test-support/browser-bootstrap.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { FidyObject } from "./in-process-fidy.test-fixture";
import {
  type OfferJourney,
  type WebSession,
  caller,
  freshSessionMs,
  openOfferJourney,
  seedWebSession,
  webOf,
} from "./offer-journey.test-fixture";

const StartedPairing = Schema.Struct({
  pairingId: Schema.String,
  privateVerifier: Schema.String,
  publicCode: Schema.String,
  confirmationNumber: Schema.Int,
});

const Linked = Schema.Struct({
  status: Schema.Literal("linked"),
  backupRecoveryCode: BackupRecoveryCode,
});

const linkGoogle = "/web/providers/google/link";

const completeGoogle = "/web/providers/google/complete";

const answered = Effect.fn(function* (
  call: ReturnType<typeof chatWith> | ReturnType<ReturnType<ReturnType<typeof webOf>>["get"]>
) {
  const response = yield* call;

  return { status: response.status, body: yield* native(() => response.json()) };
});

const link = (
  { fidy }: OfferJourney,
  session: WebSession,
  call: Readonly<{ body: unknown }> & Partial<Readonly<{ path: string }>>
): ReturnType<typeof answered> =>
  answered(webOf(fidy)(session).post({ path: linkGoogle, ...call }));

const linkedCode = Effect.fn(function* (call: ReturnType<typeof answered>) {
  const { status, body } = yield* call;
  expect(status).toBe(200);

  return (yield* Schema.decodeUnknownEffect(Linked)(body)).backupRecoveryCode;
});

const standing = ({ fidy }: OfferJourney, session: WebSession): ReturnType<typeof answered> =>
  answered(webOf(fidy)(session).get("/web/session/binding?context=application"));

type Rows = ReturnType<FidyObject["rows"]>;

type Links = Readonly<
  Record<"credentials" | "recovery" | "providerRoutes" | "recoveryRoutes", Rows>
>;

const linksOf = ({ fidy, user, userId }: OfferJourney): Links => ({
  credentials: user.rows("SELECT subject,user_id FROM provider_credentials"),
  recovery: user.rows("SELECT lower(hex(code_digest)) AS digest FROM backup_recovery_credentials"),
  providerRoutes: fidy.directory.rows(
    "SELECT subject,established FROM provider_routes WHERE user_id=?",
    userId
  ),
  recoveryRoutes: fidy.directory.rows(
    "SELECT lower(hex(code_digest)) AS digest FROM recovery_routes WHERE user_id=?",
    userId
  ),
});

const nothingLinked: Links = {
  credentials: [],
  recovery: [],
  providerRoutes: [],
  recoveryRoutes: [],
};

const attemptsOf = ({ fidy }: OfferJourney): Rows =>
  fidy.directory.rows(
    "SELECT a.state,a.intent,p.user_id FROM provider_attempts a JOIN browser_pairings p ON p.id=a.pairing_id"
  );

const signInFromWhatsApp = Effect.fn(function* (journey: OfferJourney) {
  const web = linkingBrowser(journey.fidy.runtime);
  const started = yield* web.post("/web/pairings", {});

  const pairing = yield* Schema.decodeUnknownEffect(StartedPairing)(
    yield* native(() => started.json())
  );

  yield* chatWith(journey.fidy.runtime, {
    caller,
    text: browserLoginApprovalMessage(pairing.publicCode),
  });
  const buttons = yield* journey.buttons;

  yield* Effect.forEach(
    buttons.filter(({ title }) => title === String(pairing.confirmationNumber)),
    journey.tap
  );

  return yield* redeem(journey, pairing);
});

const redeem = Effect.fn(function* (
  { fidy, user }: OfferJourney,
  proof: Readonly<{ pairingId: string; privateVerifier: string }>
) {
  const redeemed = yield* loginOnlyBrowser(fidy.runtime).post("/web/pairings/redeem", {
    pairingId: proof.pairingId,
    privateVerifier: proof.privateVerifier,
  });

  expect(redeemed.status).toBe(200);
  const [cookie = ""] = (redeemed.headers.get("set-cookie") ?? "").split(";");

  const [{ id: binding }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ id: Schema.String })])
  )(user.rows("SELECT id FROM web_sessions WHERE pairing_id=?", proof.pairingId));

  return { bearer: cookie.slice("__Host-fidy_session=".length), binding };
});

it.live("links Google to the User who signed in from WhatsApp and then signs in with it", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { fidy, userId } = journey;
    const session = yield* signInFromWhatsApp(journey);

    expect(yield* standing(journey, session)).toMatchObject({
      status: 200,
      body: { initial: { providerCredential: "missing", profile: { data: { id: userId } } } },
    });

    const { proof } = yield* linkingBrowser(fidy.runtime).verified("recoverable");
    const code = yield* linkedCode(link(journey, session, { body: proof }));
    const digest = Hex.encode(yield* native(() => recoveryCodeDigest(code)));
    expect(linksOf(journey)).toEqual({
      credentials: [{ subject: "recoverable", user_id: userId }],
      recovery: [{ digest }],
      providerRoutes: [{ subject: "recoverable", established: 1 }],
      recoveryRoutes: [{ digest }],
    });
    expect(yield* standing(journey, session)).toMatchObject({
      body: { initial: { providerCredential: "established" } },
    });

    const login = yield* loginOnlyBrowser(fidy.runtime).verified("recoverable");

    expect(
      yield* answered(loginOnlyBrowser(fidy.runtime).post(completeGoogle, login.proof))
    ).toEqual({ status: 200, body: { status: "approved" } });
    yield* redeem(journey, login.proof);
  })
);

it.live("refuses a provider account of another User and then links a free one", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { runtime } = journey.fidy;
    const other = yield* browser(runtime).verified("taken");
    expect((yield* browser(runtime).post(completeGoogle, other.proof)).status).toBe(200);
    const session = yield* seedWebSession(journey.fidy, journey.userId);
    const taken = yield* linkingBrowser(runtime).verified("taken");

    expect(yield* link(journey, session, { body: taken.proof })).toEqual({
      status: 409,
      body: { status: "owned" },
    });
    expect(linksOf(journey)).toEqual(nothingLinked);

    const free = yield* linkingBrowser(runtime).login("free", {
      provider: "microsoft",
      scenario: "valid",
    });

    yield* linkedCode(
      link(journey, session, { path: "/web/providers/microsoft/link", body: free.proof })
    );
  })
);

it.live("releases every reservation when the User cannot commit the link", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { fidy, user, userId } = journey;
    const { verified } = linkingBrowser(fidy.runtime);
    const session = yield* seedWebSession(fidy, userId);
    user.rows(
      "CREATE TRIGGER fail BEFORE INSERT ON backup_recovery_credentials BEGIN SELECT RAISE(ABORT,'unavailable'); END"
    );

    const failed = yield* link(journey, session, { body: (yield* verified("retried")).proof });
    expect(failed.status).toBe(503);
    expect(linksOf(journey)).toEqual(nothingLinked);

    const login = yield* loginOnlyBrowser(fidy.runtime).verified("retried");
    const refused = yield* loginOnlyBrowser(fidy.runtime).post(completeGoogle, login.proof);
    expect(refused.status).toBe(400);

    user.rows("DROP TRIGGER fail");
    yield* linkedCode(link(journey, session, { body: (yield* verified("retried")).proof }));
  })
);

it.live(
  "links nothing for a stale session, a wrong proof, a login attempt, another origin or a login completion",
  () =>
    Effect.gen(function* () {
      const journey = yield* openOfferJourney(15);
      const { fidy, userId } = journey;
      const session = yield* seedWebSession(fidy, userId);
      yield* fidy.advance(freshSessionMs - 1);
      const { proof } = yield* linkingBrowser(fidy.runtime).verified("unlinked");
      const wrong = { ...proof, privateVerifier: "x".repeat(proof.privateVerifier.length) };
      const attempts = [{ state: "verified", intent: "link", user_id: null }];

      const completed = yield* linkingBrowser(fidy.runtime).post(completeGoogle, proof);
      expect(completed.status).toBe(400);
      expect(completed.headers.get("set-cookie")).toBeNull();
      expect(attemptsOf(journey)).toEqual(attempts);
      expect(
        fidy.directory.rows(
          "SELECT (SELECT count(*) FROM provider_routes) AS providers,(SELECT count(*) FROM session_routes) AS sessions,(SELECT count(*) FROM whatsapp_routes) AS callers"
        )
      ).toEqual([{ providers: 0, sessions: 1, callers: 1 }]);

      expect((yield* link(journey, session, { body: wrong })).status).toBe(400);
      expect((yield* link(journey, session, { body: { pairingId: proof.pairingId } })).status).toBe(
        400
      );

      const login = yield* loginOnlyBrowser(fidy.runtime).verified("unlinked");
      expect((yield* link(journey, session, { body: login.proof })).status).toBe(400);
      expect(linksOf(journey)).toEqual(nothingLinked);

      const foreign = yield* webOf(fidy)(session).post({
        path: linkGoogle,
        body: proof,
        origin: "https://attacker.example",
      });

      expect(foreign.status).toBe(403);

      yield* fidy.advance(1);
      expect(yield* link(journey, session, { body: proof })).toEqual({
        status: 403,
        body: { status: "stale" },
      });
      expect(linksOf(journey)).toEqual(nothingLinked);
      expect(attemptsOf(journey)).toEqual([
        ...attempts,
        { state: "verified", intent: "login", user_id: null },
      ]);
    })
);
