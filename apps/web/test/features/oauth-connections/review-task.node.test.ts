import { inspect } from "node:util";
import { it } from "@effect/vitest";
import { Deferred, Effect, Layer, Predicate, Schema, type Scope } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  type ReviewTaskActions,
  type ReviewTaskState,
  initialReviewSelection,
  openReviewTask,
} from "@/features/oauth-connections/review-task";
import { authenticationEndedEvent } from "@/session/authentication-channel";
import { OAuthReview, makeWebAuthClient } from "@/transport/client";
import { atomReaches } from "../../support/transitions";

const callback = "http://127.0.0.1:4321/callback?code=one-time-code";

const encodedReview = {
  requestId: "f1d1a000-0000-4000-8000-000000000001",
  claimedClientName: "Asistente",
  scopes: ["read", "write"],
  permissions: [{ scope: "read", label: "Leer", description: "Lee tus datos" }],
  requestExpiresAt: "2026-10-15T12:10:00.000Z",
  reviewedAt: "2026-10-15T12:00:00.000Z",
  connectAvailable: true,
  visitor: "signed-in-user",
  consentRevision: "web-provider-2026-10-09",
  consentText: "Autorizo el tratamiento de mis datos.",
  consentPolicyUrl: "https://fidyapp.com/privacidad",
  defaultLifetimeDays: 365,
} as const;

const review = Schema.decodeSync(OAuthReview)(encodedReview);

const approval = {
  connectionId: "f1d1a000-0000-4000-8000-000000000002",
  callback,
};

const reply = (body: unknown, status = 200): Effect.Effect<Response> =>
  Effect.sync(() => Response.json(body, { status }));

const approved = reply(approval);

const refused = reply({ error: "temporarily_unavailable" }, 503);

type Answers = Readonly<Record<"connect" | "cancel" | "review", Effect.Effect<Response>>>;

type Harness = Readonly<{
  actions: () => ReviewTaskActions;
  state: () => ReviewTaskState;
  reaches: (tag: ReviewTaskState["_tag"]) => Effect.Effect<ReviewTaskState>;
  settled: Effect.Effect<unknown>;
  remount: () => void;
  requests: ReadonlyArray<string>;
  navigations: ReadonlyArray<string>;
  disclosed: () => string;
}>;

const openReview = (
  answers: Partial<Answers>,
  leave: () => void = () => undefined
): Effect.Effect<Harness, never, Scope.Scope> =>
  Effect.gen(function* () {
    const requests: Array<string> = [];
    const navigations: Array<string> = [];
    const published: Array<ReviewTaskState> = [];

    const replies: Answers = {
      connect: approved,
      cancel: refused,
      review: reply(encodedReview),
      ...answers,
    };

    const transport = HttpClient.make((request) => {
      const path = (["connect", "cancel"] as const).find((name) => request.url.endsWith(name));
      requests.push(path ?? "review");

      return Effect.map(replies[path ?? "review"], (response) =>
        HttpClientResponse.fromWeb(request, response)
      );
    });

    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (owned) => Effect.sync(() => owned.dispose())
    );

    const initial = initialReviewSelection(review);
    const state = Atom.make<ReviewTaskState>(initial);

    const task = openReviewTask({
      client: makeWebAuthClient({
        apiOrigin: "https://api.test.fidyapp.com",
        httpClient: Layer.succeed(HttpClient.HttpClient, transport),
      }),
      initial,
      onChange: (next) => {
        published.push(next);
        registry.set(state, next);
      },
      navigate: (destination) => {
        navigations.push(destination);
        leave();
      },
    });

    registry.mount(state);
    registry.mount(task.atom);

    const mounted = yield* Effect.acquireRelease(
      Effect.sync(() => ({ unmount: task.mount() })),
      (owned) => Effect.sync(() => owned.unmount())
    );

    return {
      actions: () =>
        task.actions(registry.get(state), (decision) => registry.set(task.atom, decision)),
      state: () => registry.get(state),
      reaches: (tag) => atomReaches(registry, state, Predicate.isTagged(tag)),
      settled: Effect.exit(AtomRegistry.getResult(registry, task.atom, { suspendOnWaiting: true })),
      remount: (): void => {
        mounted.unmount();
        mounted.unmount = task.mount();
      },
      requests,
      navigations,
      disclosed: () => inspect([published, registry.get(task.atom)], { depth: null }),
    };
  });

