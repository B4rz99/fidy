import { Clock, Duration, Effect, Layer, Option, Queue, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { AppState } from "@/commands/catalog";
import { feedAtom, feedRowsAtom } from "@/features/dashboard/model";
import { needsReviewAtom } from "@/features/needs-review/model";
import { quickRecordAtom } from "@/features/quick-record/state";
import { correctionsAtom } from "@/features/transactions/correction";
import { historyAtom } from "@/features/transactions/model";
import { historyRowsAtom } from "@/features/transactions/presentation";
import { WebSessionOwner, sessionAtom } from "@/session/owner";
import { SecureStorage } from "@/session/secure-storage";
import { type HeadlessApp, type Phone, headlessAppOn, newPhone } from "@/runtime";
import { requestDeadline } from "@/transport/http";
import type { LocalServer } from "./local-server";

export const localApp = Effect.fn(function* (
  server: Pick<LocalServer, "api" | "fixtures">,
  kept: Layer.Layer<SecureStorage> | Layer.Layer<Phone> = SecureStorage.memory
) {
  const services = yield* Layer.build(
    headlessAppOn({
      apiOrigin: server.api,
      fixtureOrigin: server.fixtures,
      phone: Layer.merge(newPhone, kept),
    })
  );

  return <A, E>(effect: Effect.Effect<A, E, HeadlessApp>): Effect.Effect<A, E> =>
    Effect.provideContext(effect, services);
});

const shortenedWait = 0.2;

export const impatientClock = Effect.gen(function* () {
  const live = yield* Clock.Clock;
  const waits = yield* Queue.unbounded<Duration.Duration>();
  const deadline = Duration.fromInputUnsafe(requestDeadline);

  const impatient: Clock.Clock = {
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
    currentTimeMillis: live.currentTimeMillis,
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
    currentTimeNanos: live.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) =>
      Duration.equals(duration, deadline)
        ? live.sleep(duration)
        : Effect.andThen(
            live.sleep(Duration.times(duration, shortenedWait)),
            Effect.asVoid(Queue.offer(waits, duration))
          ),
  };

  return { live, impatient, waitsToRetry: Queue.take(waits) };
});

export type Observed = Pick<
  AppState,
  | "session"
  | "quickRecord"
  | "feed"
  | "feedRows"
  | "history"
  | "historyRows"
  | "corrections"
  | "needsReview"
>;

const observedAtom = Atom.make((get): Observed => ({
  session: get(sessionAtom),
  quickRecord: get(quickRecordAtom),
  feed: get(feedAtom),
  feedRows: get(feedRowsAtom),
  history: get(historyAtom),
  historyRows: get(historyRowsAtom),
  corrections: get(correctionsAtom),
  needsReview: get(needsReviewAtom),
}));

export const observedOnce = (
  reached: (state: Observed) => boolean
): Effect.Effect<Observed, never, WebSessionOwner> =>
  WebSessionOwner.pipe(
    Effect.service,
    Effect.flatMap((owner) =>
      owner.registries.pipe(
        Stream.switchMap((registry) =>
          AtomRegistry.toStream(registry, observedAtom).pipe(
            Stream.map(() => registry.get(observedAtom))
          )
        ),
        Stream.filter(reached),
        Stream.runHead
      )
    ),
    Effect.map(Option.getOrThrow)
  );

export const userStatus = Effect.fn(function* (server: Pick<LocalServer, "api">, bearer: string) {
  const client = yield* HttpClient.HttpClient;

  const response = yield* client.execute(
    HttpClientRequest.get(new URL("/user", server.api)).pipe(HttpClientRequest.bearerToken(bearer))
  );

  return response.status;
});

export const endOnServer = Effect.fn(function* (server: Pick<LocalServer, "api">, bearer: string) {
  const client = yield* HttpClient.HttpClient;

  yield* client
    .execute(
      HttpClientRequest.post(new URL("/app/session/logout", server.api)).pipe(
        HttpClientRequest.bearerToken(bearer)
      )
    )
    .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
});

export const storedBearer = SecureStorage.pipe(
  Effect.service,
  Effect.flatMap((storage) => storage.read),
  Effect.map(Option.map(({ bearer }) => bearer))
);
