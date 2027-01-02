import { RevokedProcessingConsent, User } from "@fidy/server/client";
import { Schema, Struct } from "effect";

export const SignedInUser = User.mapFields(
  Struct.pick(["id", "serviceMarket", "locale", "timeZone"])
);

export type SignedInUser = typeof SignedInUser.Type;

export const SignedOut = Schema.TaggedStruct("SignedOut", {});

export const SignedIn = Schema.TaggedStruct("SignedIn", { user: SignedInUser });

export const UserUnavailable = Schema.TaggedStruct("UserUnavailable", {});

export const Paused = Schema.TaggedStruct("Paused", {
  withdrawal: RevokedProcessingConsent.fields.withdrawal.fields.reference,
  withdrawnAt: Schema.DateTimeUtcFromMillis,
  erasesAt: Schema.DateTimeUtcFromMillis,
});

export type Paused = typeof Paused.Type;

export const SessionState = Schema.Union([SignedOut, UserUnavailable, SignedIn, Paused]);

export type SessionState = typeof SessionState.Type;

export const signedOut: SessionState = SignedOut.make({});

export const SessionFailureReason = Schema.Literals([
  "AlreadySignedIn",
  "SignedOut",
  "PairingExpired",
  "PairingRefused",
  "RefusedAfterLostAnswer",
  "ApprovalRefused",
  "UnknownUser",
  "ApprovalCancelled",
  "ApprovalUncertain",
  "Unavailable",
]);

export class SessionFailure extends Schema.TaggedError<
  SessionFailure,
  { readonly brand: unique symbol }
>()("SessionFailure", { reason: SessionFailureReason }) {}

export const ActionFailureReason = Schema.Literals(["OtherUser", "Failed", "Unknown"]);

export class ActionFailure extends Schema.TaggedError<
  ActionFailure,
  { readonly brand: unique symbol }
>()("ActionFailure", { reason: ActionFailureReason }) {}
