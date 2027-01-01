import { expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { EmailAddress, EmailProofPurpose, EmailVerificationCode } from "./model.pure";

const decode = Schema.decodeUnknownOption(EmailAddress);

const isCode = Schema.is(EmailVerificationCode);

const longLabel = "a".repeat(63);

const domainOf = (last: number): string =>
  [longLabel, longLabel, longLabel, "b".repeat(last)].join(".");

it("stores one canonical address and encodes it unchanged", () => {
  const address = Schema.decodeSync(EmailAddress)("  First.Last+Tag@Mail.Example.TEST\n");

  expect(address).toBe("first.last+tag@mail.example.test");
  expect(Schema.encodeSync(EmailAddress)(address)).toBe("first.last+tag@mail.example.test");
});

it.each([
  "a@b.co",
  "a@b.c",
  "a@x-y.co",
  "a.b.c@d.e.co",
  `a@${longLabel}.${longLabel}`,
  `a@${domainOf(60)}`,
  "!#$%&'*+/=?^_`{|}~-.!#$%&'*+/=?^_`{|}~-@example.test",
])("accepts %s", (address) => {
  expect(decode(address)).toStrictEqual(Option.some(address));
});

it.each([
  "",
  "@example.test",
  "a@",
  "a.example.test",
  "a@localhost",
  ".a@example.test",
  "a.@example.test",
  "a..b@example.test",
  "a@.example.test",
  "a@example.test.",
  "a@example..test",
  "a@-example.test",
  "a@example-.test",
  "a@example.-test",
  "a@example.test-",
  `a@${longLabel}a.test`,
  `a@example.${longLabel}a`,
  "a@exam_ple.test",
  '"a"@example.test',
  "a b@example.test",
  "a@exa mple.test",
  "a@[127.0.0.1]",
  "a@b@example.test",
  "a@example.test\nb@example.test",
  `a@${domainOf(61)}`,
])("refuses %j", (address) => {
  expect(decode(address)).toStrictEqual(Option.none());
});

it("accepts a code of six groups of four unambiguous symbols only", () => {
  const code = "ABCD-EFGH-JKLM-NPQR-STUV-WXYZ";
  const digits = "2345-6789-2345-6789-2345-6789";

  expect([code, digits].filter(isCode)).toEqual([code, digits]);
  expect(
    [
      code.toLowerCase(),
      ...["I", "O", "0", "1"].map((symbol) => code.replace("A", symbol)),
      code.slice(5),
      code + "-ABCD",
      code.slice(1),
      code + "A",
      code.replaceAll("-", ""),
      " " + code,
      code + "\n",
    ].filter(isCode)
  ).toEqual([]);
});

it("knows only the two purposes of an email proof", () => {
  expect(
    ["credential-replacement", "browser-pairing-approval", "onboarding", ""].filter(
      Schema.is(EmailProofPurpose)
    )
  ).toEqual(["credential-replacement", "browser-pairing-approval"]);
});
