import { describe, expect, it } from "@effect/vitest";
import { Cause, DateTime, Effect, Exit, Option, Redacted } from "effect";
import { Hex } from "effect/encoding";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  InvalidWhatsAppPayload,
  InvalidWhatsAppSignature,
  type WhatsAppDisclosureLifecycleEvidence,
  type WhatsAppHostedLifecycleEvidence,
  type WhatsAppLifecycleAuthentication,
  WhatsAppPayloadTooLarge,
  maxWhatsAppWebhookBytes,
} from "./declarations";
import { authenticateDisclosureStatus, authenticateHostedStatus } from "./operations";
import { lifecycleVerifier } from "./runtime";

type Delivery = Readonly<{
  rawBody: Uint8Array;
  eventName: string;
  secret: string;
  signature: string;
}>;

const webhookSecret = "test-webhook-secret-32-characters";

const token = "11111111-1111-4111-8111-111111111111";

const messageId = "wamid.lifecycle-test";

const delivered = "whatsapp.message.delivered";

const vectorBody = `{"message":{"id":"wamid.lifecycle-test","kapso":{"statuses":[{"id":"wamid.lifecycle-test","status":"delivered","timestamp":"1775217900","biz_opaque_callback_data":"11111111-1111-4111-8111-111111111111"}]}},"phone_number_id":"123456789"}`;

const vectorSignature = "5b1babb145b0a2550a9788dceaf627582c55be37590c7f3c8e38e421339ded42";

const at = (iso: string): string => String(DateTime.toEpochMillis(DateTime.makeUnsafe(iso)) / 1000);

type RawStatus = Partial<
  Readonly<{
    id: string;
    status: string;
    timestamp: string;
    biz_opaque_callback_data: string;
    recipient_user_id: string;
    recipient_id: string;
    errors: ReadonlyArray<Readonly<{ code: number }>>;
  }>
>;

const status = (fields: RawStatus = {}): RawStatus => ({
  id: messageId,
  status: "delivered",
  timestamp: "1775217900",
  biz_opaque_callback_data: token,
  ...fields,
});

const eventBody = (statuses: ReadonlyArray<RawStatus>): string =>
  JSON.stringify({ message: { id: messageId, kapso: { statuses } }, phone_number_id: "123456789" });

const delivery = (
  body: string,
  eventName = delivered,
  signingKey = webhookSecret
): Effect.Effect<Delivery> => {
  const rawBody = new TextEncoder().encode(body);

  return Effect.tryPromise(() =>
    crypto.subtle
      .importKey(
        "raw",
        new TextEncoder().encode(signingKey),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      )
      .then((hmac) => crypto.subtle.sign("HMAC", hmac, rawBody))
  ).pipe(
    Effect.orDie,
    Effect.map((digest) => ({
      rawBody,
      eventName,
      secret: webhookSecret,
      signature: Hex.encode(new Uint8Array(digest)),
    }))
  );
};

const authentication = ({ secret, ...signed }: Delivery): WhatsAppLifecycleAuthentication => ({
  ...signed,
  secret: Redacted.make(secret),
  receivedAt: DateTime.makeUnsafe("2026-04-03T12:10:00Z"),
});

const settle = <A, E>(exit: Exit.Exit<A, E>): Exit.Exit<A, unknown> =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.squash, Exit.fail) : exit;

const hosted = (
  signed: Delivery
): Effect.Effect<Exit.Exit<WhatsAppHostedLifecycleEvidence, unknown>> =>
  authenticateHostedStatus(authentication(signed)).pipe(Effect.exit, Effect.map(settle));

const disclosure = (
  signed: Delivery
): Effect.Effect<Exit.Exit<WhatsAppDisclosureLifecycleEvidence, unknown>> =>
  authenticateDisclosureStatus(authentication(signed)).pipe(Effect.exit, Effect.map(settle));

const invalid = Exit.fail(new InvalidWhatsAppPayload());

const unsigned = Exit.fail(new InvalidWhatsAppSignature());

const outcomeAndTime = (
  exit: Exit.Exit<WhatsAppDisclosureLifecycleEvidence, unknown>
): Exit.Exit<ReadonlyArray<unknown>, unknown> =>
  Exit.map(exit, (evidence) => [evidence.outcome, evidence.occurredAt]);

