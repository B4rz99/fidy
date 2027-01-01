import { afterEach, expect, it, vi } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { deflateRawSync } from "node:zlib";
import { type ParsedStatement, statementParserLimits } from "./declarations";
import { parseStatementFile } from "./operations";
import { parseStatementTable } from "./statement-table.test-fixture";

const { maximumDecodedBytes, maximumRows } = statementParserLimits;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const refusal = (bytes: Uint8Array): Effect.Effect<string, ParsedStatement> =>
  parseStatementFile(bytes).pipe(
    Effect.flip,
    Effect.map(({ safeReason }) => safeReason)
  );

const bufferPrototype = Schema.decodeUnknownSync(Schema.instanceOf(Uint8Array))(
  Object.getPrototypeOf(deflateRawSync(""))
);

const emptyCells = ",".repeat(199);

const fullRecords = Array.from({ length: 1_250 }, () => emptyCells).join("\n");

const headerThatFillsTheDelimiterSample = "h".repeat(65_536);

const recordsBelowHeader = (records: number): string =>
  `${headerThatFillsTheDelimiterSample}\n${"x\n".repeat(records)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect.each([
  { name: "an empty file", bytes: new Uint8Array() },
  { name: "NUL bytes that are not UTF-8", bytes: new Uint8Array([0x61, 0xff, 0x00, 0x0a]) },
  { name: "a quoted field that never closes", bytes: utf8('a;b\n1;"2\n3;4\n') },
])("refuses $name as a malformed file", ({ bytes }) =>
  Effect.gen(function* () {
    expect(yield* refusal(bytes)).toBe("malformed-file");
  })
);

it.effect.each([
  { name: "201 columns in the header", text: `${emptyCells},x,"open` },
  { name: "201 columns in a data record", text: `a,b\n${emptyCells},x,"open` },
  { name: "a cell after 250,000", text: `${fullRecords}\nx,"open` },
  { name: "a record after 20,000", text: `${recordsBelowHeader(maximumRows)}x` },
])("refuses $name for its size", ({ text }) =>
  Effect.gen(function* () {
    expect(yield* refusal(utf8(text))).toBe("resource-limit");
  })
);

it.effect.each([";", ",", "\t"])("refuses an upload made only of the delimiter %j", (delimiter) =>
  Effect.gen(function* () {
    const bytes = utf8(delimiter.repeat(maximumDecodedBytes));

    expect(yield* refusal(bytes)).toBe("resource-limit");
  })
);

it.effect("accepts 250,000 cells in records of 200 columns", () =>
  Effect.gen(function* () {
    const { headers, rows } = yield* parseStatementTable(utf8(fullRecords));

    expect(headers).toHaveLength(200);
    expect(rows).toHaveLength(1_249);
    expect(rows.at(-1)?.fields).toHaveLength(200);
  })
);

it.effect("accepts 20,000 records below the header", () =>
  Effect.gen(function* () {
    const { rows } = yield* parseStatementTable(utf8(recordsBelowHeader(20_000)));

    expect(rows).toHaveLength(20_000);
    expect(rows.at(-1)?.evidence).toMatchObject({ recordNumber: 20_001, startLine: 20_001 });
  })
);

it.effect("does not count delimiters and escaped quotes inside a quoted field as cells", () =>
  Effect.gen(function* () {
    const { rows } = yield* parseStatementTable(utf8(`a;b\n"${',;\t""'.repeat(201)}";1`));

    expect(rows.map(({ fields }) => fields)).toStrictEqual([[',;\t"'.repeat(201), "1"]]);
  })
);

it.effect("decodes long records with work proportional to the file", () =>
  Effect.gen(function* () {
    const long = "a".repeat(250_000);
    const record = `${long}${emptyCells}\n`;
    const bytes = utf8(`a,b\n${record.repeat(3)}`);
    const decode = vi.spyOn(bufferPrototype, "toString");
    const { rows } = yield* parseStatementTable(bytes);

    const characters = decode.mock.results.reduce(
      (total, { value }) => total + String(value).length,
      0
    );

    expect(characters).toBeGreaterThan(0);
    expect(characters).toBeLessThan(6 * bytes.length);
    expect(
      rows.map(({ fields: [first, ...others], evidence }) => ({
        keepsText: first === long && others.length === 199 && others.join("") === "",
        keepsRecord: evidence.sourceFormat === "csv" && evidence.rawRecord === record,
        lines: evidence.sourceFormat === "csv" ? [evidence.startLine, evidence.endLine] : [],
      }))
    ).toStrictEqual(
      [2, 3, 4].map((line) => ({
        keepsText: true,
        keepsRecord: true,
        lines: [line, line],
      }))
    );
  })
);
