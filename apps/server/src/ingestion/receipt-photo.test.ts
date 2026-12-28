import { expect, it } from "@effect/vitest";
import { Option } from "effect";
import { receiptPhotoType } from "./operations";

type Size = Readonly<{ width: number; height: number }>;

const uint16 = (value: number): ReadonlyArray<number> => [value >> 8, value & 0xff];

const uint32 = (value: number): ReadonlyArray<number> => [
  ...uint16(Math.floor(value / 0x10000)),
  ...uint16(value % 0x10000),
];

const quantization = [0xff, 0xdb, ...uint16(4), 0xff, 0xc0];

const huffman = [0xff, 0xc4, ...uint16(9), 8, ...uint16(1), ...uint16(1), 0, 0];

const jpeg = ({ width, height }: Size, frame = 0xc0): Uint8Array =>
  Uint8Array.from([
    ...[0xff, 0xd8],
    ...quantization,
    ...huffman,
    ...[0xff, frame, ...uint16(11), 8, ...uint16(height), ...uint16(width), 1, 1, 0x11, 0],
  ]);

const png = ({ width, height }: Size): Uint8Array =>
  Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...uint32(13),
    ...[0x49, 0x48, 0x44, 0x52],
    ...uint32(width),
    ...uint32(height),
    ...[8, 2, 0, 0, 0],
  ]);

it("recognizes baseline and progressive JPEG and PNG by their bytes", () => {
  const size = { width: 1200, height: 1600 };

  expect(receiptPhotoType(jpeg(size))).toEqual(Option.some("image/jpeg"));
  expect(receiptPhotoType(jpeg(size, 0xc2))).toEqual(Option.some("image/jpeg"));
  expect(receiptPhotoType(png(size))).toEqual(Option.some("image/png"));
});

it("admits the largest supported photo and refuses one step beyond it", () => {
  for (const photo of [jpeg, png]) {
    expect(Option.isSome(receiptPhotoType(photo({ width: 10_000, height: 4000 })))).toBe(true);
    expect(Option.isSome(receiptPhotoType(photo({ width: 4000, height: 10_000 })))).toBe(true);
    expect(receiptPhotoType(photo({ width: 10_000, height: 4001 }))).toEqual(Option.none());
    expect(receiptPhotoType(photo({ width: 10_001, height: 1 }))).toEqual(Option.none());
    expect(receiptPhotoType(photo({ width: 1, height: 10_001 }))).toEqual(Option.none());
    expect(receiptPhotoType(photo({ width: 0, height: 100 }))).toEqual(Option.none());
  }
});

it("refuses other formats and photos cut before their dimensions", () => {
  const text = new TextEncoder().encode("fecha,valor,moneda,contraparte\n2026-12-01,1,COP,Uno");

  expect(receiptPhotoType(new Uint8Array())).toEqual(Option.none());
  expect(receiptPhotoType(text)).toEqual(Option.none());
  expect(receiptPhotoType(jpeg({ width: 800, height: 600 }).slice(0, 24))).toEqual(Option.none());
  expect(receiptPhotoType(png({ width: 800, height: 600 }).slice(0, 23))).toEqual(Option.none());
});

it("refuses a JPEG that hides its real dimensions behind a smaller frame", () => {
  const huge = [0xff, 0xc0, ...uint16(11), 8, ...uint16(60_000), ...uint16(60_000), 1, 1, 0x11, 0];
  const decoy = [...jpeg({ width: 100, height: 100 }).slice(2)];
  const start = [0xff, 0xd8];
  const hidden = Array.from({ length: 0xffc0 - huge.length + 1 }, () => 0);

  for (const lead of [[0xff], [0xff, 0x01], [0xff, 0xd0], [0xff, 0xdb, 0, 0]]) {
    const photo = Uint8Array.from([...start, ...lead, ...huge, ...hidden, ...decoy]);

    expect(receiptPhotoType(photo)).toEqual(Option.none());
  }

  expect(receiptPhotoType(Uint8Array.from([...start, 0xff, ...decoy]))).toEqual(
    Option.some("image/jpeg")
  );
});
