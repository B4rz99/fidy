import type { ProcessingConsentRenewal } from "@fidy/server/client";
import { Effect, Equal, Option } from "effect";
import { HttpClientError } from "effect/http";
import type { AtomRegistry } from "effect/reactivity";
import { ActionFailure, SessionFailure } from "./contract";
import type { BearerCustody } from "./custody";
import { type PairingApprover, type RefusalPolicy, isUnanswered } from "./pairing";
import type { StoredBearer } from "./secure-storage";
import { type ConsentClients, consentRead, pausedBy, readStanding } from "./standing";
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

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  custody: BearerCustody["Service"];
  clients: ConsentClients;
  obtain: (
    login: Pick<FreshLogin, "approve" | "onRefusal">
  ) => Effect.Effect<StoredBearer, SessionFailure>;
  revokeAbandoned: (bearer: StoredBearer) => Effect.Effect<void>;
  settleStored: Effect.Effect<void, SessionFailure>;
  projectErased: (stored: StoredBearer) => Effect.Effect<void>;
  currentSession: Effect.Effect<Registry>;
  whilePaused: <E>(session: Registry, effect: Effect.Effect<void, E>) => Effect.Effect<boolean, E>;
  leavePause: (session: Registry) => Effect.Effect<unknown, SessionFailure>;
}>;

type Proven = Readonly<{ session: Registry; stored: StoredBearer; fresh: StoredBearer }>;

const unavailable = SessionFailure.make({ reason: "Unavailable" });

const usableBearer = ({ custody }: Deps): Effect.Effect<StoredBearer, SessionFailure> =>
  Effect.flatMap(
    custody.usable,
    Option.match({ onNone: () => Effect.fail(unavailable), onSome: Effect.succeed })
  );

const requireSameUser = Effect.fnUntraced(function* (deps: Deps, { stored, fresh }: Proven) {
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
  act: (proven: Proven) => Effect.Effect<void, ActionFailure>
): Effect.Effect<void, SessionFailure | ActionFailure> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const session = yield* deps.currentSession;
      const stored = yield* usableBearer(deps);

      const fresh = yield* deps.obtain(login).pipe(
        Effect.tapError(({ reason }) =>
          reason === "ApprovalCancelled" ? Effect.void : Effect.ignore(deps.settleStored)
        ),
        Effect.mapError((failure) =>
          failure.reason === "UnknownUser" ? ActionFailure.make({ reason: "OtherUser" }) : failure
        ),
        restore
      );

      const proven = { session, stored, fresh };

      yield* restore(requireSameUser(deps, proven)).pipe(
        Effect.andThen(login.onSending),
        Effect.andThen(act(proven)),
        Effect.onError(() => deps.revokeAbandoned(fresh))
      );
    })
  );

const mayRepeatErasure = (failure: unknown): boolean =>
  HttpClientError.isHttpClientError(failure) && isUnanswered(failure);

const logged =
  (message: string) =>
  (failure: unknown): Effect.Effect<void> =>
    Effect.logWarning(message, failureDiagnostic(failure));

const notErased = ({ clients }: Deps, { fresh }: Proven): Effect.Effect<never, ActionFailure> =>
  readStanding({ clients, bearer: fresh }).pipe(
    Effect.match({
      onSuccess: () => ActionFailure.make({ reason: "Failed" }),
      onFailure: () => ActionFailure.make({ reason: "Unknown" }),
    }),
    Effect.flatMap((failure) => Effect.fail(failure))
  );

const wasRenewed = ({ clients }: Deps, { fresh }: Proven): Effect.Effect<void, ActionFailure> =>
  readStanding({ clients, bearer: fresh }).pipe(
    Effect.tapError(logged("Whether the Consent was renewed is unknown")),
    Effect.mapError(() => ActionFailure.make({ reason: "Unknown" })),
    Effect.filterOrFail(
      (standing) => Option.isNone(pausedBy(standing)),
      () => ActionFailure.make({ reason: "Failed" })
    ),
    Effect.asVoid
  );

const keepRenewed = (deps: Deps, { session, stored, fresh }: Proven): Effect.Effect<void> =>
  Effect.gen(function* () {
    const isKept = yield* deps
      .whilePaused(session, deps.custody.replace({ from: stored, to: fresh }))
      .pipe(
        Effect.tapError(logged("The renewed WebSession was not stored")),
        Effect.orElseSucceed(() => false)
      );

    yield* Effect.ignore(deps.leavePause(session));
    yield* deps.revokeAbandoned(isKept ? stored : fresh);
  });

export const sensitiveActions = (deps: Deps): SensitiveActions => ({
  erase: (login) =>
    withFreshBearer(deps, login, (proven) =>
      Effect.flatMap(deps.clients(proven.fresh), (client) =>
        client
          .erase({ payload: { confirm: true } })
          .pipe(
            Effect.tapError(logged("The erasure was not confirmed")),
            Effect.retry({ times: 1, while: mayRepeatErasure })
          )
      ).pipe(
        Effect.catch(() => notErased(deps, proven)),
        Effect.andThen(deps.projectErased(proven.stored))
      )
    ).pipe(Effect.withSpan("WebSessionOwner.erase")),
  renew: (login, renewal) =>
    withFreshBearer(deps, login, (proven) =>
      Effect.flatMap(deps.clients(proven.fresh), (client) =>
        client.renew({ payload: { confirm: true, ...renewal } })
      ).pipe(
        Effect.asVoid,
        Effect.tapError(logged("The renewal was not confirmed")),
        Effect.catch(() => wasRenewed(deps, proven)),
        Effect.andThen(keepRenewed(deps, proven))
      )
    ).pipe(Effect.withSpan("WebSessionOwner.renew")),
});
