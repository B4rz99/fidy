import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Option, Redacted, Result, Schema } from "effect";
import { HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { OutboundHttpFailure, type OutboundHttpResponse } from "~/outbound-http/declarations";
import { type OutboundHttpService, makeResendOutboundHttp } from "~/outbound-http/operations";
import {
  type TestOutboundTransportRequest,
  makeOutboundTransportFixture,
} from "~/test-support/outbound-http";
import { type EmailDeliveryPortService, EmailSendFailed } from "./declarations";
import { EmailAddress, EmailVerificationCode } from "./model.pure";
import { makeEmailDelivery } from "./runtime";

const code = EmailVerificationCode.make("ABCD-EFGH-JKLM-NPQR-STUV-WXYZ");

const message = {
  purpose: "browser-pairing-approval",
  to: Schema.decodeSync(EmailAddress)("person@example.test"),
  combinedCode: code,
  idempotencyKey: "delivery-key",
} as const;

const secret = "provider-secret-detail";

const sendThrough = (
  answer: (request: TestOutboundTransportRequest) => Response,
  input: Parameters<EmailDeliveryPortService["send"]>[0] = message
): Effect.Effect<Result.Result<void, EmailSendFailed>> =>
  makeEmailDelivery({
    outboundHttp: makeResendOutboundHttp({
      apiKey: Redacted.make("resend-key"),
      httpClient: makeOutboundTransportFixture((request) =>
        Effect.sync(() => HttpClientResponse.fromWeb(request, answer(request)))
      ),
    }),
  })
    .send(input)
    .pipe(Effect.result);

const printed = (value: unknown): string => JSON.stringify(value);

const failed = (
  certainty: EmailSendFailed["certainty"],
  retryable = false
): Result.Result<void, EmailSendFailed> =>
  Result.fail(new EmailSendFailed({ certainty, retryable }));

const id = (value: unknown): string => JSON.stringify({ id: value, detail: secret });

it.effect.each([
  [302, "", failed("rejected")],
  [307, "", failed("rejected")],
  [308, "", failed("rejected")],
  [200, id("m"), Result.void],
  [299, id("m".repeat(128)), Result.void],
  [200, id("m".repeat(129)), failed("ambiguous")],
  [200, id(""), failed("ambiguous")],
  [200, id(7), failed("ambiguous")],
  [200, secret, failed("ambiguous")],
  [429, id("m"), failed("rejected", true)],
  [429, secret, failed("rejected")],
  [400, id("m"), failed("rejected")],
  [500, id("m"), failed("ambiguous")],
] as const)("classifies the provider answer %i %s", ([status, body, expected]) =>
  Effect.gen(function* () {
    const result = yield* sendThrough(
      () => new Response(body, { status, headers: { "x-detail": secret, location: "/" + secret } })
    );

    expect(result).toStrictEqual(expected);
    expect(printed(result)).not.toContain(secret);
  })
);

it.effect.each([
  [Option.none(), "ambiguous"],
  [Option.some(200), "ambiguous"],
  [Option.some(503), "ambiguous"],
  [Option.some(400), "rejected"],
  [Option.some(429), "rejected"],
] as const)("tries a failed request once after status %o", ([responseStatus, certainty]) =>
  Effect.gen(function* () {
    let calls = 0;

    const outboundHttp: OutboundHttpService = {
      execute: () =>
        Effect.suspend(() => {
          calls += 1;

          return new OutboundHttpFailure({
            reason: "transport-failed",
            responseStatus,
            responseHeaders: { "x-detail": secret },
          });
        }),
    };

    const result = yield* Effect.result(makeEmailDelivery({ outboundHttp }).send(message));

    expect(result).toStrictEqual(failed(certainty));
    expect(printed(result)).not.toContain(secret);
    expect(calls).toBe(1);
  })
);

const Sent = Schema.fromJsonString(
  Schema.Struct({
    from: Schema.String,
    to: Schema.Array(Schema.String),
    subject: Schema.String,
    text: Schema.String,
    html: Schema.String,
  })
);

it.effect.each([
  ["credential-replacement", "Verifica tu nuevo correo en Fidy", "/settings/account"],
  ["browser-pairing-approval", "Tu código para iniciar sesión en Fidy", "/login"],
] as const)("sends the fixed %s message to the one recipient", ([purpose, subject, path]) =>
  Effect.gen(function* () {
    const requests: Array<TestOutboundTransportRequest> = [];

    yield* sendThrough(
      (request) => {
        requests.push(request);

        return Response.json({ id: "accepted" });
      },
      { ...message, purpose }
    );

    const [request, ...others] = requests;
    expect(others).toEqual([]);
    expect(request?.headers["idempotency-key"]).toBe("delivery-key");

    const { text, html, ...envelope } = yield* Schema.decodeUnknownEffect(Sent, {
      onExcessProperty: "error",
    })(request?.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : null);

    expect(envelope).toEqual({
      from: "Fidy <obarboza@fidyapp.com>",
      to: ["person@example.test"],
      subject,
    });

    for (const part of [text, html]) {
      expect(part).toContain(code);
      expect(part).toContain("https://app.fidyapp.com" + path);
      expect(part).toContain("Fidy nunca te pedirá este código por WhatsApp ni por soporte.");
      expect(part).not.toMatch(/person@example\.test|delivery-key/u);
    }
  })
);

it.effect("interrupts a stalled send at 14 seconds and calls it ambiguous", () =>
  Effect.gen(function* () {
    let interrupted = false;

    const outboundHttp: OutboundHttpService = {
      execute: () =>
        Effect.never.pipe(
          Effect.as<OutboundHttpResponse>({ status: 200, headers: {}, body: new Uint8Array() }),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            })
          )
        ),
    };

    const send = yield* makeEmailDelivery({ outboundHttp })
      .send(message)
      .pipe(Effect.result, Effect.forkChild);

    yield* TestClock.adjust("13999 millis");
    expect(interrupted).toBe(false);
    yield* TestClock.adjust("1 millis");
    expect(interrupted).toBe(true);
    expect(yield* Fiber.join(send)).toStrictEqual(failed("ambiguous"));
  })
);
