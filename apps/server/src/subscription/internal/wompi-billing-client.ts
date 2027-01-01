import { WompiEnvironment } from "~/secret-material/declarations";
import { OutboundHttpRequest } from "~/outbound-http/declarations";
import {
  Config,
  Context,
  Data,
  type DateTime,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import {
  WompiBillingStatus,
  WompiSourceId,
  WompiTransactionId,
  WompiTransactionReference,
} from "./wompi-model";
import { type BillingEmail, type EnrollmentMethod } from "~/subscription/model.pure";
import { UnknownJsonString } from "~/schema-codecs/declarations";
import { OutboundHttp, type OutboundHttpService } from "~/outbound-http/operations";

const successfulStatusMinimum = 200;

const successfulStatusMaximumExclusive = 300;

const TransactionResponse = Schema.Struct({
  data: Schema.Struct({
    id: WompiTransactionId,
    reference: WompiTransactionReference,
    status: WompiBillingStatus,
    amount_in_cents: Schema.Int,
    currency: Schema.String,
    payment_source_id: WompiSourceId.pipe(Schema.NullOr, Schema.optionalKey),
    finalized_at: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  }),
});

const decodeJson = Schema.decodeUnknownResult(UnknownJsonString);

const decodeTransaction = Schema.decodeUnknownResult(TransactionResponse);

const refusesOtherFields = (messages: Readonly<Record<string, ReadonlyArray<string>>>): boolean => {
  const fields = Object.keys(messages);

  return fields.length > 0 && !fields.some((field) => field.includes("reference"));
};

const NoChargeCreated = Schema.Struct({
  error: Schema.Union([
    Schema.Struct({ type: Schema.Literal("INVALID_ACCESS_TOKEN") }),
    Schema.Struct({
      type: Schema.Literal("INPUT_VALIDATION_ERROR"),
      messages: Schema.Record(Schema.String, Schema.Array(Schema.String)).check(
        Schema.makeFilter(refusesOtherFields)
      ),
    }),
  ]),
});

const provesNoCharge = (body: Uint8Array): boolean =>
  decodeJson(new TextDecoder().decode(body)).pipe(
    Result.flatMap(Schema.decodeUnknownResult(NoChargeCreated)),
    Result.isSuccess
  );

export type WompiTransaction = Readonly<{
  transactionId: WompiTransactionId;
  reference: WompiTransactionReference;
  status: WompiBillingStatus;
  amountInCents: number;
  currency: string;
  sourceId: Option.Option<WompiSourceId>;
  finalizedAt: Option.Option<DateTime.Utc>;
}>;

export class WompiTransactionCreationFailed extends Data.TaggedError(
  "WompiTransactionCreationFailed"
)<{ readonly certainty: "rejected" | "ambiguous" }> {}

export class WompiTransactionLookupFailed extends Data.TaggedError(
  "WompiTransactionLookupFailed"
)<{}> {}

export type WompiBillingClientService = Readonly<{
  environment: WompiEnvironment;
  createTransaction: (input: {
    reference: WompiTransactionReference;
    amountInCents: number;
    currency: string;
    billingEmail: BillingEmail;
    sourceId: WompiSourceId;
    method: EnrollmentMethod;
  }) => Effect.Effect<WompiTransaction, WompiTransactionCreationFailed>;
  findTransaction: (
    transactionId: WompiTransactionId
  ) => Effect.Effect<WompiTransaction, WompiTransactionLookupFailed>;
}>;

const parseTransaction = Effect.fn(function* (body: Uint8Array) {
  const json = decodeJson(new TextDecoder().decode(body));

  if (Result.isFailure(json)) return yield* Effect.fail("malformed" as const);
  const transaction = decodeTransaction(json.success);

  if (Result.isFailure(transaction)) return yield* Effect.fail("malformed" as const);
  const data = transaction.success.data;

  return {
    transactionId: data.id,
    reference: data.reference,
    status: data.status,
    amountInCents: data.amount_in_cents,
    currency: data.currency,
    sourceId: Option.fromNullishOr(data.payment_source_id),
    finalizedAt: data.finalized_at,
  };
});

const makeCreateTransaction = (
  outboundHttp: OutboundHttpService
): WompiBillingClientService["createTransaction"] =>
  Effect.fn("Wompi.createTransaction")(
    function* (input) {
      const response = yield* outboundHttp
        .execute(
          OutboundHttpRequest.WompiCreateTransaction({
            body: {
              amountInCents: input.amountInCents,
              currency: input.currency,
              billingEmail: input.billingEmail,
              sourceId: input.sourceId,
              reference: input.reference,
              method: input.method,
            },
          })
        )
        .pipe(Effect.timeout("14 seconds"));

      if (
        response.status < successfulStatusMinimum ||
        response.status >= successfulStatusMaximumExclusive
      ) {
        return yield* Effect.fail(
          provesNoCharge(response.body) ? ("rejected" as const) : ("ambiguous" as const)
        );
      }

      return yield* parseTransaction(response.body);
    },
    Effect.mapError(
      (reason) =>
        new WompiTransactionCreationFailed({
          certainty: reason === "rejected" ? "rejected" : "ambiguous",
        })
    ),
    Effect.withSpan("Wompi.createTransaction", { attributes: { provider: "wompi" } })
  );

const makeFindTransaction = (
  outboundHttp: OutboundHttpService
): WompiBillingClientService["findTransaction"] =>
  Effect.fn("Wompi.findTransaction")(
    function* (transactionId) {
      const response = yield* outboundHttp
        .execute(OutboundHttpRequest.WompiFindTransaction({ transactionId }))
        .pipe(Effect.timeout("14 seconds"));

      if (
        response.status < successfulStatusMinimum ||
        response.status >= successfulStatusMaximumExclusive
      ) {
        return yield* Effect.fail("provider-status" as const);
      }

      return yield* parseTransaction(response.body);
    },
    Effect.tapError(Effect.logDebug),
    Effect.mapError(() => new WompiTransactionLookupFailed())
  );

export const makeWompiBillingClient = (
  input: Readonly<{ outboundHttp: OutboundHttpService; environment: WompiEnvironment }>
): WompiBillingClientService =>
  WompiBillingClient.of({
    environment: input.environment,
    createTransaction: makeCreateTransaction(input.outboundHttp),
    findTransaction: makeFindTransaction(input.outboundHttp),
  });

const loadBillingAdapter = Effect.gen(function* () {
  const outboundHttp = yield* OutboundHttp;
  const environment = yield* Config.schema(WompiEnvironment, "WOMPI_ENVIRONMENT");

  return makeWompiBillingClient({ outboundHttp, environment });
});

export class WompiBillingClient extends Context.Service<
  WompiBillingClient,
  WompiBillingClientService
>()("@fidy/server/subscription/internal/wompi-billing-client/WompiBillingClient") {
  static readonly make = loadBillingAdapter;

  static readonly layer = Layer.effect(this, this.make);

  static readonly fromOutboundHttp = makeWompiBillingClient;
}