describe("Kapso delivery status webhook", () => {
  it.effect.each([
    ["delivered", delivered],
    ["sent", "whatsapp.message.sent"],
  ] as const)("reports a hosted %s status with its message and correlation", ([outcome, name]) =>
    Effect.gen(function* () {
      const exit = yield* hosted(yield* delivery(eventBody([status({ status: outcome })]), name));

      expect(
        Exit.map(exit, (evidence) => ({
          outcome: evidence.outcome,
          correlationToken: evidence.correlationToken,
          providerMessageId: evidence.messageEvidence.providerMessageId,
          businessPhoneNumberId: evidence.businessPhoneNumberId,
          occurredAt: DateTime.formatIso(evidence.occurredAt),
        }))
      ).toStrictEqual(
        Exit.succeed({
          outcome,
          correlationToken: token,
          providerMessageId: messageId,
          businessPhoneNumberId: "123456789",
          occurredAt: "2026-04-03T12:05:00.000Z",
        })
      );
    })
  );

  it.effect("refuses a forged signature or a short secret without revealing the secret", () =>
    Effect.gen(function* () {
      const body = eventBody([status()]);

      const forged = yield* hosted(
        yield* delivery(body, delivered, "forged-webhook-secret-32-characters")
      );

      expect(forged).toStrictEqual(unsigned);
      expect(Exit.isFailure(forged) && Cause.pretty(forged.cause)).not.toContain(webhookSecret);
      expect(
        yield* hosted({
          ...(yield* delivery(body, delivered, "short-secret-15")),
          secret: "short-secret-15",
        })
      ).toStrictEqual(unsigned);
    })
  );

  it.effect.each([
    ["one second after", "2026-04-03T12:01:59Z", "2026-04-03T12:02:00Z"],
    ["at the same second as", "2026-04-03T12:02:00Z", "2026-04-03T12:02:00Z"],
  ] as const)(
    "accepts a delivered Disclosure status %s the sent one, in either order",
    ([, sentAt, deliveredAt]) =>
      Effect.gen(function* () {
        const sent = status({ status: "sent", timestamp: at(sentAt) });
        const deliveredStatus = status({ timestamp: at(deliveredAt) });

        const outcomes = yield* Effect.forEach(
          [
            [sent, deliveredStatus],
            [deliveredStatus, sent],
          ],
          (statuses) =>
            delivery(eventBody(statuses)).pipe(
              Effect.flatMap(disclosure),
              Effect.map(outcomeAndTime)
            )
        );

        const accepted = Exit.succeed(["accepted", DateTime.makeUnsafe("2026-04-03T12:02:00Z")]);

        expect(outcomes).toStrictEqual([accepted, accepted]);
      })
  );

  it.effect.each([
    [{ status: "failed", errors: [{ code: 130429 }] }, "rate_limited", true],
    [{ status: "failed", errors: [{ code: 131000 }] }, "provider_unavailable", true],
    [{ status: "failed", errors: [{ code: 131016 }] }, "provider_unavailable", true],
    [{ status: "failed", errors: [{ code: 999999 }] }, "invalid_response", false],
    [{ status: "failed" }, "invalid_response", false],
  ] as const)("classifies the failed status %j as %s", ([fields, reason, automaticRetry]) =>
    Effect.gen(function* () {
      const exit = yield* disclosure(
        yield* delivery(eventBody([status(fields)]), "whatsapp.message.failed")
      );

      expect(
        Exit.map(exit, (evidence) =>
          evidence.outcome === "failed" ? [evidence.reason, evidence.automaticRetry] : []
        )
      ).toStrictEqual(Exit.succeed([reason, automaticRetry]));
    })
  );

  it.effect.each([
    [
      "an event name that contradicts the latest status",
      eventBody([
        status({ status: "sent", timestamp: at("2026-04-03T12:01:00Z") }),
        status({ timestamp: at("2026-04-03T12:02:00Z") }),
      ]),
      "whatsapp.message.sent",
    ],
    [
      "a delivered status older than the sent one",
      eventBody([
        status({ timestamp: at("2026-04-03T12:01:00Z") }),
        status({ status: "sent", timestamp: at("2026-04-03T12:02:00Z") }),
      ]),
      delivered,
    ],
    ["no status", eventBody([]), delivered],
    ["a status for another message", eventBody([status({ id: "wamid.other" })]), delivered],
    ["an unsupported event name", eventBody([status()]), "whatsapp.message.typing"],
    ["a timestamp out of range", eventBody([status({ timestamp: "8640000000001" })]), delivered],
    [
      "a timestamp ten minutes in the future",
      eventBody([status({ timestamp: at("2026-04-03T12:20:00Z") })]),
      delivered,
    ],
    [
      "statuses that name different recipients",
      eventBody([
        status({ status: "sent", recipient_user_id: "CO.1111", timestamp: "1775217800" }),
        status({ recipient_user_id: "CO.2222" }),
      ]),
      delivered,
    ],
  ] as const)("refuses %s", ([, body, name]) =>
    Effect.gen(function* () {
      expect(yield* hosted(yield* delivery(body, name))).toStrictEqual(invalid);
    })
  );

  it.effect("takes a read message as delivered, also when its delivery was never reported", () =>
    Effect.gen(function* () {
      const exit = yield* hosted(
        yield* delivery(
          eventBody([
            status({ status: "sent", timestamp: at("2026-04-03T12:01:00Z") }),
            status({ status: "read", timestamp: at("2026-04-03T12:02:00Z") }),
          ]),
          "whatsapp.message.read"
        )
      );

      expect(Exit.map(exit, ({ outcome }) => outcome)).toStrictEqual(Exit.succeed("delivered"));
    })
  );

  it.effect("refuses a body over the limit before checking its signature or JSON", () =>
    Effect.gen(function* () {
      const unsignedBody = (length: number): Delivery => ({
        rawBody: new Uint8Array(length),
        eventName: delivered,
        secret: webhookSecret,
        signature: "",
      });

      expect(yield* hosted(unsignedBody(maxWhatsAppWebhookBytes + 1))).toStrictEqual(
        Exit.fail(new WhatsAppPayloadTooLarge())
      );
      expect(yield* hosted(unsignedBody(maxWhatsAppWebhookBytes))).toStrictEqual(unsigned);
    })
  );

  it.effect.each([
    ["lowercase", vectorSignature],
    ["uppercase", vectorSignature.toUpperCase()],
  ] as const)("accepts the known HMAC-SHA256 vector in %s hex", ([, signature]) =>
    Effect.gen(function* () {
      const exit = yield* hosted({ ...(yield* delivery(vectorBody)), signature });

      expect(Exit.map(exit, ({ outcome }) => outcome)).toStrictEqual(Exit.succeed("delivered"));
    })
  );

  it.effect.each([
    [
      "an altered signature",
      `${vectorSignature.slice(0, 31)}c${vectorSignature.slice(32)}`,
      vectorBody,
    ],
    ["a short signature", vectorSignature.slice(0, 62), vectorBody],
    ["a long signature", `${vectorSignature}00`, vectorBody],
    ["an empty signature", "", vectorBody],
    ["a non-hex signature", `zz${vectorSignature.slice(2)}`, vectorBody],
    ["a wrong signature before reading invalid JSON", vectorSignature, "{not json"],
  ] as const)("refuses %s", ([, signature, body]) =>
    Effect.gen(function* () {
      expect(yield* hosted({ ...(yield* delivery(body)), signature })).toStrictEqual(unsigned);
    })
  );
});

