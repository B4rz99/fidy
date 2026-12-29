import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { CellObject, WorkSheet } from "xlsx";
import * as XLSX from "xlsx/xlsx.mjs";
import type { StatementParseFailed } from "./declarations";
import { parseStatementFile } from "./operations";
import { parseStatementTable } from "./statement-table.test-fixture";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const arrayBuffer = Schema.decodeUnknownSync(Schema.instanceOf(ArrayBuffer));

const recordsIn = (bytes: Uint8Array): Effect.Effect<ReadonlyArray<string>, StatementParseFailed> =>
  parseStatementFile(bytes).pipe(
    Effect.map(({ sheets }) =>
      sheets.flatMap(({ rows }) => rows.map(({ fields }) => fields.join("|")))
    )
  );

const workbook = (
  sheets: Readonly<Record<string, WorkSheet>>,
  book: Partial<XLSX.WorkBook> = {}
): Uint8Array =>
  new Uint8Array(
    arrayBuffer(
      XLSX.write(
        { ...book, SheetNames: Object.keys(sheets), Sheets: { ...sheets } },
        { type: "array", bookType: book.vbaraw === undefined ? "xlsx" : "xlsm", bookSST: true }
      )
    )
  );

const sheet = (rows: ReadonlyArray<ReadonlyArray<string | CellObject>>): WorkSheet =>
  XLSX.utils.aoa_to_sheet(rows.map((row) => [...row]));

const day = (serial: number): CellObject => ({ t: "n", v: serial, z: "yyyy-mm-dd" });

it.effect.each([
  {
    name: "line feeds",
    eol: "\n",
    lines: [2, 3],
    raw: '00123;"Mercado; ""La 14"",\tCO\nPiso 2";true\n',
  },
  {
    name: "carriage returns",
    eol: "\r",
    lines: [2, 3],
    raw: '00123;"Mercado; ""La 14"",\tCO\rPiso 2";true\r',
  },
  {
    name: "carriage returns with line feeds",
    eol: "\r\n",
    lines: [3, 4],
    raw: '00123;"Mercado; ""La 14"",\tCO\r\nPiso 2";true\r',
  },
])(
  "keeps the evidence of a quoted CSV record that spans $name",
  ({ eol, lines: [startLine, endLine], raw }) =>
    Effect.gen(function* () {
      const text = ["﻿Codigo;Nota;Activo", '00123;"Mercado; ""La 14"",\tCO', 'Piso 2";true', "9;;"];
      const parsed = yield* parseStatementTable(utf8(text.join(eol)));
      const fields = ["00123", `Mercado; "La 14",\tCO${eol}Piso 2`, "true"];

      expect(parsed.sourceFormat).toBe("csv");
      expect(parsed.headers).toStrictEqual(["Codigo", "Nota", "Activo"]);
      expect(parsed.rows).toHaveLength(2);
      expect(parsed.rows[0]).toStrictEqual({
        recordNumber: 2,
        fields,
        evidence: {
          sourceFormat: "csv",
          recordNumber: 2,
          startLine,
          endLine,
          rawRecord: raw,
          fields,
        },
      });
      expect(parsed.rows[1]).toMatchObject({ recordNumber: 3, fields: ["9", "", ""] });
    })
);

it.effect("skips empty lines before the CSV header without losing the physical line", () =>
  Effect.gen(function* () {
    const parsed = yield* parseStatementTable(utf8("﻿\r\n\r\nFecha;Nota\r\n2026-01-01;Pan\r\n"));

    expect(parsed.headers).toStrictEqual(["Fecha", "Nota"]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]?.evidence).toMatchObject({ recordNumber: 2, startLine: 4, endLine: 4 });
  })
);

