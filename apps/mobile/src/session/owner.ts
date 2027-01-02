import {
  AppLoginApi,
  FidyApi,
  type ProcessingConsentStatus,
  TokenAuthorizationClientAnonymousLive,
} from "@fidy/server/client";
import {
  Context,
  Effect,
  Equal,
  Layer,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
  type Scope,
  type Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Atom, AtomRegistry } from "effect/reactivity";
import {
  ActionFailure,
  type Paused,
  SessionFailure,
  type SessionState,
  SignedIn,
  type SignedInUser,
  UserUnavailable,
  signedOut,
} from "./contract";
import { BearerCustody } from "./custody";
import { type SensitiveActions, sensitiveActions } from "./fresh-login";
import {
  type AppLoginClient,
  type PairingApprover,
  type RefusalPolicy,
  redeemApprovedPairing,
} from "./pairing";
import type { StoredBearer } from "./secure-storage";
import { sharingRuns } from "./shared-run";
import {
  type ConsentClient,
  type ConsentClients,
  consentClients,
  consentRead,
  isUnauthorizedResponse,
  pausedBy,
  readStanding,
} from "./standing";
import { failureDiagnostic } from "@/transport/diagnostics";
import { BearerTransport } from "@/transport/http";
import { retryLimited } from "@/transport/limits";

const abandonedRevocationDeadline = "3 seconds";

export const sessionAtom = Atom.make<SessionState>(signedOut).pipe(Atom.keepAlive);

export const signedIn = (registry: AtomRegistry.AtomRegistry): Option.Option<SignedInUser> =>
  Match.value(registry.get(sessionAtom)).pipe(
    Match.tag("SignedIn", ({ user }) => Option.some(user)),
    Match.orElse(() => Option.none())
  );

export const isUserUnavailable = (registry: AtomRegistry.AtomRegistry): boolean =>
  Predicate.isTagged(registry.get(sessionAtom), "UserUnavailable");

export const pausedAtom = Atom.make((get): Option.Option<Paused> =>
  Option.some(get(sessionAtom)).pipe(
    Option.filter((session) => Predicate.isTagged(session, "Paused"))
  )
);

export const opensFidy = (session: SessionState): boolean =>
  Predicate.isTagged(session, "SignedIn") || Predicate.isTagged(session, "UserUnavailable");

export const sessionEndedAtom = Atom.make(false).pipe(Atom.keepAlive);

export const accountErasedAtom = Atom.make(false).pipe(Atom.keepAlive);

export const userRegistryAtom: Atom.Writable<AtomRegistry.AtomRegistry, AtomRegistry.AtomRegistry> =
  Atom.writable(
    () => AtomRegistry.make(),
    (context, registry: AtomRegistry.AtomRegistry) => context.setSelf(registry)
  ).pipe(Atom.keepAlive);

export const startedByLoginAtom = Atom.make(false).pipe(Atom.keepAlive);

export const loggingOutAtom = Atom.make(false).pipe(Atom.keepAlive);

const unavailable = (): SessionFailure => SessionFailure.make({ reason: "Unavailable" });

export const isUnauthenticatedError = (failure: unknown): boolean =>
  Predicate.isTagged(failure, "Unauthenticated");

export class ApiOrigin extends Context.Service<ApiOrigin, string>()(
  "@fidy/mobile/session/owner/ApiOrigin"
) {}

const makeIdentity = Effect.gen(function* () {
  const transport = yield* BearerTransport;
  const authorization = yield* Layer.build(TokenAuthorizationClientAnonymousLive);

  return yield* HttpApiClient.group(FidyApi, {
    group: "identity",
    httpClient: transport.client,
    baseUrl: yield* ApiOrigin,
  }).pipe(Effect.provideContext(authorization));
});

