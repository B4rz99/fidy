import { browserSessionBindingHeader } from "~/browser-transport/declarations";
import { appLoginPaths } from "~/browser-login/declarations";
import { Option, Schema } from "effect";
import { WebSessionId } from "./model.pure";
import { type BoundWebSessionLookup } from "./web-session-contract";
import { sessionDigestLookup } from "~/web-session/internal/authentication";
import { sessionCarrier, sessionCookie, sessionDigest } from "~/web-session/internal/credentials";

export { decodeSessionLookup as resolveBoundCanonicalWebSession } from "~/web-session/internal/authentication";

export { findBoundSession as findBoundWebSession } from "~/web-session/internal/authentication";

export {
  hasBrowserCarrier,
  sessionBearer,
  sessionCookieHeader,
  sessionSetCookie,
} from "~/web-session/internal/credentials";

export { sessionCarrier, sessionCookie, sessionDigest };

export const provesCarrierOrigin = ({
  request,
  browserOrigin,
}: Readonly<{ request: Request; browserOrigin: string }>): boolean =>
  !request.headers.has("authorization") &&
  request.headers.get("origin") === (sessionCarrier(request) === "app" ? null : browserOrigin);

export const signedOutBinding = "none";

export const readBoundWebSessionProof = (
  request: Request
): Promise<Option.Option<{ binding: WebSessionId; digest: Uint8Array }>> => {
  const binding = Schema.decodeUnknownOption(WebSessionId)(
    request.headers.get(browserSessionBindingHeader)
  );

  const bearer = sessionCookie(request);

  if (Option.isNone(binding) || Option.isNone(bearer)) {
    return Promise.resolve(Option.none<{ binding: WebSessionId; digest: Uint8Array }>());
  }

  return sessionDigest(bearer.value).then((digest) =>
    Option.some({ digest, binding: binding.value })
  );
};

type BoundProof = Readonly<{ digest: Uint8Array; binding: WebSessionId; current: number }>;

const lookupBoundProof = (input: BoundProof, requireConsent: boolean): BoundWebSessionLookup =>
  sessionDigestLookup({
    ...input,
    binding: Option.some(input.binding),
    freshness: "live",
    requireConsent,
  });

export const boundSessionLookup = (input: BoundProof): BoundWebSessionLookup =>
  lookupBoundProof(input, true);

export const boundSecuritySessionLookup = (input: BoundProof): BoundWebSessionLookup =>
  lookupBoundProof(input, false);

export const loggedOutResponse = (): Response =>
  new Response(null, {
    status: 204,
    headers: {
      "set-cookie": "__Host-fidy_session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
      "cache-control": "no-store",
    },
  });

export const absentSessionResponse = (path: string): Response => {
  if (path === "/web/session/binding") {
    return Response.json({ binding: null }, { headers: { "cache-control": "no-store" } });
  }

  if (path === appLoginPaths.logout) {
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }

  if (path === "/web/session/logout") return loggedOutResponse();

  return Response.json(
    {
      error: { code: "unauthenticated", message: "Present a valid credential and retry." },
      next: [],
    },
    { status: 401 }
  );
};
