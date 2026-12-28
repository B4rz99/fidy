import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Option, Schema } from "effect";
import * as XLSX from "xlsx/xlsx.mjs";
import type { StatementLayout } from "./model.pure";
import { type StatementReading, readStatement, statementSample } from "./statement-reading.pure";
import { parseStatementFile } from "./operations";

const signedLayout: StatementLayout = {
  isStatement: true,
  header: 0,
  date: 0,
  description: 1,
  amount: 2,
  debit: null,
  credit: null,
  type: null,
  currency: null,
  currencyCode: null,
  dateOrder: "day-first",
  movements: [],
};

type Label = StatementLayout["movements"][number]["direction"];

const labelled = (...directions: ReadonlyArray<Label>): StatementLayout["movements"] =>
  directions.map((direction, index) => ({ row: index + 1, direction }));

const below = (header: number, ...directions: ReadonlyArray<Label>): Partial<StatementLayout> => ({
  header,
  movements: labelled(...directions).map(({ row, direction }) => ({
    row: row + header,
    direction,
  })),
});

const encoded = (text: string): Uint8Array => new TextEncoder().encode(text);

const readRows = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  layouts: ReadonlyArray<Partial<StatementLayout>>,
  timeZone: string = "America/Bogota"
) {
  const { sheets } = yield* parseStatementFile(bytes);

  const [first, ...others] = sheets.map((sheet, index) => ({
    sheet,
    layout: Option.map(Option.fromUndefinedOr(layouts[index]), (change) => ({
      ...signedLayout,
      ...change,
    })),
  }));

  if (first === undefined) return yield* Effect.die("Expected a sheet");

  return readStatement({
    sheets: [first, ...others],
    timeZone,
    readAt: DateTime.makeUnsafe("2026-12-31T23:00:00Z"),
  });
});

const summary = ({ rows }: StatementReading): ReadonlyArray<string> =>
  rows.map((row) =>
    row.outcome === "accepted"
      ? [
          row.extraction.direction,
          BigDecimal.format(row.extraction.money.amount),
          row.extraction.money.currency,
          DateTime.formatIsoDateUtc(row.extraction.occurredAt),
        ].join(" ")
      : row.reason
  );

const summarized = Effect.fnUntraced(function* (...input: Parameters<typeof readRows>) {
  return summary(yield* readRows(...input));
});

const XlsxBytes = Schema.instanceOf(ArrayBuffer);

const workbook = (
  sheets: ReadonlyArray<readonly [name: string, sheet: XLSX.WorkSheet]>
): Uint8Array => {
  const book = XLSX.utils.book_new();

  for (const [name, sheet] of sheets) XLSX.utils.book_append_sheet(book, sheet, name);

  const written: unknown = XLSX.write(book, { type: "array", bookType: "xlsx" });

  return new Uint8Array(Schema.decodeUnknownSync(XlsxBytes)(written));
};

const table = (...rows: ReadonlyArray<ReadonlyArray<string | number | Date>>): XLSX.WorkSheet =>
  XLSX.utils.aoa_to_sheet([["Fecha", "Detalle", "Valor"], ...rows.map((row) => [...row])], {
    cellDates: true,
  });

it.effect("reads each sheet by its own layout and never assumes COP for dollars", () =>
  Effect.gen(function* () {
    const file = workbook([
      ["Pesos", table(["01/12/2026", "Exito", -45000])],
      ["Dolares", table(["02/12/2026", "Amazon", -120.5])],
    ]);

    const outflow = { movements: labelled("outflow") };

    expect(yield* summarized(file, [outflow, outflow])).toEqual([
      "outflow 45000 COP 2026-12-01",
      "ambiguous-currency",
    ]);
    expect(yield* summarized(file, [outflow, { ...outflow, currencyCode: "USD" }])).toEqual([
      "outflow 45000 COP 2026-12-01",
      "outflow 120.5 USD 2026-12-02",
    ]);
  })
);

it.effect("reads a workbook whose sheets start differently", () =>
  Effect.gen(function* () {
    const file = workbook([
      [
        "Resumen",
        XLSX.utils.aoa_to_sheet([
          ["Cliente", "Ana"],
          ["Cuenta", "123"],
        ]),
      ],
      ["Ahorros", table(["01/12/2026", "Exito", -45000])],
      [
        "Tarjeta",
        XLSX.utils.aoa_to_sheet([
          ["Tarjeta 1"],
          ["Dia", "Comercio", "Total"],
          ["02/12/2026", "Taxi", -9000],
        ]),
      ],
    ]);

    const { headers, rows } = yield* readRows(file, [
      { isStatement: false },
      { movements: labelled("outflow") },
      below(1, "outflow"),
    ]);

    expect(headers).toEqual([]);
    expect(rows).toMatchObject([{ outcome: "accepted" }, { outcome: "accepted" }]);
  })
);