const makeAppLoginClients = Effect.gen(function* () {
  const baseUrl = yield* ApiOrigin;
  const transport = yield* BearerTransport;

  const revoke = (bearer: StoredBearer): Effect.Effect<void, SessionFailure> =>
    HttpApiClient.makeWith(AppLoginApi, {
      httpClient: HttpClient.mapRequest(transport.anonymous, HttpClientRequest.bearerToken(bearer)),
      baseUrl,
    }).pipe(
      Effect.flatMap((holder) => holder.appLogin.logout()),
      Effect.catchIf(isUnauthorizedResponse, () => Effect.void),
      Effect.tapError((failure) =>
        Effect.logWarning("The WebSession was not revoked", failureDiagnostic(failure))
      ),
      Effect.mapError(unavailable)
    );

  return {
    clients: consentClients({ anonymous: transport.anonymous, baseUrl }),
    anonymous: yield* HttpApiClient.makeWith(AppLoginApi, {
      httpClient: transport.anonymous,
      baseUrl,
    }),
    revoke,
    revokeAbandoned: (bearer: StoredBearer): Effect.Effect<void> =>
      revoke(bearer).pipe(
        Effect.timeoutOrElse({
          duration: abandonedRevocationDeadline,
          orElse: () => Effect.logWarning("The abandoned WebSession was not revoked in time"),
        }),
        Effect.ignore
      ),
  };
});

const disposeRegistry = (registry: AtomRegistry.AtomRegistry): void => registry.dispose();

const asSessionFailure = (failure: unknown): SessionFailure =>
  Schema.is(SessionFailure)(failure) ? failure : unavailable();

const successorOf = (
  current: AtomRegistry.AtomRegistry,
  session: SessionState
): AtomRegistry.AtomRegistry => {
  const registry = AtomRegistry.make();

  registry.set(sessionAtom, session);
  registry.set(startedByLoginAtom, current.get(startedByLoginAtom));
  registry.set(userRegistryAtom, current.get(userRegistryAtom));

  return registry;
};

type Registry = AtomRegistry.AtomRegistry;

type Held = Readonly<{
  custody: BearerCustody["Service"];
  registry: SubscriptionRef.SubscriptionRef<Registry>;
}>;

type Succeed = (
  decide: (current: Registry) => Effect.Effect<Option.Option<Registry>>
) => Effect.Effect<boolean>;

const succeedIn =
  ({ registry }: Held): Succeed =>
  (decide) =>
    registry.pipe(
      SubscriptionRef.modifySomeEffect((current) =>
        Effect.map(decide(current), (next) => [Option.as(next, current), next] as const)
      ),
      Effect.tap((left) => Effect.sync(() => Option.map(left, disposeRegistry))),
      Effect.map(Option.isSome),
      Effect.uninterruptible
    );

const emptied = (
  { custody }: Held,
  current: Registry,
  ended: boolean
): Effect.Effect<Option.Option<Registry>> =>
  Effect.sync(() => {
    const next = AtomRegistry.make();

    if (ended && !current.get(loggingOutAtom)) next.set(sessionEndedAtom, true);

    if (current.get(accountErasedAtom)) next.set(accountErasedAtom, true);

    return Option.some(next);
  }).pipe(Effect.tap(custody.discard));

const holds = (
  { custody }: Held,
  bearer: StoredBearer,
  whenUnknown: boolean
): Effect.Effect<boolean> =>
  custody.storedIgnoringGate.pipe(
    Effect.map(
      Option.match({
        onNone: () => whenUnknown,
        onSome: (stored) => Equal.equals(stored, bearer),
      })
    ),
    Effect.orElseSucceed(() => whenUnknown)
  );

const pauseIn =
  (held: Held, succeed: Succeed) =>
  (expected: Registry, asked: StoredBearer, paused: Paused): Effect.Effect<boolean> =>
    succeed(
      Effect.fnUntraced(function* (current) {
        if (
          current !== expected ||
          current.get(loggingOutAtom) ||
          !(yield* holds(held, asked, false))
        ) {
          return Option.none();
        }

        yield* held.custody.lend(false);

        if (Option.isSome(current.get(pausedAtom))) {
          current.set(sessionAtom, paused);

          return Option.none();
        }

        return Option.some(successorOf(current, paused));
      })
    ).pipe(
      Effect.andThen(SubscriptionRef.get(held.registry)),
      Effect.map((current) => Option.isSome(current.get(pausedAtom)))
    );

