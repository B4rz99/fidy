import { Option } from "effect";
import { expect, it } from "vitest";
import { statementMaterialText } from "./statement-material.pure";

const spreadsheetRow = JSON.stringify({
  sourceFormat: "xlsx",
  sheetName: "Movimientos",
  sheetIndex: 0,
  rowNumber: 5,
  hidden: false,
  cells: [
    { address: "A5", cellType: "date", value: "46382", formattedText: "26/12/2026" },
    { address: "B5", cellType: "blank", value: "" },
    { address: "C5", cellType: "number", value: "320000" },
    { address: "D5", cellType: "string", value: "Bogotá" },
  ],
});

it("shows a spreadsheet row as the User saw it, each value under its own heading", () => {
  expect(
    statementMaterialText({
      evidence: spreadsheetRow,
      headers: Option.some(JSON.stringify(["Fecha", "Oficina", "Valor", " "])),
    })
  ).toBe("Fecha: 26/12/2026\nValor: 320000\nBogotá");
});

it("keeps the values of a row whose headings were not retained", () => {
  expect(statementMaterialText({ evidence: spreadsheetRow, headers: Option.none() })).toBe(
    "26/12/2026\n320000\nBogotá"
  );
});
