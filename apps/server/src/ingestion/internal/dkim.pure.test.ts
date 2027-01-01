import { Array as Arr, Option } from "effect";
import { Base64 } from "effect/encoding";
import { expect, it } from "vitest";
import type { DkimVerification } from "~/ingestion/model.pure";
import {
  type SignedMessage,
  parseDkimPublicKey,
  parseTagList,
  readSignedMessage,
} from "./dkim.pure";

type Tags = Readonly<Record<string, string>>;

const encoder = new TextEncoder();

const decoder = new TextDecoder();

const now = 20_000;

const bodyHash = new Uint8Array(32).fill(7);

const hashOf = (length: number): string => Base64.encode(new Uint8Array(length).fill(7));

const read = (raw: string): Option.Option<SignedMessage> =>
  readSignedMessage({ raw: encoder.encode(raw), addressOf: Option.some });

const verify = (raw: string, at: number = now): ReadonlyArray<DkimVerification> =>
  Option.getOrThrow(read(raw)).verifications("example.com", at);

const verifyOne = (raw: string): DkimVerification => Option.getOrThrow(Arr.head(verify(raw)));

const signatureWith = (tags: Tags, absent = ""): string =>
  Object.entries({
    v: "1",
    a: "rsa-sha256",
    d: "example.com",
    s: "s1",
    h: "from",
    bh: hashOf(32),
    b: "AQID",
    ...tags,
  })
    .filter(([name]) => name !== absent)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");

const messageWith = (tags: Tags, absent = ""): string =>
  `DKIM-Signature: ${signatureWith(tags, absent)}\r\nFrom: ana@example.com\r\n\r\nHola\r\n`;

const signedLines = ({ signedData }: DkimVerification): ReadonlyArray<string> =>
  decoder.decode(signedData).split("\r\n");

const bodyOf = (body: string, method: string): string =>
  decoder.decode(
    verifyOne(
      `DKIM-Signature: ${signatureWith({ c: method })}\r\nFrom: ana@example.com\r\n\r\n${body}`
    ).canonicalBody
  );

it("reads trimmed tags and tells an absent tag from an empty one", () => {
  const tags = Option.getOrThrow(parseTagList(" a = 1 ;b=x=y; ; c="));

  expect(
    ["a", "b", "c", "d"].map((name) => [tags.has(name), Option.getOrNull(tags.get(name))])
  ).toStrictEqual([
    [true, "1"],
    [true, "x=y"],
    [true, ""],
    [false, null],
  ]);
});

it("reads an empty tag list but not one with a duplicate, a bare word or a nameless tag", () => {
  const readable = ["", " ; ", "a=1;a=1", "a=1;a =2", "a=1;b", "=1", "a=1; = 2"].map((list) =>
    Option.isSome(parseTagList(list))
  );

  expect(readable).toStrictEqual([true, true, false, false, false, false, false]);
});

it("gives everything a verifier needs from a signature", () => {
  const tags = { c: "relaxed/relaxed", s: "Mail.S1", h: "from:subject" };

  const raw = `Subject:  Hola \r\nDKIM-Signature:  ${signatureWith(tags)}\r\nFrom: Ana <ana@example.com>\r\n\r\nUn  día\r\n`;

  expect(verify(raw)).toStrictEqual([
    {
      domain: "example.com",
      selector: "mail.s1",
      signature: new Uint8Array([1, 2, 3]),
      bodyHash,
      signedData: encoder.encode(
        `from:Ana <ana@example.com>\r\nsubject:Hola\r\ndkim-signature:${signatureWith({ ...tags, b: "" })}`
      ),
      canonicalBody: encoder.encode("Un día\r\n"),
    },
  ]);
});

const simpleHeaders = ["X-Note :  uno \t dos", "\ttres \t", "FROM: ana@example.com"];

const relaxedHeaders = ["x-note:uno dos tres", "from:ana@example.com"];

const simpleBody = "Hola \t mundo \r\n\r\n\tñ  \r\n \r\n";

const relaxedBody = "Hola mundo\r\n\r\n ñ\r\n";

it.each([
  { method: "", headers: simpleHeaders, body: simpleBody },
  { method: "simple", headers: simpleHeaders, body: simpleBody },
  { method: "relaxed", headers: relaxedHeaders, body: simpleBody },
  { method: "simple/simple", headers: simpleHeaders, body: simpleBody },
  { method: "simple/relaxed", headers: simpleHeaders, body: relaxedBody },
  { method: "relaxed/simple", headers: relaxedHeaders, body: simpleBody },
  { method: "relaxed/relaxed", headers: relaxedHeaders, body: relaxedBody },
])("canonicalizes headers and body for c='$method'", ({ method, headers, body }) => {
  const signature = signatureWith({ c: method, h: "x-note:from" }, method === "" ? "c" : "");

  const verification = verifyOne(
    `${simpleHeaders.join("\r\n")}\r\nDKIM-Signature: ${signature}\r\n\r\nHola \t mundo \r\n\r\n\tñ  \r\n \r\n\r\n\r\n`
  );

  expect(signedLines(verification).slice(0, -1)).toStrictEqual(headers);
  expect(decoder.decode(verification.canonicalBody)).toBe(body);
});

