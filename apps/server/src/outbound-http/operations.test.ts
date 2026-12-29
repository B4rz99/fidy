import { expect, it } from "@effect/vitest";
import { type Cause, Effect, Layer, Option, Redacted } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, Headers, HttpClient } from "effect/http";
import { expectNotInspected, renderedFailure } from "~/test-support/credential-evidence-harness";
import { TestDigest } from "~/test-support/crypto-harness";
import { WhatsAppBusinessPhoneNumberId, WhatsAppMediaId } from "~/whatsapp/declarations";
import {
  BancolombiaSandboxHttpRequest,
  OutboundHttpFailure,
  OutboundHttpRequest,
  type OutboundHttpResponse,
} from "./declarations";
import { makeCloudflareAccessOutboundHttp } from "~/outbound-http/internal/outbound-http";
import {
  BancolombiaSandboxHttp,
  makeKapsoOutboundHttp,
  makeResendOutboundHttp,
  makeWompiOutboundHttp,
  openAiOutboundHttp,
} from "./operations";

type Sent = Readonly<{
  method: string;
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
  redirect: string;
  credentials: Option.Option<string>;
}>;

type Failure = OutboundHttpFailure | Cause.TimeoutError;

type Send = (
  httpClient: HttpClient.HttpClient
) => Effect.Effect<OutboundHttpResponse, Failure, Digest.Digest | HttpClient.HttpClient>;

type Outbound = Readonly<{
  sent: ReadonlyArray<Sent>;
  run: (send: Send) => Effect.Effect<OutboundHttpResponse, Failure>;
}>;

const services = Layer.merge(FetchHttpClient.layer, TestDigest);

const outbound = (respond: () => Response = () => new Response("ok")): Outbound => {
  const sent: Array<Sent> = [];

  const recordingFetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);

      return request.text().then((body) => {
        sent.push({
          method: request.method,
          url: request.url,
          headers: Object.fromEntries(request.headers),
          body,
          redirect: request.redirect,
          credentials: Option.fromNullishOr(init?.credentials),
        });

        return respond();
      });
    },
    { preconnect: (): void => undefined }
  );

  return {
    sent,
    run: (send) =>
      Layer.build(services).pipe(
        Effect.flatMap((context) =>
          HttpClient.HttpClient.pipe(Effect.flatMap(send), Effect.provideContext(context))
        ),
        Effect.provideService(FetchHttpClient.Fetch, recordingFetch),
        Effect.scoped
      ),
  };
};

const expectedRequest = (expected: Partial<Sent> & Pick<Sent, "url" | "headers">): Sent => ({
  method: "POST",
  body: "",
  redirect: "manual",
  credentials: Option.none(),
  ...expected,
});

const refusal = new OutboundHttpFailure({
  reason: "transport-failed",
  responseStatus: Option.none(),
  responseHeaders: {},
});

const json = { "content-type": "application/json" };

const businessPhoneNumberId = WhatsAppBusinessPhoneNumberId.make("123456789");

const kapsoKey = "kapso-key-secret";

const kapso =
  (request: OutboundHttpRequest): Send =>
  (httpClient) =>
    makeKapsoOutboundHttp({ apiKey: Redacted.make(kapsoKey), httpClient }).execute(request);

const kapsoMessage = kapso(
  OutboundHttpRequest.KapsoMessages({ businessPhoneNumberId, body: '{"text":"hola"}' })
);

const kapsoMetadata = kapso(
  OutboundHttpRequest.KapsoMediaMetadata({
    businessPhoneNumberId,
    mediaId: WhatsAppMediaId.make("media/1?x=1"),
  })
);

const kapsoDownload = kapso(
  OutboundHttpRequest.KapsoMediaDownload({ token: Redacted.make("signed/token&x=1") })
);

const resendDelivery: Send = (httpClient) =>
  makeResendOutboundHttp({ apiKey: Redacted.make("re_key"), httpClient }).execute(
    OutboundHttpRequest.ResendEmailDelivery({ idempotencyKey: "delivery-1", body: '{"to":"a"}' })
  );

const supportRecovery = OutboundHttpRequest.CloudflareAccessSupportRecovery({
  body: '{"case":"recovery-secret"}',
});

const access =
  (request: OutboundHttpRequest): Send =>
  (httpClient) =>
    makeCloudflareAccessOutboundHttp({
      accessToken: Redacted.make("access-token"),
      httpClient,
    }).execute(request);

const openAi: Send = (client) =>
  openAiOutboundHttp({ apiKey: Redacted.make("openai-key"), client }).execute('{"model":"m"}');

