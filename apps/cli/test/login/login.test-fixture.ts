import { IssuedPAT, StartedPATPairing } from "@fidy/server/client";
import { Clock, Effect, Option, Schema } from "effect";
import type { Credential } from "../../src/credential/contract";
import type { LoginDependencies, PairingClient } from "../../src/login/contract";
import { savedLogin } from "../support/pat";

export const privateProof = "private-device-proof-cccccccccccccccccccccc";

const credential = savedLogin();

export const issued = IssuedPAT.make({ bearer: credential.bearer, pat: credential.grant.pat });

export const startedFields = {
  pairingId: "01900000-0000-4000-8000-000000000002",
  privateDeviceCode: privateProof,
  publicCode: "BCDF-GHJK",
  expiresAt: "1970-01-01T00:10:00.000Z",
  pollingIntervalSeconds: 5,
} as const;

const decodeStarted = Schema.decodeSync(Schema.toCodecJson(StartedPATPairing));

export const startedUntil = (expiresAt: string): StartedPATPairing =>
  decodeStarted({ ...startedFields, expiresAt });

export const request = { recipientLabel: "Mi agente", scopes: ["read"], lifetimeDays: 7 };

type Claim = PairingClient["claim"];

type LoginFixture = Readonly<{
  dependencies: LoginDependencies;
  saved: Array<Credential>;
  claimedAt: Array<number>;
}>;

export const makeLoginFixture = ({
  claims = [],
  expiresAt = startedFields.expiresAt,
}: Partial<
  Readonly<{ claims: ReadonlyArray<ReturnType<Claim>>; expiresAt: string }>
> = {}): LoginFixture => {
  const saved: Array<Credential> = [];
  const claimedAt: Array<number> = [];
  const replies = [...claims];

  return {
    saved,
    claimedAt,
    dependencies: {
      verifyStorage: Effect.void,
      store: {
        load: Effect.sync(() => Option.fromUndefinedOr(saved.at(-1))),
        save: (login) =>
          Effect.sync(() => {
            saved.push(login);
          }),
        clear: Effect.sync(() => {
          saved.length = 0;
        }),
      },
      pairing: {
        start: () => Effect.succeed(startedUntil(expiresAt)),
        claim: () =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((now) => Effect.sync(() => claimedAt.push(now))),
            Effect.andThen(Effect.suspend(() => replies.shift() ?? Effect.succeed(issued)))
          ),
      },
    },
  };
};
