import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { maxWhatsAppWebhookBytes } from "./declarations";
import { receiveWhatsAppWebhook } from "./whatsapp-runtime";

type HeldBody = Readonly<{
  request: Request;
  cancelling: Deferred.Deferred<void>;
  locked: () => boolean;
}>;

const receive = receiveWhatsAppWebhook({
  BROWSER_ORIGIN: "https://app.fidy.invalid",
  KAPSO_API_KEY: "kapso-api-key",
  KAPSO_WEBHOOK_SECRET: "webhook-body-secret-32-characters",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: "portfolio",
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "123456789012345",
  onHostedText: () => Promise.reject(new Error("no turn expected")),
});

const unsettled = (): Promise<void> => Promise.withResolvers<void>().promise;

const bodyWithEndlessCancel = (
  pull: UnderlyingDefaultSource<Uint8Array>["pull"]
): Effect.Effect<HeldBody> =>
  Effect.gen(function* () {
    const cancelling = yield* Deferred.make<void>();

    const body = new ReadableStream<Uint8Array>(
      {
        pull,
        cancel: (): Promise<void> => {
          Deferred.doneUnsafe(cancelling, Effect.void);

          return unsettled();
        },
      },
      { highWaterMark: 0 }
    );

    const request = new Request("https://ingress.fidy.invalid/providers/kapso/callback", {
      method: "POST",
      headers: { "x-webhook-event": "whatsapp.message.received" },
      body,
      duplex: "half",
    });

    return { request, cancelling, locked: () => request.body?.locked ?? false };
  });

describe("WhatsApp webhook body", () => {
  it.effect(
    "settles at once when interrupted while reading, cancelling and releasing the body",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();

        const { request, cancelling, locked } = yield* bodyWithEndlessCancel(() => {
          Deferred.doneUnsafe(reading, Effect.void);

          return unsettled();
        });

        const receiving = yield* Effect.forkChild(receive(request));

        yield* Deferred.await(reading);
        yield* Fiber.interrupt(receiving);

        expect([yield* Deferred.isDone(cancelling), locked()]).toStrictEqual([true, false]);
      })
  );

  it.effect("answers 413 to a body over the limit without waiting for its cancellation", () =>
    Effect.gen(function* () {
      const { request, cancelling, locked } = yield* bodyWithEndlessCancel((controller) =>
        controller.enqueue(new Uint8Array(maxWhatsAppWebhookBytes + 1))
      );

      const response = yield* receive(request);

      expect([response.status, yield* Deferred.isDone(cancelling), locked()]).toStrictEqual([
        413,
        true,
        false,
      ]);
    })
  );
});
