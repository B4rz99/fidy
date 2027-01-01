import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import { UserId } from "~/identity/model.pure";
import { requestedScopes } from "~/oauth-agents/decisions.pure";
import { OAuthConnected, OAuthReviewChoice, oauthPaths } from "~/oauth-agents/declarations";
import {
  boundSecuritySessionLookup,
  boundSessionLookup,
  readBoundWebSessionProof,
  resolveBoundCanonicalWebSession,
} from "~/web-session/web-session";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import type { OAuthApprover, ProveProviderApproval } from "~/oauth-agents/oauth-agents-contract";
import { projectReview, readReference } from "./review";
import { approveOAuthReview, signedInApprover } from "./approval";
import { decodePayload, invalidRequest } from "./bootstrap";
import { oauthResponse } from "./response";
import { type Directory, FrozenReview, register } from "./native-registration";
import { admitUserOAuth } from "./native-admission";
import { RoutedOAuthApproval, oauthProviderApprovalUrl } from "~/directory/directory-contract";

type Proof = Awaited<ReturnType<typeof readBoundWebSessionProof>>;

export const oauthSession = Effect.fn(function* ({
  proof,
  owns,
  fresh,
  requireConsent,
}: {
  proof: Proof;
  owns: (id: string) => boolean;
  fresh: boolean;
  requireConsent: boolean;
}) {
  if (Option.isNone(proof)) return Option.none<{ id: string; user_id: UserId }>();
  const sql = yield* SqliteClient;
  const current = yield* Clock.currentTimeMillis;

  const lookup = (requireConsent ? boundSessionLookup : boundSecuritySessionLookup)({
    ...proof.value,
    current,
  });

  const [row] = yield* sql.unsafe(
    lookup.statement.sql +
      " AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=web_sessions.user_id)" +
      (fresh ? " AND fresh_until_ms>?" : ""),
    fresh ? [...lookup.statement.params, current] : lookup.statement.params
  );

  const session = resolveBoundCanonicalWebSession({ lookup, row });

  if (Option.isNone(session) || !owns(session.value.userId)) {
    return Option.none<{ id: string; user_id: UserId }>();
  }

  return Option.some({
    id: session.value.id,
    user_id: yield* Schema.decodeEffect(UserId)(session.value.userId),
  });
});

const denied = (): Response => oauthResponse({ body: { error: "unauthenticated" }, status: 401 });

type BrowserInput = {
  request: Request;
  directory: Directory;
  owns: (id: string) => boolean;
  origin: string;
  proveProvider: ProveProviderApproval;
};

type BrowserSession = Readonly<{ id: string; user_id: UserId }>;

const approvalRefusals = {
  ReviewNotApprovable: () => Effect.succeed(invalidRequest()),
  ProcessingConsentInactive: () =>
    Effect.succeed(oauthResponse({ body: { error: "consent_withdrawn" }, status: 400 })),
  ApproverRefused: () => Effect.succeed(invalidRequest()),
  ApprovalUnavailable: () =>
    Effect.succeed(oauthResponse({ body: { error: "temporarily_unavailable" }, status: 503 })),
} as const;

const connectReview = Effect.fn(function* (
  choice: OAuthReviewChoice,
  approver: OAuthApprover,
  directory: Directory
) {
  const connected = yield* approveOAuthReview({ choice, approver, directory });

  return oauthResponse({
    body: yield* Schema.encodeEffect(OAuthConnected)(connected),
    status: 200,
  });
});

const connectProviderApproval = Effect.fn(function* (input: BrowserInput) {
  const approval = yield* decodePayload({
    request: input.request,
    schema: RoutedOAuthApproval,
    onExcessProperty: "error",
  });

  const approver = yield* input.proveProvider({
    handoff: approval.handoff,
    pairing: approval.provider,
    requestId: approval.choice.requestId,
  });

  return yield* connectReview(approval.choice, approver, input.directory);
}, Effect.catchTags(approvalRefusals));

const connectSignedIn = Effect.fn(
  function* (input: BrowserInput, session: BrowserSession) {
    const { choice } = yield* decodePayload({
      request: input.request,
      schema: Schema.Struct({ choice: OAuthReviewChoice }),
      onExcessProperty: "error",
    });

    return yield* connectReview(choice, signedInApprover(session), input.directory);
  },
  Effect.catchTags({ ...approvalRefusals, ApproverRefused: () => Effect.succeed(denied()) })
);

