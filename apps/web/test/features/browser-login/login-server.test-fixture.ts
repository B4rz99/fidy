import type { StartedBrowserLoginPairing } from "@fidy/server/client";
import { DateTime, Effect, Option, Schema } from "effect";
import { vi } from "vitest";

export const apiOrigin = "https://api.test.fidyapp.com";

const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-03T15:00:00Z"));

const millisecondsPerSecond = 1000;

const secondsAfterStart = (seconds: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(startedAt + seconds * millisecondsPerSecond));

export const elapsedSeconds = (): number =>
  (DateTime.toEpochMillis(DateTime.nowUnsafe()) - startedAt) / millisecondsPerSecond;

export const pass = (seconds: number): Effect.Effect<void> =>
  Effect.tryPromise(() => vi.advanceTimersByTimeAsync(seconds * millisecondsPerSecond)).pipe(
    Effect.asVoid,
    Effect.orDie
  );

export type Answer = Effect.Effect<Response>;

const send = (
  status: number,
  text: string,
  end: (controller: ReadableStreamDefaultController<Uint8Array>) => void
): Answer =>
  Effect.sync(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller): void =>
            controller.enqueue(Uint8Array.from(new TextEncoder().encode(text))),
          pull: end,
        }),
        { status, headers: { "content-type": "application/json" } }
      )
  );

export const replyWith =
  (status: number) =>
  (body: unknown): Answer =>
    send(status, JSON.stringify(body), (controller) => controller.close());

const statuses = { ok: 200, accepted: 202, invalid: 400, limited: 429, unavailable: 503 };

export const reply = replyWith(statuses.ok);

export const acknowledge = replyWith(statuses.accepted);

export const unreachable: Answer = Effect.die(new TypeError("Failed to fetch"));

export const silent: Answer = Effect.never;

export const cutOff: Answer = send(statuses.ok, '{"status":', (controller) =>
  controller.error(new TypeError("network error"))
);

const pollingIntervalSeconds = 5;

const lifetimeSeconds = 600;

export const pendingEvery = (seconds: number): Answer =>
  acknowledge({
    status: "pending_approval",
    expiresAt: secondsAfterStart(lifetimeSeconds),
    pollingIntervalSeconds: seconds,
  });

export const pending = pendingEvery(pollingIntervalSeconds);

export const authenticated = reply({ status: "authenticated" });

export const limited = (retryAfterSeconds: number): Answer =>
  replyWith(statuses.limited)({ error: { code: "rate_limited", retryAfterSeconds } });

export const unavailable = replyWith(statuses.unavailable)({
  error: {
    code: "rate_limited",
    message: "El inicio de sesión no está disponible temporalmente. Intenta de nuevo más tarde.",
  },
});

export const refused = replyWith(statuses.invalid)({
  error: {
    code: "pairing_invalid",
    message: "Esta vinculación ya no es válida. Inicia de nuevo.",
  },
});

export const unreadable = reply({ status: "later" });

export const startedPairing = (
  expiresInSeconds = lifetimeSeconds
): typeof StartedBrowserLoginPairing.Encoded => ({
  pairingId: "30000000-0000-4000-8000-000000000001",
  privateVerifier: "verifier-0123456789-0123456789-0123456789-A",
  publicCode: "BCDF-GHJK",
  confirmationNumber: 47,
  expiresAt: secondsAfterStart(expiresInSeconds),
  pollingIntervalSeconds,
});

export const pollPath = "/web/pairings/redeem";

export type Answers = Readonly<Record<string, ReadonlyArray<Answer>>>;

export type LoginServer = Readonly<{
  requestedAt: (path: string) => ReadonlyArray<number>;
  sentTo: (path: string) => Effect.Effect<ReadonlyArray<Schema.Json>>;
  network: typeof globalThis.fetch;
}>;

const network = Object.assign(
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(),
  { preconnect: (): void => undefined }
);

export const installLoginServer = (answers: Answers): LoginServer => {
  const requests: Array<Readonly<{ path: string; at: number; sent: Response }>> = [];

  const requestedAt = (path: string): ReadonlyArray<number> =>
    requests.flatMap((request) => (request.path === path ? [request.at] : []));

  const sentTo = (path: string): Effect.Effect<ReadonlyArray<Schema.Json>> =>
    Effect.forEach(
      requests.filter((request) => request.path === path),
      ({ sent }) =>
        Effect.tryPromise(() => sent.text()).pipe(
          Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Json))),
          Effect.orDie
        )
    );

  vi.useFakeTimers({ now: startedAt });
  vi.stubGlobal(
    "fetch",
    network.mockImplementation((input, init) => {
      const { pathname: path } = new URL(new Request(input).url);
      const scripted = answers[path] ?? [];
      const answer = scripted[requestedAt(path).length] ?? scripted.at(-1);
      requests.push({ path, at: elapsedSeconds(), sent: new Response(init?.body) });

      return Effect.runPromise(
        answer ?? Effect.die(new Error(`Unexpected request to ${path}`)),
        Option.match(Option.fromNullishOr(init?.signal), {
          onNone: () => ({}),
          onSome: (signal) => ({ signal }),
        })
      );
    })
  );

  return { requestedAt, sentTo, network };
};
