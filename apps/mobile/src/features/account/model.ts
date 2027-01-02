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
  isGranted,
  isSending,
  supportEmail,
} from "./contract";
import {
  type AccountRecord,
  type UpdateAccount,
  accountAtom,
  accountRecordAtom,
  failureArrivedAtom,
  nothingAsked,
  unansweredActionAtom,
} from "./state";

export { accountAtom, accountRecordAtom } from "./state";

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
  const isPaused = Option.isSome(registry.get(pausedAtom));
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

  if (isUserUnavailable(registry) || Option.isSome(registry.get(pausedAtom))) {
    yield* deps.owner.state;
  }

  yield* loadShown(deps, () => true);
});

const keepsWindow = (record: AccountRecord, asked: Option.Option<AccountWindow>): boolean =>
  isSending(record) &&
  (Option.contains(asked, "renew") ||
    Option.exists(record.login, ({ action }) => action === "Renew"));

const cancelWith = Effect.fn("AccountModel.cancel")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  if (!isSending(registry.get(accountRecordAtom))) yield* FiberHandle.clear(deps.attempt);
});

const openWindowWith = Effect.fn("AccountModel.openWindow")(function* (
  deps: Deps,
  window: Option.Option<AccountWindow>
) {
  const registry = yield* deps.owner.registry;

  if (keepsWindow(registry.get(accountRecordAtom), window)) return;

  yield* cancelWith(deps);
  yield* change(deps, () => ({ ...nothingAsked, window }));
});

const showsFailure = Effect.fnUntraced(function* ({ navigator }: Deps, registry: Registry) {
  const route = (yield* navigator.current)._tag;

  return Option.isSome(registry.get(pausedAtom)) || showsUser.has(route) || showsConsent.has(route);
});

const forget = Effect.fnUntraced(function* (deps: Deps, keepsFailure: boolean) {
  const registry = yield* deps.owner.registry;

  yield* cancelWith(deps);
  yield* write(deps, registry, ({ failure }) => ({
    ...nothingAsked,
    failure: keepsFailure ? failure : Option.none(),
  }));
});

const leaveWith = Effect.fn("AccountModel.leave")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  yield* forget(deps, registry.get(failureArrivedAtom) === "Elsewhere");
});

const followRouteWith = Effect.fn("AccountModel.followRoute")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  yield* leaveWith(deps);

  if ((yield* isCurrent(deps, registry)) && (yield* showsFailure(deps, registry))) {
    yield* deps.owner.writeIfCurrent(registry, failureArrivedAtom, "InView");
  }

  yield* loadShown(deps, () => true);
});

const returnToAppWith = Effect.fn("AccountModel.returnToApp")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  const isUnseen = registry.get(failureArrivedAtom) !== "InView";
  const isPaused = Option.isSome(registry.get(pausedAtom));

  yield* forget(deps, isUnseen);
  yield* deps.owner.writeIfCurrent(
    registry,
    failureArrivedAtom,
    isUnseen && !isPaused ? "Elsewhere" : "InView"
  );
});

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
  const { window, withdrawal } = registry.get(accountRecordAtom);

  if (!Option.contains(window, "withdraw") || withdrawal === "Sending") return;

  yield* write(deps, registry, () => ({ ...nothingAsked, withdrawal: "Sending" }));
  yield* sendWithdrawal(deps, registry);
});

const retryWithdrawalWith = Effect.fn("AccountModel.retryWithdrawal")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const { withdrawal } = registry.get(accountRecordAtom);

  if (withdrawal !== "Failed" && withdrawal !== "Unknown") return;

  yield* write(deps, registry, () => ({ withdrawal: "Sending" }));
  yield* loadConsent(deps, registry);

  if (yield* isCurrent(deps, registry)) yield* sendWithdrawal(deps, registry);
});

type Attempt = Readonly<{
  action: SensitiveAction;
  chosen: ChosenLogin;
  act: (login: FreshLogin) => Effect.Effect<void, SessionFailure | ActionFailure>;
}>;

