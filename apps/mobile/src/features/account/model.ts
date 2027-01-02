import type { SessionUser } from "@fidy/server/client";
import { Context, Effect, Fiber, FiberHandle, Layer, Option, Predicate, Stream } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import {
  ExternalPage,
  type Provider,
  type ProviderSurfaces,
  SignsInWithApple,
  StartingWhatsApp,
  Waiting,
  type WhatsApp,
} from "@/features/authentication/contract";
import {
  AuthenticationModel,
  openWhatsApp,
  whatsAppApprover,
} from "@/features/authentication/model";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Inicio } from "@/navigation/routes";
import type { ActionFailure, SessionFailure } from "@/session/contract";
import { BearerCustody } from "@/session/custody";
import type { FreshLogin } from "@/session/fresh-login";
import {
  WebSessionOwner,
  accountErasedAtom,
  isUserUnavailable,
  pausedAtom,
  signedIn,
  userRegistryAtom,
} from "@/session/owner";
import { type SharedRun, sharingRuns } from "@/session/shared-run";
import { failureDiagnostic } from "@/transport/diagnostics";
import {
  type AccountLogin,
  type AccountState,
  type AccountUser,
  type AccountWindow,
  type AttemptFailure,
  type Consent,
  type LoginStep,
  type Part,
  SendingAction,
  type SensitiveAction,
  isBusy,
  isGranted,
  isSending,
  supportEmail,
} from "./contract";
import {
  type AccountRecord,
  type Attempt,
  type UpdateAccount,
  accountAtom,
  accountRecordAtom,
  attemptAtom,
  nothingAsked,
} from "./state";

export { accountAtom } from "./state";

export type ChosenLogin =
  | Readonly<{ method: Provider; surfaces: ProviderSurfaces }>
  | Readonly<{ method: "whatsapp"; whatsapp: WhatsApp["Service"] }>;

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  custody: BearerCustody["Service"];
  authentication: AuthenticationModel["Service"];
  navigator: Navigator["Service"];
  pages: ExternalPage["Service"];
  signsInWithApple: boolean;
  user: SharedRun<Registry, void, never>;
  consent: SharedRun<Registry, void, never>;
  attempt: FiberHandle.FiberHandle;
}>;

const write = ({ owner }: Deps, registry: Registry, update: UpdateAccount): Effect.Effect<void> =>
  owner.writeIfCurrent(registry, accountRecordAtom, update);

const change = (deps: Deps, update: UpdateAccount): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) => write(deps, registry, update));

const isPausedIn = (registry: Registry): boolean => Option.isSome(registry.get(pausedAtom));

const attemptIn = (userRegistry: Registry, change: Partial<Attempt>): Effect.Effect<void> =>
  Effect.sync(() => userRegistry.set(attemptAtom, change));

const loginsOf = (
  { logins: { providers, whatsapp } }: SessionUser,
  signsInWithApple: boolean
): ReadonlyArray<AccountLogin> => [
  ...providers.map(({ provider, contactEmail }) => ({
    method: provider,
    contact: Option.fromNullOr(contactEmail),
    usable: signsInWithApple || provider !== "apple",
  })),
  ...Option.toArray(Option.fromNullOr(whatsapp)).map(({ phoneNumber }) => ({
    method: "whatsapp" as const,
    contact: Option.fromNullOr(phoneNumber),
    usable: true,
  })),
];

const readUser = ({ owner, signsInWithApple }: Deps): Effect.Effect<AccountUser, SessionFailure> =>
  Effect.map(
    owner.readConsent((client) => client.user()),
    (user) => ({
      createdAt: user.createdAt,
      trialEndsAt: user.trialEndsAt,
      logins: loginsOf(user, signsInWithApple),
    })
  );

const isCurrent = ({ owner }: Deps, registry: Registry): Effect.Effect<boolean> =>
  Effect.map(owner.registry, (current) => current === registry);

const readConsent = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry
): Effect.fn.Return<Consent, SessionFailure> {
  const { owner } = deps;
  const standing = yield* owner.readConsent((client) => client.status());
  const { authorization } = yield* owner.readConsent((client) => client.authorization());

  if (
    standing.status === "Revoked" &&
    (yield* isCurrent(deps, registry)) &&
    Option.isSome(signedIn(registry))
  ) {
    yield* owner.endIfCurrent(registry);
  }

  return {
    decisionReference:
      standing.status === "Granted" ? Option.some(standing.decisionReference) : Option.none(),
    authorization: Option.fromNullOr(authorization),
  };
});

