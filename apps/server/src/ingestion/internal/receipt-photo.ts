import { Option } from "effect";

type PhotoSize = Readonly<{ width: number; height: number }>;

const maximumPhotoSide = 10_000;

const maximumPhotoPixels = 40_000_000;

const pngHeader = Uint8Array.fromBase64("iVBORw0KGgoAAAANSUhEUg==");

const pngSizeBytes = 8;

const jpegStart = Uint8Array.fromBase64("/9g=");

const jpegMarkerPrefix = 0xff;

const jpegFirstFrame = 0xc0;

const jpegLastFrame = 0xcf;

const jpegTablesAmongFrames = Uint8Array.fromBase64("xMjM");

const jpegFirstBareMarker = 0xd0;

const jpegLastBareMarker = 0xd9;

const jpegFrameHeaderBytes = 9;

const jpegHeightOffset = 5;

const jpegWidthOffset = 7;

export const startsWith = ({
  bytes,
  signature,
}: Readonly<{ bytes: Uint8Array; signature: Uint8Array }>): boolean =>
  signature.every((value, index) => bytes[index] === value);

const byteValues = 256;

const uint16At = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) * byteValues + (bytes[offset + 1] ?? 0);

const uint32At = (bytes: Uint8Array, offset: number): number =>
  uint16At(bytes, offset) * byteValues ** 2 + uint16At(bytes, offset + 2);

const pngSize = (bytes: Uint8Array): Option.Option<PhotoSize> =>
  bytes.length < pngHeader.length + pngSizeBytes
    ? Option.none()
    : Option.some({
        width: uint32At(bytes, pngHeader.length),
        height: uint32At(bytes, pngHeader.length + pngSizeBytes / 2),
      });

const isJpegFrame = (marker: number): boolean =>
  marker >= jpegFirstFrame && marker <= jpegLastFrame && !jpegTablesAmongFrames.includes(marker);

const hasJpegLength = (marker: number, length: number): boolean =>
  marker >= jpegFirstFrame &&
  !(marker >= jpegFirstBareMarker && marker <= jpegLastBareMarker) &&
  length >= jpegStart.length;

const jpegSize = (bytes: Uint8Array): Option.Option<PhotoSize> => {
  let segment = jpegStart.length;

  while (segment + jpegFrameHeaderBytes <= bytes.length && bytes[segment] === jpegMarkerPrefix) {
    const marker = bytes[segment + 1] ?? 0;

    if (marker === jpegMarkerPrefix) {
      segment += 1;
      continue;
    }

    if (isJpegFrame(marker)) {
      return Option.some({
        width: uint16At(bytes, segment + jpegWidthOffset),
        height: uint16At(bytes, segment + jpegHeightOffset),
      });
    }

    const length = uint16At(bytes, segment + jpegStart.length);

    if (!hasJpegLength(marker, length)) return Option.none();

    segment += jpegStart.length + length;
  }

  return Option.none();
};

const supportedPhotoSize = ({ width, height }: PhotoSize): boolean =>
  width > 0 &&
  height > 0 &&
  Math.max(width, height) <= maximumPhotoSide &&
  width * height <= maximumPhotoPixels;

export const receiptPhotoType = (bytes: Uint8Array): Option.Option<"image/jpeg" | "image/png"> => {
  if (startsWith({ bytes, signature: pngHeader })) {
    return pngSize(bytes).pipe(Option.filter(supportedPhotoSize), Option.as("image/png"));
  }

  return startsWith({ bytes, signature: jpegStart })
    ? jpegSize(bytes).pipe(Option.filter(supportedPhotoSize), Option.as("image/jpeg"))
    : Option.none();
};
