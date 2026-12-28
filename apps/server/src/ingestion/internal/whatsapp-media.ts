import { OutboundHttpRequest } from "~/outbound-http/declarations";
import { Digest } from "effect/crypto";
import { Data, DateTime, Effect, Option, Redacted, Schema } from "effect";
import { maximumStatementBytes } from "~/ingestion/model.pure";
import type { WhatsAppBusinessPhoneNumberId, WhatsAppMediaId } from "~/whatsapp/declarations";
import type { OutboundHttpService } from "~/outbound-http/operations";
import { UnknownJsonString } from "~/schema-codecs/declarations";
import { Hex } from "effect/encoding";
import { StatementContentDigest } from "~/ingestion/declarations";

const mimeTypes: Readonly<Record<"statement" | "photo", ReadonlyArray<string>>> = {
  statement: ["text/csv", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  photo: ["image/jpeg", "image/png"],
};

const Metadata = Schema.Struct({
  id: Schema.String,
  mime_type: Schema.String,
  sha256: StatementContentDigest,
  file_size: Schema.Union([Schema.Finite, Schema.FiniteFromString]).check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: maximumStatementBytes })
  ),
  download_url: Schema.String,
  download_url_expires_at: Schema.String,
});

const Media = Schema.Struct({
  bytes: Schema.Uint8Array,
  sha256: StatementContentDigest,
});

const maximumSignedMediaTokenLength = 8192;

const signedToken = Schema.NonEmptyString.check(Schema.isMaxLength(maximumSignedMediaTokenLength));

const httpOK = 200;

class WhatsAppMediaUnavailable extends Data.TaggedError("WhatsAppMediaUnavailable")<{
  readonly cause: unknown;
}> {}

const readSignedToken = (
  value: string
): Effect.Effect<Redacted.Redacted<string>, WhatsAppMediaUnavailable> =>
  Effect.gen(function* () {
    const url = yield* Effect.try(() => new URL(value));

    if (
      url.origin !== "https://api.kapso.ai" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.pathname !== "/meta/whatsapp/media_download"
    ) {
      return yield* new WhatsAppMediaUnavailable({ cause: undefined });
    }

    const token = Schema.decodeUnknownOption(signedToken)(url.searchParams.get("token"));

    if ([...url.searchParams.keys()].length !== 1 || Option.isNone(token)) {
      return yield* new WhatsAppMediaUnavailable({ cause: undefined });
    }

    return Redacted.make(token.value);
  }).pipe(Effect.mapError((cause) => new WhatsAppMediaUnavailable({ cause })));

const liveDownload = (metadata: typeof Metadata.Type, current: number): boolean =>
  Option.exists(
    DateTime.make(metadata.download_url_expires_at),
    (expiry) => DateTime.toEpochMillis(expiry) > current
  );

export const readWhatsAppMedia = ({
  kind,
  outbound,
  mediaId,
  businessPhoneNumberId,
  current,
}: Readonly<{
  kind: keyof typeof mimeTypes;
  outbound: OutboundHttpService;
  mediaId: WhatsAppMediaId;
  businessPhoneNumberId: WhatsAppBusinessPhoneNumberId;
  current: number;
}>): Effect.Effect<typeof Media.Type, WhatsAppMediaUnavailable, Digest.Digest> =>
  Effect.gen(function* () {
    const response = yield* outbound.execute(
      OutboundHttpRequest.KapsoMediaMetadata({ mediaId, businessPhoneNumberId })
    );

    if (response.status !== httpOK) {
      return yield* new WhatsAppMediaUnavailable({ cause: undefined });
    }

    const json = yield* Schema.decodeEffect(UnknownJsonString)(
      new TextDecoder().decode(response.body)
    );

    const metadata = yield* Schema.decodeUnknownEffect(Metadata)(json);

    if (
      metadata.id !== mediaId ||
      !mimeTypes[kind].includes(metadata.mime_type) ||
      !liveDownload(metadata, current)
    ) {
      return yield* new WhatsAppMediaUnavailable({ cause: undefined });
    }

    const token = yield* readSignedToken(metadata.download_url);
    const download = yield* outbound.execute(OutboundHttpRequest.KapsoMediaDownload({ token }));

    if (download.status !== httpOK || download.body.length !== metadata.file_size) {
      return yield* new WhatsAppMediaUnavailable({ cause: undefined });
    }

    const crypto = yield* Digest.Digest;

    const digest = yield* crypto
      .digest(Digest.sha256, download.body)
      .pipe(
        Effect.catchDefect(() => Effect.fail(new WhatsAppMediaUnavailable({ cause: undefined })))
      );

    if (Hex.encode(digest) !== metadata.sha256) {
      return yield* new WhatsAppMediaUnavailable({ cause: undefined });
    }

    return { bytes: download.body, sha256: metadata.sha256 };
  }).pipe(Effect.mapError((cause) => new WhatsAppMediaUnavailable({ cause })));