const load = <A>({
  read,
  show,
}: Readonly<{
  read: Effect.Effect<A, SessionFailure>;
  show: (update: (part: Part<A>) => Partial<Part<A>>) => Effect.Effect<void>;
}>): Effect.Effect<void> =>
  show(({ loading }) => ({
    loading: loading === "Failed" || loading === "Retrying" ? "Retrying" : "Loading",
  })).pipe(
    Effect.andThen(read),
    Effect.matchEffect({
      onSuccess: (value) => show(() => ({ loading: "Ready", value: Option.some(value) })),
      onFailure: () => show(() => ({ loading: "Failed" })),
    })
  );

const loadUser = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  deps.user(
    registry,
    load({
      read: readUser(deps),
      show: (update) =>
        write(deps, registry, ({ user }) => ({ user: { ...user, ...update(user) } })),
    })
  );

const showConsent = (
  { consent, withdrawal }: AccountRecord,
  update: (part: AccountRecord["consent"]) => Partial<AccountRecord["consent"]>
): Partial<AccountRecord> => {
  const shown = { ...consent, ...update(consent) };

  const isStillGranted = shown.loading === "Ready" && isGranted(shown);

  return {
    consent: shown,
    withdrawal: withdrawal === "Unknown" && isStillGranted ? "Failed" : withdrawal,
  };
};

const loadConsent = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  deps.consent(
    registry,
    load({
      read: readConsent(deps, registry),
      show: (update) => write(deps, registry, (record) => showConsent(record, update)),
    })
  );

const showsUser: ReadonlySet<AppRoute["_tag"]> = new Set([
  "ajustes",
  "tu-cuenta",
  "eliminar-cuenta",
]);

const showsConsent: ReadonlySet<AppRoute["_tag"]> = new Set(["ajustes", "privacidad"]);

const shownBy = (
  registry: Registry,
  route: AppRoute["_tag"]
): Record<"user" | "consent", boolean> => {
  const isPaused = isPausedIn(registry);
  const isSignedIn = Option.isSome(signedIn(registry));

  return {
    user: isPaused || (isSignedIn && showsUser.has(route)),
    consent: isPaused || (isSignedIn && showsConsent.has(route)),
  };
};

const loadShown = Effect.fnUntraced(function* (
  deps: Deps,
  isNeeded: (part: Part<unknown>) => boolean
) {
  const registry = yield* deps.owner.registry;

  if (isUserUnavailable(registry)) {
    return yield* write(deps, registry, ({ user, consent }) => ({
      user: { ...user, loading: "Failed" },
      consent: { ...consent, loading: "Failed" },
    }));
  }

  const shown = shownBy(registry, (yield* deps.navigator.current)._tag);
  const { user, consent } = registry.get(accountRecordAtom);

  yield* Effect.all(
    [
      shown.user && isNeeded(user) ? loadUser(deps, registry) : Effect.void,
      shown.consent && isNeeded(consent) ? loadConsent(deps, registry) : Effect.void,
    ],
    { concurrency: 2, discard: true }
  );
});

const ensureLoadedWith = (deps: Deps): Effect.Effect<void> =>
  loadShown(deps, ({ loading }) => loading !== "Ready").pipe(
    Effect.withSpan("AccountModel.ensureLoaded")
  );

const refreshWith = Effect.fn("AccountModel.refresh")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  if (isUserUnavailable(registry) || isPausedIn(registry)) {
    yield* deps.owner.state;
  }

  yield* loadShown(deps, () => true);
});

const keepsWindow = (state: AccountState, asked: Option.Option<AccountWindow>): boolean =>
  isSending(state) &&
  (Option.contains(asked, "renew") ||
    Option.exists(state.login, ({ action }) => action === "Renew"));

const cancelWith = Effect.fn("AccountModel.cancel")(function* (deps: Deps) {
  const state = (yield* deps.owner.registry).get(accountAtom);

  if (isSending(state)) return;

  const clear = FiberHandle.clear(deps.attempt);

  yield* Option.isSome(state.login) ? clear : Effect.forkDetach(clear, { startImmediately: true });
});

const isOutcomeInView = Effect.fnUntraced(function* (
  { custody, navigator }: Deps,
  registry: Registry
) {
  const { window } = registry.get(accountRecordAtom);
  const isPaused = isPausedIn(registry);

  const isBehindWindow =
    Option.contains(window, "authorization") || Option.contains(window, "withdraw");

  const isAway = yield* custody.isAway;
  const route = (yield* navigator.current)._tag;

  return (
    !isAway && !isBehindWindow && (isPaused || showsUser.has(route) || showsConsent.has(route))
  );
});