it.effect.each([
  {
    name: "skips empty lines between records and keeps uneven records and values as written",
    text: 'a;b;c\n\n00123;true\n\n\n2026-01-01;"";x;extra\n',
    records: ["a|b|c", "00123|true", "2026-01-01||x|extra"],
  },
  {
    name: "keeps a bare carriage return inside a record of a file with line feeds",
    text: "Codigo;Nota\n1;a\rb\n",
    records: ["Codigo|Nota", "1|a\rb"],
  },
  {
    name: "recognizes the semicolon beside a quoted heading with the other delimiters",
    text: '"a,,\t\t";b\nx;y',
    records: ["a,,\t\t|b", "x|y"],
  },
  {
    name: "recognizes the comma beside a quoted heading that spans lines",
    text: '"a;;\n;\t\t",b\nx,y',
    records: ["a;;\n;\t\t|b", "x|y"],
  },
  {
    name: "recognizes the tab beside a quoted heading with escaped quotes",
    text: '"a "";,"" ;;,,"\tb\nx\ty',
    records: ['a ";," ;;,,|b', "x|y"],
  },
  {
    name: "prefers the semicolon when a header holds as many commas",
    text: "a;b,c\nx;y,z",
    records: ["a|b,c", "x|y,z"],
  },
  {
    name: "chooses the delimiter below title lines without one and keeps them as rows",
    text: "Extracto\nCuenta de ahorros\na,b\nx,y",
    records: ["Extracto", "Cuenta de ahorros", "a|b", "x|y"],
  },
  {
    name: "lets the movements choose the delimiter instead of the commas in titles",
    text: "Extracto de cuenta, diciembre 2026\nBogotá, Colombia\nFecha;Valor\n01/12/2026;-45.000,00",
    records: [
      "Extracto de cuenta, diciembre 2026",
      "Bogotá, Colombia",
      "Fecha|Valor",
      "01/12/2026|-45.000,00",
    ],
  },
])("$name", ({ text, records }) =>
  Effect.gen(function* () {
    expect(yield* recordsIn(utf8(text))).toStrictEqual(records);
  })
);

it.effect.each([
  { mark: ";", movement: "01/12/2026|Arriendo|-1,500,000.00|12,345,678.00", rows: 3, footers: 0 },
  {
    mark: ";",
    movement: "01/12/2026|Cafe, Bogota, CO|-45.000,00|1.345.678,00",
    rows: 9,
    footers: 0,
  },
  { mark: ";", movement: "01/12/2026|A, B, C, D, E|-45000|1", rows: 3, footers: 0 },
  {
    mark: "\t",
    movement: "01/12/2026|EXITO, BOGOTA|-1,450,000.00|1,345,678.00",
    rows: 9,
    footers: 0,
  },
  { mark: ",", movement: "01/12/2026|PAGO; PSE; CLARO; UNO; DOS|-45000|1", rows: 9, footers: 0 },
  { mark: ";", movement: "01/12/2026|Compra|45.000,00", rows: 3, footers: 0 },
  { mark: ";", movement: "01/12/2026|Compra|-45.000,00|1.200,00", rows: 2, footers: 2 },
  { mark: "\t", movement: "01/12/2026|Compra|-45.000,00|1.200,00", rows: 1, footers: 2 },
])("splits $rows rows of $movement by the delimiter $mark", ({ mark, movement, rows, footers }) =>
  Effect.gen(function* () {
    const records = [
      "Fecha|Descripcion|Valor|Saldo",
      ...Array.from({ length: rows }, () => movement),
      ...Array.from({ length: footers }, () => "Total: 45.000,00"),
    ];

    const text = records.join("\n").replaceAll("|", mark);

    expect(yield* recordsIn(utf8(text))).toStrictEqual(records);
  })
);

it.effect("types every XLSX cell, skips empty rows and keeps an external formula inert", () =>
  Effect.gen(function* () {
    const parsed = yield* parseStatementTable(
      workbook({
        Movimientos: sheet([
          ["Fecha", "Activo", "Falla", "Vacio", "Valor", "Nota", "Externa"],
          [],
          [
            day(46_058),
            { t: "b", v: true },
            { t: "e", v: 7 },
            { t: "z" },
            { t: "n", v: 12_345_678.5, z: "#,##0.00" },
            "00123",
            { t: "n", v: 25_000, f: "[1]Tasas!$A$1*2" },
          ],
        ]),
      })
    );

    expect(parsed.sourceFormat).toBe("xlsx");
    expect(parsed.headers.join("|")).toBe("Fecha|Activo|Falla|Vacio|Valor|Nota|Externa");
    expect(parsed.rows).toHaveLength(1);
    const [row] = parsed.rows;
    expect(row?.fields.join("|")).toBe("2026-02-05|true|7||12345678.5|00123|25000");
    expect(row?.recordNumber).toBe(2);
    expect(row?.evidence).toMatchObject({
      sourceFormat: "xlsx",
      sheetName: "Movimientos",
      sheetIndex: 0,
      rowNumber: 3,
      hidden: false,
      cells: [
        {
          address: "A3",
          cellType: "date",
          formattedText: Option.some("2026-02-05"),
          numberFormat: Option.some("yyyy-mm-dd"),
        },
        { address: "B3", cellType: "boolean", value: "true" },
        { address: "C3", cellType: "error", value: "7" },
        { address: "D3", cellType: "blank", value: "" },
        {
          address: "E3",
          cellType: "number",
          value: "12345678.5",
          formattedText: Option.some("12,345,678.50"),
          numberFormat: Option.some("#,##0.00"),
          formula: Option.none(),
        },
        { address: "F3", cellType: "string", value: "00123", formula: Option.none() },
        { address: "G3", value: "25000", formula: Option.some("[1]Tasas!$A$1*2") },
      ],
    });
  })
);