const expectNoEffect = (
  review: Harness,
  captured: ReadonlyArray<ReviewTaskActions>
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const state = review.state();
    const requests = [...review.requests];

    for (const actions of captured) {
      actions.toggle("read", false);
      actions.select(7);
      actions.connect();
      actions.cancel();
      actions.readAgain();
    }

    yield* review.settled;
    expect(review.state()).toBe(state);
    expect(review.requests).toStrictEqual(requests);
  });

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { Uint8Array }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it.live.each([
  { outcome: "navigates once to the callback of an approval", tag: "Redirecting" as const },
  {
    outcome: "is uncertain when navigating to the callback throws",
    tag: "Uncertain" as const,
    leave: (): void => {
      throw new Error(`Refused to open ${callback}`);
    },
  },
  {
    outcome: "is uncertain when an approval has no callback",
    tag: "Uncertain" as const,
    connect: reply({ connectionId: approval.connectionId }),
    navigations: [],
  },
])(
  "$outcome, without disclosing it or sending anything else",
  ({ tag, leave, connect = approved, navigations = [callback] }) =>
    Effect.gen(function* () {
      const review = yield* openReview({ connect }, leave);
      const captured = review.actions();
      captured.connect();
      const connecting = review.actions();
      yield* review.settled;
      expect(review.state()._tag).toBe(tag);
      yield* expectNoEffect(review, [captured, connecting, review.actions()]);
      expect(review.navigations).toStrictEqual(navigations);
      expect(review.requests).toStrictEqual(["connect"]);
      expect(review.disclosed()).not.toContain("one-time-code");
    })
);

it.live("neither follows nor repeats an approval that answers after the review was remounted", () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<Response>();
    const review = yield* openReview({ connect: Deferred.await(answer) });
    const captured = review.actions();
    captured.connect();
    review.remount();
    yield* Deferred.complete(answer, approved);
    yield* review.settled;
    expect(review.navigations).toStrictEqual([]);
    expect(review.state()._tag).toBe("Uncertain");
    yield* expectNoEffect(review, [captured, review.actions()]);
  })
);

it.live.each(["pagehide", authenticationEndedEvent])(
  "does not follow an approval that answers after %s",
  (ending) =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<Response>();
      const review = yield* openReview({ connect: Deferred.await(answer) });
      review.actions().connect();
      window.dispatchEvent(new Event(ending));
      yield* Deferred.complete(answer, approved);
      yield* review.settled;
      expect(review.navigations).toStrictEqual([]);
      expect(review.state()._tag).toBe("Disposed");
    })
);

it.live("asks for a new decision after reading again a review whose cancellation failed", () =>
  Effect.gen(function* () {
    const review = yield* openReview({});
    const first = review.actions();
    first.cancel();
    yield* review.reaches("CancellationUnconfirmed");
    const unconfirmed = review.actions();
    unconfirmed.readAgain();
    yield* review.reaches("Reviewing");
    yield* expectNoEffect(review, [first, unconfirmed]);
    expect(review.navigations).toStrictEqual([]);
    review.actions().connect();
    yield* review.reaches("Redirecting");
    expect(review.navigations).toStrictEqual([callback]);
    expect(review.requests).toStrictEqual(["cancel", "review", "connect"]);
  })
);

it.live(
  "does not restore the decision from a read that answers after the review was remounted",
  () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<Response>();
      const review = yield* openReview({ review: Deferred.await(answer) });
      const first = review.actions();
      first.cancel();
      yield* review.reaches("CancellationUnconfirmed");
      review.actions().readAgain();
      review.remount();
      yield* Deferred.complete(answer, reply(encodedReview));
      yield* review.settled;
      expect(review.state()._tag).toBe("Unavailable");
      first.connect();
      review.actions().connect();
      yield* review.settled;
      expect(review.requests).toStrictEqual(["cancel", "review"]);
    })
);
