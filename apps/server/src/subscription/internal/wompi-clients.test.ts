import { inspect } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  type Scope,
} from "effect";
import { Base64Url } from "effect/encoding";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { OutboundHttpFailure, OutboundHttpRequest } from "~/outbound-http/declarations";
import { OutboundHttp } from "~/outbound-http/operations";
import { BillingEmail } from "~/subscription/model.pure";
import { TestCrypto } from "~/test-support/crypto-harness";
import {
  WompiBillingClient,
  WompiTransactionCreationFailed,
  WompiTransactionLookupFailed,
} from "./wompi-billing-client";
import {
  WompiContractsUnavailable,
  WompiEnrollmentClient,
  WompiSourceCreationFailed,
  WompiSourceLookupFailed,
  WompiSourceResult,
} from "./wompi-client";
import { WompiSourceId, WompiTransactionId, WompiTransactionReference } from "./wompi-model";

const sandbox = {
  RESEND_API_KEY: "re_synthetic_resend_key_0001",
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "pub_test_synthetic-public",
  WOMPI_PRIVATE_KEY: "prv_test_synthetic-private",
  WOMPI_INTEGRITY_SECRET: "test_integrity_synthetic-integrity",
};

const production = {
  ...sandbox,
  WOMPI_ENVIRONMENT: "production",
  WOMPI_PUBLIC_KEY: "pub_prod_synthetic-public",
  WOMPI_PRIVATE_KEY: "prv_prod_synthetic-private",
  WOMPI_INTEGRITY_SECRET: "prod_integrity_synthetic-integrity",
};

type Answer = Readonly<{ status: number; body: string }>;

const noStatus = "connection lost";

const json = (body: unknown, status = 200): Answer => ({ status, body: JSON.stringify(body) });

const providerBody = "private provider body";

const oversized = (answer: Answer): Answer => ({ ...answer, body: answer.body.padEnd(16_385) });

type Sent = Readonly<{ method: string; url: string; authorization: string; body: unknown }>;

const get = (url: string, authorization: string): Sent => ({
  method: "GET",
  url,
  authorization,
  body: null,
});

const wompi = (
  answer: Answer | typeof noStatus,
  configuration: Partial<typeof sandbox> = sandbox
): Effect.Effect<
  Readonly<{
    enrollment: WompiEnrollmentClient["Service"];
    billing: WompiBillingClient["Service"];
    outbound: OutboundHttp["Service"];
    sent: ReadonlyArray<Sent>;
  }>,
  Layer.Error<typeof OutboundHttp.layer>,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];

    const provider = HttpClient.make((request) => {
      sent.push({
        method: request.method,
        url: request.url,
        authorization: request.headers["authorization"] ?? "",
        body: Predicate.isTagged(request.body, "Uint8Array")
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : null,
      });

      if (answer === noStatus) {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: providerBody }),
          })
        );
      }

      const response = new Response(answer.body);
      Object.defineProperty(response, "status", { value: answer.status });

      return Effect.succeed(HttpClientResponse.fromWeb(request, response));
    });

    const services = yield* Layer.build(
      Layer.mergeAll(WompiEnrollmentClient.layer, WompiBillingClient.layer).pipe(
        Layer.provideMerge(OutboundHttp.layer),
        Layer.provide([
          TestCrypto,
          Layer.succeed(HttpClient.HttpClient, provider),
          ConfigProvider.layer(ConfigProvider.fromUnknown(configuration)),
        ])
      )
    );

    return {
      enrollment: Context.get(services, WompiEnrollmentClient),
      billing: Context.get(services, WompiBillingClient),
      outbound: Context.get(services, OutboundHttp),
      sent,
    };
  });

const permalink = "https://wompi.co/terms.pdf";

const personalDataPermalink = "https://wompi.co/personal-data.pdf";

const token = (claims: string): string => `header.${Base64Url.encode(claims)}.signature`;

const endUserHash = "a1".repeat(32);

const personalDataHash = "b2".repeat(16);

const endUserToken = token(JSON.stringify({ permalink, file_hash: endUserHash }));

const personalDataToken = token(
  JSON.stringify({ permalink: personalDataPermalink, file_hash: personalDataHash })
);

