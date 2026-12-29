import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import type { CellObject } from "xlsx";
import * as XLSX from "xlsx/xlsx.mjs";
import { encodeMoneyAmount } from "~/kernel/money.pure";
import type { InterpretedStatementRow, StatementLayout } from "./model.pure";
import { parseStatementFile } from "./operations";
import { type StatementReading, readStatement } from "./statement-reading.pure";

type Cell = string | CellObject;

type Rows = ReadonlyArray<ReadonlyArray<Cell>>;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const arrayBuffer = Schema.decodeUnknownSync(Schema.instanceOf(ArrayBuffer));

const workbook = (sheets: Readonly<Record<string, Rows>>): Uint8Array => {
  const book = XLSX.utils.book_new();

  for (const [name, rows] of Object.entries(sheets)) {
    const cells = rows.map((row) => [...row]);
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(cells), name);
  }

  return new Uint8Array(arrayBuffer(XLSX.write(book, { type: "array", bookType: "xlsx" })));
};

const layout = (seen: Partial<StatementLayout> = {}): StatementLayout => ({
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
  dateOrder: null,
  movements: Array.from({ length: 19 }, (_, index) => ({ row: index + 1, direction: "outflow" })),
  ...seen,
});

const read = (
  bytes: Uint8Array,
  layouts: ReadonlyArray<StatementLayout> = []
): Effect.Effect<StatementReading> =>
  parseStatementFile(bytes).pipe(
    Effect.map(({ sheets: [first, ...others] }) =>
      readStatement({
        timeZone: "America/Bogota",
        readAt: DateTime.makeUnsafe("2026-12-29T12:00:00Z"),
        sheets: [
          { sheet: first, layout: Option.some(layouts[0] ?? layout()) },
          ...others.map((sheet, index) => ({
            sheet,
            layout: Option.some(layouts[index + 1] ?? layout()),
          })),
        ],
      })
    ),
    Effect.orDie
  );

const outcome = (row: InterpretedStatementRow): string => {
  if (row.outcome === "needs-review") return row.reason;
  const { money, direction, occurredAt, counterparty } = row.extraction;

  return [
    DateTime.formatIsoDateUtc(occurredAt),
    Option.getOrElse(counterparty, () => "nobody"),
    direction,
    encodeMoneyAmount(money.amount),
    money.currency,
  ].join(" ");
};

const outcomes = ({ rows }: StatementReading): ReadonlyArray<string> => rows.map(outcome);

const headings = ["Fecha", "Descripcion", "Valor"];

const pesos = (shown: string): CellObject => ({ t: "n", v: -45_000, z: shown });

const amount = (value: number): CellObject => ({ t: "n", v: value });

it.effect.each([
  { name: "without a stated Currency", currencyCode: null, dollars: "ambiguous-currency" },
  { name: "in USD", currencyCode: "USD", dollars: "2026-12-02 HOTEL outflow 120 USD" },
])("reads each sheet by its own layout with the dollars sheet $name", ({ currencyCode, dollars }) =>
  Effect.gen(function* () {
    const bytes = workbook({
      Pesos: [headings, ["2026-12-01", "CAFE", amount(-45_000)]],
      Dolares: [
        ["Valor", "Fecha", "Descripcion"],
        [amount(-120), "2026-12-02", "HOTEL"],
      ],
    });

    const swapped = layout({ amount: 0, date: 1, description: 2, currencyCode });

    expect(outcomes(yield* read(bytes, [layout(), swapped]))).toStrictEqual([
      "2026-12-01 CAFE outflow 45000 COP",
      dollars,
    ]);
  })
);

it.effect("reads two statements beside a summary sheet and keeps no headings", () =>
  Effect.gen(function* () {
    const bytes = workbook({
      Resumen: [
        ["Producto", "Total"],
        ["Ahorros", amount(57_000)],
      ],
      Ahorros: [headings, ["2026-12-01", "CAFE", amount(-45_000)]],
      Tarjeta: [["Movimientos"], [], headings, ["2026-12-02", "PAN", amount(-12_000)]],
    });

    const reading = yield* read(bytes, [
      layout({ isStatement: false }),
      layout(),
      layout({ header: 1, movements: [{ row: 2, direction: "outflow" }] }),
    ]);

    expect(outcomes(reading)).toStrictEqual([
      "2026-12-01 CAFE outflow 45000 COP",
      "2026-12-02 PAN outflow 12000 COP",
    ]);
    expect(reading.headers).toStrictEqual([]);
  })
);

it.effect("takes the number format of an XLSX amount as evidence of its Currency", () =>
  Effect.gen(function* () {
    const recorded = "2026-12-01 CAFE outflow 45000 COP";

    const formats = [
      ["#,##0.00", recorded],
      ['"$" #,##0.00', recorded],
      ['#,##0.00 "COP"', recorded],
      ['"US$" #,##0.00', "ambiguous-currency"],
      ['"R$" #,##0.00', "ambiguous-currency"],
      ['"S/" #,##0.00', "ambiguous-currency"],
      ['"CHF" #,##0.00', "ambiguous-currency"],
    ] as const;

    const rows = formats.map(([shown]) => ["2026-12-01", "CAFE", pesos(shown)]);

    expect(outcomes(yield* read(workbook({ Uno: [headings, ...rows] })))).toStrictEqual(
      formats.map(([, expected]) => expected)
    );
  })
);

