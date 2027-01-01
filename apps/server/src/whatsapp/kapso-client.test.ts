import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";
import { TranscriptText } from "~/agent/model.pure";
import {
  E164PhoneNumber,
  WhatsAppBusinessPortfolioId,
  WhatsAppBusinessScopedUserId,
} from "~/identity/model.pure";
import { TelemetryHttpStatus } from "~/observability/declarations";
import { makeKapsoOutboundHttp } from "~/outbound-http/operations";
import { UnknownJsonString } from "~/schema-codecs/declarations";
import {
  DisclosureDeliveryCorrelationToken,
  type DisclosureDeliveryFailureReason,
  HostedDeliveryCorrelationToken,
  WhatsAppBusinessPhoneNumberId,
  WhatsAppConsentAcceptance,
  WhatsAppSendFailed,
  type WhatsAppSentMessage,
} from "./declarations";
import { makeHostedSender } from "./operations";
import { makeWhatsAppDelivery, unreadableSender } from "./runtime";

type Answer = (
  request: HttpClientRequest.HttpClientRequest
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

type Sent = Readonly<{ url: string; body: unknown }>;

type Kapso = Readonly<{
  requests: Array<Sent>;
  httpClient: HttpClient.HttpClient;
  apiKey: Redacted.Redacted<string>;
  sandboxPhoneNumberId: Option.Option<string>;
}>;

type HostedMessage = Parameters<ReturnType<typeof makeHostedSender>>[0];

type Json = Readonly<Record<string, Schema.Json>>;

type TextMessage = Readonly<{
  messaging_product: string;
  recipient_type: string;
  type: string;
  text: Readonly<{ body: string }>;
  biz_opaque_callback_data: string;
}>;

type Sending = Effect.Effect<WhatsAppSentMessage, WhatsAppSendFailed>;

const sandboxNumber = WhatsAppBusinessPhoneNumberId.make("123456789012345");

const businessNumber = WhatsAppBusinessPhoneNumberId.make("987654321098765");

const bsuid = WhatsAppBusinessScopedUserId.make("CO.13491208655302741918");

const phone = E164PhoneNumber.make("+573001234567");

const hostedToken = HostedDeliveryCorrelationToken.make("22222222-2222-4222-8222-222222222222");

const disclosureToken = DisclosureDeliveryCorrelationToken.make(
  "33333333-3333-4333-8333-333333333333"
);

const text = TranscriptText.make("Gastaste 12.500 pesos en Tienda Central");

const command = `CONFIRMAR ${"0123456789abcdef".repeat(4)}`;

const marker = "private-provider-body";

const replied =
  (status: number, content: string): Answer =>
  () =>
    Effect.succeed(new Response(content, { status }));

const repliedJson = (status: number, fields: Json): Answer =>
  replied(status, JSON.stringify({ ...fields, detail: marker }));

const accepted = (id: string, status = 200): Answer =>
  replied(status, JSON.stringify({ messaging_product: "whatsapp", messages: [{ id }] }));

const padding = "x".repeat(65_536);

const kapso = (answer: Answer = accepted("wamid.sent-1")): Kapso => {
  const requests: Array<Sent> = [];

  const httpClient = HttpClient.make((request) =>
    Effect.gen(function* () {
      const content = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "";

      requests.push({
        url: request.url,
        body: yield* Schema.decodeEffect(UnknownJsonString)(content).pipe(Effect.orDie),
      });

      return HttpClientResponse.fromWeb(request, yield* answer(request));
    })
  );

  return {
    requests,
    httpClient,
    apiKey: Redacted.make("kapso-api-key"),
    sandboxPhoneNumberId: Option.some(sandboxNumber),
  };
};

const hostedSend = (transport: Kapso, changes: Partial<HostedMessage> = {}): Sending =>
  makeHostedSender(transport)({
    recipient: bsuid,
    sandboxPhone: Option.some(phone),
    businessPhoneNumberId: businessNumber,
    text,
    correlationToken: hostedToken,
    confirmation: Option.none(),
    ...changes,
  });

const deliverySend = (
  transport: Kapso,
  deliveryMode: "bsuid" | "sandbox-phone",
  sandboxPhone: Option.Option<E164PhoneNumber> = Option.some(phone)
): Sending =>
  makeWhatsAppDelivery({
    deliveryMode,
    outboundHttp: makeKapsoOutboundHttp(transport),
    sandboxPhoneNumberId: Option.none(),
  }).sendText({
    businessPhoneNumberId: sandboxNumber,
    destination: { recipient: bsuid, sandboxPhone },
    text,
    confirmation: Option.none(),
    opaqueCallbackData: Option.some(disclosureToken),
  });

const rejected = (
  safeReason: DisclosureDeliveryFailureReason,
  status: Option.Option<number>,
  automaticRetry = false
): WhatsAppSendFailed =>
  new WhatsAppSendFailed({
    safeReason,
    deliveryCertainty: "rejected",
    automaticRetry,
    responseStatus: Option.map(status, (value) => TelemetryHttpStatus.make(value)),
  });

const ambiguous = (
  safeReason: DisclosureDeliveryFailureReason,
  status: Option.Option<number>
): WhatsAppSendFailed =>
  new WhatsAppSendFailed({
    safeReason,
    deliveryCertainty: "ambiguous",
    automaticRetry: false,
    responseStatus: Option.map(status, (value) => TelemetryHttpStatus.make(value)),
  });

const settle = <A, E>(exit: Exit.Exit<A, E>): Exit.Exit<A, unknown> =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.squash, Exit.fail) : exit;