type Endings = Readonly<{
  retireIfCurrent: (expected: Registry) => Effect.Effect<SessionState>;
  end: (expected: Registry, asked: Option.Option<StoredBearer>) => Effect.Effect<boolean>;
  projectErased: (stored: StoredBearer) => Effect.Effect<void>;
}>;

const endingsIn = (held: Held, succeed: Succeed): Endings => ({
  retireIfCurrent: (expected) =>
    succeed((current) =>
      current === expected ? emptied(held, current, false) : Effect.succeedNone
    ).pipe(Effect.as(signedOut)),
  end: (expected, asked) =>
    succeed(
      Effect.fnUntraced(function* (current) {
        if (current !== expected) return Option.none();

        const isReplaced = Option.isSome(asked) && !(yield* holds(held, asked.value, true));

        return isReplaced ? Option.none() : yield* emptied(held, current, true);
      })
    ),
  projectErased: (stored) =>
    succeed(
      Effect.fnUntraced(function* (current) {
        if (!(yield* holds(held, stored, true))) return Option.none();

        current.set(accountErasedAtom, true);

        return yield* emptied(held, current, false);
      })
    ).pipe(Effect.asVoid),
});

const projectIn =
  (succeed: Succeed) =>
  (expected: Registry, session: SessionState): Effect.Effect<void> =>
    succeed((current) =>
      Effect.sync(() => {
        if (current !== expected) return Option.none();

        if (Option.isSome(current.get(pausedAtom))) {
          return current.get(loggingOutAtom)
            ? Option.none()
            : Option.some(successorOf(current, session));
        }

        current.set(sessionAtom, session);

        return Option.none();
      })
    ).pipe(Effect.asVoid);

const startLeaving = (current: Registry): Option.Option<Registry> => {
  if (current.get(loggingOutAtom)) return Option.none();

  current.set(loggingOutAtom, true);

  return Option.some(current);
};

const makeSessionRegistry = Effect.gen(function* () {
  const custody = yield* BearerCustody;
  const registry = yield* SubscriptionRef.make(AtomRegistry.make());

  yield* Effect.addFinalizer(() => registry.pipe(SubscriptionRef.get, Effect.map(disposeRegistry)));

  const writeIfCurrent = <Value, Update>(
    expected: Registry,
    atom: Atom.Writable<Value, Update>,
    value: Update
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      if (SubscriptionRef.getUnsafe(registry) === expected) expected.set(atom, value);
    });

  const whileCurrent = <E>(
    expected: Registry,
    effect: Effect.Effect<void, E>
  ): Effect.Effect<void, E> =>
    registry.pipe(
      SubscriptionRef.modifySomeEffect((current) =>
        Effect.as(current === expected ? effect : Effect.void, [undefined, Option.none()] as const)
      )
    );

  const whilePaused = <E>(
    expected: Registry,
    effect: Effect.Effect<void, E>
  ): Effect.Effect<boolean, E> =>
    registry.pipe(
      SubscriptionRef.modifySomeEffect((current) => {
        const isPaused =
          current === expected &&
          !current.get(loggingOutAtom) &&
          Option.isSome(current.get(pausedAtom));

        return Effect.as(isPaused ? effect : Effect.void, [isPaused, Option.none()] as const);
      })
    );

  const startLogout = registry.pipe(
    SubscriptionRef.modifySomeEffect((current) =>
      Effect.sync(() => [startLeaving(current), Option.none()] as const)
    )
  );

  const held = { custody, registry };
  const succeed = succeedIn(held);

  return {
    current: SubscriptionRef.get(registry),
    changes: SubscriptionRef.changes(registry),
    ...endingsIn(held, succeed),
    pause: pauseIn(held, succeed),
    project: projectIn(succeed),
    writeIfCurrent,
    whileCurrent,
    whilePaused,
    startLogout,
  };
});