const hintBody = JSON.stringify({
  message: { id: messageId, kapso: { direction: "outbound", status: "delivered" } },
  phone_number_id: "123456789",
});

const storedMessage = JSON.stringify({
  id: messageId,
  kapso: {
    direction: "outbound",
    phone_number_id: "123456789",
    statuses: [status({ recipient_id: "573009876543" })],
  },
});

type Verified = Readonly<{
  reads: ReadonlyArray<string>;
  recipients: Exit.Exit<Option.Option<ReadonlyArray<unknown>>, unknown>;
}>;

const verify = (body: string, stored: string): Effect.Effect<Verified> =>
  Effect.gen(function* () {
    const reads: Array<string> = [];

    const httpClient = HttpClient.make((request) =>
      Effect.sync(() => {
        reads.push(request.url);

        return HttpClientResponse.fromWeb(request, new Response(stored));
      })
    );

    const exit = yield* lifecycleVerifier({
      apiKey: Redacted.make("kapso-api-key"),
      httpClient,
      admitLookup: () => Effect.void,
    })(authentication(yield* delivery(body))).pipe(Effect.exit, Effect.map(settle));

    return {
      reads,
      recipients: Exit.map(
        exit,
        Option.map((evidence) => [evidence.recipientUserId, evidence.recipientPhone])
      ),
    };
  });

describe("Kapso lifecycle verifier", () => {
  it.effect("keeps the recipient from the event's statuses and reads nothing", () =>
    Effect.gen(function* () {
      const verified = yield* verify(
        eventBody([status({ recipient_user_id: "CO.1234", recipient_id: "573001234567" })]),
        storedMessage
      );

      expect(verified).toStrictEqual({
        reads: [],
        recipients: Exit.succeed(
          Option.some([Option.some("CO.1234"), Option.some("+573001234567")])
        ),
      });
    })
  );

  it.effect("reads the message once from Kapso when the event has no statuses", () =>
    Effect.gen(function* () {
      const verified = yield* verify(hintBody, storedMessage);

      expect([verified.reads.length, verified.recipients]).toStrictEqual([
        1,
        Exit.succeed(Option.some([Option.none(), Option.some("+573009876543")])),
      ]);
    })
  );
});