const bancolombia: Send = () =>
  BancolombiaSandboxHttp.make.pipe(
    Effect.flatMap((service) =>
      service.execute(
        BancolombiaSandboxHttpRequest.Authenticate({ assertion: Redacted.make("signed.jwt") })
      )
    )
  );

type OtpPolicy = Readonly<{ sendUrl: string; confirmUrl: string }>;

const wompi =
  (
    request: OutboundHttpRequest,
    environment: "sandbox" | "production" = "sandbox",
    daviplataSandboxPolicy: Option.Option<OtpPolicy> = Option.none()
  ): Send =>
  (httpClient) =>
    Effect.gen(function* () {
      return yield* makeWompiOutboundHttp({
        environment,
        publicKey: "pub_test_key",
        privateKey: Redacted.make("prv_test_key"),
        integritySecret: Redacted.make("integrity"),
        httpClient,
        digest: yield* Digest.Digest,
        daviplataSandboxPolicy,
      }).execute(request);
    });

const wompiMerchant = wompi(OutboundHttpRequest.WompiMerchant());

const otpPolicy: OtpPolicy = {
  sendUrl: "https://sandbox.wompi.co/v1/otp/send",
  confirmUrl: "https://sandbox.wompi.co/v1/otp/confirm",
};

const reviewedEndpoint =
  "https://api-sandbox.wompi.co/v1/webhook_events/daviplata_response/sandbox";

const daviplataToken = (outcome: "approved" | "declined"): OutboundHttpRequest =>
  OutboundHttpRequest.WompiDaviplataSandboxToken({ outcome });

const daviplataOtp = (
  step: "send" | "confirm",
  authorizationId = "daviplata_test_authorization_1"
): OutboundHttpRequest =>
  OutboundHttpRequest.WompiDaviplataSandboxOtp({
    step,
    authorizationId: Redacted.make(authorizationId),
    token: Redacted.make(`one-use-${step}`),
  });

it.effect("keeps the configured Kapso API key redacted while sending it only as a header", () =>
  Effect.gen(function* () {
    const { sent, run } = outbound(
      () => new Response("accepted", { status: 201, headers: { "x-private": "value" } })
    );

    const response = yield* run((httpClient) => {
      expectNotInspected(
        makeKapsoOutboundHttp({ apiKey: Redacted.make(kapsoKey), httpClient }),
        kapsoKey
      );

      return kapsoMessage(httpClient);
    });

    expect(response).toStrictEqual({
      status: 201,
      headers: {},
      body: new TextEncoder().encode("accepted"),
    });
    expect(sent).toStrictEqual([
      expectedRequest({
        url: "https://api.kapso.ai/meta/whatsapp/v24.0/123456789/messages",
        headers: { ...json, "x-api-key": kapsoKey },
        body: '{"text":"hola"}',
      }),
    ]);
  })
);

it.effect("owns the Resend delivery destination, authorization, and idempotency", () =>
  Effect.gen(function* () {
    const { sent, run } = outbound();
    yield* run(resendDelivery);

    expect(sent).toStrictEqual([
      expectedRequest({
        url: "https://api.resend.com/emails",
        headers: { ...json, authorization: "Bearer re_key", "idempotency-key": "delivery-1" },
        body: '{"to":"a"}',
      }),
    ]);
  })
);

const daviplataTokenRequest = (product: string): Sent =>
  expectedRequest({
    url: "https://sandbox.wompi.co/v1/tokens/daviplata",
    headers: { ...json, authorization: "Bearer pub_test_key" },
    body: `{"type_document":"CC","number_document":"1122233","product_number":"${product}"}`,
  });

const sandboxWith = (request: OutboundHttpRequest, policy: OtpPolicy): Send =>
  wompi(request, "sandbox", Option.some(policy));

const reviewedPolicy = { sendUrl: reviewedEndpoint, confirmUrl: reviewedEndpoint };

const longestId = `daviplata_devint_${"a".repeat(200)}`;