it.effect.each<readonly [format: string, read: ReadonlyArray<string>]>([
  ["#,##0.00", ["outflow 120.5 COP 2026-12-01"]],
  ['"$" #,##0.00', ["outflow 120.5 COP 2026-12-01"]],
  ['#,##0.00 "COP"', ["outflow 120.5 COP 2026-12-01"]],
  ['"US$" #,##0.00', ["ambiguous-currency"]],
  ['"R$" #,##0.00', ["ambiguous-currency"]],
  ['"S/" #,##0.00', ["ambiguous-currency"]],
  ['"CHF" #,##0.00', ["ambiguous-currency"]],
])("reads an amount shown as %s as %j", ([format, read]) =>
  Effect.gen(function* () {
    const sheet = table(["01/12/2026", "Compra", -120.5]);

    sheet.C2 = { t: "n", v: -120.5, z: format };

    expect(
      yield* summarized(workbook([["Hoja", sheet]]), [{ movements: labelled("outflow") }])
    ).toEqual(read);
  })
);

it.effect("reads a file saved in the Windows alphabet, with loose quotes", () =>
  Effect.gen(function* () {
    const text = 'Fecha;Descripción;Valor\n01/12/2026;TIENDA "LA 14";-45.000\n';
    const bytes = Uint8Array.from(text, (character) => character.charCodeAt(0));
    const { headers, rows } = yield* readRows(bytes, [{ movements: labelled("outflow") }]);

    expect(headers).toEqual(["Fecha", "Descripción", "Valor"]);
    expect(rows).toMatchObject([
      { outcome: "accepted", extraction: { counterparty: Option.some('TIENDA "LA 14"') } },
    ]);
  })
);

it.effect("reviews a record whose stray quote swallowed the lines after it", () =>
  Effect.gen(function* () {
    const text =
      '\nFecha;Detalle;Valor\n01/12/2026;"LA 14;-45.000\n02/12/2026;X;-5.000\n03/12/2026;"LA 14;-9.000\n\n04/12/2026;Y;-1.000\n';

    expect(
      yield* summarized(encoded(text), [{ movements: labelled("outflow", "outflow") }])
    ).toEqual(["malformed-source-row", "outflow 1000 COP 2026-12-04"]);
  })
);

it.effect("rejects amounts made to exhaust the reader quickly", () =>
  Effect.gen(function* () {
    const hostile = `2026-12-01,$${" ".repeat(45)}a(,COP,x\n`.repeat(2000);
    const started = performance.now();
    const read = yield* summarized(encoded(`fecha,valor,moneda,contraparte\n${hostile}`), []);

    expect(new Set(read)).toEqual(new Set(["missing-required-fact"]));
    expect(performance.now() - started).toBeLessThan(3000);
  })
);

it.effect("reads every row quickly under a heading made to exhaust the reader", () =>
  Effect.gen(function* () {
    const heading = `Valor ${"ABC ".repeat(16_000)}`;
    const rows = "01/12/2026;Compra;-9.000\n".repeat(2000);
    const started = performance.now();

    const read = yield* summarized(encoded(`Fecha;Detalle;${heading}\n${rows}`), [
      { movements: labelled("outflow") },
    ]);

    expect(read).toHaveLength(2000);
    expect(performance.now() - started).toBeLessThan(3000);
  })
);

it.effect("reviews spreadsheet dates that a text date order may have swapped", () =>
  Effect.gen(function* () {
    const sheet = table(
      [DateTime.toDate(DateTime.makeUnsafe("2026-05-12")), "A", -45000],
      ["14/12/2026", "B", -9000]
    );

    expect(
      yield* summarized(workbook([["Hoja", sheet]]), [
        { movements: labelled("outflow", "outflow") },
      ])
    ).toEqual(["missing-required-fact", "outflow 9000 COP 2026-12-14"]);
  })
);

it.effect("keeps what a formula cached out of the facts and of the review", () =>
  Effect.gen(function* () {
    const sheet = table(["01/12/2026", "Mercado", -5], ["02/12/2026", "Taxi", -7]);

    sheet.C2 = { t: "n", v: -5, f: "2-7" };
    sheet.B3 = { t: "s", v: "Taxi", f: "A1" };

    const { rows } = yield* readRows(workbook([["Hoja", sheet]]), [
      { movements: labelled("outflow", "outflow") },
    ]);

    expect(rows).toMatchObject([
      {
        outcome: "needs-review",
        reason: "malformed-source-row",
        suggestions: { value: { amount: "", counterparty: "Mercado" } },
      },
      {
        outcome: "needs-review",
        reason: "malformed-source-row",
        suggestions: { value: { counterparty: "" } },
      },
    ]);
  })
);

it.effect("does not call pesos dollars beside another amount of a workbook", () =>
  Effect.gen(function* () {
    const layout = { currency: 2, amount: 3, movements: labelled("outflow") };

    const read = (charge: XLSX.CellObject): ReturnType<typeof summarized> => {
      const sheet = XLSX.utils.aoa_to_sheet([
        ["Fecha", "Detalle", "Moneda", "Valor", "Recaudo"],
        ["01/12/2026", "Amazon", "USD", -492_000, 120],
      ]);

      sheet["E2"] = charge;

      return summarized(workbook([["Hoja", sheet]]), [layout]);
    };

    expect(yield* read({ t: "n", v: 120 })).toEqual(["ambiguous-currency"]);
    expect(yield* read({ t: "n", v: 120, f: "60*2" })).toEqual(["ambiguous-currency"]);
    expect(yield* read({ t: "n", v: 0.255, z: "0.00%" })).toEqual([
      "outflow 492000 USD 2026-12-01",
    ]);
    expect(yield* read({ t: "n", v: 0 })).toEqual(["outflow 492000 USD 2026-12-01"]);
  })
);