type SessionRegistry = Effect.Success<typeof makeSessionRegistry>;

type Identity = Effect.Success<typeof makeIdentity>;

const projectedSession = (registry: SessionRegistry): Effect.Effect<SessionState> =>
  Effect.map(registry.current, (current) => current.get(sessionAtom));

type StandingDeps = Readonly<{
  custody: BearerCustody["Service"];
  registry: SessionRegistry;
  clients: ConsentClients;
}>;

const applyStanding = (
  { registry }: StandingDeps,
  { session, asked }: Readonly<{ session: Registry; asked: StoredBearer }>,
  standing: Effect.Effect<ProcessingConsentStatus, SessionFailure>
): Effect.Effect<boolean, SessionFailure> =>
  standing.pipe(
    Effect.flatMap((read) =>
      Option.match(pausedBy(read), {
        onNone: () => Effect.succeed(false),
        onSome: (paused) => registry.pause(session, asked, paused),
      })
    ),
    Effect.catchIf(
      ({ reason }) => reason === "SignedOut",
      () => registry.end(session, Option.some(asked))
    )
  );

const decideStanding = Effect.fn("WebSessionOwner.decideStanding")(function* (
  standing: StandingDeps,
  session: Registry
): Effect.fn.Return<boolean, SessionFailure> {
  const { custody, registry, clients } = standing;

  if (Option.isNone(yield* custody.storedIgnoringGate)) {
    return yield* registry.end(session, Option.none());
  }

  const asked = yield* custody.usable;

  if (Option.isNone(asked)) return yield* unavailable();

  return yield* applyStanding(
    standing,
    { session, asked: asked.value },
    readStanding({ clients, bearer: asked.value })
  );
});

type Settle = (session: Registry) => Effect.Effect<boolean, SessionFailure>;

const makeSettle = (standing: StandingDeps): Effect.Effect<Settle, never, Scope.Scope> =>
  Effect.map(sharingRuns<Registry, boolean, SessionFailure>(), (share) => (session) => {
    const isCurrent = Effect.map(standing.registry.current, (current) => current === session);

    return Effect.gen(function* () {
      if (!(yield* isCurrent)) return true;

      return (yield* share(session, decideStanding(standing, session))) || !(yield* isCurrent);
    });
  });

const settledSession = (registry: SessionRegistry): Effect.Effect<SessionState, SessionFailure> =>
  Effect.filterOrFail(
    projectedSession(registry),
    (session) => !Predicate.isTagged(session, "SignedOut"),
    () => SessionFailure.make({ reason: "SignedOut" })
  );

type Loading = Readonly<{ registry: SessionRegistry; identity: Identity; settle: Settle }>;

const makeReadUser = ({
  registry,
  identity,
  settle,
}: Loading): Effect.Effect<SessionState, SessionFailure> =>
  Effect.flatMap(registry.current, (session) =>
    retryLimited(identity.getCurrentUser()).pipe(
      Effect.flatMap(({ data: { id, serviceMarket, locale, timeZone } }) =>
        registry.project(session, SignedIn.make({ user: { id, serviceMarket, locale, timeZone } }))
      ),
      Effect.andThen(projectedSession(registry)),
      Effect.tapError((cause) =>
        isUnauthenticatedError(cause)
          ? Effect.void
          : Effect.logWarning("The current User was not read", failureDiagnostic(cause))
      ),
      Effect.catchIf(isUnauthenticatedError, () =>
        Effect.flatMap(settle(session), (isSettled) =>
          isSettled ? settledSession(registry) : Effect.fail(unavailable())
        )
      ),
      Effect.mapError(asSessionFailure)
    )
  );

type LeavePause = (session: Registry) => Effect.Effect<SessionState, SessionFailure>;

