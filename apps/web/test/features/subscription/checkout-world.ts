import { type Cause, DateTime, Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type Mock, onTestFinished, vi } from "vitest";
import {
  type EnrollmentGateway,
  type PreparedEnrollment,
  createEnrollmentGateway,
} from "@/features/subscription/enrollment-gateway";
import type { SubscriptionOffer, SubscriptionOffers } from "@/features/subscription/presentation";
import {
  PaymentEnrollment,
  PaymentSubmission,
  type PaymentSubmissionType,
  type SubscriptionEnrollmentClient,
  makeSubscriptionEnrollmentClient,
} from "@/transport/client";
import { jsonStringSchema } from "@/schema-compatibility";

type EnrollmentWire = typeof PaymentEnrollment.Encoded;

type PreparedWire = Extract<EnrollmentWire, { status: "prepared" }>;

type SubmissionWire = typeof PaymentSubmission.Encoded;

export type AttemptWire = Extract<SubmissionWire, { status: "payment-pending" }>["billingAttempt"];

export const apiOrigin = "https://api.test.fidyapp.com";

export const now = Date.parse("2026-11-12T15:00:00.000Z");

export const lifetime = 10_000;

export const enrollmentId = "10000000-0000-4000-8000-000000000001";

export const otherEnrollmentId = "10000000-0000-4000-8000-000000000002";

export const attemptId = "30000000-0000-4000-8000-000000000001";

export const otherAttemptId = "30000000-0000-4000-8000-000000000002";

export const payer = "payer@example.com";

export const daviplataToken = "daviplata_devtest_synthetic";

const providerOrigin = "https://sandbox.wompi.co";

const otpPolicy = {
  sendUrl: `${providerOrigin}/synthetic/send`,
  confirmUrl: `${providerOrigin}/synthetic/confirm`,
};

const instant = (offset: number): string => DateTime.formatIso(DateTime.makeUnsafe(now + offset));

const sha256Length = 64;

const providerHashLength = 32;

const priceWire = (
  id: string,
  billingPeriod: PreparedWire["price"]["billingPeriod"],
  amount: string
): PreparedWire["price"] => ({
  id,
  money: { amount, currency: "COP" },
  billingPeriod,
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  renewalTerms: {
    automaticRenewal: true,
    renewalReminder: "none",
    cancellation: "future-renewals-only",
    paidAccessEnds: "paid-period-end",
  },
  paymentMethods: ["card", "nequi", "daviplata"],
});

export const weekly = priceWire("20000000-0000-4000-8000-000000000001", "weekly", "9900");

const monthly = priceWire("20000000-0000-4000-8000-000000000002", "monthly", "29900");

const yearly = priceWire("20000000-0000-4000-8000-000000000003", "yearly", "299000");

const contractEvidence = {
  permalink: "https://wompi.com/contract",
  displayedText: "Contrato sintético",
  contentSha256: "a".repeat(sha256Length),
  providerContentHash: "b".repeat(providerHashLength),
  observedAt: instant(0),
};

type PreparedOverrides = Partial<
  Pick<PreparedWire, "method" | "enrollmentId" | "paymentSourceMode" | "price">
>;

export const preparedWire = ({
  method = "card",
  ...overrides
}: PreparedOverrides = {}): PreparedWire => {
  const fields = {
    status: "prepared",
    enrollmentId,
    price: weekly,
    billingEmail: payer,
    contracts: {
      endUserPolicy: { kind: "end-user-policy", ...contractEvidence },
      personalDataAuthorization: { kind: "personal-data-authorization", ...contractEvidence },
    },
    recurringDisclosure: {
      revision: "wompi-card-enrollment-v2",
      displayedText: "Autorizo cobros recurrentes.",
      contentSha256: "c".repeat(sha256Length),
    },
    wompiPublicKey: "pub_test_synthetic",
    paymentSourceMode: "create",
    expiresAt: instant(lifetime),
    ...overrides,
  } as const;

  return method === "daviplata"
    ? { ...fields, method, daviplataOtpPolicy: otpPolicy }
    : { ...fields, method };
};

export const sourceWire = (status: "available" | "verifying" | "expired"): EnrollmentWire => ({
  status,
  enrollmentId,
  method: "card",
  priceId: weekly.id,
});

export const prepared = (overrides: PreparedOverrides = {}): PreparedEnrollment => {
  const enrollment = Schema.decodeSync(PaymentEnrollment)(preparedWire(overrides));

  if (enrollment.status !== "prepared") throw new Error("Expected a prepared enrollment");

  return enrollment;
};

const offer = (price: PreparedWire["price"]): SubscriptionOffer => prepared({ price }).price;

export const offers: SubscriptionOffers = [offer(weekly), offer(monthly), offer(yearly)];

