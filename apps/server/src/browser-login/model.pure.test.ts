import { describe, expect, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import {
  BrowserLoginPairingLifecycle,
  BrowserLoginPrivateVerifier,
  BrowserLoginPublicCode,
  BrowserLoginPublicCodeInput,
  BrowserLoginPublicCodeSymbols,
  ConfirmationNumberChallenge,
} from "./model.pure";

const decodeInput = Schema.decodeUnknownResult(BrowserLoginPublicCodeInput);

const verifier = "AZaz09_-".padEnd(43, "Qm");

describe("private verifier", () => {
  it.each([
    [verifier, true],
    [verifier.slice(1), false],
    [`${verifier}a`, false],
    [`+${verifier.slice(1)}`, false],
    [`${verifier.slice(0, 20)}+${verifier.slice(21)}`, false],
    [`${verifier.slice(1)}=`, false],
  ])("accepts only 43 base64url characters: %s", (input, expected) => {
    expect(Schema.is(BrowserLoginPrivateVerifier)(input)).toBe(expected);
  });
});

describe("public code input", () => {
  it.each([
    ["BCDF-GHJK", "BCDF-GHJK"],
    ["bcdf-ghjk", "BCDF-GHJK"],
    ["bcdfghjk", "BCDF-GHJK"],
    ["GHJKBCDF", "GHJK-BCDF"],
    ["lmnpqrst", "LMNP-QRST"],
    ["QRST-LMNP", "QRST-LMNP"],
    ["vwxzvwxz", "VWXZ-VWXZ"],
    [" BCDF-GHJK", "BCDF-GHJK"],
    ["\tBCDF-GHJK\t", "BCDF-GHJK"],
    ["\rBCDFGHJK\r", "BCDF-GHJK"],
    ["\nbcdf-ghjk\n", "BCDF-GHJK"],
    ["BCDF-GHJK ", "BCDF-GHJK"],
    [" \t\r\nbcdfghjk\n\r\t ", "BCDF-GHJK"],
  ])("decodes %j to the canonical code", (input, code) => {
    expect(decodeInput(input)).toStrictEqual(Result.succeed(code));
    expect(Schema.encodeSync(BrowserLoginPublicCodeInput)(BrowserLoginPublicCode.make(code))).toBe(
      code
    );
  });

  it.each([
    "\u00a0BCDF-GHJK",
    "BCDF-GHJK\u00a0",
    "BCDF -GHJK",
    "BCD FGHJK",
    "BCD-FGHJK",
    "BCDFG-HJK",
    "BCDF\u2010GHJK",
    "ABCD-GHJK",
    "BCDF-GHJA",
    "BCDFGHJ",
    "BCDFGHJKL",
    "",
  ])("refuses %j", (input) => {
    expect(Result.isFailure(decodeInput(input))).toBe(true);
  });
});

describe("public code symbols", () => {
  it.each([
    [BrowserLoginPublicCode, "BCDF-GHJK", true],
    [BrowserLoginPublicCode, "GHJK-QRST", true],
    [BrowserLoginPublicCode, "LMNP-VWXZ", true],
    [BrowserLoginPublicCode, "QRST-LMNP", true],
    [BrowserLoginPublicCode, "VWXZ-BCDF", true],
    [BrowserLoginPublicCode, "BBCDF-GHJK", false],
    [BrowserLoginPublicCode, "BCDF-GHJKK", false],
    [BrowserLoginPublicCode, "BCDF-GHJE", false],
    [BrowserLoginPublicCode, "bcdf-ghjk", false],
    [BrowserLoginPublicCodeSymbols, "BCDFGHJK", true],
    [BrowserLoginPublicCodeSymbols, "LMNPQRST", true],
    [BrowserLoginPublicCodeSymbols, "VWXZBCDF", true],
    [BrowserLoginPublicCodeSymbols, "BBCDFGHJK", false],
    [BrowserLoginPublicCodeSymbols, "BCDFGHJKK", false],
    [BrowserLoginPublicCodeSymbols, "BCDFGHJ", false],
    [BrowserLoginPublicCodeSymbols, "BCDFGHJA", false],
  ] as const)("accepts only the exact length and alphabet: %#", (schema, input, expected) => {
    expect(Schema.is(schema)(input)).toBe(expected);
  });
});

it("accepts exactly the six pairing lifecycle values", () => {
  for (const lifecycle of [
    "pending_approval",
    "ready",
    "expired",
    "superseded",
    "consumed",
    "invalidated",
  ]) {
    expect(Schema.is(BrowserLoginPairingLifecycle)(lifecycle)).toBe(true);
  }

  expect(Schema.is(BrowserLoginPairingLifecycle)("pending")).toBe(false);
});

it("accepts a confirmation challenge only when it offers the matching number", () => {
  const offered = [10, 55, 99];
  expect(Schema.is(ConfirmationNumberChallenge)({ matching: 55, offered })).toBe(true);
  expect(Schema.is(ConfirmationNumberChallenge)({ matching: 56, offered })).toBe(false);
});