const makeLeavePause = (
  { custody, registry }: StandingDeps,
  readUser: Effect.Effect<SessionState, SessionFailure>
): LeavePause =>
  Effect.fnUntraced(function* (session) {
    if (!(yield* registry.whilePaused(session, custody.lend(true)))) {
      return yield* settledSession(registry);
    }

    return yield* Effect.tapError(readUser, () =>
      registry.project(session, UserUnavailable.make({}))
    );
  });

const makeLoadUser = (
  registry: SessionRegistry,
  settle: Settle,
  {
    readUser,
    leavePause,
  }: Readonly<{ readUser: Effect.Effect<SessionState, SessionFailure>; leavePause: LeavePause }>
): Effect.Effect<SessionState, SessionFailure> =>
  Effect.gen(function* () {
    const session = yield* registry.current;

    if (Option.isNone(session.get(pausedAtom))) return yield* readUser;

    return (yield* settle(session)) ? yield* settledSession(registry) : yield* leavePause(session);
  });

const makeWithdraw =
  (standing: StandingDeps): ((decisionReference: string) => Effect.Effect<void, ActionFailure>) =>
  (decisionReference) =>
    Effect.gen(function* () {
      const { custody, registry, clients } = standing;
      const session = yield* registry.current;
      const bearer = yield* custody.usable;

      if (Option.isNone(bearer)) return yield* ActionFailure.make({ reason: "Failed" });

      const asked = bearer.value;
      const client = yield* clients(asked);

      const standingRead = yield* client
        .withdraw({ payload: { confirm: true, decisionReference } })
        .pipe(
          Effect.tapError((failure) =>
            Effect.logWarning("The withdrawal was not confirmed", failureDiagnostic(failure))
          ),
          Effect.catch(() => readStanding({ clients, bearer: asked })),
          Effect.result
        );

      const isSettled = yield* applyStanding(
        standing,
        { session, asked },
        Effect.fromResult(standingRead)
      ).pipe(
        Effect.tapError((failure) =>
          Effect.logWarning(
            "Whether the Consent was withdrawn is unknown",
            failureDiagnostic(failure)
          )
        ),
        Effect.mapError(() => ActionFailure.make({ reason: "Unknown" }))
      );

      if (isSettled) return;

      const isStillGranted =
        Result.isSuccess(standingRead) && Option.isNone(pausedBy(standingRead.success));

      return yield* ActionFailure.make({ reason: isStillGranted ? "Failed" : "Unknown" });
    }).pipe(Effect.uninterruptible, Effect.withSpan("WebSessionOwner.withdraw"));

const makeState = (
  custody: BearerCustody["Service"],
  registry: SessionRegistry,
  loadUser: Effect.Effect<SessionState, SessionFailure>
): Effect.Effect<SessionState> => {
  const openWithoutUser = Effect.fnUntraced(function* (opened: Registry) {
    const current = yield* registry.current;

    if (
      !current.get(startedByLoginAtom) &&
      Predicate.isTagged(current.get(sessionAtom), "SignedOut")
    ) {
      yield* registry.writeIfCurrent(opened, sessionAtom, UserUnavailable.make({}));
    }

    return yield* projectedSession(registry);
  });

  return Effect.gen(function* () {
    const opened = yield* registry.current;

    if (Option.isNone(yield* custody.usable)) return yield* projectedSession(registry);

    return yield* loadUser.pipe(
      Effect.catch((failure) =>
        failure.reason === "SignedOut" ? Effect.succeed(signedOut) : openWithoutUser(opened)
      )
    );
  }).pipe(Effect.withSpan("WebSessionOwner.state"));
};