const merchant = (endUser = endUserToken, personalData = personalDataToken): Answer =>
  json({
    data: {
      presigned_acceptance: { acceptance_token: endUser, permalink },
      presigned_personal_data_auth: {
        acceptance_token: personalData,
        permalink: personalDataPermalink,
      },
    },
  });

const observedAt = DateTime.makeUnsafe("2026-03-10T15:00:00Z");

const contracts = {
  publicKey: sandbox.WOMPI_PUBLIC_KEY,
  evidence: {
    endUserPolicy: {
      kind: "end-user-policy" as const,
      permalink: new URL(permalink),
      displayedText: "Acepto el reglamento de Wompi.",
      contentSha256: "e816877f4d4020ccc430324a8642d32affdca37a0d9ee8ee412c6db6bef717e5",
      providerContentHash: endUserHash,
      observedAt,
    },
    personalDataAuthorization: {
      kind: "personal-data-authorization" as const,
      permalink: new URL(personalDataPermalink),
      displayedText: "Autorizo el tratamiento de datos personales de Wompi.",
      contentSha256: "f8aa1e72075079dd796322855ca317a3c222a0f6a0ea07ffe334bccc4518119a",
      providerContentHash: personalDataHash,
      observedAt,
    },
  },
  endUserAcceptance: Redacted.make(endUserToken),
  personalDataAcceptance: Redacted.make(personalDataToken),
};

const sourceId = WompiSourceId.make(3891);

const billingEmail = BillingEmail.make("ana@example.com");

const reference = WompiTransactionReference.make("fidy-4f1c2a7e-9d3b-4c58-8a16-000000000001");

const transactionId = WompiTransactionId.make("1234-1610641025-49201");

const charge: Parameters<WompiBillingClient["Service"]["createTransaction"]>[0] = {
  reference,
  amountInCents: 2_890_000,
  currency: "COP",
  billingEmail,
  sourceId,
  method: "daviplata",
};

const sourceInput = {
  token: Redacted.make("tok_test_card"),
  method: "card" as const,
  billingEmail,
  contracts,
};

const transaction = {
  id: transactionId,
  reference,
  status: "APPROVED",
  amount_in_cents: 2_890_000,
  currency: "COP",
  payment_source_id: 3891,
  finalized_at: "2026-03-10T15:00:01.000Z",
};

const found = {
  transactionId,
  reference,
  status: "APPROVED" as const,
  amountInCents: 2_890_000,
  currency: "COP",
  sourceId: Option.some(sourceId),
  finalizedAt: Option.some(DateTime.makeUnsafe("2026-03-10T15:00:01Z")),
};

const publicBearer = "Bearer pub_test_synthetic-public";

const privateBearer = "Bearer prv_test_synthetic-private";

const malformed = json({ data: { detail: providerBody } });

const notJson = { status: 200, body: providerBody };

