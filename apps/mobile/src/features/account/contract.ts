import {
  GrantedProcessingConsent,
  ProcessingAuthorization,
  SessionUser,
} from "@fidy/server/client";
import { Option, Predicate, Schema } from "effect";
import {
  LoginMethod,
  StartingWhatsApp,
  Waiting,
  WaitingForWhatsApp,
} from "@/features/authentication/contract";
import { ActionFailureReason, SessionFailureReason } from "@/session/contract";

export const AccountLogin = Schema.Struct({
  method: LoginMethod,
  contact: Schema.OptionFromNullOr(Schema.String),
  usable: Schema.Boolean,
});

export type AccountLogin = typeof AccountLogin.Type;

export const AccountUser = Schema.Struct({
  createdAt: SessionUser.fields.createdAt,
  trialEndsAt: SessionUser.fields.trialEndsAt,
  logins: Schema.Array(AccountLogin),
});

export type AccountUser = typeof AccountUser.Type;

export const Consent = Schema.Struct({
  decisionReference: Schema.OptionFromNullOr(GrantedProcessingConsent.fields.decisionReference),
  authorization: Schema.OptionFromNullOr(
    ProcessingAuthorization.fields.authorization.members[0].pipe(Schema.toCodecJson)
  ),
});

export type Consent = typeof Consent.Type;

const Loading = Schema.Literals(["Idle", "Loading", "Ready", "Failed", "Retrying"]);

const UserPart = Schema.Struct({ loading: Loading, value: Schema.OptionFromNullOr(AccountUser) });

const ConsentPart = Schema.Struct({ loading: Loading, value: Schema.OptionFromNullOr(Consent) });

export type Part<A> = Readonly<{ loading: typeof Loading.Type; value: Option.Option<A> }>;

export const AccountWindow = Schema.Literals(["authorization", "withdraw", "renew"]);

export type AccountWindow = typeof AccountWindow.Type;

export const SensitiveAction = Schema.Literals(["Erase", "Renew"]);

export type SensitiveAction = typeof SensitiveAction.Type;

export const SendingAction = Schema.TaggedStruct("Sending", {});

export const LoginStep = Schema.Union([
  Waiting,
  StartingWhatsApp,
  WaitingForWhatsApp,
  SendingAction,
]);

export type LoginStep = typeof LoginStep.Type;

export const LoginInProgress = Schema.Struct({ action: SensitiveAction, step: LoginStep });

export type LoginInProgress = typeof LoginInProgress.Type;

export const AttemptFailure = Schema.Struct({
  action: SensitiveAction,
  method: LoginMethod,
  reason: Schema.Union([SessionFailureReason, ActionFailureReason]),
});

export type AttemptFailure = typeof AttemptFailure.Type;

export const Withdrawal = Schema.Literals(["Idle", "Sending", "Failed", "Unknown"]);

export const AccountState = Schema.Struct({
  user: UserPart,
  consent: ConsentPart,
  window: Schema.OptionFromNullOr(AccountWindow),
  ticked: Schema.Boolean,
  withdrawal: Withdrawal,
  login: Schema.OptionFromNullOr(LoginInProgress),
  failure: Schema.OptionFromNullOr(AttemptFailure),
  erased: Schema.Boolean,
});

export type AccountState = typeof AccountState.Type;

export const isSending = ({ login }: Pick<AccountState, "login">): boolean =>
  Option.exists(login, ({ step }) => Predicate.isTagged(step, "Sending"));

export const isBusy = ({
  login,
  withdrawal,
}: Pick<AccountState, "login" | "withdrawal">): boolean =>
  Option.isSome(login) || withdrawal === "Sending";

export const isGranted = ({ value }: Pick<Part<Consent>, "value">): boolean =>
  Option.exists(value, ({ decisionReference }) => Option.isSome(decisionReference));

const OptionalText = Schema.OptionFromNullOr(Schema.String);

export const LoginTexts = Schema.Struct({
  method: LoginMethod,
  contactName: Schema.String,
  contact: OptionalText,
  usable: Schema.Boolean,
  enter: Schema.Record(SensitiveAction, Schema.String),
});

export type LoginTexts = typeof LoginTexts.Type;

export const AccountView = Schema.Struct({
  logins: Schema.Array(LoginTexts),
  entersWith: Schema.String,
  proof: Schema.String,
  trial: Schema.OptionFromNullOr(Schema.Struct({ isOver: Schema.Boolean, text: Schema.String })),
  createdOn: OptionalText,
  acceptedOn: OptionalText,
  paused: Schema.OptionFromNullOr(
    Schema.Struct({ withdrawn: Schema.String, erases: Schema.String })
  ),
  progress: OptionalText,
  failure: Schema.OptionFromNullOr(
    Schema.Struct({
      tone: Schema.Literals(["error", "warning"]),
      title: Schema.String,
      body: Schema.String,
    })
  ),
  withdrawalFailure: Schema.OptionFromNullOr(
    Schema.Struct({ tone: Schema.Literals(["error", "warning"]), title: Schema.String })
  ),
  codeValidity: OptionalText,
});

export type AccountView = typeof AccountView.Type;

export const supportEmail = "obarboza@fidyapp.com";

export const OpenAccountWindow = Schema.TaggedStruct("account-window", {
  window: Schema.OptionFromNullOr(AccountWindow),
});

export const TickAccount = Schema.TaggedStruct("account-tick", { ticked: Schema.Boolean });

export const WithdrawConsent = Schema.TaggedStruct("withdraw-consent", {});

export const RetryWithdrawal = Schema.TaggedStruct("retry-withdrawal", {});

export const HideWithdrawalFailure = Schema.TaggedStruct("hide-withdrawal-failure", {});

export const AcknowledgeErasure = Schema.TaggedStruct("acknowledge-erasure", {});

export const WriteToFidy = Schema.TaggedStruct("write-to-fidy", {});

export const AccountCommand = Schema.Union([
  OpenAccountWindow,
  TickAccount,
  WithdrawConsent,
  RetryWithdrawal,
  HideWithdrawalFailure,
  AcknowledgeErasure,
  WriteToFidy,
]);
