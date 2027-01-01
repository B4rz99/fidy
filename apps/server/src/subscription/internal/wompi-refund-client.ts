import { matchesCardVoid } from "~/subscription/decisions.pure";
import { Effect, Option, Schema } from "effect";
import { OutboundHttpRequest } from "~/outbound-http/declarations";
import { type OutboundHttpService } from "~/outbound-http/operations";
import { type RefundAttemptId } from "~/subscription/model.pure";
import { WompiTransactionId } from "./wompi-model";

const successMinimum = 200;

const successMaximumExclusive = 300;

const RefundBody = Schema.fromJsonString(
  Schema.Struct({
    transaction_id: WompiTransactionId,
    region: Schema.Literal("CO"),
    currency: Schema.Literal("COP"),
    amount_in_cents: Schema.Int,
    total_freeze_amount: Schema.Int,
    idempotency_key: Schema.String,
    references: Schema.Array(Schema.String),
  })
);

const RefundResponse = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      id: Schema.Int.check(Schema.isGreaterThan(0)),
      status: Schema.Literals(["APPROVED", "DECLINED", "CANCELLED", "ERROR", "PENDING"]),
      transaction_id: WompiTransactionId,
      amount_in_cents: Schema.Int,
      references: Schema.Array(Schema.String),
    }),
  })
);

const VoidResponse = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      id: WompiTransactionId,
      status: Schema.String,
      reference: Schema.String,
      amount_in_cents: Schema.Int,
      currency: Schema.String,
      payment_source_id: Schema.Int,
    }),
  })
);

export type RefundSubmission = Readonly<{
  id: RefundAttemptId;
  kind: "refund" | "card-void";
  transactionId: WompiTransactionId;
  amountInCents: number;
  originalCents: number;
  originalReference: string;
  sourceId: number;
}>;

export type RefundEvidence = Readonly<{
  providerId: string;
  status: "APPROVED" | "DECLINED" | "CANCELLED" | "VOIDED";
}>;

const parseRefund = (
  body: Uint8Array,
  input: RefundSubmission
): Effect.Effect<Option.Option<RefundEvidence>> =>
  Schema.decodeEffect(RefundResponse)(new TextDecoder().decode(body)).pipe(
    Effect.map(({ data }) => {
      if (
        data.transaction_id !== input.transactionId ||
        data.amount_in_cents !== input.amountInCents ||
        data.references.length !== 1 ||
        data.references[0] !== input.id
      ) {
        return Option.none();
      }

      if (data.status === "ERROR" || data.status === "PENDING") return Option.none();

      return Option.some({ providerId: String(data.id), status: data.status });
    }),
    Effect.tapError(Effect.logDebug),
    Effect.orElseSucceed(Option.none)
  );

const parseVoid = (
  body: Uint8Array,
  input: RefundSubmission
): Effect.Effect<Option.Option<RefundEvidence>> =>
  Schema.decodeEffect(VoidResponse)(new TextDecoder().decode(body)).pipe(
    Effect.map(({ data }) =>
      matchesCardVoid({ input, data })
        ? Option.some({ providerId: data.id, status: "VOIDED" as const })
        : Option.none()
    ),
    Effect.tapError(Effect.logDebug),
    Effect.orElseSucceed(Option.none)
  );

export const submitCorrection = ({
  http,
  input,
}: Readonly<{ http: OutboundHttpService; input: RefundSubmission }>): Effect.Effect<
  Option.Option<RefundEvidence>
> =>
  Effect.gen(function* () {
    const body = yield* Schema.encodeEffect(RefundBody)({
      transaction_id: input.transactionId,
      region: "CO",
      currency: "COP",
      amount_in_cents: input.amountInCents,
      total_freeze_amount: input.amountInCents,
      idempotency_key: input.id,
      references: [input.id],
    });

    const response = yield* http.execute(
      input.kind === "refund"
        ? OutboundHttpRequest.WompiSandboxRefund({ body })
        : OutboundHttpRequest.WompiSandboxCardVoid({ transactionId: input.transactionId })
    );

    if (response.status < successMinimum || response.status >= successMaximumExclusive) {
      return Option.none();
    }

    return yield* input.kind === "refund"
      ? parseRefund(response.body, input)
      : parseVoid(response.body, input);
  }).pipe(
    Effect.timeout("14 seconds"),
    Effect.tapError(Effect.logDebug),
    Effect.orElseSucceed(Option.none)
  );

export const verifyCardVoid = ({
  http,
  input,
}: Readonly<{ http: OutboundHttpService; input: RefundSubmission }>): Effect.Effect<
  Option.Option<RefundEvidence>
> =>
  http
    .execute(OutboundHttpRequest.WompiFindTransaction({ transactionId: input.transactionId }))
    .pipe(
      Effect.flatMap((response) =>
        response.status >= successMinimum && response.status < successMaximumExclusive
          ? parseVoid(response.body, input)
          : Effect.succeedNone
      ),
      Effect.timeout("14 seconds"),
      Effect.tapError(Effect.logDebug),
      Effect.orElseSucceed(Option.none)
    );