export const attemptWire = ({
  status = "pending",
  id = attemptId,
}: Partial<Pick<AttemptWire, "status" | "id">> = {}): AttemptWire => {
  const snapshot = {
    id,
    priceId: weekly.id,
    money: weekly.money,
    billingPeriod: weekly.billingPeriod,
    serviceMarket: weekly.serviceMarket,
    taxTreatment: weekly.taxTreatment,
    timeZone: "America/Bogota",
    createdAt: instant(0),
  };

  if (status === "pending") return { status, ...snapshot };

  if (status === "failed") return { status, ...snapshot, failedAt: instant(0) };

  return {
    status,
    ...snapshot,
    finalizedAt: instant(0),
    paidPeriodEndsAt: instant(lifetime),
    renewalAnchor: instant(0),
  };
};

export const paymentPending = (billingAttempt = attemptWire()): SubmissionWire => ({
  status: "payment-pending",
  enrollmentId,
  billingAttempt,
});

export const sourceVerifying: SubmissionWire = { status: "source-verifying", enrollmentId };

export const refusedSubmission = (id = enrollmentId): SubmissionWire => ({
  status: "refused",
  enrollmentId: id,
  reason: "provider-declined",
});

export const submission = (wire: SubmissionWire): PaymentSubmissionType =>
  Schema.decodeSync(PaymentSubmission)(wire);

type SubmissionFacts = Readonly<{
  enrollmentId: string;
  paymentRequestId: unknown;
  billingEmail: string;
  decisions: typeof decisions;
}>;

const decisions = {
  acceptedEndUserPolicy: true,
  acceptedPersonalDataAuthorization: true,
  authorizedRecurringCharges: true,
};

export const submissionFacts = (paymentRequestId: unknown): SubmissionFacts => ({
  enrollmentId,
  paymentRequestId,
  billingEmail: payer,
  decisions,
});

export type Call = Readonly<{ path: string; body: Schema.Json; signal: AbortSignal }>;

export type Endpoint = Mock<(call: Call) => Promise<Response>>;

export const endpoint = (): Endpoint =>
  vi.fn((call: Call) => Promise.reject(new Error(`Unscripted request to ${call.path}`)));

export const reply = (body: unknown): Promise<Response> => Promise.resolve(Response.json(body));

export const unavailable = (): Promise<Response> =>
  Promise.resolve(new Response(null, { status: 503 }));

export const lost = (): Promise<Response> => Promise.reject(new Error("Lost answer"));

export const bodies = (requests: Endpoint): ReadonlyArray<Schema.Json> =>
  requests.mock.calls.map(([call]) => call.body);

export const hold = (requests: Endpoint): ((body: unknown) => void) => {
  const pending = Promise.withResolvers<Response>();
  requests.mockReturnValueOnce(pending.promise);

  return (body) => pending.resolve(Response.json(body));
};

const decodeJson = Schema.decodeSync(jsonStringSchema(Schema.Json));

const parsed = (text: string): Schema.Json => (text === "" ? null : decodeJson(text));

export const httpLayer = (route: (path: string) => Endpoint): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url, signal) =>
      HttpClientRequest.toWeb(request).pipe(
        Effect.orDie,
        Effect.flatMap((web) =>
          Effect.tryPromise({
            try: () =>
              web.text().then((text) => {
                const path = url.pathname;

                return route(path)({ path, body: parsed(text), signal });
              }),
            catch: (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause }),
              }),
          })
        ),
        Effect.map((response) => HttpClientResponse.fromWeb(request, response))
      )
    )
  );

export const cardToken = { data: { id: "tok_test_card", brand: "VISA" } };

type OtpStatus = "PENDING" | "APPROVED" | "DECLINED";

type Provider = Readonly<{
  card: Endpoint;
  nequi: Endpoint;
  daviplata: Endpoint;
  send: Endpoint;
  confirm: Endpoint;
  otpAnswer: (status: OtpStatus) => Schema.Json;
}>;

const makeProvider = (): Provider => {
  const card = endpoint().mockImplementation(() => reply(cardToken));

  const nequi = endpoint().mockImplementation(() =>
    reply({ data: { id: "nequi_test_approved", status: "APPROVED" } })
  );

  let bearers = 0;

  const otpAnswer = (status: OtpStatus): Schema.Json => {
    bearers += 1;

    return {
      data: {
        subscription: { PK: daviplataToken, status },
        authorization: { access_token: `synthetic-bearer-${bearers}` },
        attempts: {
          currentSendCode: 1,
          limitSendCode: 2,
          currentValidateCode: 0,
          limitValidateCode: 2,
        },
      },
    };
  };

  const daviplata = endpoint().mockImplementation(() =>
    reply({
      data: {
        id: daviplataToken,
        status: "PENDING",
        url_services: {
          token: "synthetic-initial-bearer",
          code_otp_send: otpPolicy.sendUrl,
          code_otp_validate: otpPolicy.confirmUrl,
        },
      },
    })
  );

  const send = endpoint().mockImplementation(() => reply(otpAnswer("PENDING")));
  const confirm = endpoint().mockImplementation(() => reply(otpAnswer("APPROVED")));

  return { card, nequi, daviplata, send, confirm, otpAnswer };
};