it.effect("keeps the accents and inner quotes of a CSV saved as Windows-1252", () =>
  Effect.gen(function* () {
    const text = 'Fecha;Descripción;Valor\n2026-12-01;TIENDA "LA 14";-45000\n';
    const reading = yield* read(Uint8Array.from(text, (letter) => letter.charCodeAt(0)));

    expect(reading.headers).toStrictEqual(["Fecha", "Descripción", "Valor"]);
    expect(outcomes(reading)).toStrictEqual(['2026-12-01 TIENDA "LA 14" outflow 45000 COP']);
  })
);

it.effect("reviews a record whose stray quote swallows lines and reads the records after it", () =>
  Effect.gen(function* () {
    const text = [
      "Fecha;Descripcion;Valor",
      '2026-12-01;"CAFE;-45000',
      '2026-12-02;PAN";-12000',
      "2026-12-03;LIBRO;-30000",
    ].join("\n");

    expect(outcomes(yield* read(utf8(text)))).toStrictEqual([
      "malformed-source-row",
      "2026-12-03 LIBRO outflow 30000 COP",
    ]);
  })
);

it.effect("reads hostile amounts below an endless heading with work that grows with the file", () =>
  Effect.gen(function* () {
    const movement = "2026-12-01;CAFE;-45000;\n";
    const hostile = `2026-12-01;CAFE;$${" ".repeat(45)}a(;\n`;
    const heading = `Fecha;Descripcion;Valor;${"nota ".repeat(16_000)}\n`;
    const text = `${heading}${movement}${hostile.repeat(2_000)}${movement}`;
    const labelled = layout({ movements: [{ row: 1, direction: "outflow" }] });
    const found = outcomes(yield* read(utf8(text), [labelled]));

    expect(found).toHaveLength(2_002);
    expect(found[0]).toBe("2026-12-01 CAFE outflow 45000 COP");
    expect(new Set(found.slice(1, -1))).toStrictEqual(new Set(["missing-required-fact"]));
    expect(found.at(-1)).toBe("2026-12-01 CAFE outflow 45000 COP");
  })
);

it.effect("reviews a date cell that could be day or month beside a date written as text", () =>
  Effect.gen(function* () {
    const swappable: CellObject = { t: "n", v: 46_085, z: "dd/mm/yyyy" };

    const bytes = workbook({
      Uno: [headings, [swappable, "CAFE", amount(-45_000)], ["15/03/2026", "PAN", amount(-12_000)]],
    });

    expect(outcomes(yield* read(bytes))).toStrictEqual([
      "missing-required-fact",
      "2026-03-15 PAN outflow 12000 COP",
    ]);
  })
);

it.effect("never suggests what a formula cached", () =>
  Effect.gen(function* () {
    const bytes = workbook({
      Uno: [
        headings,
        ["2026-12-01", "CAFE", { t: "n", v: -45_000, f: "-9*5000" }],
        ["2026-12-02", { t: "s", v: "PAN", f: '"P"&"AN"' }, amount(-12_000)],
        ["2026-12-03", "LIBRO", amount(-30_000)],
      ],
    });

    const { rows } = yield* read(bytes);

    const drafts = rows.map((row) =>
      row.outcome === "needs-review"
        ? {
            reason: row.reason,
            ...Option.match(row.suggestions, {
              onNone: () => ({}),
              onSome: ({ amount: digits, currency, direction, counterparty, occurredAt }) => ({
                draft: [digits, counterparty, occurredAt],
                currency: Option.getOrNull(currency),
                direction: Option.getOrNull(direction),
              }),
            }),
          }
        : outcome(row)
    );

    expect(drafts).toStrictEqual([
      {
        reason: "malformed-source-row",
        draft: ["", "CAFE", "2026-12-01T05:00:00.000Z"],
        currency: "COP",
        direction: null,
      },
      {
        reason: "malformed-source-row",
        draft: ["12000", "", "2026-12-02T05:00:00.000Z"],
        currency: "COP",
        direction: "outflow",
      },
      "2026-12-03 LIBRO outflow 30000 COP",
    ]);
  })
);

it.effect("reviews a row in USD beside another amount unless it is a percentage or zero", () =>
  Effect.gen(function* () {
    const others: ReadonlyArray<CellObject> = [
      amount(480_000),
      { t: "n", v: 480_000, f: "120*4000" },
      { t: "n", v: 0.05, z: "0%" },
      amount(0),
    ];

    const bytes = workbook({
      Uno: [
        [...headings, "Moneda", "Otro"],
        ...others.map((other) => ["2026-12-01", "HOTEL", amount(-120), "USD", other]),
      ],
    });

    expect(outcomes(yield* read(bytes, [layout({ currency: 3 })]))).toStrictEqual([
      "ambiguous-currency",
      "ambiguous-currency",
      "2026-12-01 HOTEL outflow 120 USD",
      "2026-12-01 HOTEL outflow 120 USD",
    ]);
  })
);