describe("WompiEnrollmentClient", () => {
  it.effect.each(["nequi", "daviplata"] as const)(
    "accepts a %s token only once Wompi approved it",
    (method) =>
      Effect.gen(function* () {
        const verify = Effect.fnUntraced(function* (answer: Answer) {
          const { enrollment, sent } = yield* wompi(answer);
          const approval = Redacted.make("wallet_token_1");

          const approved = yield* Effect.result(
            method === "nequi"
              ? enrollment.verifyNequiApproval(approval)
              : enrollment.verifyDaviplataApproval(approval)
          );

          expect(sent).toStrictEqual([
            get(`https://sandbox.wompi.co/v1/tokens/${method}/wallet_token_1`, publicBearer),
          ]);

          return approved;
        });

        const answers = [
          ...["APPROVED", "PENDING", "DECLINED", "ERROR"].map((status) =>
            json({ data: { id: "wallet_token_1", status } })
          ),
          json({ data: { id: "wallet_token_2", status: "APPROVED" } }),
        ];

        expect(yield* Effect.forEach(answers, verify)).toStrictEqual([
          Result.succeed(true),
          Result.succeed(false),
          Result.succeed(false),
          Result.succeed(false),
          Result.fail(new WompiSourceLookupFailed()),
        ]);
      })
  );

  it.effect("shows contracts with the provider hash of each acceptance token", () =>
    Effect.gen(function* () {
      const { enrollment, sent } = yield* wompi(merchant());

      expect(yield* enrollment.contracts(observedAt)).toStrictEqual(contracts);
      expect(sent).toStrictEqual([
        get("https://sandbox.wompi.co/v1/merchants/pub_test_synthetic-public", ""),
      ]);
    })
  );

  it.effect.each([
    ["a token without claims", merchant("opaque")],
    ["claims in an invalid encoding", merchant("header.%%%.signature")],
    ["claims that are not JSON", merchant(token("claims"))],
    ["claims without a content hash", merchant(token(JSON.stringify({ permalink })))],
    ["end user claims for another document", merchant(personalDataToken)],
    ["personal data claims for another document", merchant(endUserToken, endUserToken)],
    ["status 101", { ...merchant(), status: 101 }],
    ["status 503", { ...merchant(), status: 503 }],
    ["a body that is not JSON", notJson],
    ["a malformed merchant", malformed],
  ] as const)("has no contracts after %s", ([, answer]) =>
    Effect.gen(function* () {
      const { enrollment } = yield* wompi(answer);

      expect(yield* Effect.result(enrollment.contracts(observedAt))).toStrictEqual(
        Result.fail(new WompiContractsUnavailable())
      );
    })
  );

  const source = (status: string, httpStatus = 201): Answer =>
    json({ data: { id: 3891, status } }, httpStatus);

  const rejected = Result.fail(new WompiSourceCreationFailed({ certainty: "rejected" }));

  const ambiguous = Result.fail(new WompiSourceCreationFailed({ certainty: "ambiguous" }));

  it.effect.each([
    ["AVAILABLE", source("AVAILABLE"), Result.succeed(WompiSourceResult.Available({ sourceId }))],
    ["PENDING", source("PENDING"), Result.succeed(WompiSourceResult.Verifying({ sourceId }))],
    ["DECLINED", source("DECLINED"), Result.succeed(WompiSourceResult.Refused())],
    ["ERROR", source("ERROR"), Result.succeed(WompiSourceResult.Refused())],
    ...[101, 302, 307, 308, 422].map(
      (status) => [String(status), source("AVAILABLE", status), rejected] as const
    ),
    ["an oversized 400", oversized(source("AVAILABLE", 400)), rejected],
    ["503", source("AVAILABLE", 503), ambiguous],
    ["a success that is not JSON", notJson, ambiguous],
    ["a malformed success", malformed, ambiguous],
    ["an oversized 201", oversized(source("AVAILABLE")), ambiguous],
  ] as const)("creates a payment source answered with %s", ([, answer, expected]) =>
    Effect.gen(function* () {
      const { enrollment, sent } = yield* wompi(answer);

      expect(yield* Effect.result(enrollment.createPaymentSource(sourceInput))).toStrictEqual(
        expected
      );
      expect(sent).toStrictEqual([
        {
          method: "POST",
          url: "https://sandbox.wompi.co/v1/payment_sources",
          authorization: privateBearer,
          body: {
            type: "CARD",
            token: "tok_test_card",
            customer_email: "ana@example.com",
            acceptance_token: endUserToken,
            accept_personal_auth: personalDataToken,
          },
        },
      ]);
    })
  );

  const stored = { id: 3891, status: "AVAILABLE", type: "NEQUI", customer_email: billingEmail };

  const lookupFailed = Result.fail(new WompiSourceLookupFailed());

  it.effect.each([
    ["the source", json({ data: stored }), Result.succeed({ sourceId, billingEmail })],
    ["another source", json({ data: { ...stored, id: 3892 } }), lookupFailed],
    ["another method", json({ data: { ...stored, type: "CARD" } }), lookupFailed],
    ["404", json({ data: stored }, 404), lookupFailed],
    ["a malformed projection", malformed, lookupFailed],
    ["an oversized body", oversized(json({ data: stored })), lookupFailed],
  ] as const)("verifies a payment source answered with %s", ([, answer, expected]) =>
    Effect.gen(function* () {
      const { enrollment, sent } = yield* wompi(answer);

      expect(yield* Effect.result(enrollment.verifyPaymentSource(sourceId, "nequi"))).toStrictEqual(
        expected
      );
      expect(sent).toStrictEqual([
        get("https://sandbox.wompi.co/v1/payment_sources/3891", privateBearer),
      ]);
    })
  );
});

