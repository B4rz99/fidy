import { expect, it } from "@effect/vitest";
import { Option } from "effect";
import { receiptPhotoType } from "./operations";

const uint = (value: number, bytes: number): string => value.toString(16).padStart(bytes * 2, "0");

const jpegStart = "ffd8";

const frame = (width: number, height: number, marker = "c0"): string =>
  `ff${marker}000b08${uint(height, 2)}${uint(width, 2)}01011100`;

const segment = (marker: string, payload: number): string =>
  `ff${marker}${uint(payload + 2, 2)}${"00".repeat(payload)}`;

const jpeg = (width: number, height: number): string =>
  `${jpegStart}${segment("e0", 14)}${frame(width, height)}`;

const png = (width: number, height: number): string =>
  `89504e470d0a1a0a0000000d49484452${uint(width, 4)}${uint(height, 4)}`;

const typeOf = (hex: string): ReturnType<typeof receiptPhotoType> =>
  receiptPhotoType(Uint8Array.fromHex(hex));

const tables = ["c4", "c8", "cc"].map((marker) => segment(marker, 300)).join("");

const filled = `${jpegStart}ff${segment("e0", 14)}${frame(800, 600)}`;

it.each([
  ["a baseline JPEG", jpeg(800, 600), "image/jpeg"],
  ["a progressive JPEG", `${jpegStart}${tables}${frame(800, 600, "c2")}`, "image/jpeg"],
  ["a JPEG with one fill byte before a segment", filled, "image/jpeg"],
  ["a PNG", png(800, 600), "image/png"],
] as const)("recognizes %s by its bytes", (_case, hex, type) => {
  expect(typeOf(hex)).toStrictEqual(Option.some(type));
});

it.each([
  ["text", new TextEncoder().encode("fecha,valor\n2026-09-01,45000\n").toHex()],
  ["an empty file", ""],
  ["a JPEG cut before its dimensions end", `${jpegStart}${frame(800, 600).slice(0, 16)}`],
  ["a PNG cut before its dimensions end", png(800, 600).slice(0, -2)],
  ["a PNG whose width is small only in its low bytes", png(65_536 + 800, 600)],
])("refuses %s", (_case, hex) => {
  expect(typeOf(hex)).toStrictEqual(Option.none());
});

const largest = [
  [10_000, 4_000],
  [4_000, 10_000],
] as const;

const beyond = [
  [10_000, 4_001],
  [4_001, 10_000],
  [10_001, 1],
  [1, 10_001],
  [0, 600],
  [800, 0],
] as const;

it.each([
  ["JPEG", jpeg, "image/jpeg"],
  ["PNG", png, "image/png"],
] as const)("limits a %s to 10,000 pixels a side and 40 megapixels", (_case, photo, type) => {
  expect(largest.map(([width, height]) => typeOf(photo(width, height)))).toStrictEqual([
    Option.some(type),
    Option.some(type),
  ]);
  expect(
    beyond.filter(([width, height]) => Option.isSome(typeOf(photo(width, height))))
  ).toStrictEqual([]);
});

it.each([
  ["a bare FF", "ff", 0xc000],
  ["a 01 marker", "ff01", 0xffc0],
  ["a restart marker", "ffd0", 0xffc0],
  ["an end marker", "ffd9", 0xffc0],
  ["a segment of length zero", "ffe00000", 20],
])("refuses a JPEG that hides large dimensions behind %s", (_case, stray, misreadLength) => {
  const hidden = `${stray}${frame(10_001, 10_001)}`.padEnd((misreadLength + 2) * 2, "0");

  expect(typeOf(`${jpegStart}${hidden}${frame(800, 600)}`)).toStrictEqual(Option.none());
});
