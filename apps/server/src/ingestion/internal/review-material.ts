import { ReviewUnavailable } from "~/ingestion/ingestion-contract";
import { Effect, Option, Schema } from "effect";
import PostalMime from "postal-mime";
import { readableEmailHtml } from "~/ingestion/operations";
import { statementMaterialText } from "./statement-material.pure";

const maximumEmailBytes = 1_048_576;

export const MaterialRow = Schema.Struct({
  evidence: Schema.OptionFromNullOr(Schema.String),
  headers: Schema.OptionFromNullOr(Schema.String),
  caption: Schema.OptionFromNullOr(Schema.String),
  object_key: Schema.OptionFromNullOr(Schema.String),
});

export const unavailable = { available: false, reason: "unavailable" } as const;

export const materialText = ({
  row,
  bucket,
}: Readonly<{ row: typeof MaterialRow.Type; bucket: Option.Option<R2Bucket> }>): Effect.Effect<
  Option.Option<string>,
  ReviewUnavailable
> =>
  Effect.gen(function* () {
    if (Option.isSome(row.evidence)) {
      return Option.some(
        statementMaterialText({ evidence: row.evidence.value, headers: row.headers })
      );
    }

    if (Option.isSome(row.caption)) return row.caption;

    if (Option.isNone(row.object_key) || Option.isNone(bucket)) return Option.none();
    const objectKey = row.object_key.value;
    const object = yield* Effect.tryPromise(() => bucket.value.get(objectKey));

    if (object === null || object.size > maximumEmailBytes) return Option.none();
    const bytes = yield* Effect.tryPromise(() => object.arrayBuffer());

    if (bytes.byteLength > maximumEmailBytes) return Option.none();
    const email = yield* Effect.tryPromise(() => PostalMime.parse(bytes));

    return Option.orElse(Option.fromUndefinedOr(email.text), () =>
      Option.flatMap(Option.fromUndefinedOr(email.html), readableEmailHtml)
    );
  }).pipe(
    Effect.tapError(Effect.logDebug),
    Effect.mapError(() => new ReviewUnavailable())
  );
