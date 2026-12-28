import { Option, Predicate, Schema } from "effect";
import { admitXlsxArchive } from "./xlsx-admission";
import { type Options, parse } from "csv-parse/sync";
import type { CellObject, Range, WorkBook, WorkSheet } from "xlsx";
import * as XLSX from "xlsx/xlsx.mjs";
import type { ParsedStatementRow, StatementSheet, XlsxCellEvidence } from "~/ingestion/model.pure";
import { readsAsMovement } from "./statement-cells.pure";
import {
  type ParsedStatement,
  StatementParseFailed,
  statementParserLimits,
} from "~/ingestion/declarations";

const bytesPerKibibyte = 1024;

const maximumCsvRecordKibibytes = 256;

const maximumRows = statementParserLimits.maximumRows;

const maximumColumns = 200;

const maximumCells = 250_000;

const maximumXlsxCells = statementParserLimits.maximumXlsxCells;

const maximumCsvRecordBytes = maximumCsvRecordKibibytes * bytesPerKibibyte;

const maximumSheets = 20;

const isoDateLength = 10;

const carriageReturnCodePoint = 13;

const lineFeedCodePoint = 10;

const CsvRecord = Schema.Struct({
  record: Schema.Array(Schema.String),
  raw: Schema.String,
  info: Schema.Struct({ lines: Schema.Int }),
});

type CsvRecord = typeof CsvRecord.Type;

const delimiters = [";", ",", "\t"] as const;

const delimiterSampleCharacters = 65_536;

const cellsOf = (line: string, delimiter: string): ReadonlyArray<string> =>
  Array.from(
    line.matchAll(
      new RegExp(
        `(?:^|${delimiter})(?:"((?:[^"]|"")*)"|([^${delimiter}]*))(?=${delimiter}|$)`,
        "gu"
      )
    ),
    ([, quoted, plain]) => quoted ?? plain ?? ""
  );

const highest = (count: (delimiter: string) => number): string =>
  delimiters.reduce((best, delimiter) => (count(delimiter) > count(best) ? delimiter : best));

const delimiterFor = (text: string): string => {
  const lines = text
    .slice(0, delimiterSampleCharacters)
    .replace(/^\uFEFF/u, "")
    .split(/[\r\n]+/u);

  const movements = (delimiter: string): number =>
    lines.filter((line) => readsAsMovement(cellsOf(line, delimiter))).length;

  const fromMovements = highest(movements);

  if (movements(fromMovements) > 0) return fromMovements;

  const firstDelimited = text
    .slice(0, delimiterSampleCharacters)
    .replaceAll(/"[^"]*"/gu, "")
    .split(/[\r\n]+/u)
    .find((line) => delimiters.some((delimiter) => line.includes(delimiter)));

  return highest((delimiter) => (firstDelimited ?? "").split(delimiter).length);
};

const enforceCsvPhysicalLineLimit = (text: string): void => {
  let lineBreaks = 0;

  for (let index = 0; index < text.length; index += 1) {
    const codePoint = text.charCodeAt(index);

    const isUnpairedCarriageReturn =
      codePoint === carriageReturnCodePoint && text.charCodeAt(index + 1) !== lineFeedCodePoint;

    if (codePoint === lineFeedCodePoint || isUnpairedCarriageReturn) lineBreaks += 1;

    if (lineBreaks > maximumRows + 1) {
      throw new StatementParseFailed({ safeReason: "resource-limit" });
    }
  }
};

const enforceCsvDimensions = (text: string, options: Options): void => {
  let cells = 0;
  parse(text, {
    ...options,
    info: false,
    raw: false,
    cast: (value, context): string => {
      cells += 1;

      if (
        context.index >= maximumColumns ||
        context.records > maximumRows ||
        cells > maximumCells
      ) {
        throw new StatementParseFailed({ safeReason: "resource-limit" });
      }

      return value;
    },
    on_record: (): ReturnType<NonNullable<Options["on_record"]>> => undefined,
  });
};