it.effect.each<readonly [string, Send, Sent]>([
  [
    "the Kapso media metadata lookup with the API key",
    kapsoMetadata,
    expectedRequest({
      method: "GET",
      url: "https://api.kapso.ai/meta/whatsapp/v24.0/media%2F1%3Fx%3D1?phone_number_id=123456789",
      headers: { "x-api-key": kapsoKey },
    }),
  ],
  [
    "the signed Kapso media download without the API key",
    kapsoDownload,
    expectedRequest({
      method: "GET",
      url: "https://api.kapso.ai/meta/whatsapp/media_download?token=signed%2Ftoken%26x%3D1",
      headers: {},
    }),
  ],
  [
    "the OpenAI completion without cookies",
    openAi,
    expectedRequest({
      url: "https://api.openai.com/v1/chat/completions",
      headers: { ...json, authorization: "Bearer openai-key" },
      body: '{"model":"m"}',
      credentials: Option.some("omit"),
    }),
  ],
  [
    "Support Recovery with the Cloudflare Access token",
    access(supportRecovery),
    expectedRequest({
      url: "https://api.fidyapp.com/internal/support-recovery",
      headers: { ...json, "cf-access-token": "access-token" },
      body: '{"case":"recovery-secret"}',
      redirect: "error",
    }),
  ],
  [
    "a sandbox refund",
    wompi(OutboundHttpRequest.WompiSandboxRefund({ body: '{"amount":1}' })),
    expectedRequest({
      url: "https://sandbox.wompi.co/v1/refunds",
      headers: { ...json, authorization: "Bearer prv_test_key" },
      body: '{"amount":1}',
    }),
  ],
  [
    "a sandbox card void",
    wompi(OutboundHttpRequest.WompiSandboxCardVoid({ transactionId: "tx/1" })),
    expectedRequest({
      url: "https://sandbox.wompi.co/v1/transactions/tx%2F1/void",
      headers: { authorization: "Bearer prv_test_key" },
    }),
  ],
  [
    "the approved synthetic DaviPlata product",
    sandboxWith(daviplataToken("approved"), otpPolicy),
    daviplataTokenRequest("3991111111"),
  ],
  [
    "the declined synthetic DaviPlata product",
    sandboxWith(daviplataToken("declined"), otpPolicy),
    daviplataTokenRequest("3992222222"),
  ],
  [
    "the DaviPlata OTP send without a body",
    sandboxWith(daviplataOtp("send"), otpPolicy),
    expectedRequest({
      url: otpPolicy.sendUrl,
      headers: { authorization: "Bearer one-use-send" },
    }),
  ],
  [
    "the synthetic DaviPlata OTP code",
    sandboxWith(daviplataOtp("confirm"), otpPolicy),
    expectedRequest({
      url: otpPolicy.confirmUrl,
      headers: { ...json, authorization: "Bearer one-use-confirm" },
      body: '{"code":"574829"}',
    }),
  ],
  [
    "the reviewed DaviPlata send operation",
    sandboxWith(daviplataOtp("send", longestId), reviewedPolicy),
    expectedRequest({
      url: `${reviewedEndpoint}?token=${longestId}&operation=RESEND_OTP`,
      headers: { authorization: "Bearer one-use-send" },
    }),
  ],
  [
    "the reviewed DaviPlata confirm operation",
    sandboxWith(daviplataOtp("confirm", "daviplata_devtest_1"), reviewedPolicy),
    expectedRequest({
      url: `${reviewedEndpoint}?token=daviplata_devtest_1&operation=VALIDATE_OTP_API`,
      headers: { ...json, authorization: "Bearer one-use-confirm" },
      body: '{"code":"574829"}',
    }),
  ],
])("sends %s once to its fixed destination", ([, send, expected]) =>
  Effect.gen(function* () {
    const { sent, run } = outbound();
    yield* run(send);

    expect(sent).toStrictEqual([expected]);
  })
);

const daviplataRequests = [
  daviplataToken("approved"),
  daviplataOtp("send"),
  daviplataOtp("confirm"),
];

const otherPolicies = [
  "https://production.wompi.co/v1/otp",
  "https://sandbox.wompi.co.evil.example/v1/otp",
  `${reviewedEndpoint}?next=1`,
].flatMap((url) => [
  { ...otpPolicy, sendUrl: url },
  { ...otpPolicy, confirmUrl: url },
]);

const malformedIds = [
  "",
  "daviplata_test_",
  "daviplata_prod_1",
  "daviplata_test_1&operation=VALIDATE_OTP_API",
  `daviplata_test_${"a".repeat(201)}`,
];