describe("WompiBillingClient", () => {
  it.effect.each([
    ["card", { payment_method: { installments: 1 } }],
    ["nequi", {}],
    ["daviplata", {}],
  ] as const)("charges a %s source with a signed request", ([method, methodFields]) =>
    Effect.gen(function* () {
      const { billing, sent } = yield* wompi(json({ data: transaction }, 201));

      expect(yield* billing.createTransaction({ ...charge, method })).toStrictEqual(found);
      expect(sent).toStrictEqual([
        {
          method: "POST",
          url: "https://sandbox.wompi.co/v1/transactions",
          authorization: privateBearer,
          body: {
            amount_in_cents: 2_890_000,
            currency: "COP",
            customer_email: "ana@example.com",
            ...methodFields,
            payment_source_id: 3891,
            reference,
            signature: "e72e1d6e234a7f7f3bae140ff38a9b9e2425bf9645054e152263cb4e97033479",
          },
        },
      ]);
    })
  );

  const invalidInput = (messages: unknown): Answer =>
    json({ error: { type: "INPUT_VALIDATION_ERROR", messages } }, 422);

  const lowAmount = { valid_amount_in_cents: ["El monto mínimo de una transacción es $1,500"] };

  const usedReference = ["La referencia ya ha sido usada"];

  it.effect.each([
    ["the amount as its reason", invalidInput(lowAmount), "rejected"],
    [
      "a wrong key as its reason",
      json({ error: { type: "INVALID_ACCESS_TOKEN", reason: "Llave no válida" } }, 401),
      "rejected",
    ],
    ["a used reference", invalidInput({ reference: usedReference }), "ambiguous"],
    [
      "a used reference among other reasons",
      invalidInput({ ...lowAmount, valid_reference: usedReference }),
      "ambiguous",
    ],
    ["reasons without a field", invalidInput(usedReference), "ambiguous"],
    ["no reason", invalidInput({}), "ambiguous"],
    ["another kind of error", json({ error: { type: "NOT_FOUND_ERROR" } }, 404), "ambiguous"],
    ...[400, 401, 403, 408, 422, 429, 503].map(
      (status) => [String(status), json({ data: transaction }, status), "ambiguous"] as const
    ),
    ["a success that is not JSON", notJson, "ambiguous"],
    ["no HTTP status", noStatus, "ambiguous"],
  ] as const)("knows whether a charge answered with %s was refused", ([, answer, certainty]) =>
    Effect.gen(function* () {
      const { billing } = yield* wompi(answer);

      expect(yield* Effect.result(billing.createTransaction(charge))).toStrictEqual(
        Result.fail(new WompiTransactionCreationFailed({ certainty }))
      );
    })
  );

  const { payment_source_id: _, ...withoutSource } = transaction;

  const lookupFailed = Result.fail(new WompiTransactionLookupFailed());

  it.effect.each([
    ["an approval", json({ data: transaction }), Result.succeed(found)],
    [
      "no source",
      json({ data: withoutSource }),
      Result.succeed({ ...found, sourceId: Option.none() }),
    ],
    [
      "a recorded decline",
      json({ data: { ...transaction, status: "DECLINED", finalized_at: null } }),
      Result.succeed({ ...found, status: "DECLINED", finalizedAt: Option.none() }),
    ],
    ["503", json({ data: transaction }, 503), lookupFailed],
    ["no HTTP status", noStatus, lookupFailed],
    ["a malformed body", malformed, lookupFailed],
  ] as const)("looks up a transaction answered with %s", ([, answer, expected]) =>
    Effect.gen(function* () {
      const { billing, sent } = yield* wompi(answer);

      expect(yield* Effect.result(billing.findTransaction(transactionId))).toStrictEqual(expected);
      expect(sent).toStrictEqual([
        get("https://sandbox.wompi.co/v1/transactions/1234-1610641025-49201", privateBearer),
      ]);
    })
  );
});

const render = (value: unknown): string =>
  [
    inspect(value, { depth: null, showHidden: true }),
    JSON.stringify(value),
    Cause.isCause(value) ? Cause.pretty(value) : "",
  ].join("\n");

