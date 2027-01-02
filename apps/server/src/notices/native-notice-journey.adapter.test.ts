import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { dayMs, hourMs } from "~/kernel/time.pure";
import { oauthPaths, oauthResource } from "~/oauth-agents/declarations";
import {
  type OfferJourney,
  openOfferJourney,
  seedWebSession,
  subscribe,
  trialDays,
} from "~/onboarding/offer-journey.test-fixture";
import {
  connectedReview,
  oauthBrowserSession,
  publicClient,
  reviewChoice,
} from "~/test-support/native-grant.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { ReadableNotice } from "./model.pure";
import { listedOf, readingAgent } from "./notice-agent.test-fixture";

const expiringTemplate = "fidy_oauth_connection_expiring";

const trialTemplate = "fidy_trial_period_ending";

const bearerLength = 43;

const scopes = ["read"];

const signedIn = Effect.fn(function* ({ fidy, userId }: OfferJourney, bearer: string) {
  const { binding } = yield* seedWebSession(fidy, userId, bearer);

  return { user: userId, session: binding, bearer };
});

const approve = Effect.fn(function* (journey: OfferJourney) {
  const { runtime } = journey.fidy;
  const browse = oauthBrowserSession(runtime);
  const subject = yield* signedIn(journey, "a".repeat(bearerLength));
  const { start } = yield* publicClient(runtime, scopes);
  const choice = yield* reviewChoice(runtime, start, { scopes, subject });
  const approved = yield* browse(oauthPaths.connect, subject, { choice });

  const { connectionId } = yield* Schema.decodeUnknownEffect(connectedReview)(
    yield* native(() => approved.json())
  );

  return {
    connectionId,
    expiresAt: Date.parse(choice.expiresAt),
    revoke: signedIn(journey, "r".repeat(bearerLength)).pipe(
      Effect.flatMap((later) => browse(oauthPaths.revoke, later, { connectionId })),
      Effect.map(({ status }) => status)
    ),
  };
});

const sendsOf = (
  { templates }: OfferJourney,
  template: string
): Effect.Effect<number, Schema.SchemaError> =>
  Effect.map(templates, (names) => names.filter((name) => name === template).length);

const shownTo = Effect.fn(function* (journey: OfferJourney, kind: ReadableNotice["_tag"]) {
  return (yield* listedOf(yield* readingAgent(journey), kind)).map(({ notice }) => notice);
});

it.live("warns once, three days ahead, that an approved OAuthConnection expires", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { connectionId, expiresAt } = yield* approve(journey);
    const sends = sendsOf(journey, expiringTemplate);
    const listed = shownTo(journey, "OAuthConnectionExpiring");
    const due = expiresAt - 3 * dayMs;

    yield* journey.workAt(due - 1);
    expect(yield* sends).toBe(0);
    expect(yield* listed).toEqual([]);

    yield* journey.control("/kapso-accept");
    yield* journey.control("/kapso-accept");
    yield* journey.workAt(due);
    expect(yield* sends).toBe(1);
    expect(yield* listed).toMatchObject([
      { connectionId, expiresAt, reconnectPath: oauthResource },
    ]);

    yield* journey.workAt(due + hourMs);
    expect(yield* sends).toBe(1);

    yield* journey.workAt(expiresAt);
    expect(yield* listed).toEqual([]);
  })
);

it.live.each([
  { when: "before the warning is due", revokedAt: -1, sent: 0 },
  { when: "after the warning was sent", revokedAt: 0, sent: 1 },
])("hides the expiry warning of an OAuthConnection revoked $when", ({ revokedAt, sent }) =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const { expiresAt, revoke } = yield* approve(journey);
    const sends = sendsOf(journey, expiringTemplate);
    const listed = shownTo(journey, "OAuthConnectionExpiring");
    const due = expiresAt - 3 * dayMs;

    yield* journey.control("/kapso-accept");
    yield* journey.control("/kapso-accept");
    yield* journey.workAt(due + revokedAt);
    expect(yield* listed).toHaveLength(sent);
    expect(yield* revoke).toBe(200);

    yield* journey.workAt(due + hourMs);
    expect(yield* sends).toBe(sent);
    expect(yield* listed).toEqual([]);
  })
);

it.live("warns once, a day ahead, that the TrialPeriod ends until the User pays", () =>
  Effect.gen(function* () {
    const journey = yield* openOfferJourney(15);
    const trialEndsAt = journey.signedUpAt + trialDays * dayMs;
    const sends = sendsOf(journey, trialTemplate);
    const listed = shownTo(journey, "TrialPeriodEnding");
    const due = trialEndsAt - dayMs;

    yield* journey.workAt(due - 1);
    expect(yield* sends).toBe(0);
    expect(yield* listed).toEqual([]);

    yield* journey.control("/kapso-accept");
    yield* journey.workAt(due);
    expect(yield* sends).toBe(1);
    expect(yield* listed).toMatchObject([{ trialEndsAt }]);

    yield* journey.workAt(due + hourMs);
    expect(yield* sends).toBe(1);

    subscribe(journey);
    expect(yield* listed).toEqual([]);
  })
);