const binaryControl = /[\u0000-\u0008\u000E-\u001F]/u;

const decodedText = (bytes: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const text = new TextDecoder("windows-1252").decode(bytes);

    if (binaryControl.test(text)) throw new StatementParseFailed({ safeReason: "malformed-file" });

    return text;
  }
};

export const parseCsv = (bytes: Uint8Array): ParsedStatement => {
  const text = decodedText(bytes);
  enforceCsvPhysicalLineLimit(text);

  const options = {
    bom: true,
    delimiter: delimiterFor(text),
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    max_record_size: maximumCsvRecordBytes,
  };

  enforceCsvDimensions(text, options);

  const records: ReadonlyArray<CsvRecord> = Schema.decodeUnknownSync(Schema.Array(CsvRecord))(
    parse(text, { ...options, info: true, raw: true })
  );

  const [first, ...others] = records.map((record, index): ParsedStatementRow => {
    const terminators = record.raw.match(/\r\n|\n|\r/gu)?.length ?? 0;
    const finalLine = /(?:\r\n|\n|\r)$/u.test(record.raw) ? 0 : 1;
    const physicalLines = Math.max(1, terminators + finalLine);
    const startLine = record.info.lines - physicalLines + 1;
    const fields = record.record.map(String);
    const recordNumber = index + 1;

    return {
      recordNumber,
      fields,
      evidence: {
        sourceFormat: "csv",
        recordNumber,
        startLine,
        endLine: record.info.lines,
        rawRecord: record.raw,
        fields,
      },
    };
  });

  if (first === undefined) throw new StatementParseFailed({ safeReason: "malformed-file" });

  return { sourceFormat: "csv", sheets: [{ name: Option.none(), rows: [first, ...others] }] };
};

const cellText = (cell: Option.Option<CellObject>): string =>
  Option.match(cell, {
    onNone: () => "",
    onSome: (value) => {
      if (value.v === undefined) return "";

      return Predicate.isDate(value.v)
        ? value.v.toISOString().slice(0, isoDateLength)
        : String(value.v);
    },
  });

const evidenceCellType = (cell: CellObject): XlsxCellEvidence["cellType"] => {
  if (cell.v === undefined) return "blank";

  if (cell.t === "b") return "boolean";

  if (cell.t === "e") return "error";

  if (cell.t === "d" || Predicate.isDate(cell.v)) return "date";

  return cell.t === "n" ? "number" : "string";
};

const evidenceCell = (address: string, cell: Option.Option<CellObject>): XlsxCellEvidence =>
  Option.match(cell, {
    onNone: () => ({
      address,
      cellType: "blank",
      value: "",
      formattedText: Option.none(),
      numberFormat: Option.none(),
      formula: Option.none(),
    }),
    onSome: (value) => ({
      address,
      cellType: evidenceCellType(value),
      value: value.v === undefined ? "" : String(value.v),
      formattedText: Option.fromUndefinedOr(value.w),
      numberFormat: Option.fromUndefinedOr(value.z === undefined ? undefined : String(value.z)),
      formula: Option.fromUndefinedOr(value.f),
    }),
  });

type SelectedSheet = Readonly<{
  sheetIndex: number;
  sheetName: string;
  sheet: WorkSheet;
  range: Range;
  originalRange: Range;
}>;

const startAtContent = (sheet: WorkSheet, range: Range): Range => {
  const rows = Array.from({ length: range.e.r - range.s.r + 1 }, (_, index) => range.s.r + index);

  const first = rows.find((row) =>
    Array.from({ length: range.e.c - range.s.c + 1 }, (_, index) =>
      cellText(
        Option.fromUndefinedOr(sheet[XLSX.utils.encode_cell({ r: row, c: range.s.c + index })])
      )
    ).some((text) => text.length > 0)
  );

  return first === undefined ? range : { s: { r: first, c: range.s.c }, e: range.e };
};

