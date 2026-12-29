import { expect, it } from "@effect/vitest";
import { Option } from "effect";
import { statementMaterialText } from "./statement-material.pure";

const place = { recordNumber: 2, startLine: 2, endLine: 2, rawRecord: "" };

const csv = JSON.stringify({ sourceFormat: "csv", ...place, fields: ["Cafe", " ", "-9.000", "x"] });

const xlsx = JSON.stringify({
  sourceFormat: "xlsx",
  sheetName: "Hoja1",
  sheetIndex: 0,
  rowNumber: 2,
  hidden: false,
  cells: [
    { address: "A2", cellType: "string", value: "Cafe" },
    { address: "B2", cellType: "number", value: "-9000", formattedText: "$ -9.000" },
  ],
});

it("shows each cell of a row under its heading, as the spreadsheet showed it", () => {
  const shown = (evidence: string, headers?: string): string =>
    statementMaterialText({ evidence, headers: Option.fromUndefinedOr(headers) });

  expect([
    shown(csv, '[" Detalle ","Saldo"," "]'),
    shown(xlsx, '["Detalle","Valor"]'),
    shown(csv),
    shown(csv, "not headings"),
    shown("not evidence", '["Detalle"]'),
  ]).toStrictEqual([
    "Detalle: Cafe\n-9.000\nx",
    "Detalle: Cafe\nValor: $ -9.000",
    "Cafe\n-9.000\nx",
    "Cafe\n-9.000\nx",
    "not evidence",
  ]);
});