const lookWith = Effect.fn("AccountModel.look")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const userRegistry = registry.get(userRegistryAtom);

  if (yield* isOutcomeInView(deps, registry)) yield* attemptIn(userRegistry, { isSeen: true });
});

const showWindow = Effect.fnUntraced(function* (deps: Deps, window: Option.Option<AccountWindow>) {
  const userRegistry = (yield* deps.owner.registry).get(userRegistryAtom);

  yield* cancelWith(deps);
  yield* change(deps, () => ({ ...nothingAsked, window }));

  if (userRegistry.get(attemptAtom).isSeen) {
    yield* attemptIn(userRegistry, { failure: Option.none(), isSeen: false });
  }

  yield* lookWith(deps);
});

const openWindowWith = Effect.fn("AccountModel.openWindow")(function* (
  deps: Deps,
  window: Option.Option<AccountWindow>
) {
  const registry = yield* deps.owner.registry;

  if (!keepsWindow(registry.get(accountAtom), window)) yield* showWindow(deps, window);
});

const leaveWith = (deps: Deps): Effect.Effect<void> =>
  showWindow(deps, Option.none()).pipe(Effect.withSpan("AccountModel.leave"));

const followRouteWith = (deps: Deps): Effect.Effect<void> =>
  leaveWith(deps).pipe(
    Effect.andThen(loadShown(deps, () => true)),
    Effect.withSpan("AccountModel.followRoute")
  );

const sendWithdrawal = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const reference = Option.flatMap(
    registry.get(accountRecordAtom).consent.value,
    ({ decisionReference }) => decisionReference
  );

  if (Option.isNone(reference)) {
    return yield* write(deps, registry, () => ({ withdrawal: "Failed" }));
  }

  yield* deps.owner
    .withdraw(reference.value)
    .pipe(
      Effect.catch(({ reason }) =>
        write(deps, registry, () => ({ withdrawal: reason === "Unknown" ? "Unknown" : "Failed" }))
      )
    );
});

const withdrawWith = Effect.fn("AccountModel.withdraw")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const state = registry.get(accountAtom);

  if (!Option.contains(state.window, "withdraw") || isBusy(state)) return;

  yield* write(deps, registry, () => ({ ...nothingAsked, withdrawal: "Sending" }));
  yield* sendWithdrawal(deps, registry);
});

const retryWithdrawalWith = Effect.fn("AccountModel.retryWithdrawal")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const { withdrawal } = registry.get(accountRecordAtom);

  if (withdrawal !== "Failed" && withdrawal !== "Unknown") return;

  yield* cancelWith(deps);

  if (!(yield* isCurrent(deps, registry)) || isBusy(registry.get(accountAtom))) return;

  yield* write(deps, registry, () => ({ withdrawal: "Sending" }));
  yield* loadConsent(deps, registry);

  if (yield* isCurrent(deps, registry)) yield* sendWithdrawal(deps, registry);
});

type Asked = Readonly<{
  action: SensitiveAction;
  chosen: ChosenLogin;
  act: (login: FreshLogin) => Effect.Effect<void, SessionFailure | ActionFailure>;
}>;

const answered = (userRegistry: Registry, action: SensitiveAction): Effect.Effect<void> =>
  Effect.suspend(() =>
    attemptIn(userRegistry, {
      unanswered: userRegistry.get(attemptAtom).unanswered.filter((each) => each !== action),
    })
  );

const forgetRenewal = (userRegistry: Registry): Effect.Effect<void> =>
  Effect.suspend(() =>
    attemptIn(userRegistry, {
      failure: Option.filter(
        userRegistry.get(attemptAtom).failure,
        ({ action }) => action !== "Renew"
      ),
    })
  ).pipe(Effect.andThen(answered(userRegistry, "Renew")));

const settleUnanswered = Effect.fnUntraced(function* (
  deps: Deps,
  userRegistry: Registry,
  failed: AttemptFailure
) {
  if (failed.reason === "Unknown") {
    yield* attemptIn(userRegistry, {
      unanswered: [...userRegistry.get(attemptAtom).unanswered, failed.action],
    });

    return failed;
  }

  const current = yield* deps.owner.registry;

  if (
    current.get(userRegistryAtom) !== userRegistry ||
    !userRegistry.get(attemptAtom).unanswered.includes(failed.action)
  ) {
    return failed;
  }

  const isAnswered = yield* Effect.isSuccess(deps.owner.readConsent((client) => client.status()));

  if (!isAnswered) return { ...failed, reason: "Unknown" as const };

  yield* answered(userRegistry, failed.action);

  if (isPausedIn(yield* deps.owner.registry)) yield* deps.owner.state;

  return failed;
});

