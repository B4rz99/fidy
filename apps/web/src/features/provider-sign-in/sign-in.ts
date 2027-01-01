import { type ProviderPairing, pairingProof, whenAdmitted } from "@/browser/pairing-proof";
import { PairingSettlement, settlePairing } from "@/browser/pairing-redemption";
import { authenticationEndedEvent } from "@/session/authentication-channel";
import { Cause, Data, Effect, Option, type Redacted, Schema } from "effect";
import { HttpClientError } from "effect/http";
import type { Atom } from "effect/reactivity";
import {
  type AuthenticationProvider,
  type BackupRecoveryCode,
  OAuthConsentWithdrawn,
  OAuthInvalid,
  type OAuthReviewChoice,
  ProviderLinkConflict,
  ProviderLinkStale,
  ProviderRequestLimited,
  type StartProviderAuthentication,
  type WebAuthClient,
  type WebAuthSuccess,
} from "@/transport/client";
import {
  type ProviderEndpoints,
  type ProviderPopup,
  awaitProviderVerification,
  closeProviderPopup,
  providerEndpoints,
} from "./popup";

export type ProviderPurpose = Data.TaggedEnum<{
  Account: Readonly<{ intent: "login" | "signup" }>;
  Link: {};
  Approval: Readonly<{ choice: OAuthReviewChoice }>;
}>;

export const ProviderPurpose = Data.taggedEnum<ProviderPurpose>();

export type ProviderGate = Data.TaggedEnum<{
  Open: {};
  Consent: Readonly<{
    disclosure: Option.Option<Readonly<{ revision: string; policyUrl: string }>>;
  }>;
}>;

export const ProviderGate = Data.taggedEnum<ProviderGate>();

export type ProviderIssue =
  | "popupBlocked"
  | "cancelled"
  | "refused"
  | "startRefused"
  | "consentWithdrawn"
  | "uncertain"
  | "owned"
  | "stale";

export const issueSeverity: Readonly<Record<ProviderIssue, "warning" | "error">> = {
  popupBlocked: "warning",
  cancelled: "warning",
  uncertain: "warning",
  stale: "error",
  refused: "error",
  startRefused: "error",
  consentWithdrawn: "error",
  owned: "error",
};

export type ProviderResult = Data.TaggedEnum<{
  Authenticated: {};
  Linked: {};
  AlreadyLinked: {};
  Connected: Readonly<{ callback: WebAuthSuccess<"oauthReview", "connect">["callback"] }>;
  ReviewUnavailable: {};
}>;

export const ProviderResult = Data.taggedEnum<ProviderResult>();

export type ProviderSignInState = Data.TaggedEnum<{
  Ready: Readonly<{ issue: Option.Option<ProviderIssue> }>;
  Pending: Readonly<{ provider: AuthenticationProvider }>;
  Disclosed: Readonly<{ code: Redacted.Redacted<BackupRecoveryCode> }>;
  Settled: Readonly<{ result: ProviderResult }>;
}>;

export const ProviderSignInState = Data.taggedEnum<ProviderSignInState>();

const initialState = ProviderSignInState.Ready({ issue: Option.none() });

const issueState = (issue: ProviderIssue): ProviderSignInState =>
  ProviderSignInState.Ready({ issue: Option.some(issue) });

const settledState = (result: ProviderResult): ProviderSignInState =>
  ProviderSignInState.Settled({ result });

type Client = WebAuthClient["Service"];

type StartPayload = typeof StartProviderAuthentication.Type;

type Attempt = {
  generation: number;
  active: boolean;
  finishing: boolean;
  purpose: Option.Option<ProviderPurpose>;
  provider: AuthenticationProvider;
  popup: Option.Option<ProviderPopup>;
  pairing: Option.Option<ProviderPairing>;
  current: ProviderSignInState;
};

type AttemptStart = Readonly<{
  provider: AuthenticationProvider;
  purpose: ProviderPurpose;
  revision: Option.Option<string>;
  popup: ProviderPopup;
}>;

export type ProviderSignInCommand = Data.TaggedEnum<{
  Start: AttemptStart & Readonly<{ generation: number }>;
  Acknowledge: Readonly<{ generation: number }>;
}>;

const ProviderSignInCommand = Data.taggedEnum<ProviderSignInCommand>();

type Owner = {
  attempt: Attempt;
  listeners: Set<() => void>;
  settled: (result: ProviderResult) => void;
  sessionIssued: Effect.Effect<boolean>;
};

const requireCurrentAttempt = (attempt: Attempt, generation: number): Effect.Effect<void> =>
  attempt.active && attempt.generation === generation ? Effect.void : Effect.interrupt;