const adoptWith = ({
  custody,
  registry,
  loadUser,
  revokeAbandoned,
}: Readonly<{
  custody: BearerCustody["Service"];
  registry: SessionRegistry;
  loadUser: Effect.Effect<SessionState, SessionFailure>;
  revokeAbandoned: (bearer: StoredBearer) => Effect.Effect<void>;
}>): ((
  redeem: Effect.Effect<StoredBearer, SessionFailure>
) => Effect.Effect<SessionState, SessionFailure>) => {
  const abandon = Effect.fnUntraced(function* (bearer: StoredBearer) {
    yield* revokeAbandoned(bearer);
    yield* custody.discard;
    yield* registry.writeIfCurrent(yield* registry.current, sessionAtom, signedOut);
  });

  const markStarted = Effect.flatMap(registry.current, (current) =>
    registry
      .writeIfCurrent(current, startedByLoginAtom, true)
      .pipe(Effect.andThen(registry.writeIfCurrent(current, accountErasedAtom, false)))
  );

  return (redeem) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(restore(redeem), (bearer) =>
        custody.keep(bearer).pipe(
          Effect.tapError(() => abandon(bearer)),
          Effect.andThen(markStarted),
          Effect.andThen(restore(loadUser)),
          Effect.onInterrupt(() => abandon(bearer))
        )
      )
    );
};

const makeResume = (
  custody: BearerCustody["Service"],
  loadUser: Effect.Effect<SessionState, SessionFailure>
): Effect.Effect<Option.Option<SessionState>, SessionFailure> =>
  Effect.gen(function* () {
    if (Option.isNone(yield* custody.usable)) return Option.none<SessionState>();

    return yield* loadUser.pipe(
      Effect.asSome,
      Effect.catchIf(
        (failure) => failure.reason === "SignedOut",
        () => Effect.succeed(Option.none<SessionState>())
      )
    );
  }).pipe(Effect.withSpan("WebSessionOwner.resume"));

const makeLogout = (
  custody: BearerCustody["Service"],
  registry: SessionRegistry,
  revoke: (bearer: StoredBearer) => Effect.Effect<void, SessionFailure>
): Effect.Effect<SessionState, SessionFailure> =>
  Effect.gen(function* () {
    const started = yield* registry.startLogout;

    if (Option.isNone(started)) return yield* projectedSession(registry);

    const leaving = started.value;

    const revokeAndRetire = Effect.gen(function* () {
      const bearer = yield* custody.storedIgnoringGate;

      if (Option.isSome(bearer)) yield* revoke(bearer.value);

      return yield* registry.retireIfCurrent(leaving);
    });

    return yield* Effect.ensuring(
      revokeAndRetire,
      registry.writeIfCurrent(leaving, loggingOutAtom, false)
    );
  }).pipe(Effect.withSpan("WebSessionOwner.logout"));

type Login = Readonly<{ approve: PairingApprover; onRefusal: RefusalPolicy }>;

const obtainWith = (
  client: AppLoginClient
): ((login: Login) => Effect.Effect<StoredBearer, SessionFailure>) =>
  Effect.fnUntraced(function* ({ approve, onRefusal }) {
    const started = yield* client.appLogin.startPairing().pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("The app pairing did not start", failureDiagnostic(failure))
      ),
      Effect.mapError(() => unavailable())
    );

    yield* approve(started);

    return yield* redeemApprovedPairing({ client, started, onRefusal });
  });

const makeReadConsent = (
  { custody, registry, clients }: StandingDeps,
  endIfCurrent: WebSessionOwner["Service"]["endIfCurrent"]
): WebSessionOwner["Service"]["readConsent"] =>
  Effect.fn("WebSessionOwner.readConsent")(function* (read) {
    const session = yield* registry.current;
    const bearer = yield* custody.usable;

    if (Option.isNone(bearer)) return yield* unavailable();

    return yield* clients(bearer.value).pipe(
      Effect.flatMap((client) => consentRead(read(client))),
      Effect.tapError(({ reason }) =>
        reason === "SignedOut" ? endIfCurrent(session) : Effect.void
      )
    );
  });

