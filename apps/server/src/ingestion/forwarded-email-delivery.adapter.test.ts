import { it } from "@effect/vitest";
import { Clock, Effect, Exit, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import type { ForwardedEmailWork } from "./ingestion-contract";
import { receiveForwardedEmailWork } from "./ingestion-runtime";

const dayMs = 86_400_000;

type Delivery = Readonly<{ coordinator: string; request: Request }>;

const nextTurn = (): Promise<void> => Effect.runPromise(Effect.yieldNow);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const deliver = Effect.fn(function* (
  bodies: ReadonlyArray<unknown>,
  answer: (delivery: Delivery) => Promise<Response> = () =>
    Promise.resolve(new Response(null, { status: 204 }))
) {
  const deliveries: Delivery[] = [];
  const acknowledged: number[] = [];

  const outcome = yield* Effect.exit(
    Effect.tryPromise(() =>
      receiveForwardedEmailWork({
        messages: bodies.map((body, index) => ({
          body,
          ack: (): number => acknowledged.push(index),
        })),
        coordinator: {
          getByName: (coordinator) => ({
            fetch: (input, init): Promise<Response> => {
              const delivery = { coordinator, request: new Request(input, init) };
              deliveries.push(delivery);

              return answer(delivery);
            },
          }),
        },
      })
    )
  );

  const received = yield* Effect.forEach(deliveries, ({ coordinator, request }) =>
    Effect.map(
      Effect.tryPromise(() => request.text()),
      (body) => ({
        coordinator,
        body: decodeBody(body),
        parent: request.headers.get("x-fidy-traceparent"),
      })
    )
  );

  return {
    accepted: Exit.isSuccess(outcome),
    received,
    acknowledged: acknowledged.toSorted((left, right) => left - right),
  };
});

type Work = Omit<typeof ForwardedEmailWork.Type, "traceContext">;

const work = (): Work => ({
  receiptId: newId(),
  userId: newId(),
});

afterEach(() => {
  vi.useRealTimers();
});

it.live("attempts every message once, four at a time, and acknowledges only the delivered", () =>
  Effect.gen(function* () {
    const batch = Array.from({ length: 10 }, work);
    const [refused, unreachable] = [batch[1]?.userId, batch[4]?.userId];
    let running = 0;
    let peak = 0;

    const { accepted, received, acknowledged } = yield* deliver(batch, ({ coordinator }) => {
      running += 1;
      peak = Math.max(peak, running);

      return nextTurn().then(() => {
        running -= 1;

        if (coordinator === unreachable) throw new Error("The coordinator is unreachable");

        return new Response(null, { status: coordinator === refused ? 503 : 204 });
      });
    });

    expect(peak).toBe(4);
    expect(received).toEqual(
      batch.map((body) => ({ coordinator: body.userId, body, parent: null }))
    );
    expect(acknowledged).toEqual([0, 2, 3, 5, 6, 7, 8, 9]);
    expect(accepted).toBe(false);
  })
);

it.live("forwards only a valid trace context captured within a day", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });

    const traceContext = {
      version: 1,
      traceId: "a".repeat(32),
      parentSpanId: "b".repeat(16),
      sampled: true,
      capturedAtUnixMilliseconds: now - dayMs,
    };

    const traced = { ...work(), traceContext };
    const plain = work();

    const { accepted, received, acknowledged } = yield* deliver([
      traced,
      { ...plain, traceContext: { ...traceContext, traceId: "0".repeat(32) } },
      { ...plain, traceContext: { ...traceContext, capturedAtUnixMilliseconds: now - dayMs - 1 } },
      { ...plain, traceContext: { ...traceContext, baggage: "user@example.com" } },
    ]);

    const dropped = { coordinator: plain.userId, body: plain, parent: null };
    expect(received).toEqual([
      {
        coordinator: traced.userId,
        body: traced,
        parent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      },
      dropped,
      dropped,
      dropped,
    ]);
    expect(acknowledged).toEqual([0, 1, 2, 3]);
    expect(accepted).toBe(true);
  })
);