const lostIssue = (purpose: Option.Option<ProviderPurpose>): ProviderIssue =>
  Option.exists(purpose, ProviderPurpose.$is("Approval")) ? "refused" : "uncertain";

const startPayload = (
  purpose: ProviderPurpose,
  pairing: ProviderPairing,
  revision: Option.Option<string>
): StartPayload => {
  const proof = pairingProof(pairing);
  const consentRevision = Option.getOrElse(revision, () => "");

  return ProviderPurpose.$match(purpose, {
    Account: ({ intent }): StartPayload =>
      intent === "signup" ? { ...proof, intent, consentRevision } : { ...proof, intent },
    Link: (): StartPayload => ({ ...proof, intent: "link" }),
    Approval: ({ choice }): StartPayload => ({
      ...proof,
      intent: "oauth",
      consentRevision,
      requestId: choice.requestId,
    }),
  });
};

type FinishInput = Readonly<{
  api: Client;
  sessionIssued: Effect.Effect<boolean>;
  provider: AuthenticationProvider;
  pairing: ProviderPairing;
}>;

const refusalState =
  (classify: (error: unknown) => ProviderSignInState) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<ProviderSignInState> =>
    Effect.logDebug(cause).pipe(
      Effect.as(
        Option.match(Cause.findErrorOption(cause), {
          onNone: () => issueState("uncertain"),
          onSome: classify,
        })
      )
    );

const approvalRefusal = (error: unknown): ProviderSignInState => {
  if (HttpClientError.isHttpClientError(error)) return issueState("uncertain");

  if (Schema.is(OAuthInvalid)(error)) return settledState(ProviderResult.ReviewUnavailable());

  return issueState(Schema.is(OAuthConsentWithdrawn)(error) ? "consentWithdrawn" : "refused");
};

const finishApproval = (
  { api, provider, pairing }: FinishInput,
  choice: OAuthReviewChoice
): Effect.Effect<ProviderSignInState> =>
  api.oauthReview
    .connect({ payload: { choice, provider: { provider, ...pairingProof(pairing) } } })
    .pipe(
      Effect.map(({ callback }) => settledState(ProviderResult.Connected({ callback }))),
      Effect.catchCause(refusalState(approvalRefusal))
    );

const linkRefusal = (error: unknown): ProviderSignInState => {
  if (HttpClientError.isHttpClientError(error) || Schema.isSchemaError(error)) {
    return issueState("uncertain");
  }

  if (Schema.is(ProviderLinkConflict)(error)) {
    return error.status === "owned"
      ? issueState("owned")
      : settledState(ProviderResult.AlreadyLinked());
  }

  return issueState(Schema.is(ProviderLinkStale)(error) ? "stale" : "refused");
};

const finishLink = ({
  api,
  provider,
  pairing,
}: FinishInput): Effect.Effect<ProviderSignInState> => {
  if (provider === "apple") return Effect.succeed(issueState("refused"));

  const { link, linkMicrosoft } = api.providerAuthentication;

  return (provider === "google" ? link : linkMicrosoft)({ payload: pairingProof(pairing) }).pipe(
    Effect.map(({ backupRecoveryCode }): ProviderSignInState =>
      ProviderSignInState.Disclosed({ code: backupRecoveryCode })
    ),
    Effect.catchCause(refusalState(linkRefusal))
  );
};

const redeem = ({
  api,
  pairing,
  sessionIssued,
}: Pick<FinishInput, "api" | "pairing" | "sessionIssued">): Effect.Effect<ProviderSignInState> =>
  settlePairing({ client: api, pairing, sessionIssued, approved: Effect.never }).pipe(
    Effect.map((settlement) =>
      PairingSettlement.$is("Authenticated")(settlement)
        ? settledState(ProviderResult.Authenticated())
        : issueState("uncertain")
    )
  );

const Invalid = Schema.Struct({ status: Schema.Literal("invalid") });

const completionDeclined = Schema.is(Schema.Union([Invalid, ProviderRequestLimited]));

const finishAccount = (input: FinishInput): Effect.Effect<ProviderSignInState> =>
  providerEndpoints({ client: input.api, provider: input.provider })
    .complete({ payload: pairingProof(input.pairing) })
    .pipe(
      whenAdmitted(input.pairing),
      Effect.flatMap((completion) =>
        completion.status === "approved"
          ? redeem(input)
          : Effect.succeed<ProviderSignInState>(
              ProviderSignInState.Disclosed({ code: completion.backupRecoveryCode })
            )
      ),
      Effect.catchCause(
        refusalState((error) => issueState(completionDeclined(error) ? "refused" : "uncertain"))
      )
    );

