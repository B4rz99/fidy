import { Digest } from "effect/crypto";
import { readWhatsAppMedia } from "~/ingestion/operations";
import { Effect, ManagedRuntime } from "effect";

const digestRuntime = ManagedRuntime.make(Digest.layerWebCrypto);

const workerDigest = digestRuntime.runSync(Digest.Digest);

export const retrieveWhatsAppMedia = (
  work: Parameters<typeof readWhatsAppMedia>[0]
): Effect.Effect<
  Effect.Success<ReturnType<typeof readWhatsAppMedia>>,
  Effect.Error<ReturnType<typeof readWhatsAppMedia>>
> => readWhatsAppMedia(work).pipe(Effect.provideService(Digest.Digest, workerDigest));
