import {
  type ProcessingAuthorization,
  type ProcessingConsentStatus,
  type SessionUser,
  WebAuthApi,
} from "@fidy/server/client";
import { Duration, Option } from "effect";

export const { status, authorization, user, withdraw, renew, erase } =
  WebAuthApi.groups.processingConsent.endpoints;

export type ServedConsent = {
  logins: SessionUser["logins"];
  withdrawnAt: Option.Option<number>;
  decisions: number;
};

const grantReference = "70000000-0000-4000-8000-000000000001";

const hashLength = 64;

const contentSha256 = "a".repeat(hashLength);

const referenceDigits = 12;

export const servedConsent = (name: string): ServedConsent => ({
  logins: {
    providers: [{ provider: "google", contactEmail: `${name}@gmail.com` }],
    whatsapp: null,
  },
  withdrawnAt: Option.none(),
  decisions: 1,
});

const referenceOf = ({ decisions }: ServedConsent): string =>
  `70000000-0000-4000-8001-${String(decisions).padStart(referenceDigits, "0")}`;

export const standingOf = (consent: ServedConsent): typeof ProcessingConsentStatus.Encoded =>
  Option.match(consent.withdrawnAt, {
    onNone: () => ({
      status: "Granted",
      decisionReference: referenceOf(consent),
      withdrawal: null,
    }),
    onSome: (at) => ({
      status: "Revoked",
      withdrawal: {
        reference: referenceOf(consent),
        occurredAtMs: at,
        erasesAtMs: at + Duration.toMillis("30 days"),
      },
    }),
  });

export const acceptedAuthorization = {
  reference: grantReference,
  acceptedAtMs: 1_767_229_200_000,
  disclosure: {
    serviceMarket: "CO",
    locale: "es-CO",
    revision: "consent-1",
    contentSha256,
    text: "Autorizo a Fidy a tratar mis datos.",
    policy: {
      revision: "policy-1",
      contentSha256,
      publicUrl: "https://fidyapp.com/politica",
    },
    purposes: ["Llevar mis cuentas"],
    dataCategories: ["Movimientos"],
    duration: "Mientras tenga cuenta",
    revocationMethod: "En la app",
  },
} as const satisfies (typeof ProcessingAuthorization.Encoded)["authorization"];

export const withdrawConsent = ({
  consent,
  at,
}: Readonly<{ consent: ServedConsent; at: number }>): void => {
  if (Option.isSome(consent.withdrawnAt)) return;

  consent.withdrawnAt = Option.some(at);
  consent.decisions += 1;
};

export const renewConsent = (consent: ServedConsent): void => {
  consent.withdrawnAt = Option.none();
  consent.decisions += 1;
};

export const isRenewalOf = ({
  consent,
  payload,
}: Readonly<{
  consent: ServedConsent;
  payload: Readonly<{
    withdrawalReference: string;
    authorizationReference: string;
    disclosureSha256: string;
  }>;
}>): boolean =>
  Option.isSome(consent.withdrawnAt) &&
  payload.withdrawalReference === referenceOf(consent) &&
  payload.authorizationReference === grantReference &&
  payload.disclosureSha256 === contentSha256;

export const isCurrentDecision = ({
  consent,
  reference,
}: Readonly<{ consent: ServedConsent; reference: string }>): boolean =>
  referenceOf(consent) === reference;
