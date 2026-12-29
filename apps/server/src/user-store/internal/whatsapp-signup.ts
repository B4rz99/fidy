import { Effect, Schema } from "effect";
import { SignupCancellation, SignupReservation } from "~/onboarding/onboarding-contract";
import {
  cancelWhatsAppSignup,
  isCurrentSignup,
  isSignupRecorded,
  registerWhatsAppUser,
} from "~/onboarding/onboarding";
import { registerUserLifetime } from "./registration";

const created = (): Response =>
  Response.json({ status: "created" }, { headers: { "cache-control": "no-store" } });

const refused = (): Response => new Response(null, { status: 409 });

export const createWhatsAppUser = Effect.fn(function* (
  request: Request,
  {
    maintenance,
    storage,
  }: Readonly<{
    maintenance: Pick<DurableObjectNamespace, "getByName">;
    storage: DurableObjectStorage;
  }>,
  owns: (user: string) => boolean
) {
  const reservation = yield* Schema.decodeEffect(Schema.fromJsonString(SignupReservation))(
    yield* Effect.tryPromise(() => request.text())
  );

  if (!owns(reservation.user)) return refused();

  if (yield* isSignupRecorded(reservation)) return created();

  if (!(yield* isCurrentSignup(reservation))) return refused();
  yield* registerUserLifetime(maintenance, reservation.user);

  return (yield* registerWhatsAppUser(reservation, storage)) === "created" ? created() : refused();
});

export const cancelSignup = Effect.fn(function* (
  request: Request,
  owns: (user: string) => boolean
) {
  const cancellation = yield* Schema.decodeEffect(Schema.fromJsonString(SignupCancellation))(
    yield* Effect.tryPromise(() => request.text())
  );

  if (!owns(cancellation.user)) return refused();

  return (yield* cancelWhatsAppSignup(cancellation))
    ? new Response(null, { status: 204 })
    : refused();
});