it.effect("keeps the hidden row and the inert formula of a real workbook", () =>
  Effect.gen(function* () {
    const file = new URL("./internal/fixtures/synthetic-statement.xlsx", import.meta.url);
    const bytes = yield* Effect.tryPromise(() => Bun.file(file).bytes());
    const { headers, rows } = yield* parseStatementTable(bytes);

    expect(headers).toStrictEqual(["Date", "Amount", "Description", "Type"]);
    expect(rows.map(({ fields }) => fields)).toStrictEqual([
      ["2026-02-05", "25000", "Mercado", "DEBIT"],
      ["2026-02-06", "25000", "Hidden formula", "DEBIT"],
    ]);
    expect(rows[0]?.evidence).toMatchObject({ hidden: false, rowNumber: 2 });
    expect(rows[1]?.evidence).toMatchObject({ hidden: true, rowNumber: 3 });
    expect(rows[1]?.evidence).toHaveProperty("cells.1.value", "25000");
    expect(rows[1]?.evidence).toHaveProperty("cells.1.formula", Option.some("12500*2"));
  })
);

it.effect.each([
  { name: "start alike", second: ["Fecha", "Valor"] },
  { name: "start differently", second: ["Dia", "Monto"] },
])("keeps the rows of every worksheet when the sheets $name", ({ second }) =>
  Effect.gen(function* () {
    const { sheets } = yield* parseStatementFile(
      workbook({
        Enero: sheet([
          ["Fecha", "Valor"],
          ["2026-01-01", "1"],
        ]),
        Febrero: sheet([second, ["2026-02-01", "2"]]),
      })
    );

    expect(
      sheets.map(({ name, rows }) => [
        Option.getOrNull(name),
        ...rows.map(({ recordNumber, fields }) => [recordNumber, ...fields].join("|")),
      ])
    ).toStrictEqual([
      ["Enero", "1|Fecha|Valor", "2|2026-01-01|1"],
      ["Febrero", `3|${second.join("|")}`, "4|2026-02-01|2"],
    ]);
    expect(sheets[1]?.rows[1]?.evidence).toMatchObject({
      sheetName: "Febrero",
      sheetIndex: 1,
      rowNumber: 2,
    });
  })
);

it.effect("reads a table below empty rows from its first row with content", () =>
  Effect.gen(function* () {
    const { headers, rows } = yield* parseStatementTable(
      workbook({ Uno: sheet([[""], [""], [""], ["Fecha", "Valor"], ["2026-01-01", "1"]]) })
    );

    expect(headers).toStrictEqual(["Fecha", "Valor"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordNumber: 2, evidence: { rowNumber: 5 } });
  })
);

it.effect("reads rich text in a workbook with a VBA project and dated core properties", () =>
  Effect.gen(function* () {
    const epoch = DateTime.toDateUtc(DateTime.makeUnsafe(0));

    const written = workbook(
      { Uno: sheet([["Nota"], ["Mercado"]]) },
      {
        vbaraw: new Uint8Array([1, 2, 3]),
        Props: { CreatedDate: epoch, ModifiedDate: epoch },
      }
    );

    const members = unzipSync(written);
    const strings = strFromU8(members["xl/sharedStrings.xml"] ?? new Uint8Array());
    const properties = strFromU8(members["docProps/core.xml"] ?? new Uint8Array());

    members["xl/sharedStrings.xml"] = strToU8(
      strings.replace("<t>Mercado</t>", "<r><t>Mer</t></r><r><t>cado</t></r>")
    );

    expect(members).toHaveProperty(["xl/vbaProject.bin"]);
    expect(properties).toContain('xsi:type="dcterms:W3CDTF"');
    expect(strings).toContain("<si><t>Mercado</t></si>");
    expect(yield* recordsIn(zipSync(members))).toStrictEqual(["Nota", "Mercado"]);
  })
);