type Server = Readonly<
  Record<"availability" | "prepare" | "submit" | "status" | "billingAttempt", Endpoint>
>;

const makeServer = (): Server => ({
  availability: endpoint().mockImplementation(() =>
    reply({ enabledMethods: ["card", "nequi", "daviplata"] })
  ),
  prepare: endpoint().mockImplementation(() => reply(preparedWire())),
  submit: endpoint(),
  status: endpoint(),
  billingAttempt: endpoint(),
});

const serverRoute =
  (server: Server) =>
  (path: string): Endpoint => {
    if (path.startsWith("/web/subscription/billing-attempts/")) return server.billingAttempt;

    if (path.endsWith("/availability")) return server.availability;

    if (path.endsWith("/prepare")) return server.prepare;

    return path.endsWith("/submit") ? server.submit : server.status;
  };

const providerRoute =
  (provider: Provider) =>
  (url: string): Endpoint => {
    if (url === otpPolicy.sendUrl) return provider.send;

    if (url === otpPolicy.confirmUrl) return provider.confirm;

    if (url.endsWith("/tokens/daviplata")) return provider.daviplata;

    return url.endsWith("/tokens/nequi") ? provider.nequi : provider.card;
  };

export const wait = <A>(promise: Promise<A>): Effect.Effect<A, Cause.UnknownError> =>
  Effect.tryPromise(() => promise);

const turnsToSettle = 60;

const turns = Effect.callback<void>((resume) => {
  const next = (remaining: number): void => {
    if (remaining === 0) resume(Effect.void);
    else setImmediate(next, remaining - 1);
  };

  next(turnsToSettle);
});

export const settle: Effect.Effect<void> = Effect.suspend(() => {
  const digests = vi.mocked(globalThis.crypto.subtle).digest.mock;
  const seen = digests.calls.length;

  return wait(
    Promise.allSettled(
      digests.results.map((result) => (result.type === "return" ? result.value : Promise.resolve()))
    )
  ).pipe(
    Effect.orDie,
    Effect.andThen(turns),
    Effect.andThen(Effect.suspend(() => (digests.calls.length > seen ? settle : Effect.void)))
  );
});

export const elapse = (milliseconds: number): Effect.Effect<void> =>
  Effect.suspend(() => {
    vi.advanceTimersByTime(milliseconds);

    return settle;
  });

export type World = Readonly<{
  server: Server;
  provider: Provider;
  client: SubscriptionEnrollmentClient;
  gateway: EnrollmentGateway;
}>;

export const controlTime = (): void => {
  vi.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(globalThis.crypto.subtle, "digest");
  vi.spyOn(globalThis.console, "info").mockReturnValue(undefined);
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
};

export const openWorld: Effect.Effect<World> = Effect.sync(() => {
  const server = makeServer();
  const provider = makeProvider();
  const route = providerRoute(provider);

  vi.stubGlobal("fetch", (url: string, init: Readonly<{ signal: AbortSignal; body: string }>) =>
    route(url)({ path: url, body: parsed("body" in init ? init.body : ""), signal: init.signal })
  );

  const client = makeSubscriptionEnrollmentClient({
    apiOrigin,
    httpClient: httpLayer(serverRoute(server)),
  });

  onTestFinished(() => {
    globalThis.sessionStorage.clear();

    return client.dispose();
  });

  return { server, provider, client, gateway: createEnrollmentGateway(client) };
});

export const wiped = (secret: Redacted.Redacted<string>): boolean =>
  Result.isFailure(Result.try(() => Redacted.value(secret)));

export const cardFields = {
  number: "4242424242424242",
  cvc: "123",
  expirationMonth: "12",
  expirationYear: "2030",
  cardholderName: "Ana Prueba",
  signal: Option.none<AbortSignal>(),
};

type NequiDraft = Readonly<{
  method: "nequi";
  phoneNumber: Redacted.Redacted<string>;
  clearPhone: Mock<() => void>;
  onAwaiting: Mock<() => void>;
  signal: AbortSignal;
}>;

export const nequiFields = (signal = new AbortController().signal): NequiDraft => ({
  method: "nequi",
  phoneNumber: Redacted.make("3001234567"),
  clearPhone: vi.fn(),
  onAwaiting: vi.fn(),
  signal,
});
