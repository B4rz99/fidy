import type { ProcessingConsentRenewal } from "@fidy/server/client";
import { Effect, Equal, Option } from "effect";
import { ActionFailure, SessionFailure } from "./contract";
import type { BearerCustody } from "./custody";
import type { PairingApprover, RefusalPolicy } from "./pairing";
import type { StoredBearer } from "./secure-storage";
import {
  type ConsentClients,
  consentRead,
  isUnauthorizedResponse,
  pausedBy,
  readStanding,
} from "./standing";
import { failureDiagnostic } from "@/transport/diagnostics";

export type FreshLogin = Readonly<{
  approve: PairingApprover;
  onRefusal: RefusalPolicy;
  onSending: Effect.Effect<void>;
}>;

export type Renewal = Omit<typeof ProcessingConsentRenewal.Type, "confirm">;

export type SensitiveActions = Readonly<{
  erase: (login: FreshLogin) => Effect.Effect<void, SessionFailure | ActionFailure>;
  renew: (
    login: FreshLogin,
    renewal: Renewal
  ) => Effect.Effect<void, SessionFailure | ActionFailure>;
}>;

type Deps = Readonly<{
  custody: BearerCustody["Service"];
  clients: ConsentClients;
  obtain: (
    login: Pick<FreshLogin, "approve" | "onRefusal">
  ) => Effect.Effect<StoredBearer, SessionFailure>;
  revokeAbandoned: (bearer: StoredBearer) => Effect.Effect<void>;
  settleStored: Effect.Effect<void, SessionFailure>;
  projectErased: (stored: StoredBearer) => Effect.Effect<void>;
  readUser: Effect.Effect<unknown, SessionFailure>;
}>;

type Bearers = Readonly<{ stored: StoredBearer; fresh: StoredBearer }>;

const unavailable = SessionFailure.make({ reason: "Unavailable" });

const usableBearer = ({ custody }: Deps): Effect.Effect<StoredBearer, SessionFailure> =>
  Effect.flatMap(
    custody.usable,
    Option.match({ onNone: () => Effect.fail(unavailable), onSome: Effect.succeed })
  );

const requireSameUser = Effect.fnUntraced(function* (deps: Deps, { stored, fresh }: Bearers) {
  const idOf = (bearer: StoredBearer): Effect.Effect<string, SessionFailure> =>
    Effect.flatMap(deps.clients(bearer), (client) =>
      client.user().pipe(
        consentRead,
        Effect.map(({ id }) => id)
      )
    );

  if (!Equal.equals(yield* usableBearer(deps), stored)) return yield* unavailable;

  const ids = yield* Effect.all({
    stored: idOf(stored).pipe(
      Effect.tapError(({ reason }) => (reason === "SignedOut" ? deps.settleStored : Effect.void))
    ),
    fresh: idOf(fresh),
  });

  if (ids.stored !== ids.fresh) return yield* ActionFailure.make({ reason: "OtherUser" });
});

const withFreshBearer = (
  deps: Deps,
  login: FreshLogin,
  act: (bearers: Bearers) => Effect.Effect<void, ActionFailure>
): Effect.Effect<void, SessionFailure | ActionFailure> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const stored = yield* usableBearer(deps);
      const fresh = yield* restore(deps.obtain(login));
      const bearers = { stored, fresh };

      yield* restore(requireSameUser(deps, bearers)).pipe(
        Effect.andThen(login.onSending),
        Effect.andThen(act(bearers)),
        Effect.onError(() => deps.revokeAbandoned(fresh))
      );
    })
  );

const wasErased = (
  { clients }: Deps,
  { fresh }: Bearers,
  failure: unknown
): Effect.Effect<void, ActionFailure> =>
  readStanding({ clients, bearer: fresh }).pipe(
    Effect.matchEffect({
      onSuccess: () => Effect.fail(ActionFailure.make({ reason: "Failed" })),
      onFailure: ({ reason }) =>
        reason === "SignedOut" && !isUnauthorizedResponse(failure)
          ? Effect.void
          : Effect.fail(ActionFailure.make({ reason: "Unknown" })),
    })
  );

const wasRenewed = ({ clients }: Deps, { fresh }: Bearers): Effect.Effect<void, ActionFailure> =>
  readStanding({ clients, bearer: fresh }).pipe(
    Effect.mapError(({ reason }) =>
      ActionFailure.make({ reason: reason === "SignedOut" ? "Failed" : "Unknown" })
    ),
    Effect.filterOrFail(
      (standing) => Option.isNone(pausedBy(standing)),
      () => ActionFailure.make({ reason: "Failed" })
    ),
    Effect.asVoid
  );

const logged =
  (message: string) =>
  (failure: unknown): Effect.Effect<void> =>
    Effect.logWarning(message, failureDiagnostic(failure));

const keepRenewed = (deps: Deps, { stored, fresh }: Bearers): Effect.Effect<void> =>
  Effect.gen(function* () {
    const left = yield* deps.custody.replace({ from: stored, to: fresh }).pipe(
      Effect.as(stored),
      Effect.tapError(logged("The renewed WebSession was not stored")),
      Effect.orElseSucceed(() => fresh)
    );

    yield* Effect.ignore(deps.readUser);
    yield* deps.revokeAbandoned(left);
  });

export const sensitiveActions = (deps: Deps): SensitiveActions => ({
  erase: (login) =>
    withFreshBearer(deps, login, (bearers) =>
      Effect.flatMap(deps.clients(bearers.fresh), (client) =>
        client.erase({ payload: { confirm: true } })
      ).pipe(
        Effect.asVoid,
        Effect.tapError(logged("The erasure was not confirmed")),
        Effect.catch((failure) => wasErased(deps, bearers, failure)),
        Effect.andThen(deps.projectErased(bearers.stored))
      )
    ).pipe(Effect.withSpan("WebSessionOwner.erase")),
  renew: (login, renewal) =>
    withFreshBearer(deps, login, (bearers) =>
      Effect.flatMap(deps.clients(bearers.fresh), (client) =>
        client.renew({ payload: { confirm: true, ...renewal } })
      ).pipe(
        Effect.asVoid,
        Effect.tapError(logged("The renewal was not confirmed")),
        Effect.catch(() => wasRenewed(deps, bearers)),
        Effect.andThen(keepRenewed(deps, bearers))
      )
    ).pipe(Effect.withSpan("WebSessionOwner.renew")),
});
