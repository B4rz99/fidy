import { DateTime, Duration, Effect, Redacted, Schema } from "effect";
import { ProviderRequestLimited, type WebAuthSuccess } from "@/transport/client";

export type ProviderPairing = WebAuthSuccess<"browserLogin", "startPairing">;

type PairingProof = Readonly<{
  pairingId: ProviderPairing["pairingId"];
  privateVerifier: Redacted.Redacted.Value<ProviderPairing["privateVerifier"]>;
}>;

export const pairingProof = (pairing: ProviderPairing): PairingProof => ({
  pairingId: pairing.pairingId,
  privateVerifier: Redacted.value(pairing.privateVerifier),
});

const isLimited = Schema.is(ProviderRequestLimited);

export const whenAdmitted =
  ({ expiresAt }: Pick<ProviderPairing, "expiresAt">) =>
  <A, E, R>(request: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    request.pipe(
      Effect.catch((failure) =>
        Effect.gen(function* () {
          if (!isLimited(failure)) return yield* Effect.fail(failure);

          const wait = Duration.seconds(failure.error.retryAfterSeconds);
          const admittedAt = DateTime.addDuration(yield* DateTime.now, wait);

          if (!DateTime.isLessThan(admittedAt, expiresAt)) return yield* Effect.fail(failure);

          yield* Effect.sleep(wait);

          return yield* request.pipe(whenAdmitted({ expiresAt }));
        })
      )
    );