const activeReview = Effect.fn(function* ({
  proof,
  owns,
  user,
  requestId,
  review,
}: {
  proof: Proof;
  owns: BrowserInput["owns"];
  user: UserId;
  requestId: string;
  review: typeof FrozenReview.Type;
}) {
  const sql = yield* SqliteClient;
  const current = yield* Clock.currentTimeMillis;

  const live = yield* oauthSession({
    proof,
    owns,
    fresh: true,
    requireConsent: true,
  });

  if (Option.isNone(live) || live.value.user_id !== user || review.expires_at_ms <= current) {
    return false;
  }

  yield* sql`INSERT INTO oauth_review_requests(id,client_id,user_id,state,expires_at_ms) VALUES(${requestId},${review.request_json.client_id},${user},'pending',${review.expires_at_ms}) ON CONFLICT(id) DO NOTHING`;

  return (
    (yield* sql`SELECT 1 FROM oauth_review_requests WHERE id=${requestId} AND user_id=${user} AND state='pending' AND expires_at_ms>${current}`)
      .length === 1
  );
});

const anonymousReview = Effect.fn(function* (directory: Directory, requestId: string) {
  const frozen = yield* register(directory, { action: "inspect", requestId }, FrozenReview);

  if (Option.isNone(frozen)) return invalidRequest();
  const review = frozen.value;
  const scopes = requestedScopes(Option.fromUndefinedOr(review.request_json.scope));

  if (Option.isNone(scopes)) return invalidRequest();

  return yield* projectReview({
    review,
    requestId,
    scopes: scopes.value,
    current: yield* Clock.currentTimeMillis,
    visitor: "unknown",
  }).pipe(withStoreCapacity("growth"));
});

const signedInReview = Effect.fn(function* ({
  input,
  cancelling,
  proof,
  requestId,
  user,
}: Readonly<{
  input: BrowserInput;
  cancelling: boolean;
  proof: Proof;
  requestId: string;
  user: UserId;
}>) {
  const { directory, owns } = input;
  const frozen = yield* register(directory, { action: "bind", user, requestId }, FrozenReview);

  if (Option.isNone(frozen)) return invalidRequest();
  const review = frozen.value;
  const scopes = requestedScopes(Option.fromUndefinedOr(review.request_json.scope));

  if (Option.isNone(scopes)) return invalidRequest();
  const sql = yield* SqliteClient;

  const finish = register(directory, { action: "finish", user, requestId }, Schema.Boolean).pipe(
    Effect.tapError(Effect.logDebug),
    Effect.ignore
  );

  return yield* Effect.gen(function* () {
    if (!(yield* activeReview({ proof, owns, user, requestId, review }))) return invalidRequest();

    if (cancelling) {
      yield* sql`UPDATE oauth_review_requests SET state='cancelled' WHERE id=${requestId}`;

      return oauthResponse({ body: { cancelled: true }, status: 200 });
    }

    return yield* projectReview({
      review,
      requestId,
      scopes: scopes.value,
      current: yield* Clock.currentTimeMillis,
      visitor: "signed-in-user",
    });
  }).pipe(
    withStoreCapacity("growth"),
    Effect.tap((response) => (cancelling && response.ok ? finish : Effect.void))
  );
});

const admitRequest = Effect.fn(function* (url: URL) {
  if (!(yield* admitUserOAuth.pipe(withStoreCapacity("growth")))) {
    return Option.some(oauthResponse({ body: { error: "slow_down" }, status: 429 }));
  }

  const keys = Array.from(url.searchParams.keys());

  return new Set(keys).size === keys.length ? Option.none() : Option.some(invalidRequest());
});

const handleBrowser = Effect.fn(function* (input: BrowserInput) {
  const { request, owns } = input;

  if (request.headers.get("origin") !== input.origin) {
    return oauthResponse({ body: { error: "forbidden_origin" }, status: 403 });
  }

  const proof = yield* Effect.tryPromise(() => readBoundWebSessionProof(request));
  const url = new URL(request.url);
  const connecting = url.pathname === oauthPaths.connect;
  const reviewing = request.method === "GET" && url.pathname === oauthPaths.review;
  const session = yield* oauthSession({ proof, owns, fresh: true, requireConsent: !connecting });

  if (Option.isNone(session) && !reviewing) return denied();
  const refusal = yield* admitRequest(url);

  if (Option.isSome(refusal)) return refusal.value;

  if (Option.isNone(session)) {
    return yield* anonymousReview(input.directory, (yield* readReference(request)).requestId);
  }

  if (connecting) return yield* connectSignedIn(input, session.value);

  return yield* signedInReview({
    input,
    cancelling: url.pathname === oauthPaths.cancel,
    proof,
    requestId: (yield* readReference(request)).requestId,
    user: session.value.user_id,
  });
});

export const nativeOAuthBrowser = Effect.fn(
  (input: BrowserInput) =>
    input.request.url === oauthProviderApprovalUrl
      ? connectProviderApproval(input)
      : handleBrowser(input),
  Effect.tapError(Effect.logDebug),
  Effect.catchTags({
    BootstrapInvalid: () => Effect.succeed(invalidRequest()),
    SchemaError: () => Effect.succeed(invalidRequest()),
  }),
  Effect.tapCause(Effect.logDebug),
  Effect.catchCause(() =>
    Effect.succeed(oauthResponse({ body: { error: "temporarily_unavailable" }, status: 503 }))
  )
);