const selectedSheets = (workbook: WorkBook): ReadonlyArray<SelectedSheet> => {
  if (workbook.SheetNames.length > maximumSheets) {
    throw new StatementParseFailed({ safeReason: "resource-limit" });
  }

  const sheets = workbook.SheetNames.flatMap((sheetName, sheetIndex) => {
    const sheet = workbook.Sheets[sheetName];

    if (sheet?.["!ref"] === undefined) return [];
    const range = XLSX.utils.decode_range(sheet["!ref"]);
    const fullReference: unknown = sheet["!fullref"];

    const originalRange = XLSX.utils.decode_range(
      Predicate.isString(fullReference) ? fullReference : sheet["!ref"]
    );

    assertSheetLimits(originalRange);

    return [{ sheetIndex, sheetName, sheet, range: startAtContent(sheet, range), originalRange }];
  });

  if (sheets.length === 0) throw new StatementParseFailed({ safeReason: "malformed-file" });

  return sheets;
};

const assertSheetLimits = (range: Range): number => {
  const columnCount = range.e.c - range.s.c + 1;
  const rowCount = range.e.r - range.s.r;
  const exceedsDimensions = columnCount > maximumColumns || rowCount > maximumRows;

  if (exceedsDimensions || columnCount * (rowCount + 1) > maximumXlsxCells) {
    throw new StatementParseFailed({ safeReason: "resource-limit" });
  }

  return columnCount;
};

const xlsxRows = (
  selected: SelectedSheet,
  columnCount: number,
  recordOffset: number
): ReadonlyArray<ParsedStatementRow> => {
  const rows: Array<ParsedStatementRow> = [];

  for (let rowIndex = selected.range.s.r; rowIndex <= selected.range.e.r; rowIndex += 1) {
    const cells = Array.from({ length: columnCount }, (_, offset) => {
      const address = XLSX.utils.encode_cell({
        r: rowIndex,
        c: selected.range.s.c + offset,
      });

      return { address, cell: Option.fromUndefinedOr(selected.sheet[address]) };
    });

    const fields = cells.map(({ cell }) => cellText(cell));

    if (fields.every((field) => field.length === 0)) continue;
    rows.push({
      recordNumber: recordOffset + rows.length + 1,
      fields,
      evidence: {
        sourceFormat: "xlsx",
        sheetName: selected.sheetName,
        sheetIndex: selected.sheetIndex,
        rowNumber: rowIndex + 1,
        hidden: selected.sheet["!rows"]?.[rowIndex]?.hidden === true,
        cells: cells.map(({ address, cell }) => evidenceCell(address, cell)),
      },
    });
  }

  return rows;
};

export const parseXlsx = (bytes: Uint8Array): ParsedStatement => {
  const admitted = admitXlsxArchive(bytes);

  const options = {
    type: "array",
    raw: true,
    cellFormula: true,
    cellNF: true,
    cellText: true,
    cellDates: true,
    cellStyles: true,
    cellHTML: false,
    sheetRows: maximumRows + 2,
  } as const;

  const workbook = XLSX.read(admitted, options);
  let totalCells = 0;
  let recordCount = 0;

  const sheets = selectedSheets(workbook).map((selected): StatementSheet => {
    const columnCount = assertSheetLimits(selected.range);
    totalCells += columnCount * (selected.originalRange.e.r - selected.originalRange.s.r + 1);

    if (totalCells > maximumXlsxCells) {
      throw new StatementParseFailed({ safeReason: "resource-limit" });
    }

    const [first, ...others] = xlsxRows(selected, columnCount, recordCount);

    if (first === undefined) throw new StatementParseFailed({ safeReason: "malformed-file" });

    recordCount += others.length + 1;

    return { name: Option.some(selected.sheetName), rows: [first, ...others] };
  });

  const [first, ...others] = sheets;

  if (first === undefined) {
    throw new StatementParseFailed({ safeReason: "malformed-file" });
  }

  if (recordCount - sheets.length > maximumRows) {
    throw new StatementParseFailed({ safeReason: "resource-limit" });
  }

  return { sourceFormat: "xlsx", sheets: [first, ...others] };
};