const tellFailure = Effect.fnUntraced(function* (
  deps: Deps,
  userRegistry: Registry,
  failed: AttemptFailure
) {
  const failure = yield* settleUnanswered(deps, userRegistry, failed);
  const registry = yield* deps.owner.registry;

  if (failure.action === "Renew" && !isPausedIn(registry)) {
    return yield* forgetRenewal(userRegistry);
  }

  yield* attemptIn(userRegistry, {
    failure: Option.some(failure),
    isSeen: yield* isOutcomeInView(deps, registry),
  });
});

const attemptWith = Effect.fnUntraced(function* (deps: Deps, { action, chosen, act }: Asked) {
  const userRegistry = (yield* deps.owner.registry).get(userRegistryAtom);

  const show = (step: LoginStep): Effect.Effect<void> =>
    attemptIn(userRegistry, { login: Option.some({ action, step }) });

  const end = Effect.suspend(() =>
    attemptIn(userRegistry, {
      login: Option.filter(userRegistry.get(attemptAtom).login, (login) => login.action !== action),
    })
  );

  const onSending = show(SendingAction.make({}));
  const { method } = chosen;

  const login: FreshLogin =
    chosen.method === "whatsapp"
      ? {
          approve: whatsAppApprover({ whatsapp: chosen.whatsapp, show }),
          onRefusal: "askAgain",
          onSending,
        }
      : {
          approve: deps.authentication.approveLogin(chosen.method, chosen.surfaces),
          onRefusal: "final",
          onSending,
        };

  yield* attemptIn(userRegistry, { failure: Option.none(), isSeen: false });
  yield* show(
    method === "whatsapp"
      ? StartingWhatsApp.make({})
      : Waiting.make({ provider: method, intent: "login" })
  );

  const attempt = yield* act(login).pipe(
    Effect.catch(({ reason }) =>
      reason === "ApprovalCancelled"
        ? Effect.void
        : tellFailure(deps, userRegistry, { action, method, reason })
    ),
    Effect.ensuring(end),
    (running) => FiberHandle.run(deps.attempt, running)
  );

  yield* Fiber.await(attempt);
});

const canAct = (
  state: AccountState,
  { action, method }: Readonly<{ action: SensitiveAction; method: ChosenLogin["method"] }>
): boolean =>
  state.ticked &&
  !isBusy(state) &&
  Option.exists(state.user.value, ({ logins }) =>
    logins.some((each) => each.usable && each.method === method)
  ) &&
  (action === "Renew" ? Option.contains(state.window, "renew") : Option.isNone(state.window));

const eraseWith = Effect.fn("AccountModel.erase")(function* (deps: Deps, chosen: ChosenLogin) {
  const registry = yield* deps.owner.registry;

  if (!canAct(registry.get(accountAtom), { action: "Erase", method: chosen.method })) return;

  yield* attemptWith(deps, { action: "Erase", chosen, act: deps.owner.erase });
});

const renewWith = Effect.fn("AccountModel.renew")(function* (deps: Deps, chosen: ChosenLogin) {
  const registry = yield* deps.owner.registry;
  const state = registry.get(accountAtom);
  const paused = registry.get(pausedAtom);
  const read = Option.flatMap(state.consent.value, ({ authorization }) => authorization);

  if (
    !canAct(state, { action: "Renew", method: chosen.method }) ||
    Option.isNone(paused) ||
    Option.isNone(read)
  ) {
    return;
  }

  yield* attemptWith(deps, {
    action: "Renew",
    chosen,
    act: (login) =>
      deps.owner.renew(login, {
        withdrawalReference: paused.value.withdrawal,
        authorizationReference: read.value.reference,
        disclosureSha256: read.value.disclosure.contentSha256,
      }),
  });
});

const reopenWhatsAppWith = Effect.fn("AccountModel.reopenWhatsApp")(function* (
  deps: Deps,
  whatsapp: WhatsApp["Service"]
) {
  const { login } = (yield* deps.owner.registry).get(accountAtom);

  if (Option.isSome(login) && Predicate.isTagged(login.value.step, "WaitingForWhatsApp")) {
    yield* openWhatsApp({ whatsapp, publicCode: login.value.step.publicCode });
  }
});

