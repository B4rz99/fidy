import {
  BrowserLoginPairingInvalidApi,
  PendingBrowserLoginPairing,
  ResourceLimited,
} from "@fidy/server/client";
import { Clock, DateTime, Duration, Effect, Latch, Option, Schema } from "effect";
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

type Answered = Effect.Effect<
  HttpClientResponse.HttpClientResponse,
  HttpClientError.HttpClientError
>;

type Exchange = Readonly<{ request: HttpClientRequest.HttpClientRequest; answered: Answered }>;

export type Answer = (exchange: Exchange) => Answered;

const unavailableStatus = 503;

const limitedStatus = 429;

const cut = ({ request }: Exchange): Answered =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "connection lost" }),
    })
  );

const respond = ({ request }: Exchange, response: () => Response): Answered =>
  Effect.sync(() => HttpClientResponse.fromWeb(request, response()));

export const answering =
  (response: () => Response): Answer =>
  (exchange) =>
    respond(exchange, response);

export const noConnection: Answer = cut;

export const lostAnswer: Answer = (exchange) => Effect.andThen(exchange.answered, cut(exchange));

export const noAnswer: Answer = () => Effect.never;

export const unavailable: Answer = (exchange) =>
  respond(exchange, () => new Response(null, { status: unavailableStatus }));

export const appliedYetUnavailable: Answer = (exchange) =>
  Effect.andThen(exchange.answered, unavailable(exchange));

const invalidStatus = 400;

export const refusedAsInvalid: Answer = (exchange) =>
  respond(exchange, () =>
    Response.json(
      { error: { code: "validation_failed", message: "Refused.", fields: [] }, next: [] },
      { status: invalidStatus }
    )
  );

const encodeLimited = Schema.encodeSync(ResourceLimited);

export const limitedFor = (retryAfterSeconds: number): Answer =>
  answering(() =>
    Response.json(
      encodeLimited(
        ResourceLimited.make({
          error: { code: "rate_limited", message: "Wait before asking again.", retryAfterSeconds },
          next: [],
        })
      ),
      { status: limitedStatus }
    )
  );

export const limited: Answer = limitedFor(1);

export const refusedPairing: Answer = answering(() =>
  Response.json(
    Schema.encodeSync(BrowserLoginPairingInvalidApi)(
      BrowserLoginPairingInvalidApi.make({
        error: {
          code: "pairing_invalid",
          message: "Esta vinculación ya no es válida. Inicia de nuevo.",
        },
      })
    ),
    { status: invalidStatus }
  )
);

const pendingStatus = 202;

export const pendingFor = (pollingIntervalSeconds: number): Answer =>
  answering(() =>
    Response.json(
      Schema.encodeSync(PendingBrowserLoginPairing)({
        status: "pending_approval",
        expiresAt: DateTime.makeUnsafe("2026-03-18T15:10:00.000Z"),
        pollingIntervalSeconds,
      }),
      { status: pendingStatus }
    )
  );

export const unreadable: Answer = answering(() => Response.json({ status: "unknown" }));

export const normally: Answer = ({ answered }) => answered;

export const repeatingTheFirst = (): Answer => {
  const first = { body: Option.none<Schema.Json>() };

  return (exchange) =>
    Option.match(first.body, {
      onSome: (body) => respond(exchange, () => Response.json(body)),
      onNone: () =>
        exchange.answered.pipe(
          Effect.flatMap(({ json }) => json),
          Effect.tap((body) =>
            Effect.sync(() => {
              first.body = Option.some(body);
            })
          ),
          Effect.flatMap((body) => respond(exchange, () => Response.json(body)))
        ),
    });
};

const admissionInterval = Duration.millis(100);

export const admittedBy = Effect.fnUntraced(function* (server: HttpClient.HttpClient) {
  const live = yield* Clock.Clock;

  return HttpClient.transform(server, (answered) =>
    answered.pipe(
      Effect.tap(({ status }) =>
        status === limitedStatus ? live.sleep(admissionInterval) : Effect.void
      ),
      Effect.repeat({ until: ({ status }) => status !== limitedStatus, times: 50 })
    )
  );
});

export type Held = Readonly<{ asked: Effect.Effect<void>; release: Effect.Effect<void> }>;

export type Network = Readonly<{
  client: HttpClient.HttpClient;
  requests: () => ReadonlyArray<string>;
  sent: (request: string) => number;
  sentAt: (request: string) => ReadonlyArray<number>;
  answerNext: (request: string, ...answers: ReadonlyArray<Answer>) => void;
  answerAll: (request: string, answer: Answer) => void;
  answerNormally: () => void;
  disconnect: () => void;
  hold: (request: string, whenReleased?: Answer) => Effect.Effect<Held>;
  holdAnswer: (request: string) => Effect.Effect<Held>;
}>;

const submissionPath = /^(\/ingestion\/(?:files|statements)\/)[^/]+$/u;

const pathOf = (url: string): string => new URL(url).pathname.replace(submissionPath, "$1:id");

const holding = Effect.fnUntraced(function* (
  answerWhen: (turn: Effect.Effect<void>) => Answer,
  answerNext: (answer: Answer) => void
) {
  const asked = yield* Latch.make();
  const released = yield* Latch.make();

  answerNext(answerWhen(Effect.andThen(asked.open, released.await)));

  return { asked: asked.await, release: Effect.asVoid(released.open) } satisfies Held;
});

export const networkOver = (base: HttpClient.HttpClient): Network => {
  const seen: Array<Readonly<{ asked: string; at: number }>> = [];
  const next = new Map<string, ReadonlyArray<Answer>>();
  const all = new Map<string, Answer>();
  const connection = { isDown: false };

  const answerTo = (request: string): Answer => {
    const [first, ...others] = next.get(request) ?? [];

    if (connection.isDown) return noConnection;

    next.set(request, others);

    return first ?? all.get(request) ?? normally;
  };

  const answerNext: Network["answerNext"] = (request, ...answers) => {
    const waiting = next.get(request) ?? [];

    next.set(request, [...waiting, ...answers]);
  };

  return {
    client: HttpClient.transform(base, (answered, request) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) => {
        const asked = `${request.method} ${pathOf(request.url)}`;

        seen.push({ asked, at });

        return Effect.andThen(Effect.yieldNow, answerTo(asked)({ request, answered }));
      })
    ),
    requests: () => seen.map(({ asked }) => asked),
    sent: (request) => seen.filter(({ asked }) => asked === request).length,
    sentAt: (request) => seen.flatMap(({ asked, at }) => (asked === request ? [at] : [])),
    answerNext,
    answerAll: (request, answer): void => {
      all.set(request, answer);
    },
    answerNormally: (): void => {
      connection.isDown = false;
      next.clear();
      all.clear();
    },
    disconnect: (): void => {
      connection.isDown = true;
    },
    hold: (request, whenReleased = normally) =>
      holding(
        (turn) => (exchange) => Effect.andThen(turn, whenReleased(exchange)),
        (answer) => answerNext(request, answer)
      ),
    holdAnswer: (request) =>
      holding(
        (turn) =>
          ({ answered }) =>
            Effect.tap(answered, turn),
        (answer) => answerNext(request, answer)
      ),
  };
};