it.each([
  { body: "", simple: "\r\n", relaxed: "" },
  { body: "\r\n\r\n", simple: "\r\n", relaxed: "" },
  { body: "fin \t", simple: "fin \t\r\n", relaxed: "fin\r\n" },
])("ends the body $body in the form its method asks for", ({ body, simple, relaxed }) => {
  expect(bodyOf(body, "simple/simple")).toBe(simple);
  expect(bodyOf(body, "simple/relaxed")).toBe(relaxed);
});

it("treats a message without a blank line as one with an empty body", () => {
  const verification = verifyOne(
    `From: ana@example.com\r\nDKIM-Signature: ${signatureWith({ c: "relaxed/relaxed" })}`
  );

  expect(verification.canonicalBody).toStrictEqual(new Uint8Array());
});

it.each(["simple/simple", "simple/relaxed"])(
  "keeps the breaks before the last letter and one after it in a huge %s body",
  (method) => {
    const breaks = "\r\n".repeat(250_000);
    const body = bodyOf(`${breaks}a${breaks}`, method);

    expect([body.length, body.indexOf("a"), body.slice(-3)]).toStrictEqual([
      500_003,
      500_000,
      "a\r\n",
    ]);
  }
);

it("keeps a body of 9,000 characters whole", () => {
  const body = "012345678".repeat(1_000);

  expect(bodyOf(body, "simple/simple")).toBe(`${body}\r\n`);
});

it.each<Tags>([
  { d: "EXAMPLE.com" },
  { q: "dns/txt" },
  { h: "subject: FROM " },
  { i: "@example.com" },
  { i: "ana@Mail.EXAMPLE.com" },
  { i: '"ana@x.co"@example.com' },
  { bh: ` ${hashOf(32).slice(0, 9)}\r\n\t${hashOf(32).slice(9)}` },
])("verifies a signature with %o", (tags) => {
  expect(verify(messageWith(tags)).map((verification) => verification.bodyHash)).toStrictEqual([
    bodyHash,
  ]);
});

it.each<Tags>([
  { v: "2" },
  { a: "rsa-sha1" },
  { d: "other.com" },
  { d: "mail.example.com" },
  { l: "4" },
  { l: "" },
  { q: "dns" },
  { h: "to:x-from" },
  { bh: hashOf(31) },
  { bh: hashOf(33) },
  { bh: "!" },
  { b: "" },
  { b: "!" },
  { c: "nofws" },
  { i: "ana@notexample.com" },
  { i: "ana@example.com.evil.co" },
  { unreadable: "1; word" },
])("ignores a signature with %o", (tags) => {
  expect(verify(messageWith(tags))).toStrictEqual([]);
});

it.each(["v", "a", "d", "s", "h", "bh", "b"])("ignores a signature without %s", (absent) => {
  expect(verify(messageWith({}, absent))).toStrictEqual([]);
});

const longestLabel = `a${"-".repeat(61)}Z`;

const longestSelector = `${longestLabel}.${"b".repeat(62)}.c`;

it.each(["7", "s_1-x", longestLabel, longestSelector])("accepts the selector %s", (selector) => {
  expect(
    verify(messageWith({ s: selector })).map((verification) => verification.selector)
  ).toStrictEqual([selector.toLowerCase()]);
});

it.each([
  "",
  "-a",
  "a-",
  "a.-b",
  "a-.b",
  ".a",
  "a.",
  "a..b",
  "a b",
  "a/b",
  `${longestLabel}a`,
  `c.${longestLabel}a`,
  `${longestSelector}c`,
])("ignores a signature with the selector '%s'", (selector) => {
  expect(verify(messageWith({ s: selector }))).toStrictEqual([]);
});

it.each([
  { expiry: "20", at: 19_999, verified: 1 },
  { expiry: "20", at: 20_000, verified: 0 },
  { expiry: "3", at: 2_000, verified: 1 },
  { expiry: "999999999999", at: 20_000, verified: 1 },
  { expiry: "+20", at: 0, verified: 0 },
  { expiry: "2e1", at: 0, verified: 0 },
  { expiry: "20.5", at: 0, verified: 0 },
  { expiry: "Infinity", at: 0, verified: 0 },
  { expiry: "", at: -1, verified: 0 },
])("reads the expiry '$expiry' at $at ms", ({ expiry, at, verified }) => {
  expect(verify(messageWith({ x: expiry }), at)).toHaveLength(verified);
});