const failureOf = <A, E>(call: Effect.Effect<A, E>): Effect.Effect<Cause.Cause<E>, A> =>
  call.pipe(Effect.sandbox, Effect.flip);

const shownAfter = Effect.fnUntraced(function* (answer: Answer | typeof noStatus) {
  const { enrollment, billing, outbound } = yield* wompi(answer);

  const failures = yield* Effect.all([
    failureOf(enrollment.contracts(observedAt)),
    failureOf(enrollment.createPaymentSource(sourceInput)),
    failureOf(enrollment.verifyPaymentSource(sourceId, "nequi")),
    failureOf(billing.createTransaction(charge)),
    failureOf(billing.findTransaction(transactionId)),
  ]);

  return [enrollment, billing, outbound, ...failures].map(render);
});

describe("Wompi configuration", () => {
  it.effect("reaches production with matching keys and refuses sandbox tokens there", () =>
    Effect.gen(function* () {
      const { billing, outbound, sent } = yield* wompi(json({ data: transaction }), production);

      expect(
        yield* Effect.result(
          outbound.execute(OutboundHttpRequest.WompiNequiSandboxToken({ outcome: "approved" }))
        )
      ).toStrictEqual(
        Result.fail(
          new OutboundHttpFailure({
            reason: "transport-failed",
            responseStatus: Option.none(),
            responseHeaders: {},
          })
        )
      );
      expect(sent).toStrictEqual([]);

      yield* billing.findTransaction(transactionId);
      expect(billing.environment).toBe("production");
      expect(sent).toStrictEqual([
        get(
          "https://production.wompi.co/v1/transactions/1234-1610641025-49201",
          "Bearer prv_prod_synthetic-private"
        ),
      ]);
    })
  );

  it.effect.each([
    ["WOMPI_PUBLIC_KEY", "malformed-public"],
    ["WOMPI_PUBLIC_KEY", production.WOMPI_PUBLIC_KEY],
    ["WOMPI_PRIVATE_KEY", "malformed-private"],
    ["WOMPI_PRIVATE_KEY", production.WOMPI_PRIVATE_KEY],
    ["WOMPI_PRIVATE_KEY", undefined],
    ["WOMPI_INTEGRITY_SECRET", "malformed-integrity"],
    ["WOMPI_INTEGRITY_SECRET", production.WOMPI_INTEGRITY_SECRET],
  ] as const)("names %s without its value when it is %s", ([name, value]) =>
    Effect.gen(function* () {
      const { [name]: _, ...others } = sandbox;

      const failure = yield* Effect.flip(
        wompi(noStatus, value === undefined ? others : { ...others, [name]: value })
      );

      expect(failure.message).toContain(name);
      expect(inspect(failure, { depth: null })).not.toContain(value ?? "synthetic-private");
    })
  );

  it.effect("refuses an enrollment client whose public key belongs to the other environment", () =>
    Effect.gen(function* () {
      const { outbound } = yield* wompi(noStatus);

      const configuration = ConfigProvider.fromUnknown({
        ...sandbox,
        WOMPI_PUBLIC_KEY: production.WOMPI_PUBLIC_KEY,
      });

      const failure = yield* WompiEnrollmentClient.layer.pipe(
        Layer.provide([
          TestCrypto,
          Layer.succeed(OutboundHttp, outbound),
          ConfigProvider.layer(configuration),
        ]),
        Layer.build,
        Effect.flip
      );

      expect(failure.message).toContain("WOMPI_PUBLIC_KEY");
      expect(inspect(failure, { depth: null })).not.toContain(production.WOMPI_PUBLIC_KEY);
    })
  );

  it.effect("never shows keys or provider bodies in the services and their failures", () =>
    Effect.gen(function* () {
      const shown = (yield* Effect.forEach(
        [notJson, malformed, noStatus] as const,
        shownAfter
      )).flat();

      expect(shown).toHaveLength(24);
      expect(
        shown.filter((text) =>
          /synthetic-(?:private|integrity)|tok_test_card|provider body/u.test(text)
        )
      ).toStrictEqual([]);
    })
  );
});