const settleUnanswered = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  failed: AttemptFailure
) {
  const remember = (action: Option.Option<SensitiveAction>): Effect.Effect<void> =>
    deps.owner.writeIfCurrent(registry, unansweredActionAtom, action);

  if (failed.reason === "Unknown") {
    yield* remember(Option.some(failed.action));

    return failed;
  }

  if (
    !(yield* isCurrent(deps, registry)) ||
    !Option.contains(registry.get(unansweredActionAtom), failed.action)
  ) {
    return failed;
  }

  const isAnswered = yield* Effect.isSuccess(deps.owner.readConsent((client) => client.status()));

  if (!isAnswered) return { ...failed, reason: "Unknown" as const };

  yield* remember(Option.none());

  if ((yield* isCurrent(deps, registry)) && Option.isSome(registry.get(pausedAtom))) {
    yield* deps.owner.state;
  }

  return failed;
});

const attemptWith = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { action, chosen, act }: Attempt
) {
  const show = (step: LoginStep): Effect.Effect<void> =>
    write(deps, registry, () => ({ login: Option.some({ action, step }) }));

  const onSending = show(SendingAction.make({}));

  const showFailure = Effect.fnUntraced(function* (failure: AttemptFailure) {
    if (!(yield* isCurrent(deps, registry))) return;

    const shownHere = (yield* deps.custody.isAway) ? "WhileAway" : "InView";

    yield* deps.owner.writeIfCurrent(
      registry,
      failureArrivedAtom,
      (yield* showsFailure(deps, registry)) ? shownHere : "Elsewhere"
    );
    yield* write(deps, registry, () => ({ failure: Option.some(failure) }));
  });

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

  yield* write(deps, registry, () => ({ failure: Option.none() }));
  yield* show(
    method === "whatsapp"
      ? StartingWhatsApp.make({})
      : Waiting.make({ provider: method, intent: "login" })
  );

  const attempt = yield* act(login).pipe(
    Effect.catch(({ reason }) =>
      reason === "ApprovalCancelled"
        ? Effect.void
        : settleUnanswered(deps, registry, { action, method, reason }).pipe(
            Effect.flatMap(showFailure)
          )
    ),
    Effect.ensuring(write(deps, registry, () => ({ login: Option.none() }))),
    (running) => FiberHandle.run(deps.attempt, running)
  );

  yield* Fiber.await(attempt);
});

const canAct = (
  { user, ticked, login, window, withdrawal }: AccountRecord,
  { action, method }: Readonly<{ action: SensitiveAction; method: ChosenLogin["method"] }>
): boolean =>
  ticked &&
  Option.isNone(login) &&
  withdrawal !== "Sending" &&
  Option.exists(user.value, ({ logins }) =>
    logins.some((each) => each.usable && each.method === method)
  ) &&
  (action === "Renew" ? Option.contains(window, "renew") : Option.isNone(window));

const eraseWith = Effect.fn("AccountModel.erase")(function* (deps: Deps, chosen: ChosenLogin) {
  const registry = yield* deps.owner.registry;

  if (!canAct(registry.get(accountRecordAtom), { action: "Erase", method: chosen.method })) return;

  yield* attemptWith(deps, registry, { action: "Erase", chosen, act: deps.owner.erase });
});

const renewWith = Effect.fn("AccountModel.renew")(function* (deps: Deps, chosen: ChosenLogin) {
  const registry = yield* deps.owner.registry;
  const record = registry.get(accountRecordAtom);
  const paused = registry.get(pausedAtom);
  const read = Option.flatMap(record.consent.value, ({ authorization }) => authorization);

  if (
    !canAct(record, { action: "Renew", method: chosen.method }) ||
    Option.isNone(paused) ||
    Option.isNone(read)
  ) {
    return;
  }

  yield* attemptWith(deps, registry, {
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
  const { login } = (yield* deps.owner.registry).get(accountRecordAtom);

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

  yield* Effect.all([cancelWith(deps), isSignedIn ? Effect.void : ensureLoadedWith(deps)], {
    concurrency: 2,
    discard: true,
  });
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
      returnToApp: returnToAppWith(deps),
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