export class WebSessionOwner extends Context.Service<
  WebSessionOwner,
  {
    readonly login: (
      approve: PairingApprover,
      onRefusal: RefusalPolicy
    ) => Effect.Effect<SessionState, SessionFailure>;
    readonly logout: Effect.Effect<SessionState, SessionFailure>;
    readonly state: Effect.Effect<SessionState>;
    readonly resume: Effect.Effect<Option.Option<SessionState>, SessionFailure>;
    readonly endIfCurrent: (
      registry: AtomRegistry.AtomRegistry
    ) => Effect.Effect<SessionState, SessionFailure>;
    readonly readConsent: <A, E>(
      read: (
        client: Pick<ConsentClient, "user" | "status" | "authorization">
      ) => Effect.Effect<A, E>
    ) => Effect.Effect<A, SessionFailure>;
    readonly withdraw: (decisionReference: string) => Effect.Effect<void, ActionFailure>;
    readonly erase: SensitiveActions["erase"];
    readonly renew: SensitiveActions["renew"];
    readonly writeIfCurrent: <Value, Update>(
      registry: AtomRegistry.AtomRegistry,
      atom: Atom.Writable<Value, Update>,
      value: Update
    ) => Effect.Effect<void>;
    readonly whileCurrent: <E>(
      registry: AtomRegistry.AtomRegistry,
      effect: Effect.Effect<void, E>
    ) => Effect.Effect<void, E>;
    readonly registry: Effect.Effect<AtomRegistry.AtomRegistry>;
    readonly registries: Stream.Stream<AtomRegistry.AtomRegistry>;
  }
>()("@fidy/mobile/session/owner/WebSessionOwner") {
  static readonly make = Effect.gen(function* () {
    const custody = yield* BearerCustody;
    const registry = yield* makeSessionRegistry;
    const identity = yield* makeIdentity;
    const { anonymous, clients, revoke, revokeAbandoned } = yield* makeAppLoginClients;
    const standing = { custody, registry, clients };
    const settle = yield* makeSettle(standing);
    const readUser = makeReadUser({ registry, identity, settle });
    const leavePause = makeLeavePause(standing, readUser);
    const loadUser = makeLoadUser(registry, settle, { readUser, leavePause });
    const adopt = adoptWith({ custody, registry, loadUser, revokeAbandoned });

    const obtain = obtainWith(anonymous);

    const login = Effect.fn("WebSessionOwner.login")(function* (
      approve: PairingApprover,
      onRefusal: RefusalPolicy
    ) {
      if (Option.isSome(yield* custody.storedIgnoringGate)) {
        return yield* SessionFailure.make({ reason: "AlreadySignedIn" });
      }

      return yield* adopt(obtain({ approve, onRefusal }));
    });

    const endIfCurrent = (
      session: AtomRegistry.AtomRegistry
    ): Effect.Effect<SessionState, SessionFailure> =>
      Effect.flatMap(settle(session), (isSettled) =>
        isSettled ? projectedSession(registry) : Effect.fail(unavailable())
      ).pipe(Effect.withSpan("WebSessionOwner.endIfCurrent"));

    const settleCurrent = Effect.flatMap(registry.current, endIfCurrent);

    const { erase, renew } = sensitiveActions({
      custody,
      clients,
      obtain,
      revokeAbandoned,
      settleStored: Effect.asVoid(settleCurrent),
      projectErased: registry.projectErased,
      currentSession: registry.current,
      whilePaused: registry.whilePaused,
      leavePause,
    });

    return WebSessionOwner.of({
      login,
      logout: makeLogout(custody, registry, revoke),
      state: makeState(custody, registry, loadUser),
      resume: makeResume(custody, loadUser),
      endIfCurrent,
      readConsent: makeReadConsent(standing, endIfCurrent),
      withdraw: makeWithdraw(standing),
      erase,
      renew,
      writeIfCurrent: registry.writeIfCurrent,
      whileCurrent: registry.whileCurrent,
      registry: registry.current,
      registries: registry.changes,
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
