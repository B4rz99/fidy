import { type BrowserHttpBoundary, browserHttpClientLayer } from "@/transport/browser-http-policy";
import { Clock, Context, Duration, Effect, Layer, type Scope } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  type HttpMethod,
} from "effect/http";
import type { Tally } from "../support/transitions";

export const apiOrigin = "https://api.test.fidyapp.com";

type Exchange = Readonly<{
  request: HttpClientRequest.HttpClientRequest;
  signal: AbortSignal;
  count: number;
}>;

export type StandInNetwork = Readonly<{
  requests: Array<HttpClientRequest.HttpClientRequest>;
  layer: Layer.Layer<HttpClient.HttpClient>;
}>;

export const standInNetwork = (
  answer: (exchange: Exchange) => Effect.Effect<Response, HttpClientError.HttpClientError>
): StandInNetwork => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];

  const client = HttpClient.make((request, _url, signal) =>
    Effect.suspend(() => answer({ request, signal, count: requests.push(request) })).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response))
    )
  );

  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

export const clientFrom = ({
  layer,
}: Pick<StandInNetwork, "layer">): Effect.Effect<HttpClient.HttpClient, never, Scope.Scope> =>
  Effect.map(Layer.build(layer), Context.get(HttpClient.HttpClient));

export const policyClient = ({
  layer,
  boundary = "canonical",
}: Pick<StandInNetwork, "layer"> &
  Partial<Readonly<{ boundary: BrowserHttpBoundary }>>): ReturnType<typeof clientFrom> =>
  clientFrom({ layer: layer.pipe(browserHttpClientLayer(boundary, apiOrigin)) });

export const getFrom = (path: string): HttpClientRequest.HttpClientRequest =>
  HttpClientRequest.get(`${apiOrigin}${path}`);

export const postTo = (path: string): HttpClientRequest.HttpClientRequest =>
  HttpClientRequest.post(`${apiOrigin}${path}`);

export const rateLimitedBody = {
  error: { code: "rate_limited", message: "Wait before trying again." },
  next: [],
};

export const resourceRefusal = (retryAfter: string): Response =>
  Response.json(rateLimitedBody, { status: 429, headers: { "retry-after": retryAfter } });

export const transportError = ({
  method = "GET",
  ...details
}: Partial<
  Readonly<{ method: HttpMethod.HttpMethod; description: string }>
> = {}): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request: HttpClientRequest.make(method)("https://browser-api.invalid"),
      ...details,
    }),
  });

const longestRefusalDelay = 5_000;

export const tallyingRefusalWaits =
  (waits: Tally) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Clock.Clock, (clock) =>
      Effect.provideService(effect, Clock.Clock, {
        ...clock,
        sleep: (duration) => {
          const milliseconds = Duration.toMillis(duration);

          return milliseconds > 0 && milliseconds <= longestRefusalDelay
            ? Effect.andThen(waits.add, clock.sleep(duration))
            : clock.sleep(duration);
        },
      })
    );

const unsettled = (): Promise<void> => Promise.withResolvers<void>().promise;

export type NativeBody = Readonly<{
  response: Response;
  cancellations: () => number;
  reading: Promise<void>;
  cancelled: Promise<void>;
}>;

export const nativeBody = ({
  pull = unsettled,
  cancel = unsettled,
  ...init
}: ResponseInit &
  Partial<
    Readonly<{
      pull: (controller: ReadableStreamDefaultController<unknown>) => void | Promise<void>;
      cancel: () => Promise<void>;
    }>
  > = {}): NativeBody => {
  let cancellations = 0;
  const reading = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();

  const stream = new ReadableStream<unknown>(
    {
      pull: (controller): void | Promise<void> => {
        reading.resolve();

        return pull(controller);
      },
      cancel: (): Promise<void> => {
        cancellations += 1;
        cancelled.resolve();

        return cancel();
      },
    },
    { highWaterMark: 0 }
  );

  return {
    response: new Response(stream, init),
    cancellations: () => cancellations,
    reading: reading.promise,
    cancelled: cancelled.promise,
  };
};

export const nativeFetch = (
  respond: (url: string, init: RequestInit) => Promise<Response>
): typeof globalThis.fetch =>
  Object.assign(
    (input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
      respond(String(input), init),
    { preconnect: globalThis.fetch.preconnect }
  );