const openPage = ({ pages }: Deps, url: string): Effect.Effect<void> =>
  pages
    .open(url)
    .pipe(
      Effect.catch((failure) =>
        Effect.logWarning("The policy or the mail did not open", failureDiagnostic(failure))
      )
    );

const openPolicyWith = Effect.fn("AccountModel.openPolicy")(function* (deps: Deps) {
  const { consent } = (yield* deps.owner.registry).get(accountRecordAtom);
  const read = Option.flatMap(consent.value, ({ authorization }) => authorization);

  if (Option.isSome(read)) yield* openPage(deps, read.value.disclosure.policy.publicUrl);
});

const followSessionWith = Effect.fnUntraced(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const isSignedIn = Option.isSome(signedIn(registry));
  const isPaused = isPausedIn(registry);
  const userRegistry = registry.get(userRegistryAtom);

  yield* Effect.all([cancelWith(deps), isSignedIn ? Effect.void : ensureLoadedWith(deps)], {
    concurrency: 2,
    discard: true,
  });

  if (!isPaused) yield* forgetRenewal(userRegistry);
});

export class AccountModel extends Context.Service<
  AccountModel,
  {
    readonly state: Effect.Effect<AccountState>;
    readonly ensureLoaded: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
    readonly followRoute: Effect.Effect<void>;
    readonly returnToApp: Effect.Effect<void>;
    readonly leave: Effect.Effect<void>;
    readonly openWindow: (window: Option.Option<AccountWindow>) => Effect.Effect<void>;
    readonly tick: (ticked: boolean) => Effect.Effect<void>;
    readonly withdraw: Effect.Effect<void>;
    readonly retryWithdrawal: Effect.Effect<void>;
    readonly hideWithdrawalFailure: Effect.Effect<void>;
    readonly erase: (login: ChosenLogin) => Effect.Effect<void>;
    readonly renew: (login: ChosenLogin) => Effect.Effect<void>;
    readonly reopenWhatsApp: (whatsapp: WhatsApp["Service"]) => Effect.Effect<void>;
    readonly cancel: Effect.Effect<void>;
    readonly acknowledgeErasure: Effect.Effect<void>;
    readonly openPolicy: Effect.Effect<void>;
    readonly writeToFidy: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/account/model/AccountModel") {
  static readonly make = Effect.gen(function* () {
    const deps: Deps = {
      owner: yield* WebSessionOwner,
      custody: yield* BearerCustody,
      authentication: yield* AuthenticationModel,
      navigator: yield* Navigator,
      pages: yield* ExternalPage,
      signsInWithApple: yield* SignsInWithApple,
      user: yield* sharingRuns<Registry, void, never>(),
      consent: yield* sharingRuns<Registry, void, never>(),
      attempt: yield* FiberHandle.make(),
    };

    yield* deps.owner.registries.pipe(
      Stream.runForEach(() => followSessionWith(deps)),
      Effect.forkScoped
    );

    return AccountModel.of({
      state: deps.owner.registry.pipe(
        Effect.map((registry) => registry.get(accountAtom)),
        Effect.withSpan("AccountModel.state")
      ),
      ensureLoaded: ensureLoadedWith(deps),
      refresh: refreshWith(deps),
      followRoute: followRouteWith(deps),
      returnToApp: lookWith(deps),
      leave: leaveWith(deps),
      openWindow: (window) => openWindowWith(deps, window),
      tick: (ticked) => change(deps, () => ({ ticked })).pipe(Effect.withSpan("AccountModel.tick")),
      withdraw: withdrawWith(deps),
      retryWithdrawal: retryWithdrawalWith(deps),
      hideWithdrawalFailure: change(deps, ({ withdrawal }) => ({
        withdrawal: withdrawal === "Sending" ? withdrawal : "Idle",
      })).pipe(Effect.withSpan("AccountModel.hideWithdrawalFailure")),
      erase: (login) => eraseWith(deps, login),
      renew: (login) => renewWith(deps, login),
      reopenWhatsApp: (whatsapp) => reopenWhatsAppWith(deps, whatsapp),
      cancel: cancelWith(deps),
      acknowledgeErasure: Effect.flatMap(deps.owner.registry, (registry) =>
        deps.owner.writeIfCurrent(registry, accountErasedAtom, false)
      ).pipe(
        Effect.andThen(deps.navigator.observe(Inicio.make({}))),
        Effect.withSpan("AccountModel.acknowledgeErasure")
      ),
      openPolicy: openPolicyWith(deps),
      writeToFidy: openPage(deps, `mailto:${supportEmail}`).pipe(
        Effect.withSpan("AccountModel.writeToFidy")
      ),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