it.effect.each<readonly [string, ReadonlyArray<Send>]>([
  [
    "DaviPlata sandbox work in production",
    daviplataRequests.map((request) => wompi(request, "production", Option.some(otpPolicy))),
  ],
  ["DaviPlata sandbox work without a policy", daviplataRequests.map((request) => wompi(request))],
  [
    "DaviPlata sandbox work with an unreviewed URL",
    otherPolicies.flatMap((policy) =>
      daviplataRequests.map((request) => sandboxWith(request, policy))
    ),
  ],
  [
    "malformed DaviPlata authorization ids",
    malformedIds.flatMap((id) => [
      sandboxWith(daviplataOtp("send", id), reviewedPolicy),
      sandboxWith(daviplataOtp("confirm", id), otpPolicy),
    ]),
  ],
  [
    "refunds and card voids in production",
    [
      wompi(OutboundHttpRequest.WompiSandboxRefund({ body: "{}" }), "production"),
      wompi(OutboundHttpRequest.WompiSandboxCardVoid({ transactionId: "tx" }), "production"),
    ],
  ],
  [
    "operations outside a service's authority",
    [
      kapso(supportRecovery),
      access(OutboundHttpRequest.CloudflareAccessSigningKeys()),
      access(OutboundHttpRequest.WompiMerchant()),
    ],
  ],
])("refuses %s before any request", ([, sends]) =>
  Effect.gen(function* () {
    const { sent, run } = outbound();
    const failures = yield* Effect.forEach(sends, (send) => Effect.flip(run(send)));

    expect(failures).toStrictEqual(sends.map(() => refusal));
    expect(sent).toStrictEqual([]);
    const rendered = yield* renderedFailure(failures);
    expect(rendered).not.toContain("one-use");
    expect(rendered).not.toContain("recovery-secret");
  })
);

it.effect.each<readonly [string, Send, number]>([
  ["Kapso messages", kapsoMessage, 65_536],
  ["Kapso media metadata", kapsoMetadata, 65_536],
  ["Kapso media downloads", kapsoDownload, 10_485_760],
  ["Wompi", wompiMerchant, 16_384],
  ["Resend", resendDelivery, 4_096],
  ["Cloudflare Access", access(supportRecovery), 1_024],
  ["OpenAI", openAi, 524_288],
  ["Bancolombia", bancolombia, 65_536],
])("cancels a %s response over its limit without a retry", ([, send, limit]) =>
  Effect.gen(function* () {
    let cancelled = 0;

    const declaring = (length: number): Outbound =>
      outbound(() => {
        const body = new ReadableStream(
          {
            pull: (controller): void => {
              controller.close();
            },
            cancel: (): void => {
              cancelled += 1;
            },
          },
          { highWaterMark: 0 }
        );

        return new Response(body, { headers: { "content-length": String(length) } });
      });

    expect((yield* declaring(limit).run(send)).status).toBe(200);
    expect(cancelled).toBe(0);

    const { sent, run } = declaring(limit + 1);

    expect(yield* Effect.flip(run(send))).toStrictEqual(
      new OutboundHttpFailure({
        reason: "response-too-large",
        responseStatus: Option.some(200),
        responseHeaders: Headers.empty,
      })
    );
    expect(cancelled).toBe(1);
    expect(sent).toHaveLength(1);
  })
);

it.effect(
  "returns a Bancolombia token redirect without following it or sending authorization",
  () =>
    Effect.gen(function* () {
      const { sent, run } = outbound(
        () => new Response(null, { status: 302, headers: { location: "https://other.example/" } })
      );

      expect(yield* run(bancolombia)).toStrictEqual({
        status: 302,
        headers: Headers.empty,
        body: new Uint8Array(0),
      });
      expect(sent).toStrictEqual([
        expectedRequest({
          url: "https://as1-api-open-finance-sandbox.ambientesbc.com/token",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "grant_type=client_credentials&scope=accounts&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer&client_assertion=signed.jwt",
          credentials: Option.some("omit"),
        }),
      ]);
    })
);

it.effect.each<readonly [string, Send, string]>([
  ["Kapso", kapsoMessage, "https://api.kapso.ai"],
  ["Resend", resendDelivery, "https://api.resend.com"],
  ["Wompi", wompiMerchant, "https://sandbox.wompi.co"],
])("returns %s redirects to the caller after one request", ([, send, origin]) =>
  Effect.forEach(
    [302, 307, 308].flatMap((status) => [
      { status, location: `${origin}/next` },
      { status, location: "https://other.example/next" },
    ]),
    Effect.fnUntraced(function* ({ status, location }) {
      const { sent, run } = outbound(() => new Response(null, { status, headers: { location } }));

      expect(yield* run(send)).toStrictEqual({ status, headers: {}, body: new Uint8Array(0) });
      expect(sent.map(({ redirect }) => redirect)).toStrictEqual(["manual"]);
    }),
    { discard: true }
  )
);
