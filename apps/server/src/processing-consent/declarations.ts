import { ErasureReceipt, ErasureRequest } from "~/erasure/model.pure";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { DisclosureSnapshot, OnboardingConsentGrantId, Sha256Digest } from "~/consent/model.pure";
import { Transaction } from "~/transactions/model.pure";
import { E164PhoneNumber, UserId, UserPreferences } from "~/identity/model.pure";
import { UtcTimestamp } from "~/kernel/time.pure";
import { ProviderLogin } from "~/provider-authentication/declarations";
import { Category } from "~/categories/model.pure";
import { ResourceLimited } from "~/public-http/declarations";

export const PrivacyTransactionCursor = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[1-9]\d{0,18}$/u)),
  occurredAt: Transaction.fields.occurredAt,
  createdAt: Transaction.fields.createdAt,
  id: Transaction.fields.id,
});

export const PrivacyTransactionRequest = Schema.Struct({
  cursor: Schema.NullOr(PrivacyTransactionCursor),
});

export const PrivacyTransactionPage = Schema.Struct({
  restarted: Schema.optionalKey(Schema.Literal(true)),
  reference: Schema.String.check(Schema.isUUID()),
  scope: Schema.Literal("transactions"),
  data: Schema.Array(Transaction).check(Schema.isMaxLength(100)),
  presentation: UserPreferences,
  categories: Schema.Array(Category).check(Schema.isMaxLength(100)),
  next: Schema.NullOr(PrivacyTransactionCursor),
});

export type PrivacyTransactionPage = typeof PrivacyTransactionPage.Type;

const maximumPublicEpochMs = 253402300799999;

const publicReceiptTime = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: maximumPublicEpochMs })
);

export const ProcessingAuthorization = Schema.Struct({
  authorization: Schema.NullOr(
    Schema.Struct({
      reference: OnboardingConsentGrantId,
      acceptedAtMs: publicReceiptTime,
      disclosure: DisclosureSnapshot,
    })
  ),
});

export type ProcessingAuthorization = typeof ProcessingAuthorization.Type;

const decisionReference = Schema.NonEmptyString;

export const GrantedProcessingConsent = Schema.Struct({
  decisionReference,
  status: Schema.Literal("Granted"),
  withdrawal: Schema.Null,
});

export const MissingProcessingConsent = Schema.Struct({
  status: Schema.Literal("Missing"),
  withdrawal: Schema.Null,
});

export const RevokedProcessingConsent = Schema.Struct({
  status: Schema.Literal("Revoked"),
  withdrawal: Schema.Struct({
    reference: Schema.String.check(Schema.isUUID()),
    occurredAtMs: publicReceiptTime,
    erasesAtMs: publicReceiptTime,
  }),
});

export const ProcessingConsentStatus = Schema.Union([
  GrantedProcessingConsent,
  MissingProcessingConsent,
  RevokedProcessingConsent,
]);

export type ProcessingConsentStatus = typeof ProcessingConsentStatus.Type;

export const ProcessingConsentWithdrawal = Schema.Struct({
  confirm: Schema.Literal(true),
  decisionReference,
});

export const ProcessingConsentRenewal = Schema.Struct({
  confirm: Schema.Literal(true),
  withdrawalReference: Schema.String.check(Schema.isUUID()),
  authorizationReference: OnboardingConsentGrantId,
  disclosureSha256: Sha256Digest,
});

export const ProcessingConsentRenewalReceipt = Schema.Struct({
  status: Schema.Literal("Granted"),
  renewal: Schema.Struct({
    reference: Schema.String.check(Schema.isUUID()),
    withdrawalReference: Schema.String.check(Schema.isUUID()),
    acceptedAtMs: publicReceiptTime,
  }),
});

export const SessionUser = Schema.Struct({
  id: UserId,
  createdAt: UtcTimestamp,
  trialEndsAt: UtcTimestamp,
  logins: Schema.Struct({
    providers: Schema.Array(ProviderLogin),
    whatsapp: Schema.NullOr(Schema.Struct({ phoneNumber: Schema.NullOr(E164PhoneNumber) })),
  }),
});

export type SessionUser = typeof SessionUser.Type;

const acceptedStatus = 202;

export const ProcessingConsentGroup = HttpApiGroup.make("processingConsent").add(
  HttpApiEndpoint.post("erase", "/web/privacy/erasure", {
    payload: ErasureRequest,
    success: ErasureReceipt.pipe(HttpApiSchema.status(acceptedStatus)),
  }),
  HttpApiEndpoint.post("renew", "/web/consent/renew", {
    payload: ProcessingConsentRenewal,
    success: ProcessingConsentRenewalReceipt,
  }),
  HttpApiEndpoint.get("status", "/web/consent", {
    success: ProcessingConsentStatus,
    error: ResourceLimited,
  }),
  HttpApiEndpoint.get("authorization", "/web/consent/authorization", {
    success: ProcessingAuthorization,
    error: ResourceLimited,
  }),
  HttpApiEndpoint.get("user", "/web/user", {
    success: SessionUser,
    error: ResourceLimited,
  }).annotate(
    OpenApi.Description,
    "Read the stable User of this WebSession, browser or app, with the logins that reach it, its creation and the end of its TrialPeriod. It answers after Consent withdrawal and is never available to User-owned agents."
  ),
  HttpApiEndpoint.post("transactions", "/web/privacy/transactions", {
    payload: PrivacyTransactionRequest,
    success: PrivacyTransactionPage,
  }),
  HttpApiEndpoint.post("withdraw", "/web/consent/withdraw", {
    payload: ProcessingConsentWithdrawal,
    success: ProcessingConsentStatus,
  })
);
