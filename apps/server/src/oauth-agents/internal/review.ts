import type { BootstrapUnavailable } from "~/oauth-agents/oauth-agents-contract";
import { DateTime, Effect, Array as EffectArray, type PlatformError, Schema } from "effect";
import { OAuthRequestId, OAuthReview, oauthPaths } from "~/oauth-agents/declarations";
import type { PATScopes } from "~/tokens/model.pure";
import { oauthScopeCopy } from "~/oauth-agents/decisions.pure";
import { oauthResponse as response } from "./response";
import { type BootstrapInvalid, decodePayload } from "./bootstrap";
import type {
  ResourceAdmissionRefused,
  ResourceAdmissionUnavailable,
} from "~/resource-admission/resource-admission-contract";
import { defaultOAuthConnectionLifetimeDays } from "~/oauth-agents/model.pure";
import type { FrozenReview } from "./native-registration";
import { webSignupDisclosure, webSignupOffer } from "~/consent/operations";

type ReviewFailure =
  | BootstrapInvalid
  | BootstrapUnavailable
  | PlatformError.PlatformError
  | Schema.SchemaError
  | ResourceAdmissionRefused
  | ResourceAdmissionUnavailable;

const successStatus = 200;

const Reference = Schema.Struct({ requestId: OAuthRequestId });

export const readReference = (
  request: Request
): Effect.Effect<typeof Reference.Type, ReviewFailure> => {
  const url = new URL(request.url);

  if (url.pathname === oauthPaths.review) {
    return Schema.decodeUnknownEffect(Reference, { onExcessProperty: "error" })(
      Object.fromEntries(url.searchParams)
    );
  }

  return decodePayload({ request, schema: Reference, onExcessProperty: "error" });
};

export const projectReview = (
  input: Readonly<{
    review: typeof FrozenReview.Type;
    requestId: string;
    scopes: PATScopes;
    current: number;
    visitor: typeof OAuthReview.Type.visitor;
  }>
): Effect.Effect<Response, Schema.SchemaError> =>
  Effect.gen(function* () {
    const review = yield* Schema.decodeUnknownEffect(OAuthReview)({
      requestId: input.requestId,
      claimedClientName: input.review.metadata_json.client_name,
      scopes: input.scopes,
      permissions: EffectArray.map(input.scopes, (scope) => ({
        scope,
        label: oauthScopeCopy[scope].label,
        description: oauthScopeCopy[scope].description,
      })),
      requestExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(input.review.expires_at_ms)),
      reviewedAt: DateTime.formatIso(DateTime.makeUnsafe(input.current)),
      connectAvailable: true,
      visitor: input.visitor,
      consentRevision: webSignupOffer(),
      consentText: webSignupDisclosure().text,
      consentPolicyUrl: webSignupDisclosure().policy.publicUrl,
      defaultLifetimeDays: defaultOAuthConnectionLifetimeDays,
    });

    return response({
      body: yield* Schema.encodeEffect(OAuthReview)(review),
      status: successStatus,
    });
  });
