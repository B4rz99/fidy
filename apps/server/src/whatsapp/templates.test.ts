import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Predicate, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TranscriptText } from "~/agent/model.pure";
import { WhatsAppBusinessScopedUserId } from "~/identity/model.pure";
import { type OutboundHttpService, makeKapsoOutboundHttp } from "~/outbound-http/operations";
import { UnknownJsonString } from "~/schema-codecs/declarations";
import {
  HostedDeliveryCorrelationToken,
  PreparedProactivityTemplate,
  type ProactivityTemplateSender,
  WhatsAppBusinessPhoneNumberId,
} from "./declarations";
import { makeInsightTemplateSender, makeProactivityTemplateSender } from "./runtime";

type Kapso = Readonly<{ requests: Array<unknown>; outboundHttp: OutboundHttpService }>;

type Proactivity = Kapso & Readonly<{ sender: ProactivityTemplateSender }>;

type TemplateRequest = Readonly<{
  messaging_product: string;
  recipient_type: string;
  recipient: string;
  type: string;
  biz_opaque_callback_data: string;
  template: Readonly<{
    name: string;
    language: Readonly<{ code: string }>;
    components: ReadonlyArray<unknown>;
  }>;
}>;

type Configuration = Readonly<{ name: string; language: string; approval: string; body: string }>;

const recipient = WhatsAppBusinessScopedUserId.make("CO.13491208655302741918");

const businessPhoneNumberId = WhatsAppBusinessPhoneNumberId.make("987654321098765");

const correlationToken = HostedDeliveryCorrelationToken.make(
  "44444444-4444-4444-8444-444444444444"
);

const acceptedBody = JSON.stringify({
  messaging_product: "whatsapp",
  messages: [{ id: "wamid.template-1" }],
});

const kapso = (): Kapso => {
  const requests: Array<unknown> = [];

  const httpClient = HttpClient.make((request) =>
    Effect.gen(function* () {
      const content = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "";

      requests.push(yield* Schema.decodeEffect(UnknownJsonString)(content).pipe(Effect.orDie));

      return HttpClientResponse.fromWeb(request, new Response(acceptedBody));
    })
  );

  return {
    requests,
    outboundHttp: makeKapsoOutboundHttp({ apiKey: Redacted.make("kapso-api-key"), httpClient }),
  };
};

const configured = (body: string): Configuration => ({
  name: "fidy_template",
  language: "es",
  approval: "approved",
  body,
});

const proactivity = (body = "Fidy te avisa: {{1}} Más en Fidy."): Proactivity => {
  const transport = kapso();

  return {
    ...transport,
    sender: makeProactivityTemplateSender({ ...transport, configuration: configured(body) }),
  };
};

const templateRequest = (parameter: string): TemplateRequest => ({
  messaging_product: "whatsapp",
  recipient_type: "individual",
  recipient,
  type: "template",
  biz_opaque_callback_data: correlationToken,
  template: {
    name: "fidy_template",
    language: { code: "es" },
    components: [{ type: "body", parameters: [{ type: "text", text: parameter }] }],
  },
});

const unavailable = <A, E>(exit: Exit.Exit<A, E>): boolean =>
  Exit.isFailure(exit) &&
  Predicate.isTagged(exit.cause.pipe(Cause.squash), "InsightTemplateUnavailable");

const summary = {
  period: "1–7 de junio",
  currencies: ["COP", "USD"],
  sections: [
    { currency: "COP", text: "gastaste 12.500 pesos" },
    { currency: "USD", text: "gastaste 20 USD" },
  ],
};

describe("insight template", () => {
  it.effect("fails without a configuration and makes no request", () =>
    Effect.gen(function* () {
      const transport = kapso();
      const sender = makeInsightTemplateSender({ ...transport, configuration: undefined });

      const exit = yield* Effect.exit(
        sender.send({ recipient, businessPhoneNumberId, correlationToken, summary })
      );

      expect([unavailable(exit), transport.requests]).toStrictEqual([true, []]);
    })
  );

  it.effect("renders the period and every Currency section into one template parameter", () =>
    Effect.gen(function* () {
      const transport = kapso();
      const parameter = "1–7 de junio · COP: gastaste 12.500 pesos · USD: gastaste 20 USD";

      const sender = makeInsightTemplateSender({
        ...transport,
        configuration: configured("Tu resumen semanal: {{1}} Consulta tus movimientos en Fidy."),
      });

      expect(yield* sender.prepare(summary)).toStrictEqual({
        parameter,
        text: `Tu resumen semanal: ${parameter} Consulta tus movimientos en Fidy.`,
      });

      yield* sender.send({ recipient, businessPhoneNumberId, correlationToken, summary });

      expect(transport.requests).toStrictEqual([templateRequest(parameter)]);
    })
  );
});

describe("proactivity template", () => {
  it.effect.each([
    ["a newline", "Hola\nmundo"],
    ["a carriage return", "Hola\rmundo"],
    ["a tab", "Hola\tmundo"],
    ["five spaces in a row", "Hola     mundo"],
  ] as const)("refuses a parameter with %s", ([, parameter]) =>
    Effect.gen(function* () {
      expect(unavailable(yield* Effect.exit(proactivity().sender.prepare(parameter)))).toBe(true);
    })
  );

  it.effect.each([
    ["four spaces in a row", "Hola    mundo"],
    ["a literal $& and $`", "Compra $& y $` hoy"],
  ] as const)("sends the full approved body with %s kept", ([, parameter]) =>
    Effect.gen(function* () {
      const { sender, requests } = proactivity();
      const template = yield* sender.prepare(parameter);

      yield* sender.send({ recipient, businessPhoneNumberId, correlationToken, template });

      expect([template.text, requests]).toStrictEqual([
        `Fidy te avisa: ${parameter} Más en Fidy.`,
        [templateRequest(parameter)],
      ]);
    })
  );

  it.effect("renders up to 1,024 characters without cutting the parameter", () =>
    Effect.gen(function* () {
      const { sender } = proactivity();
      const longest = "a".repeat(1_024 - "Fidy te avisa:  Más en Fidy.".length);
      const prepared = yield* sender.prepare(longest);

      expect([prepared.parameter, prepared.text.length]).toStrictEqual([longest, 1_024]);
      expect(Exit.isFailure(yield* Effect.exit(sender.prepare(`${longest}a`)))).toBe(true);
    })
  );

  it("refuses a prepared template whose text does not match its parts", () => {
    const decode = Schema.decodeUnknownExit(PreparedProactivityTemplate);
    const parts = { name: "fidy_template", language: "es", parameter: "Hola" };

    expect([
      Exit.isSuccess(decode({ ...parts, text: "Fidy te avisa: Hola Más en Fidy." })),
      Exit.isFailure(decode({ ...parts, text: "Fidy te avisa: Adiós Más en Fidy." })),
    ]).toStrictEqual([true, true]);
  });

  it.effect("refuses a configured body too short around the parameter before any request", () =>
    Effect.gen(function* () {
      const { sender, requests } = proactivity("Fidy: {{1}}");

      const template = PreparedProactivityTemplate.make({
        name: "fidy_template",
        language: "es",
        parameter: "Hola",
        text: TranscriptText.make("Fidy te avisa: Hola Más en Fidy."),
      });

      const exit = yield* Effect.exit(
        sender.send({ recipient, businessPhoneNumberId, correlationToken, template })
      );

      expect([unavailable(exit), requests]).toStrictEqual([true, []]);
    })
  );
});