it("signs headers in the order of the h tag, the last occurrence first, skipping absent ones", () => {
  const names = " Subject : FROM:to:subject:missing:subject";

  const verification = verifyOne(
    `Subject: uno\r\nTo: beto\r\nFrom: ana\r\nCc: eva\r\nSubject: dos\r\nDKIM-Signature: ${signatureWith({ h: names })}\r\n\r\n`
  );

  expect(signedLines(verification).slice(0, -1)).toStrictEqual([
    "Subject: dos",
    "From: ana",
    "To: beto",
    "Subject: uno",
  ]);
});

it("selects a header repeated 60,000 times", () => {
  const count = 60_000;
  const headers = Array.from({ length: count }, (_, index) => `a:${index}`).join("\n");
  const names = `from${":a".repeat(count)}`;

  const lines = signedLines(
    verifyOne(`From: ana\n${headers}\nDKIM-Signature: ${signatureWith({ h: names })}`)
  );

  expect([lines.length, lines[1], lines[2], lines[count]]).toStrictEqual([
    count + 2,
    "a:59999",
    "a:59998",
    "a:0",
  ]);
});

it.each([
  { raw: "From: Ana\r\n <ana@example.com>\r\n\r\nHola", from: " Ana <ana@example.com>" },
  { raw: "From: Ana\n\t<ana@example.com>\nTo: x\n\nFrom: eva", from: " Ana\t<ana@example.com>" },
  { raw: "FROM : ana\r\nX: 1", from: " ana" },
  { raw: "From: ana\r\nfrom: eva\r\n\r\n", from: "none" },
  { raw: "To: ana\r\n\r\n", from: "none" },
])("reads the From value of $raw", ({ raw, from }) => {
  expect(Option.getOrElse(Option.getOrThrow(read(raw)).from, () => "none")).toBe(from);
});

it.each(["From: ana\r\nsin dos puntos\r\n\r\n", "From: ana\r\n: valor\r\n\r\n", "\r\n\r\nHola"])(
  "cannot read a message whose header is %j",
  (raw) => {
    expect(Option.isNone(read(raw))).toBe(true);
  }
);

const signatureField = (value: string): string =>
  `DKIM-Signature: ${signatureWith({ b: value })}\r\n`;

it.each([
  {
    rule: "at most three signatures",
    fields: ["AQ==", "", "Ag==", "Aw==", "BA=="].map(signatureField).join(""),
    signatures: [1, 2, 3],
  },
  {
    rule: "the sixteenth signature header",
    fields: signatureField("").repeat(15) + signatureField("AQ=="),
    signatures: [1],
  },
  {
    rule: "no signature header after the sixteenth",
    fields: signatureField("").repeat(16) + signatureField("AQ=="),
    signatures: [],
  },
  {
    rule: "no other header as a signature",
    fields: `X-Signature: ${signatureWith({})}\r\n`.repeat(16) + signatureField("AQ=="),
    signatures: [1],
  },
])("verifies $rule", ({ fields, signatures }) => {
  const verified = verify(`${fields}From: ana\r\n\r\n`);

  expect(verified.flatMap(({ signature }) => [...signature])).toStrictEqual(signatures);
});

const unsigned = signatureWith({}, "b");

it.each([
  ` ${unsigned};b=<b>`,
  ` ${unsigned}; b=<b>; t=1`,
  `  ${unsigned};  b=<b>;`,
  ` b=<b>; ${unsigned}`,
  `b=<b>;${unsigned}`,
  ` ${unsigned};\r\n\tb =<b>`,
])("empties only the b tag, wherever it stands (%#)", (written) => {
  const verification = verifyOne(
    `From: ana\r\nDKIM-Signature:${written.replace("<b>", "AQ\r\n ID")}\r\n\r\n`
  );

  expect(decoder.decode(verification.signedData)).toBe(
    `From: ana\r\nDKIM-Signature:${written.replace("<b>", "")}`
  );
});

it.each([
  "p=AQID",
  "v=DKIM1; p=AQ ID",
  "  v=DKIM1; k=rsa; p=AQID",
  "h=sha1 : SHA256; p=AQID",
  "h= * ; p=AQID",
  "s=tlsrpt: Email; p=AQID",
  "s=*; p=AQID",
  "t=s; p=AQID",
])("gives the key bytes of the record '%s'", (record) => {
  expect(Option.getOrNull(parseDkimPublicKey(record))).toStrictEqual(new Uint8Array([1, 2, 3]));
});

it.each([
  "v=DKIM2; p=AQID",
  "k=rsa; v=DKIM1; p=AQID",
  "k=ed25519; p=AQID",
  "h=sha1; p=AQID",
  "s=tlsrpt; p=AQID",
  "t=y; p=AQID",
  "t=s : y; p=AQID",
  "v=DKIM1",
  "p=",
  "p=!",
  "p=AQID; word",
])("gives no key for the record '%s'", (record) => {
  expect(Option.getOrNull(parseDkimPublicKey(record))).toBeNull();
});