const finishAttempt = (
  purpose: ProviderPurpose,
  input: FinishInput
): Effect.Effect<ProviderSignInState> =>
  ProviderPurpose.$match(purpose, {
    Approval: ({ choice }) => finishApproval(input, choice),
    Link: () => finishLink(input),
    Account: () => finishAccount(input),
  });

const publishOwned = (owner: Owner, state: ProviderSignInState): void => {
  owner.attempt.current = state;
  owner.listeners.forEach((listener) => listener());
};

const fireSettled = (owner: Owner, result: ProviderResult): void => {
  try {
    owner.settled(result);
  } catch {
    return undefined;
  }
};

const publishCurrent = (owner: Owner, generation: number, state: ProviderSignInState): void => {
  if (!owner.attempt.active || owner.attempt.generation !== generation) return;

  publishOwned(owner, state);

  if (ProviderSignInState.$is("Settled")(state)) fireSettled(owner, state.result);
};

const retireAttempt = (owner: Owner): void => {
  owner.attempt.generation += 1;
  owner.attempt.finishing = false;
  owner.attempt.purpose = Option.none();
  owner.attempt.pairing = Option.none();
  Option.map(owner.attempt.popup, closeProviderPopup);
  owner.attempt.popup = Option.none();
};

const failureIssue = (
  { finishing, purpose }: Attempt,
  cause: Cause.Cause<unknown>
): ProviderIssue => {
  if (finishing) return lostIssue(purpose);

  const error = Cause.findErrorOption(cause);

  if (Option.contains(error, "cancelled")) return "cancelled";

  return Option.exists(purpose, ProviderPurpose.$is("Approval")) &&
    Option.exists(error, Schema.is(Invalid))
    ? "startRefused"
    : "refused";
};

const failAttempt =
  (owner: Owner, generation: number) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.sync(() =>
          publishCurrent(owner, generation, issueState(failureIssue(owner.attempt, cause)))
        );

type StartCommand = Data.TaggedEnum.Value<ProviderSignInCommand, "Start">;

const executeVerification = (
  input: Readonly<{
    attempt: Attempt;
    command: StartCommand;
    api: Client;
    pairing: ProviderPairing;
  }>
): Effect.Effect<
  void,
  "cancelled" | "rejected" | Effect.Error<ReturnType<ProviderEndpoints["start"]>>
> =>
  Effect.gen(function* () {
    const { attempt, command, api, pairing } = input;
    const endpoints = providerEndpoints({ client: api, provider: command.provider });

    const authorization = yield* endpoints.start({
      payload: startPayload(command.purpose, pairing, command.revision),
    });

    yield* requireCurrentAttempt(attempt, command.generation);

    if (command.popup.closed) return yield* Effect.fail("cancelled" as const);
    command.popup.location.replace(authorization.authorizationUrl);

    yield* awaitProviderVerification({ status: endpoints.status, pairing });
  });

const executeStart = ({
  owner,
  command,
  client,
}: Readonly<{ owner: Owner; command: StartCommand; client: WebAuthClient }>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { attempt, sessionIssued } = owner;
    const { generation, provider, purpose } = command;
    yield* requireCurrentAttempt(attempt, generation);
    const api = yield* client;

    const pairing = yield* api.browserLogin.startPairing();
    yield* requireCurrentAttempt(attempt, generation);
    attempt.pairing = Option.some(pairing);

    yield* executeVerification({ attempt, command, api, pairing });

    yield* requireCurrentAttempt(attempt, generation);
    closeProviderPopup(command.popup);
    attempt.finishing = true;

    const finished = yield* finishAttempt(purpose, { api, sessionIssued, provider, pairing });

    yield* Effect.sync(() => publishCurrent(owner, generation, finished));
  }).pipe(
    Effect.ensuring(Effect.sync(() => closeProviderPopup(command.popup))),
    Effect.tapCause(Effect.logDebug),
    Effect.catchCause(failAttempt(owner, command.generation))
  );

const executeAcknowledge = ({
  owner,
  generation,
  client,
}: Readonly<{ owner: Owner; generation: number; client: WebAuthClient }>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { attempt, sessionIssued } = owner;
    yield* requireCurrentAttempt(attempt, generation);

    if (Option.isNone(attempt.pairing)) return;

    const pairing = attempt.pairing.value;
    const api = yield* client;
    const redeemed = yield* redeem({ api, pairing, sessionIssued });

    yield* Effect.sync(() => publishCurrent(owner, generation, redeemed));
  }).pipe(Effect.tapCause(Effect.logDebug), Effect.catchCause(failAttempt(owner, generation)));