const messagesUrl = (number: string): string =>
  `https://api.kapso.ai/meta/whatsapp/v24.0/${number}/messages`;

const textTo = <Address extends Readonly<Record<string, string>>>(
  address: Address,
  token: string
): Address & TextMessage => ({
  messaging_product: "whatsapp",
  recipient_type: "individual",
  ...address,
  type: "text",
  text: { body: text },
  biz_opaque_callback_data: token,
});

const bodies = (transport: Kapso): ReadonlyArray<unknown> =>
  transport.requests.map(({ body }) => body);

const echoed = (
  exit: Exit.Exit<WhatsAppSentMessage, WhatsAppSendFailed>
): ReadonlyArray<string> => {
  const shown = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";

  return [marker, text, "573001234567", bsuid].filter((secret) => shown.includes(secret));
};

const hanging =
  (started: Deferred.Deferred<void>, released: Deferred.Deferred<void>): Answer =>
  () =>
    Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Deferred.succeed(released, undefined))
    );

const lines = (line: string, count: number): string =>
  Array.from({ length: count }, () => line).join("\n");

const words = (word: string, count: number): string =>
  Array.from({ length: count }, () => word).join(" ");

const status = Option.some;

const noStatus = Option.none<number>();

describe("Kapso message sending", () => {
  it.effect.each([
    [
      "the hosted sender through the sandbox number addresses the phone",
      (transport: Kapso): Sending =>
        hostedSend(transport, { businessPhoneNumberId: sandboxNumber }),
      sandboxNumber,
      textTo({ to: "573001234567" }, hostedToken),
    ],
    [
      "the hosted sender through another number addresses the BSUID",
      (transport: Kapso): Sending => hostedSend(transport),
      businessNumber,
      textTo({ recipient: bsuid }, hostedToken),
    ],
    [
      "BSUID delivery addresses the BSUID",
      (transport: Kapso): Sending => deliverySend(transport, "bsuid"),
      sandboxNumber,
      textTo({ recipient: bsuid }, disclosureToken),
    ],
    [
      "sandbox phone delivery addresses the phone",
      (transport: Kapso): Sending => deliverySend(transport, "sandbox-phone"),
      sandboxNumber,
      textTo({ to: "573001234567" }, disclosureToken),
    ],
  ] as const)("%s and returns the provider message id", ([, send, number, body]) =>
    Effect.gen(function* () {
      const transport = kapso(accepted("wamid.route-1"));
      const sent = yield* send(transport);

      expect([sent.messageEvidence.providerMessageId, transport.requests]).toStrictEqual([
        "wamid.route-1",
        [{ url: messagesUrl(number), body }],
      ]);
    })
  );

  it.effect.each([
    [
      "the hosted sender",
      (transport: Kapso): Sending =>
        hostedSend(transport, {
          businessPhoneNumberId: sandboxNumber,
          sandboxPhone: Option.none(),
        }),
    ],
    [
      "sandbox phone delivery",
      (transport: Kapso): Sending => deliverySend(transport, "sandbox-phone", Option.none()),
    ],
  ] as const)("%s refuses a sandbox recipient without a phone before any request", ([, send]) =>
    Effect.gen(function* () {
      const transport = kapso();

      expect([settle(yield* Effect.exit(send(transport))), transport.requests]).toStrictEqual([
        Exit.fail(rejected("invalid_recipient", noStatus)),
        [],
      ]);
    })
  );

  it.effect("tells the sandbox phone that the voice note could not be processed", () =>
    Effect.gen(function* () {
      const transport = kapso();

      yield* unreadableSender(transport)({
        kind: "voice",
        caller: {
          businessPortfolioId: WhatsAppBusinessPortfolioId.make("portfolio"),
          businessScopedUserId: bsuid,
          parentBusinessScopedUserId: Option.none(),
          username: Option.none(),
          phoneNumber: Option.some(phone),
        },
        phoneNumberId: sandboxNumber,
      });

      expect(bodies(transport)).toStrictEqual([
        {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: "573001234567",
          type: "text",
          text: { body: "No pude procesar la nota de voz. Envíala de nuevo o escríbeme." },
        },
      ]);
    })
  );

  it.effect("returns the response status and the local time when the send completed", () =>
    Effect.gen(function* () {
      const transport = kapso((request) =>
        TestClock.adjust("13 seconds").pipe(Effect.andThen(accepted("wamid.later-1", 202)(request)))
      );

      expect(yield* hostedSend(transport)).toStrictEqual({
        messageEvidence: {
          channel: "whatsapp",
          provider: "kapso",
          providerMessageId: "wamid.later-1",
        },
        sentAt: DateTime.makeUnsafe(13_000),
        responseStatus: 202,
      });
    })
  );

  it.effect("interrupts the request when the send is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();

      const transport = kapso(hanging(started, released));

      const sending = yield* Effect.forkChild(hostedSend(transport));

      yield* Deferred.await(started);
      yield* Fiber.interrupt(sending);

      expect(yield* Deferred.isDone(released)).toBe(true);
    })
  );

  it.effect("reports an ambiguous timeout when Kapso does not answer in 15 seconds", () =>
    Effect.gen(function* () {
      const sending = yield* hostedSend(kapso(() => Effect.never)).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true })
      );

      yield* TestClock.adjust("15 seconds");

      expect(settle(yield* Fiber.join(sending))).toStrictEqual(
        Exit.fail(ambiguous("timeout", noStatus))
      );
    })
  );

  it.effect.each([
    [
      "a sandbox BSUID refusal with 400",
      repliedJson(400, { error: "Sandbox numbers do not support BSUID recipients" }),
      rejected("sandbox_bsuid_unsupported", status(400)),
    ],
    [
      "a sandbox BSUID refusal with 403",
      repliedJson(403, { error: "BSUID recipients are not supported in sandbox mode" }),
      rejected("sandbox_bsuid_unsupported", status(403)),
    ],
    [
      "code 131026",
      repliedJson(400, { error: { code: 131026 } }),
      rejected("invalid_recipient", status(400)),
    ],
    [
      "code 131047",
      repliedJson(400, { error: { code: 131047 } }),
      rejected("conversation_window_closed", status(400)),
    ],
    ["status 429", repliedJson(429, {}), rejected("rate_limited", status(429), true)],
    [
      "code 4",
      repliedJson(400, { error: { code: 4 } }),
      rejected("rate_limited", status(400), true),
    ],
    ["status 401", repliedJson(401, {}), rejected("authentication_failed", status(401))],
    [
      "status 403",
      repliedJson(403, { error: "Forbidden" }),
      rejected("authentication_failed", status(403)),
    ],
    [
      "code 190",
      repliedJson(400, { error: { code: 190 } }),
      rejected("authentication_failed", status(400)),
    ],
    [
      "code 131016",
      repliedJson(400, { error: { code: 131016 } }),
      rejected("provider_unavailable", status(400), true),
    ],
    [
      "another 4xx",
      repliedJson(422, { error: "Unprocessable" }),
      rejected("invalid_response", status(422)),
    ],
    [
      "a 4xx body that is not JSON",
      replied(400, marker),
      rejected("invalid_response", status(400)),
    ],
    [
      "a status outside the HTTP range",
      (): ReturnType<Answer> =>
        Effect.succeed(Object.defineProperty(new Response(marker), "status", { value: 600 })),
      rejected("invalid_response", noStatus),
    ],
    ["redirect 302", replied(302, marker), rejected("invalid_response", status(302))],
    ["redirect 307", replied(307, marker), rejected("invalid_response", status(307))],
    ["redirect 308", replied(308, marker), rejected("invalid_response", status(308))],
    [
      "a transport failure",
      (request: HttpClientRequest.HttpClientRequest): ReturnType<Answer> =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: marker }),
          })
        ),
      ambiguous("provider_unavailable", noStatus),
    ],
    ["status 503", replied(503, marker), ambiguous("provider_unavailable", status(503))],
    ["status 408", replied(408, marker), ambiguous("timeout", status(408))],
    [
      "a 2xx body that is not JSON",
      replied(200, marker),
      ambiguous("invalid_response", status(200)),
    ],
    ["an empty 2xx body", replied(200, ""), ambiguous("invalid_response", status(200))],
    [
      "a 2xx without messages",
      repliedJson(200, { messaging_product: "whatsapp", messages: [] }),
      ambiguous("invalid_response", status(200)),
    ],
    [
      "a 2xx over 64 KiB",
      repliedJson(200, { messaging_product: "whatsapp", messages: [{ id: "wamid.big" }], padding }),
      ambiguous("invalid_response", status(200)),
    ],
    [
      "a 4xx over 64 KiB",
      repliedJson(400, { error: { code: 131047 }, padding }),
      rejected("invalid_response", status(400)),
    ],
    [
      "an unknown code",
      repliedJson(400, { error: { code: 999999 } }),
      rejected("invalid_response", status(400)),
    ],
  ] as const)(
    "classifies %s without echoing the provider body or the message",
    ([, answer, failure]) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          hostedSend(kapso(answer), { businessPhoneNumberId: sandboxNumber })
        );

        expect([settle(exit), echoed(exit)]).toStrictEqual([Exit.fail(failure), []]);
      })
  );

  it.effect.each([
    [
      "a confirmation as a button with its exact command",
      { command },
      [{ type: "reply", reply: { id: command, title: "Confirmar" } }],
    ],
    [
      "a Consent disclosure as one accept button",
      WhatsAppConsentAcceptance.make({}),
      [{ type: "reply", reply: { id: "fidy-consent-accept", title: "Acepto" } }],
    ],
  ] as const)("sends %s and the review as body", ([, confirmation, buttons]) =>
    Effect.gen(function* () {
      const transport = kapso();

      yield* hostedSend(transport, { confirmation: Option.some(confirmation) });

      expect(bodies(transport)).toStrictEqual([
        {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          recipient: bsuid,
          type: "interactive",
          interactive: { type: "button", body: { text }, action: { buttons } },
          biz_opaque_callback_data: hostedToken,
        },
      ]);
    })
  );

  it.effect.each([
    ["whole at 4,096 characters", "a".repeat(4_096), ["a".repeat(4_096)]],
    ["in two at 4,097 characters", "a".repeat(4_097), ["a".repeat(4_096), "a"]],
    [
      "between lines",
      lines("- taxi: 12.500 pesos", 200),
      [lines("- taxi: 12.500 pesos", 195), lines("- taxi: 12.500 pesos", 5)],
    ],
    [
      "between words when a line is too long, with its heading",
      `Resumen:\n${words("taxi", 1_000)}`,
      [`Resumen:\n${words("taxi", 817)}`, words("taxi", 183)],
    ],
    [
      "between characters when a word is too long",
      `a${"😀".repeat(3_000)}`,
      [`a${"😀".repeat(2_047)}`, "😀".repeat(953)],
    ],
  ] as const)("sends an answer %s and tracks its last message", ([, answer, parts]) =>
    Effect.gen(function* () {
      const transport = kapso();

      yield* hostedSend(transport, { text: TranscriptText.make(answer) });

      const untracked = parts.slice(0, -1).map((body) => ({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        recipient: bsuid,
        type: "text",
        text: { body },
      }));

      const tracked = {
        ...textTo({ recipient: bsuid }, hostedToken),
        text: { body: parts.at(-1) },
      };

      expect(bodies(transport)).toStrictEqual([...untracked, tracked]);
    })
  );

  describe("a confirmation review around the 1,024 characters a button allows", () => {
    const Review = Schema.Struct({
      text: Schema.optionalKey(Schema.Struct({ body: Schema.String })),
      interactive: Schema.optionalKey(
        Schema.Struct({ body: Schema.Struct({ text: Schema.String }) })
      ),
      biz_opaque_callback_data: Schema.optionalKey(Schema.String),
    });

    const wordsOf = (value: string): ReadonlyArray<string> => value.split(/\s/u);

    const lengthOf = (value: string): number => value.length;

    const review = (length: number): TranscriptText =>
      TranscriptText.make("Quitar taxi 😀 ya\n".repeat(length).slice(0, length - 1) + ".");

    const confirm = Effect.fn(function* (length: number, answer?: Answer) {
      const transport = kapso(answer);

      const exit = yield* Effect.exit(
        hostedSend(transport, {
          text: review(length),
          confirmation: Option.some({ command }),
        })
      );

      const sent = yield* Schema.decodeUnknownEffect(Schema.Array(Review))(bodies(transport));

      return {
        exit: settle(exit),
        plain: sent.flatMap(({ text: message }) => (message === undefined ? [] : [message.body])),
        buttons: sent.flatMap(({ interactive }) =>
          interactive === undefined ? [] : [interactive.body.text]
        ),
        tokens: sent.map((message) => message.biz_opaque_callback_data ?? "none"),
      };
    });

    it.effect("is the button's own text up to the limit", () =>
      Effect.gen(function* () {
        expect(yield* confirm(1_024)).toMatchObject({
          plain: [],
          buttons: [review(1_024)],
          tokens: [hostedToken],
        });
      })
    );

    it.effect.each([[1_025, 1] as const, [4_096, 1] as const, [16_000, 4] as const])(
      "precedes the button in full at %i characters",
      ([length, messages]) =>
        Effect.gen(function* () {
          const { exit, plain, buttons, tokens } = yield* confirm(length);

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(plain.flatMap(wordsOf)).toStrictEqual(wordsOf(review(length)));
          expect(plain).toHaveLength(messages);
          expect(Math.max(...plain.map(lengthOf))).toBeLessThanOrEqual(4_096);
          expect(buttons).toHaveLength(1);
          expect(buttons[0]).toMatch(
            /^Revisa arriba el detalle completo\. ¿Confirmas estos cambios\?\n\nQuitar taxi/u
          );
          expect(buttons[0]?.length).toBeLessThanOrEqual(1_024);
          expect([tokens.length, tokens.indexOf(hostedToken)]).toStrictEqual([
            messages + 1,
            messages,
          ]);
        })
    );

    it.effect("offers no button when Kapso refuses the detail", () =>
      Effect.gen(function* () {
        const { exit, plain, buttons } = yield* confirm(1_025, repliedJson(400, {}));

        expect([Exit.isFailure(exit), plain.length, buttons]).toStrictEqual([true, 1, []]);
      })
    );
  });
});