export type ProviderSignInOwner = Readonly<{
  atom: Atom.AtomResultFn<ProviderSignInCommand, void, never>;
  state: () => ProviderSignInState;
  subscribe: (listener: () => void) => () => void;
  active: () => boolean;
  begin: (input: AttemptStart) => Option.Option<ProviderSignInCommand>;
  popupBlocked: () => void;
  cancel: () => boolean;
  reset: () => boolean;
  acknowledge: () => Option.Option<ProviderSignInCommand>;
  mount: (interrupt: () => void) => () => void;
}>;

const beginAttempt = (owner: Owner, input: AttemptStart): Option.Option<ProviderSignInCommand> => {
  const attempt = owner.attempt;

  if (!attempt.active || !ProviderSignInState.$is("Ready")(attempt.current)) {
    closeProviderPopup(input.popup);

    return Option.none();
  }

  retireAttempt(owner);
  attempt.provider = input.provider;
  attempt.purpose = Option.some(input.purpose);
  attempt.popup = Option.some(input.popup);

  publishOwned(owner, ProviderSignInState.Pending({ provider: input.provider }));

  return Option.some(ProviderSignInCommand.Start({ ...input, generation: attempt.generation }));
};

const cancelAttempt = (owner: Owner): boolean => {
  const attempt = owner.attempt;

  if (!attempt.active || !ProviderSignInState.$is("Pending")(attempt.current)) return false;

  const issue = attempt.finishing ? lostIssue(attempt.purpose) : "cancelled";

  retireAttempt(owner);
  publishOwned(owner, issueState(issue));

  return true;
};

const resetAttempt = (owner: Owner): boolean => {
  const attempt = owner.attempt;
  const busy = ProviderSignInState.$is("Pending")(attempt.current);

  retireAttempt(owner);

  if (attempt.active) publishOwned(owner, initialState);

  return busy;
};

const acknowledgeAttempt = (owner: Owner): Option.Option<ProviderSignInCommand> => {
  const attempt = owner.attempt;

  if (!attempt.active || !ProviderSignInState.$is("Disclosed")(attempt.current)) {
    return Option.none();
  }

  if (Option.exists(attempt.purpose, ProviderPurpose.$is("Link"))) {
    retireAttempt(owner);
    publishCurrent(owner, attempt.generation, settledState(ProviderResult.Linked()));

    return Option.none();
  }

  publishOwned(owner, ProviderSignInState.Pending({ provider: attempt.provider }));

  return Option.some(ProviderSignInCommand.Acknowledge({ generation: attempt.generation }));
};

const publishPopupBlocked = (owner: Owner): void => {
  if (!owner.attempt.active || !ProviderSignInState.$is("Ready")(owner.attempt.current)) return;

  publishOwned(owner, issueState("popupBlocked"));
};

const mountOwner = (owner: Owner, interrupt: () => void): (() => void) => {
  const retire = (): void => {
    if (!owner.attempt.active) return;

    owner.attempt.active = false;
    retireAttempt(owner);
    interrupt();
  };

  owner.attempt.active = true;
  window.addEventListener("pagehide", retire);
  window.addEventListener(authenticationEndedEvent, retire);

  return (): void => {
    window.removeEventListener("pagehide", retire);
    window.removeEventListener(authenticationEndedEvent, retire);
    retire();
  };
};

export const openProviderSignIn = ({
  client,
  onSettled,
  sessionIssued,
}: Readonly<{
  client: WebAuthClient;
  onSettled: (result: ProviderResult) => void;
  sessionIssued: Effect.Effect<boolean>;
}>): ProviderSignInOwner => {
  const attempt: Attempt = {
    generation: 0,
    active: false,
    finishing: false,
    purpose: Option.none(),
    provider: "google",
    popup: Option.none(),
    pairing: Option.none(),
    current: initialState,
  };

  const owner: Owner = { attempt, listeners: new Set(), settled: onSettled, sessionIssued };

  const atom = client.runtime.fn<ProviderSignInCommand>()(
    (issued) =>
      ProviderSignInCommand.$match(issued, {
        Start: (command) => executeStart({ owner, command, client }),
        Acknowledge: ({ generation }) => executeAcknowledge({ owner, generation, client }),
      }),
    { concurrent: false }
  );

  return {
    atom,
    state: () => attempt.current,
    subscribe: (listener) => {
      owner.listeners.add(listener);

      return () => {
        owner.listeners.delete(listener);
      };
    },
    active: () => attempt.active,
    begin: (input) => beginAttempt(owner, input),
    popupBlocked: () => publishPopupBlocked(owner),
    cancel: () => cancelAttempt(owner),
    reset: () => resetAttempt(owner),
    acknowledge: () => acknowledgeAttempt(owner),
    mount: (interrupt) => mountOwner(owner, interrupt),
  };
};
