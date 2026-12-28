import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Option } from "effect";
import type {
  ParsedStatementRow,
  StatementLayout,
  StatementSheet,
  XlsxCellEvidence,
} from "./model.pure";
import {
  type SheetReading,
  type StatementReading,
  readStatement,
  statementSample,
} from "./statement-reading.pure";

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

const csvSheet = (file: string): StatementSheet => {
  const delimiter = file.includes(";") ? ";" : ",";

  const [first, ...others] = file
    .trimEnd()
    .split("\n")
    .map((line, index): ParsedStatementRow => {
      const fields = line.split(delimiter).map((field) => field.replaceAll('"', ""));
      const recordNumber = index + 1;

      return {
        recordNumber,
        fields,
        evidence: {
          sourceFormat: "csv",
          recordNumber,
          startLine: recordNumber,
          endLine: recordNumber,
          rawRecord: `${line}\n`,
          fields,
        },
      };
    });

  if (first === undefined) throw new Error("Expected a row");

  return { name: Option.none(), rows: [first, ...others] };
};

type Layouts = ReadonlyArray<Partial<StatementLayout>>;

const readSheets = (
  sheets: readonly [StatementSheet, ...ReadonlyArray<StatementSheet>],
  layouts: Layouts,
  timeZone: string = "America/Bogota"
): StatementReading => {
  const withLayout = (sheet: StatementSheet, index: number): SheetReading => ({
    sheet,
    layout: Option.map(Option.fromUndefinedOr(layouts[index]), (change) => ({
      ...signedLayout,
      ...change,
    })),
  });

  const [first, ...others] = sheets;

  return readStatement({
    sheets: [withLayout(first, 0), ...others.map((sheet, index) => withLayout(sheet, index + 1))],
    timeZone,
    readAt: DateTime.makeUnsafe("2026-12-31T23:00:00Z"),
  });
};

const readRows = (file: string, layouts: Layouts, timeZone?: string): StatementReading =>
  readSheets([csvSheet(file)], layouts, timeZone);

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

const summarized = (...input: Parameters<typeof readRows>): ReadonlyArray<string> =>
  summary(readRows(...input));

const separate = { amount: null, debit: 2, credit: 3 };

const purchases = (count: number, amount: string): string =>
  Array.from(
    { length: count },
    (_, index) => `${String(index + 1).padStart(2, "0")}/11/2026;Compra;${amount}\n`
  ).join("");

const recordedPurchases = (count: number): ReadonlyArray<string> =>
  Array.from(
    { length: count },
    (_, index) => `outflow 45000 COP 2026-11-${String(index + 1).padStart(2, "0")}`
  );

const nineteenOutflows = labelled(...Array.from({ length: 19 }, () => "outflow" as const));

const many = (count: number, direction: Label): ReadonlyArray<Label> =>
  Array.from({ length: count }, () => direction);

const unsigned = (inflows: number): Case => ({
  name: `reviews a later deposit when ${inflows} of 19 unsigned amounts were money in`,
  file: `Fecha;Detalle;Valor\n${purchases(19, "45.000,00")}28/11/2026;Transferencia recibida;2.400.000,00\n`,
  layouts: [{ movements: labelled(...many(inflows, "inflow"), ...many(19 - inflows, "outflow")) }],
  rows: Array.from({ length: 20 }, () => "ambiguous-direction"),
});

type Case = Readonly<{
  name: string;
  file: string;
  layouts: ReadonlyArray<Partial<StatementLayout>>;
  rows: ReadonlyArray<string>;
}>;

it.each<Case>([
  {
    name: "reviews an amount split by its own unquoted comma",
    file: "Fecha,Detalle,Valor\n01/12/2026,Compra,-45,000\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["malformed-source-row"],
  },
  {
    name: "reviews that amount even when the row has as many cells as the header",
    file: "Fecha,Detalle,Valor,Saldo\n01/12/2026,Compra,-45,000\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["malformed-source-row"],
  },
  {
    name: "reviews only the row whose description carries an unquoted comma",
    file: "Fecha,Detalle,Valor,Saldo\n01/12/2026,Compra,-45000,1300000\n02/12/2026,CRA 7, 45,-80000,1220000\n",
    layouts: [{ movements: labelled("outflow", "outflow") }],
    rows: ["outflow 45000 COP 2026-12-01", "malformed-source-row"],
  },
  {
    name: "reviews a row wider than its header",
    file: "Fecha,Detalle,Valor,Saldo\n01/12/2026,Compra,-1250,50,900000\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["malformed-source-row"],
  },
  {
    name: "reviews a split description that leaves the row as wide as its header",
    file: "Fecha,Detalle,Valor,Saldo\n01/12/2026,CRA 7, 45,-80000\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["malformed-source-row"],
  },
  {
    name: "keeps rows that end with a spare delimiter",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;-45.000,00;\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 45000 COP 2026-12-01"],
  },
  {
    name: "reads parentheses as money out and a later salary as money in",
    file: `Fecha;Detalle;Valor\n${purchases(20, "(45.000,00)")}28/11/2026;Nomina;2.400.000,00\n`,
    layouts: [{ movements: nineteenOutflows }],
    rows: [...recordedPurchases(20), "inflow 2400000 COP 2026-11-28"],
  },
  {
    name: "learns no sign from amounts it cannot read",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;45.000,00 DB\n02/12/2026;Nomina;2.400.000,00\n",
    layouts: [{ movements: labelled("outflow", "unclear") }],
    rows: ["missing-required-fact", "ambiguous-direction"],
  },
  {
    name: "reviews balances the model did not call movements",
    file: "Fecha;Detalle;Valor\n01/12/2026;Disponible;1.345.678,00\n02/12/2026;Compra;-45.000,00\n",
    layouts: [{ movements: [{ row: 2, direction: "outflow" }] }],
    rows: ["ambiguous-direction", "outflow 45000 COP 2026-12-02"],
  },
  {
    name: "reviews a balance written past the sample",
    file: `Fecha;Detalle;Valor\n${purchases(20, "-45.000,00")}30/11/2026;SALDO FINAL;1.300.678,00\n`,
    layouts: [{ movements: nineteenOutflows }],
    rows: [...recordedPurchases(20), "ambiguous-direction"],
  },
  {
    name: "believes a date order the file proves over the one the model gave",
    file: "Date,Detail,Amount\n12/05/2026,Coffee,-4.50\n12/14/2026,Books,-20.00\n",
    layouts: [{ currencyCode: "USD", movements: labelled("outflow", "outflow") }],
    rows: ["outflow 4.5 USD 2026-12-05", "outflow 20 USD 2026-12-14"],
  },
  {
    name: "reviews only the dates a contradictory file leaves open",
    file: "Fecha;Detalle;Valor\n12/05/2026;A;-4,50\n12/14/2026;B;-20,00\n14/12/2026;C;-20,00\n",
    layouts: [{ movements: labelled("outflow", "outflow", "outflow") }],
    rows: ["missing-required-fact", "outflow 20 COP 2026-12-14", "outflow 20 COP 2026-12-14"],
  },
  {
    name: "reviews a sign its marker never had",
    file: `Fecha;Detalle;Valor;Tipo\n${purchases(20, "45.000;D")}28/11/2026;Reverso;-45.000;D\n`,
    layouts: [{ type: 3, movements: nineteenOutflows }],
    rows: [...recordedPurchases(20), "ambiguous-direction"],
  },
  {
    name: "learns what each marker means, however it is written",
    file: "Fecha;Detalle;Valor;Tipo\n01/12/2026;Compra;45.000;D\n02/12/2026;Abono;9.000; c \n",
    layouts: [{ type: 3, movements: labelled("outflow", "inflow") }],
    rows: ["outflow 45000 COP 2026-12-01", "inflow 9000 COP 2026-12-02"],
  },
  {
    name: "reviews a marker that means both directions",
    file: "Fecha;Detalle;Valor;Tipo\n01/12/2026;Compra;45.000;D\n02/12/2026;Abono;9.000;D\n",
    layouts: [{ type: 3, movements: labelled("outflow", "inflow") }],
    rows: ["ambiguous-direction", "ambiguous-direction"],
  },
  {
    name: "reads separate columns without choosing between two amounts",
    file: "Fecha;Detalle;Retiros;Abonos\n01/12/2026;A;$ 45.000,00;0,00\n02/12/2026;B;;$ 120.000,50\n03/12/2026;C;10,00;20,00\n04/12/2026;D;;-5,00\n05/12/2026;E;;\n",
    layouts: [
      {
        ...separate,
        movements: labelled("outflow", "inflow", "outflow", "inflow", "inflow"),
      },
    ],
    rows: [
      "outflow 45000 COP 2026-12-01",
      "inflow 120000.5 COP 2026-12-02",
      "missing-required-fact",
      "ambiguous-direction",
      "missing-required-fact",
    ],
  },
  {
    name: "reads a debit column written entirely in negatives",
    file: "Fecha;Detalle;Retiros;Abonos\n01/12/2026;A;-45.000,00;\n02/12/2026;B;;9.000,00\n",
    layouts: [{ ...separate, movements: labelled("outflow", "inflow") }],
    rows: ["outflow 45000 COP 2026-12-01", "inflow 9000 COP 2026-12-02"],
  },
  {
    name: "reads positive amounts of a card as money out",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;87.450,00\n02/12/2026;Pago;-500.000,00\n",
    layouts: [{ movements: labelled("outflow", "inflow") }],
    rows: ["outflow 87450 COP 2026-12-01", "inflow 500000 COP 2026-12-02"],
  },
  {
    name: "reviews every row when two labels disagree about the sign",
    file: "Fecha;Detalle;Valor\n01/12/2026;A;-5,00\n02/12/2026;B;-6,00\n",
    layouts: [{ movements: labelled("outflow", "inflow") }],
    rows: ["ambiguous-direction", "ambiguous-direction"],
  },
  {
    name: "reviews only the row whose label contradicts many others",
    file: `Fecha;Detalle;Valor\n${purchases(8, "-45.000,00")}`,
    layouts: [
      {
        movements: [
          ...labelled(...Array.from({ length: 7 }, () => "outflow" as const)),
          { row: 8, direction: "inflow" },
        ],
      },
    ],
    rows: [...recordedPurchases(7), "ambiguous-direction"],
  },
  {
    name: "counts movements written above the header the model chose",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;-45.000\nFecha;Detalle;Valor\n02/12/2026;Compra;-10.000\n",
    layouts: [below(2, "outflow")],
    rows: ["malformed-source-row", "outflow 10000 COP 2026-12-02"],
  },
  {
    name: "counts movements above the header although their dates cannot be read",
    file: "Fecha;Detalle;Valor\n2026-12-01T10:15:00Z;A;-45.000\n01/12/19;B;-7.000\n20261201 10:15;D;-6.000\n03/12/2026;Nomina;20000000\nDesde 01/12/2026;;\n30/11/2026;Corte;\nFecha;Detalle;Valor\n02/12/2026;C;-10.000\n",
    layouts: [below(7, "outflow")],
    rows: [
      "missing-required-fact",
      "missing-required-fact",
      "malformed-source-row",
      "malformed-source-row",
      "outflow 10000 COP 2026-12-02",
    ],
  },
  {
    name: "counts the first row of a file without header",
    file: "01/12/2026;Compra;-45.000\n02/12/2026;Compra;-10.000\n",
    layouts: [{ header: null }],
    rows: ["mapping-unavailable", "mapping-unavailable"],
  },
  {
    name: "reviews a file whose supposed header is a movement",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;-45.000\n02/12/2026;Compra;-10.000\n",
    layouts: [below(1, "outflow")],
    rows: ["mapping-unavailable", "mapping-unavailable"],
  },
  {
    name: "reviews a file the model could not describe",
    file: "Dia;Detalle;Total\n01/12/2026;Compra;-45.000\n",
    layouts: [],
    rows: ["mapping-unavailable"],
  },
  {
    name: "reviews a file that names a column it does not have",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;-45.000\n",
    layouts: [{ amount: 9, movements: labelled("outflow") }],
    rows: ["mapping-unavailable"],
  },
  {
    name: "uses the Currency named elsewhere when its column is blank",
    file: "Fecha;Detalle;Valor USD;Moneda\n01/12/2026;Compra;-120,50;\n",
    layouts: [{ currency: 3, currencyCode: "USD", movements: labelled("outflow") }],
    rows: ["outflow 120.5 USD 2026-12-01"],
  },
  {
    name: "reviews a Currency that does not exist",
    file: "Fecha;Detalle;Valor\n01/12/2026;Compra;-120,50\n",
    layouts: [{ currencyCode: "pesos", movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  },
  {
    name: "does not assume COP where the column says dollars",
    file: "Fecha;Detalle;Valor USD\n01/12/2026;Compra;-120,50\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  },
  {
    name: "does not record a movement that has not happened",
    file: "Fecha;Detalle;Valor\n01/01/2027;Compra;-5,00\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["canonical-validation-failed"],
  },
  {
    name: "reads the known header without the model",
    file: " FECHA ,Valor,moneda,contraparte\n2026-12-01,$ -45000,cop,Tienda\n2026-12-02,12000,USD,Pago\n2026-12-03,-1,,Pago\n21/04/26,-1,COP,Pago\n",
    layouts: [],
    rows: [
      "outflow 45000 COP 2026-12-01",
      "inflow 12000 USD 2026-12-02",
      "ambiguous-currency",
      "missing-required-fact",
    ],
  },
  {
    name: "assumes COP when the known header names no Currency at all",
    file: "fecha,valor,moneda,contraparte\n2026-12-01,-45000, ,Tienda\n",
    layouts: [],
    rows: ["outflow 45000 COP 2026-12-01"],
  },
  unsigned(1),
  unsigned(3),
  {
    name: "reviews unsigned amounts when a labelled deposit could not be read",
    file: `Fecha;Detalle;Valor\n${purchases(18, "45.000")}27/11/2026;Nomina;COP 2.400.000\n28/11/2026;Transferencia recibida;1.400.000\n29/11/2026;Reverso;-9.000\n`,
    layouts: [{ movements: labelled(...many(18, "outflow"), "inflow") }],
    rows: [
      ...many(18, "outflow").map(() => "ambiguous-direction"),
      "missing-required-fact",
      "ambiguous-direction",
      "ambiguous-direction",
    ],
  },
  {
    name: "reviews unsigned amounts when the sample left an unreadable movement unclear",
    file: `Fecha;Detalle;Valor\n${purchases(18, "45.000")}27/11/2026;Transferencia recibida;COP 2.400.000\n28/11/2026;Consignacion;1.400.000\n`,
    layouts: [{ movements: labelled(...many(18, "outflow")) }],
    rows: [
      ...many(18, "outflow").map(() => "ambiguous-direction"),
      "missing-required-fact",
      "ambiguous-direction",
    ],
  },
  {
    name: "keeps signed deposits beside unclear movements, readable or not",
    file: "Fecha;Detalle;Valor\n01/11/2026;Compra;-45.000\n02/11/2026;Nomina;7.000\n03/11/2026;Otro;5.000\n04/11/2026;Otro;COP 9.000\n",
    layouts: [{ movements: labelled("outflow", "inflow") }],
    rows: [
      "outflow 45000 COP 2026-11-01",
      "inflow 7000 COP 2026-11-02",
      "ambiguous-direction",
      "missing-required-fact",
    ],
  },
  {
    name: "reviews unsigned deposits when another movement was left unclear",
    file: "Fecha;Detalle;Valor\n01/11/2026;Nomina;7.000\n02/11/2026;Otro;5.000\n",
    layouts: [{ movements: labelled("inflow", "unclear") }],
    rows: ["ambiguous-direction", "ambiguous-direction"],
  },
  {
    name: "keeps unsigned purchases beside a dated note without amount",
    file: "Fecha;Detalle;Valor\n01/11/2026;Compra;45.000\n02/11/2026;Cambio de clave;\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 45000 COP 2026-11-01", "missing-required-fact"],
  },
  {
    name: "reviews a marker that an unclear unreadable movement also carries",
    file: "Fecha;Detalle;Valor;Tipo\n01/11/2026;Compra;45.000;D\n02/11/2026;Otro;COP 9.000;D\n03/11/2026;Abono;7.000;C\n",
    layouts: [{ type: 3, movements: labelled("outflow", "unclear", "inflow") }],
    rows: ["ambiguous-direction", "missing-required-fact", "inflow 7000 COP 2026-11-03"],
  },
  {
    name: "keeps unsigned purchases when the row it could not read is another purchase",
    file: "Fecha;Detalle;Valor\n01/11/2026;Compra;45.000,00\n02/11/2026;Compra;COP 9.000\n",
    layouts: [{ movements: labelled("outflow", "outflow") }],
    rows: ["outflow 45000 COP 2026-11-01", "missing-required-fact"],
  },
  {
    name: "keeps signed deposits when a purchase could not be read",
    file: "Fecha;Detalle;Valor\n01/11/2026;Compra;-45.000,00\n02/11/2026;Compra;COP -9.000\n03/11/2026;Nomina;7.000,00\n",
    layouts: [{ movements: labelled("outflow", "outflow", "inflow") }],
    rows: ["outflow 45000 COP 2026-11-01", "missing-required-fact", "inflow 7000 COP 2026-11-03"],
  },
  {
    name: "reviews the purchases of a card when a deposit without sign could not be read",
    file: "Fecha;Detalle;Valor\n01/11/2026;Compra;45.000,00\n02/11/2026;Reverso;-9.000,00\n03/11/2026;Abono;COP 7.000\n",
    layouts: [{ movements: labelled("outflow", "inflow", "inflow") }],
    rows: ["ambiguous-direction", "inflow 9000 COP 2026-11-02", "missing-required-fact"],
  },
  {
    name: "reviews unsigned amounts when an unsigned purchase could not be read beside a negative one",
    file: "Fecha,Detalle,Valor\n01/12/2026,Nomina,2000000\n02/12/2026,Reverso,-100000\n03/12/2026,ARA, CALLE 0,12000\n",
    layouts: [{ movements: labelled("inflow", "outflow", "outflow") }],
    rows: ["ambiguous-direction", "outflow 100000 COP 2026-12-02", "malformed-source-row"],
  },
  {
    name: "reviews unsigned amounts when the sample left one movement unclear",
    file: `Fecha;Detalle;Valor\n${purchases(19, "45.000")}28/11/2026;Transferencia recibida;1.400.000\n`,
    layouts: [{ movements: labelled(...many(9, "outflow"), "unclear", ...many(9, "outflow")) }],
    rows: Array.from({ length: 20 }, () => "ambiguous-direction"),
  },
  {
    name: "keeps unsigned purchases beside a balance and an undated limit",
    file: "Fecha;Detalle;Valor\n01/11/2026;Compra;45.000,00\n02/11/2026;Saldo;9.000,00\nCupo;;7.000,00\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 45000 COP 2026-11-01", "ambiguous-direction", "missing-required-fact"],
  },
  {
    name: "reviews a marker that a misaligned deposit also carries",
    file: "Fecha,Detalle,Valor,Tipo\n01/11/2026,Compra,45000,TRX\n02/11/2026,Nomina, Acme,9000,trx\n03/11/2026,Abono,7000,C\n",
    layouts: [{ type: 3, movements: labelled("outflow", "inflow", "inflow") }],
    rows: ["ambiguous-direction", "malformed-source-row", "inflow 7000 COP 2026-11-03"],
  },
  {
    name: "reviews a marker the sample left unclear once",
    file: "Fecha;Detalle;Valor;Tipo\n01/11/2026;Compra;45.000;D\n02/11/2026;Otro;9.000;D\n03/11/2026;Abono;7.000;C\n",
    layouts: [{ type: 3, movements: labelled("outflow", "unclear", "inflow") }],
    rows: ["ambiguous-direction", "ambiguous-direction", "inflow 7000 COP 2026-11-03"],
  },
  {
    name: "reviews a marker that the sample used for both directions",
    file: `Fecha;Detalle;Valor;Tipo\n${purchases(19, "45.000;TRX")}28/11/2026;Deposito;9.000.000;TRX\n`,
    layouts: [{ type: 3, movements: labelled("inflow", ...many(18, "outflow")) }],
    rows: Array.from({ length: 20 }, () => "ambiguous-direction"),
  },
  {
    name: "tolerates one wrong label in six negative amounts per conflict",
    file: `Fecha;Detalle;Valor\n${purchases(7, "-45.000")}`,
    layouts: [{ movements: labelled(...many(6, "outflow"), "inflow") }],
    rows: [...recordedPurchases(6), "ambiguous-direction"],
  },
  {
    name: "tolerates no wrong label in five negative amounts per conflict",
    file: `Fecha;Detalle;Valor\n${purchases(6, "-45.000")}`,
    layouts: [{ movements: labelled(...many(5, "outflow"), "inflow") }],
    rows: Array.from({ length: 6 }, () => "ambiguous-direction"),
  },
  {
    name: "does not guess what a positive amount means when the negatives disagree",
    file: `Fecha;Detalle;Valor\n${purchases(19, "-45.000")}28/11/2026;Nomina;9.000\n`,
    layouts: [{ movements: labelled("inflow", ...many(18, "outflow")) }],
    rows: ["ambiguous-direction", ...recordedPurchases(19).slice(1), "ambiguous-direction"],
  },
  {
    name: "keeps separate columns although one label is wrong",
    file: `Fecha;Detalle;Retiros;Abonos\n${purchases(7, "45.000;")}28/11/2026;Nomina;;9.000\n`,
    layouts: [{ ...separate, movements: labelled("inflow", ...many(6, "outflow"), "inflow") }],
    rows: ["ambiguous-direction", ...recordedPurchases(7).slice(1), "inflow 9000 COP 2026-11-28"],
  },
  {
    name: "trusts no separate column that the sample never confirmed",
    file: `Fecha;Detalle;Retiros;Abonos\n${purchases(20, "45.000;")}`,
    layouts: [{ ...separate, movements: labelled(...many(19, "unclear")) }],
    rows: Array.from({ length: 20 }, () => "ambiguous-direction"),
  },
  {
    name: "reads a dash in the empty column as no amount",
    file: "Fecha;Detalle;Retiros;Abonos\n01/12/2026;A;45.000;-\n02/12/2026;B;$ -;9.000\n",
    layouts: [{ ...separate, movements: labelled("outflow", "inflow") }],
    rows: ["outflow 45000 COP 2026-12-01", "inflow 9000 COP 2026-12-02"],
  },
  {
    name: "does not assume COP once a section of the table is in dollars",
    file: "Fecha;Detalle;Valor\n01/12/2026;Exito;-45.000\nCOMPRAS EN DOLARES;;\nFecha;Detalle;Valor\n02/12/2026;Amazon;-120,50\n",
    layouts: [
      {
        movements: [
          { row: 1, direction: "outflow" },
          { row: 4, direction: "outflow" },
        ],
      },
    ],
    rows: ["ambiguous-currency", "missing-required-fact", "ambiguous-currency"],
  },
  ...["COMPRAS EN DOLARES;;", "Fecha;Detalle;Valor USD"].map((section): Case => ({
    name: `does not trust a heading in pesos past the section ${section}`,
    file: `Fecha;Detalle;Valor COP\n01/12/2026;Exito;-45.000\n${section}\n02/12/2026;Amazon;-120,50\n`,
    layouts: [
      {
        movements: [
          { row: 1, direction: "outflow" },
          { row: 3, direction: "outflow" },
        ],
      },
    ],
    rows: ["ambiguous-currency", "missing-required-fact", "ambiguous-currency"],
  })),
  {
    name: "does not let one title in pesos hide another in dollars",
    file: "Tarjeta en dolares;;\nCupo en pesos: 5.000.000;;\nFecha;Detalle;Valor\n01/12/2026;Amazon;-120,50\n",
    layouts: [below(2, "outflow")],
    rows: ["ambiguous-currency"],
  },
  {
    name: "leaves out of the Currency what a purchase is called and what a long note says",
    file: "Fecha;Detalle;Valor;Nota\n01/12/2026;Recarga USD 20;-82.000;Compra internacional facturada en USD\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 82000 COP 2026-12-01"],
  },
  {
    name: "checks the cells of a row although the model says COP",
    file: "Fecha;Detalle;Valor;Moneda\n01/12/2026;Amazon;-120,50;USD\n02/12/2026;Exito;-45.000,00;COP\n",
    layouts: [{ currencyCode: "COP", movements: labelled("outflow", "outflow") }],
    rows: ["ambiguous-currency", "outflow 45000 COP 2026-12-02"],
  },
  {
    name: "does not take the Currency of the original purchase for that of the amount",
    file: "Fecha;Detalle;Valor;Moneda origen\n01/12/2026;Amazon;-492.000,00;USD\n02/12/2026;Exito;-45.000,00;COP\n",
    layouts: [{ currency: 3, movements: labelled("outflow", "outflow") }],
    rows: ["ambiguous-currency", "outflow 45000 COP 2026-12-02"],
  },
  ...["Valor original;Valor", "Valor moneda origen;Valor", "Valor transaccion;Valor cargado"].map(
    (headings): Case => ({
      name: `does not record the charged pesos in the Currency of the purchase under ${headings}`,
      file: `Fecha;Detalle;Moneda;${headings}\n01/12/2026;Amazon;USD;-120,00;-492.000,00\n02/12/2026;Exito;COP;-9.000,00;-9.000,00\n`,
      layouts: [{ currency: 2, amount: 4, movements: labelled("outflow", "outflow") }],
      rows: ["ambiguous-currency", "outflow 9000 COP 2026-12-02"],
    })
  ),
  {
    name: "trusts a Currency column beside the date of the value and the balance",
    file: "Fecha;Fecha valor;Detalle;Valor;Moneda;Saldo\n01/12/2026;02/12/2026;Amazon;-120,50;USD;900,00\n",
    layouts: [{ description: 2, amount: 3, currency: 4, movements: labelled("outflow") }],
    rows: ["outflow 120.5 USD 2026-12-01"],
  },
  {
    name: "checks the cells of a row whose amount heading names two Currencies",
    file: "Fecha;Detalle;Valor (COP/USD);Moneda\n01/12/2026;Amazon;-120,50;USD\n02/12/2026;Exito;-9.000,00;COP\n",
    layouts: [{ movements: labelled("outflow", "outflow") }],
    rows: ["ambiguous-currency", "outflow 9000 COP 2026-12-02"],
  },
  ...[
    "RON MEDELLIN VIEJO",
    "SMART FIT ALL",
    "EPS SOS",
    "OFICINA BS AS",
    "2 LIBRAS CAFE",
    "MERCADO S/ REF",
    "Cuenta corriente empresas",
    "Extracto en PDF",
    "CASA DE LA MONEDA",
    "INVERSIONES SEK SAS",
    "Si tiene dudas sobre los movimientos en su cuenta llame al 018000",
    "Las compras en moneda extranjera se liquidan con la TRM del dia",
    "Tasa EA 25,50%",
    "Defensor del consumidor KR 7 71-21",
    "Extracto Q4 2026",
    "Cuenta Cordoba",
    "Moneda: COP Oficina: Bogota",
    "Moneda: 170",
    "Moneda: COP Fecha de corte: 30/11/2026",
    "Seguro de depositos hasta 50 millones de pesos",
    "Moneda: COP - TRM 4.100",
    "Moneda;Ahorros",
    "Cupo total de 5.000.000,00",
    "Moneda: Legal",
    "Moneda: $",
  ].map((words): Case => ({
    name: `does not take ${words} for a Currency`,
    file: `${words};;\nFecha;Detalle;Valor\n01/12/2026;Compra;-9.000,00\n;${words};\n`,
    layouts: [below(1, "outflow")],
    rows: ["outflow 9000 COP 2026-12-01", "missing-required-fact"],
  })),
  ...["U$ 120,50", "USD120,50", "120,50USD", "RON", "35 RON", "$120 PAB", "(Bs) 120"].map(
    (written): Case => ({
      name: `does not assume COP beside the cell ${written}`,
      file: `Fecha;Detalle;Valor;Otro\n01/12/2026;Compra;-9.000,00;${written}\n`,
      layouts: [{ movements: labelled("outflow") }],
      rows: ["ambiguous-currency"],
    })
  ),
  {
    name: "reads the original Currency when the amount is the original one",
    file: "Fecha;Detalle;Valor original;Moneda original\n01/12/2026;Amazon;-120,50;USD\n",
    layouts: [{ currency: 3, movements: labelled("outflow") }],
    rows: ["outflow 120.5 USD 2026-12-01"],
  },
  ...[
    "AUD",
    "BOB",
    "en soles",
    "(reales)",
    "en libras",
    "R$",
    "S/",
    "en bolívares",
    "Bs",
    "yenes",
    "U$S",
    "U$",
    "DLLS",
    "en Dlrs",
    "(U.S.$)",
    "$US",
    "RON",
    "US $",
    "en do\u0301lares",
    "en pesos dominicanos",
    "(Bs)",
    "(S/.)",
    "libras",
    "bolivianos",
    "en pesos (Chile)",
    "en moneda extranjera",
    "extranjero",
    "M.E.",
  ].map((written): Case => ({
    name: `does not assume COP under the heading Valor ${written} of an amount`,
    file: `Fecha;Detalle;Valor ${written}\n01/12/2026;Compra;-120,50\n`,
    layouts: [{ movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  })),
  ...[
    ["USD.", "outflow 120.5 USD 2026-12-01"],
    ["USD - Dolar", "outflow 120.5 USD 2026-12-01"],
    ["US Dollar", "outflow 120.5 USD 2026-12-01"],
    ["Soles", "outflow 120.5 PEN 2026-12-01"],
    ["Dólar canadiense", "outflow 120.5 CAD 2026-12-01"],
    ["Bs", "ambiguous-currency"],
  ].map(([written = "", read = ""]): Case => ({
    name: `reads the Currency cell ${written}`,
    file: `Fecha;Detalle;Valor;Moneda\n01/12/2026;Compra;-120,50;${written}\n`,
    layouts: [{ currency: 3, movements: labelled("outflow") }],
    rows: [read],
  })),
  {
    name: "believes the heading of the amount over a title that mentions pesos",
    file: "Tarjeta;Cupo en pesos: 5.000.000\nFecha;Detalle;Valor USD\n01/12/2026;Compra;-120,50\n",
    layouts: [below(1, "outflow")],
    rows: ["ambiguous-currency"],
  },
  {
    name: "believes a heading in pesos over a title that mentions dollars",
    file: "Tarjeta;Cupo en dolares: 500\nFecha;Detalle;Valor COP\n01/12/2026;Compra;-45.000\n",
    layouts: [below(1, "outflow")],
    rows: ["outflow 45000 COP 2026-12-01"],
  },
  {
    name: "reviews a row whose Currency column contradicts the heading of its amount",
    file: "Fecha;Detalle;Valor COP;Moneda\n01/12/2026;Compra;-492.000;USD\n",
    layouts: [{ currency: 3, movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  },
  {
    name: "does not assume COP on a row that names another Currency in a cell of its own",
    file: "Fecha;Detalle;Valor;Moneda\n01/12/2026;Amazon;-120,50;USD\n02/12/2026;Exito;-45.000,00;COP\n",
    layouts: [{ movements: labelled("outflow", "outflow") }],
    rows: ["ambiguous-currency", "outflow 45000 COP 2026-12-02"],
  },
  {
    name: "understands Currencies written as words",
    file: "Fecha;Detalle;Valor;Moneda\n01/12/2026;Amazon;-120,50;Dólares\n02/12/2026;Exito;-45.000,00;Pesos colombianos\n",
    layouts: [{ currency: 3, movements: labelled("outflow", "outflow") }],
    rows: ["outflow 120.5 USD 2026-12-01", "outflow 45000 COP 2026-12-02"],
  },
  ...[
    "Account currency: US Dollars",
    "Cuenta en dólares",
    "Valores en pesos mexicanos",
    "Moneda: PAB",
    "Moneda: 840",
    "Moneda (S/)",
    "Cuenta en GTQ",
    "Cuenta ahorros HKD",
    "Amounts in Swiss francs",
    "Valor (€)",
    "Extracto de la cuenta de ahorros en £ No 123",
    "Cuenta en reais",
    "Cuenta en moneda extranjera",
    "Moneda;840",
    "Moneda cuenta;Dolar",
    "Moneda de la cuenta;Dólar USA",
    "Extracto de la cuenta de ahorros en dolares No 123",
    "Saldo;Q 1.200,00",
  ].map((title): Case => ({
    name: `does not assume COP under the title ${title}`,
    file: `${title}\nFecha;Detalle;Valor\n01/12/2026;Compra;-120,50\n`,
    layouts: [below(1, "outflow")],
    rows: ["ambiguous-currency"],
  })),
  ...["Saldo USD", "amount_usd", "SaldoUSD", "Saldo RON"].map((heading): Case => ({
    name: `does not assume COP beside the heading ${heading}`,
    file: `Fecha;Detalle;Valor;${heading}\n01/12/2026;Compra;-120,50;900,00\n`,
    layouts: [{ movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  })),
  ...[
    "01 DIC 2026",
    "01-dic-26",
    "1 de diciembre de 2026",
    "1 de diciembre del 2026",
    "Dec 1, 2026",
    "01-Dec-2026",
    "20261201",
    "01/12/2026 10:15 AM",
    "01/12/2026 10:15:00.000",
    "01/12/2026 3:15 p. m.",
  ].map((date): Case => ({
    name: `reads the date ${date}`,
    file: `Fecha;Detalle;Valor\n${date};Compra;-5\n`,
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 5 COP 2026-12-01"],
  })),
  ...["31 feb 2026", "01 xyz 2026", "01 di 2026", "20261301", "2026-12-01T03:15:00Z"].map(
    (date): Case => ({
      name: `reviews the date ${date}`,
      file: `Fecha;Detalle;Valor\n${date};Compra;-5\n`,
      layouts: [{ movements: labelled("outflow") }],
      rows: ["missing-required-fact"],
    })
  ),
  {
    name: "does not read a two-digit year as a day long ago",
    file: "Fecha;Detalle;Valor\n26-12-01;A;-5\n26-11-15;B;-5\n",
    layouts: [{ movements: labelled("outflow", "outflow") }],
    rows: ["missing-required-fact", "missing-required-fact"],
  },
  ...[
    "Valor",
    "Monto",
    "Vlr. movto.",
    "Vlr Tot",
    "Valor M.N.",
    "Valor COL$",
    "Valor contable",
    "Plata",
  ].map((heading): Case => ({
    name: `reads pesos under the heading ${heading}`,
    file: `Fecha;Detalle;${heading}\n01/12/2026;Compra;-45.000\n`,
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 45000 COP 2026-12-01"],
  })),
  ...["840", "ME", "$", ""].map((written): Case => ({
    name: `does not assume COP where the Currency column says "${written}"`,
    file: `Fecha;Detalle;Moneda;Valor\n01/12/2026;Amazon;${written};-120,50\n02/12/2026;Exito;COP;-9.000,00\n`,
    layouts: [{ currency: 2, amount: 3, movements: labelled("outflow", "outflow") }],
    rows: ["ambiguous-currency", "outflow 9000 COP 2026-12-02"],
  })),
  ...["VALOR_TRANSACCION;VALOR_COBRADO", "Compra;Cargo", "Total compra;Total cobrado"].map(
    (headings): Case => ({
      name: `does not call pesos dollars under ${headings}`,
      file: `Fecha;Detalle;Moneda;${headings}\n01/12/2026;Amazon;USD;-120,00;-492.000,00\n02/12/2026;Exito;COP;-9.000,00;-9.000,00\n`,
      layouts: [{ currency: 2, amount: 4, movements: labelled("outflow", "outflow") }],
      rows: ["ambiguous-currency", "outflow 9000 COP 2026-12-02"],
    })
  ),
  ...["120,00 DB", "120,0000", "N/A", ""].map((original): Case => ({
    name: `does not call pesos dollars beside the original amount "${original}"`,
    file: `Fecha;Detalle;Moneda;Valor original;Valor\n01/12/2026;Amazon;USD;${original};-492.000,00\n`,
    layouts: [{ currency: 2, amount: 4, movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  })),
  ...["TRM;4.100,1234", "Valor cuota;36.000", "Cargo;COP 36.000"].map((column): Case => {
    const [heading = "", cell = ""] = column.split(";");

    return {
      name: `does not call pesos dollars beside ${heading} ${cell}`,
      file: `Fecha;Detalle;Moneda;Valor;${heading}\n01/12/2026;Amazon;USD;-492.000,00;${cell}\n`,
      layouts: [{ currency: 2, amount: 3, movements: labelled("outflow") }],
      rows: ["ambiguous-currency"],
    };
  }),
  ...[
    "Fecha;Detalle;Valor en miles de pesos",
    "Fecha;Detalle;Valor (miles)",
    "Cifras en miles de pesos\nFecha;Detalle;Valor COP",
    "Valores expresados en miles\nFecha;Detalle;Valor",
  ].map((top): Case => ({
    name: `does not record thousands as units under ${top}`,
    file: `${top}\n01/12/2026;Compra;-45\n`,
    layouts: [below(top.split("\n").length - 1, "outflow")],
    rows: ["missing-required-fact"],
  })),
  {
    name: "does not take a heading in pesos beside a Currency label for another Currency",
    file: "Cuenta;Moneda;Saldo en pesos\nFecha;Detalle;Valor\n01/12/2026;Compra;-9.000,00\n",
    layouts: [below(1, "outflow")],
    rows: ["outflow 9000 COP 2026-12-01"],
  },
  {
    name: "believes a Currency column beside a rate",
    file: "Fecha;Detalle;Valor;Moneda;Tasa EA;Cuotas\n01/12/2026;Amazon;-120,50;USD;25,50%;1/1\n",
    layouts: [{ currency: 3, movements: labelled("outflow") }],
    rows: ["outflow 120.5 USD 2026-12-01"],
  },
  {
    name: "keeps a purchase above the header whose description starts like a label",
    file: "01/12/2026;CORTE DE CABELLO;-45.000\nFecha;Detalle;Valor\n02/12/2026;Compra;-5\n",
    layouts: [below(1, "outflow")],
    rows: ["missing-required-fact", "outflow 5 COP 2026-12-02"],
  },
  {
    name: "reads a statement in dollars whose title mentions the account",
    file: "Movimientos de la cuenta en dolares\nFecha;Detalle;Valor\n01/12/2026;Compra;-120,50\n",
    layouts: [{ ...below(1, "outflow"), currencyCode: "USD" }],
    rows: ["outflow 120.5 USD 2026-12-01"],
  },
  {
    name: "believes a heading in pesos over a cell that mentions dollars",
    file: "Fecha;Detalle;Valor COP;Nota\n01/12/2026;Compra;-45.000;USD\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["outflow 45000 COP 2026-12-01"],
  },
  {
    name: "does not learn a marker from a row without an amount",
    file: `Fecha;Detalle;Valor;Tipo\n${purchases(18, "45.000;C")}27/11/2026;PAGO;;D\n28/11/2026;Reversion;-45.000;D\n`,
    layouts: [{ type: 3, movements: labelled(...many(18, "outflow"), "outflow") }],
    rows: [...recordedPurchases(18), "missing-required-fact", "ambiguous-direction"],
  },
  {
    name: "does not trust a debit column when unread rows contradict it",
    file: "Fecha;Detalle;Retiros;Abonos\n01/12/2026;A;45.000;\n02/12/2026;B;7.000 x;\n03/12/2026;C;8.000 x;\n",
    layouts: [{ ...separate, movements: labelled("outflow", "inflow", "inflow") }],
    rows: ["ambiguous-direction", "missing-required-fact", "missing-required-fact"],
  },
  {
    name: "does not assume COP beside another amount headed in pesos",
    file: "Fecha;Detalle;Valor;Valor en pesos\n01/12/2026;Amazon;-120,50;-492.000,00\n",
    layouts: [{ movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  },
  {
    name: "does not assume COP beside another amount when the Currency column is empty",
    file: "Fecha;Detalle;Moneda;Consumo;Cargo\n01/12/2026;Amazon;;-120,50;-492.000,00\n",
    layouts: [{ currency: 2, amount: 3, movements: labelled("outflow") }],
    rows: ["ambiguous-currency"],
  },
  {
    name: "believes a Currency column beside a balance and a source account",
    file: "Fecha;Detalle;Valor;Moneda;Saldo;Cuenta origen\n01/12/2026;Amazon;-120,50;USD;900,00;123\n",
    layouts: [{ currency: 3, movements: labelled("outflow") }],
    rows: ["outflow 120.5 USD 2026-12-01"],
  },
  {
    name: "does not let a negative balance hide a deposit it could not read",
    file: `Fecha;Detalle;Valor;Saldo\n${purchases(18, "45.000;-9.000")}27/11/2026;PAGO;COP 2.400.000;-100.000\n28/11/2026;ABONO;1.400.000;-50.000\n`,
    layouts: [{ movements: labelled(...many(18, "outflow"), "inflow") }],
    rows: [
      ...Array.from({ length: 18 }, () => "ambiguous-direction"),
      "missing-required-fact",
      "ambiguous-direction",
    ],
  },
  {
    name: "does not read unsigned amounts beside a deposit without digits",
    file: `Fecha;Detalle;Valor\n${purchases(18, "45.000")}27/11/2026;PAGO;s/n\n28/11/2026;ABONO;1.400.000\n`,
    layouts: [{ movements: labelled(...many(18, "outflow"), "inflow") }],
    rows: [
      ...Array.from({ length: 18 }, () => "ambiguous-direction"),
      "missing-required-fact",
      "ambiguous-direction",
    ],
  },
  {
    name: "does not read unsigned amounts against what most labels say",
    file: "Fecha;Detalle;Valor\n01/12/2026;A;-5\n02/12/2026;B;-6\n03/12/2026;C;-7\n04/12/2026;D;8\n",
    layouts: [{ movements: labelled("inflow", "inflow", "inflow", "inflow") }],
    rows: [
      "inflow 5 COP 2026-12-01",
      "inflow 6 COP 2026-12-02",
      "inflow 7 COP 2026-12-03",
      "ambiguous-direction",
    ],
  },
  {
    name: "learns from the amount of a row its commas split",
    file: "Fecha,Detalle,Valor,Saldo\n01/12/2026,Nomina,2000000,1\n02/12/2026,CRA 7, 45,-80000,1\n03/12/2026,Nomina,900000,1\n",
    layouts: [{ movements: labelled("inflow", "outflow", "inflow") }],
    rows: ["inflow 2000000 COP 2026-12-01", "malformed-source-row", "inflow 900000 COP 2026-12-03"],
  },
  ...["0,00", "-45.000,00 COP"].map((amount): Case => ({
    name: `keeps reading deposits beside the unread amount ${amount}`,
    file: `Fecha;Detalle;Valor\n01/12/2026;Nomina;2.000.000,00\n02/12/2026;Compra;-45.000,00\n03/12/2026;Cuota;${amount}\n04/12/2026;Nomina;900.000,00\n`,
    layouts: [{ movements: labelled("inflow", "outflow", "outflow", "inflow") }],
    rows: [
      "inflow 2000000 COP 2026-12-01",
      "outflow 45000 COP 2026-12-02",
      "missing-required-fact",
      "inflow 900000 COP 2026-12-04",
    ],
  })),
])("$name", ({ file, layouts, rows }) => {
  expect(summarized(file, layouts)).toEqual(rows);
});

it.each<ReadonlyArray<string>>([
  ["14/12/2026", "Nomina", "20150000 COP"],
  ["14/12/2026", "Nomina", "20500000 CR"],
  ["20500000", "Nomina", "14/12/2026"],
  ["Nomina", "14 dic", "45.000"],
  ["14/12/2026 Nomina 45.000", "", ""],
  ["14 dic Nomina 45.000", "", ""],
])("keeps a possible movement on a sheet that is no statement: %s, %s, %s", (...fields) => {
  const statement = csvSheet("Fecha;Detalle;Valor\n01/12/2026;Compra;-5\n");
  const other = csvSheet(`Concepto;Dato;Otro\n${fields.join(";")}\n`);

  expect(
    summary(
      readSheets([statement, other], [{ movements: labelled("outflow") }, { isStatement: false }])
    )
  ).toEqual(["outflow 5 COP 2026-12-01", "mapping-unavailable"]);
});

it.each<readonly [amounts: ReadonlyArray<string>, read: ReadonlyArray<string>]>([
  [["-45.000"], ["45000"]],
  [["-45,000"], ["45000"]],
  [
    ["-45.000", "-1250,50"],
    ["45000", "1250.5"],
  ],
  [
    ["-45.000", "-1250.50"],
    ["review", "1250.5"],
  ],
  [
    ["-45.000", "-45,000"],
    ["review", "review"],
  ],
  [
    ["-45,000", "-1.250.000"],
    ["review", "1250000"],
  ],
  [["$ -1.250,75"], ["1250.75"]],
  [["-$1 250 000"], ["1250000"]],
  [["45.000,00-"], ["45000"]],
  [["-1250,500"], ["review"]],
  [["-12.34.567"], ["review"]],
  [["-1.234.5"], ["review"]],
  [["US$ -45000"], ["review"]],
  [["-045"], ["review"]],
  [["1-2"], ["review"]],
])("reads the amounts %j as %j", (amounts, read) => {
  const rows = amounts.map((amount) => `14/12/2026;Compra;"${amount}"\n`).join("");

  const { rows: readings } = readRows(`Fecha;Detalle;Valor\n${rows}`, [
    { movements: labelled(...amounts.map(() => "outflow" as const)) },
  ]);

  expect(
    readings.map((row) =>
      row.outcome === "accepted" ? BigDecimal.format(row.extraction.money.amount) : "review"
    )
  ).toEqual(read);
});

it("reads short days and two-digit years, and reviews implausible dates", () => {
  const dates = [
    "04/12/26",
    "4-12-26",
    "04/12/2026 18:42",
    "04/12/0026",
    "04/12/026",
    "31/02/2026",
  ];

  expect(
    summarized(`Fecha;Detalle;Valor\n${dates.map((date) => `${date};Compra;-5\n`).join("")}`, [
      { movements: labelled(...dates.map(() => "outflow" as const)) },
    ])
  ).toEqual([
    ...Array.from({ length: 3 }, () => "outflow 5 COP 2026-12-04"),
    ...Array.from({ length: 3 }, () => "missing-required-fact"),
  ]);
});

it("reviews a local calendar date its time zone skipped", () => {
  const file = "fecha,valor,moneda,contraparte\n2011-12-30,1,COP,Tienda\n";

  expect(summarized(file, [], "Pacific/Apia")).toEqual(["missing-required-fact"]);
});

it("suggests every fact it could read of a row it does not record", () => {
  const { headers, rows } = readRows(
    "Extracto\nFecha;Detalle;Valor\nsin fecha; Mercado ;-100,00\n02/12/2026;Taxi;-7,00\n",
    [below(1, "outflow", "outflow")]
  );

  expect(headers).toEqual(["Fecha", "Detalle", "Valor"]);
  expect(rows[0]).toMatchObject({ outcome: "needs-review", recordNumber: 3 });
  expect(rows[0]).toHaveProperty(
    "suggestions",
    Option.some({
      amount: "100",
      currency: Option.some("COP"),
      direction: Option.some("outflow"),
      counterparty: "Mercado",
      occurredAt: "",
      categoryId: Option.none(),
      userProvidedFields: [],
    })
  );
});

it("samples twenty rows of an unknown table and none of a known one", () => {
  const sampleOf = (file: string): ReturnType<typeof statementSample> =>
    statementSample(csvSheet(file));

  expect(Option.getOrThrow(sampleOf(`Fecha;Detalle;Valor\n${purchases(25, "-1")}`))).toHaveLength(
    20
  );
  expect(sampleOf("fecha,valor,moneda,contraparte\n2026-12-01,1,COP,A\n")).toEqual(Option.none());
});

type Cell = Partial<XlsxCellEvidence> & Pick<XlsxCellEvidence, "cellType" | "value">;

const written = (value: string): Cell => ({ cellType: "string", value });

const counted = (value: string, shown: string = value): Cell => ({
  cellType: "number",
  value,
  formattedText: Option.some(shown),
});

const bookSheet = (name: string, ...rows: ReadonlyArray<ReadonlyArray<Cell>>): StatementSheet => {
  const headings = ["Fecha", "Detalle", "Valor", "Tipo"].map(written);

  const row = (cells: ReadonlyArray<Cell>, index: number): ParsedStatementRow => ({
    recordNumber: index + 1,
    fields: cells.map(({ value }) => value),
    evidence: {
      sourceFormat: "xlsx",
      sheetName: name,
      sheetIndex: 0,
      rowNumber: index + 1,
      hidden: false,
      cells: cells.map((cell, column) => ({
        address: `${"ABCD"[column]}${index + 1}`,
        formattedText: Option.none(),
        numberFormat: Option.none(),
        formula: Option.none(),
        ...cell,
      })),
    },
  });

  return {
    name: Option.some(name),
    rows: [row(headings, 0), ...rows.map((cells, index) => row(cells, index + 1))],
  };
};

const day = written("14/12/2026");

const buy = written("Compra");

const formula = { formula: Option.some("A1") };

it.each<readonly [name: string, row: ReadonlyArray<Cell>, read: string]>([
  ["a plain number", [day, buy, counted("-120.5")], "outflow 120.5 COP 2026-12-14"],
  ["a number shown in pesos", [day, buy, counted("-9", "-9 COP")], "outflow 9 COP 2026-12-14"],
  ["a number shown as a debit", [day, buy, counted("-9", "9 DB")], "outflow 9 COP 2026-12-14"],
  ["a number shown in dollars", [day, buy, counted("-9", "US$ -9")], "ambiguous-currency"],
  ["a number shown in reales", [day, buy, counted("-9", "R$ -9")], "ambiguous-currency"],
  ["a day kept as a number", [counted("20261214"), buy, counted("-9")], "outflow 9 COP 2026-12-14"],
  ["a number that is no day", [counted("46000"), buy, counted("-9")], "missing-required-fact"],
  [
    "a date cell",
    [{ cellType: "date", value: "2026-12-05" }, buy, counted("-9")],
    "outflow 9 COP 2026-12-05",
  ],
  [
    "a date as an amount",
    [day, buy, { cellType: "date", value: "2026-12-05" }],
    "missing-required-fact",
  ],
  ["a formula as an amount", [day, buy, { ...counted("-9"), ...formula }], "malformed-source-row"],
  ["a formula as a date", [{ ...day, ...formula }, buy, counted("-9")], "malformed-source-row"],
  ["a formula as a name", [day, { ...buy, ...formula }, counted("-9")], "malformed-source-row"],
  ["a boolean amount", [day, buy, { cellType: "boolean", value: "1" }], "malformed-source-row"],
  ["an error as an amount", [day, buy, { cellType: "error", value: "1" }], "malformed-source-row"],
])("reads %s", (_name, row, read) => {
  expect(
    summary(readSheets([bookSheet("Hoja", row)], [{ movements: labelled("outflow") }]))
  ).toEqual([read]);
});

it("reviews a formula in the column that marks the direction", () => {
  const sheet = bookSheet("Hoja", [day, buy, counted("9"), { ...written("D"), ...formula }]);

  expect(summary(readSheets([sheet], [{ type: 3, movements: labelled("outflow") }]))).toEqual([
    "malformed-source-row",
  ]);
});

it("reviews a date cell of a file that writes other days as text", () => {
  const swapped = bookSheet(
    "Hoja",
    [{ cellType: "date", value: "2026-05-12" }, buy, counted("-9")],
    [{ cellType: "date", value: "2026-05-13" }, buy, counted("-9")],
    [day, buy, counted("-9")]
  );

  expect(
    summary(readSheets([swapped], [{ movements: labelled("outflow", "outflow", "outflow") }]))
  ).toEqual(["missing-required-fact", "outflow 9 COP 2026-05-13", "outflow 9 COP 2026-12-14"]);
});

it("reads each sheet by its own layout, and keeps the headings only when all agree", () => {
  const outflow = { movements: labelled("outflow") };
  const pesos = bookSheet("Pesos", [day, buy, counted("-45000")]);
  const dollars = bookSheet("Dolares", [day, buy, counted("-120.5")]);
  const other = csvSheet("Dia;Comercio;Total\n14/12/2026;Taxi;-9.000\n");
  const both = readSheets([pesos, dollars], [outflow, outflow]);

  expect(summary(both)).toEqual(["outflow 45000 COP 2026-12-14", "ambiguous-currency"]);
  expect(both.headers).toEqual(["Fecha", "Detalle", "Valor", "Tipo"]);

  const different = readSheets([pesos, other], [outflow, outflow]);

  expect(summary(different)).toEqual([
    "outflow 45000 COP 2026-12-14",
    "outflow 9000 COP 2026-12-14",
  ]);
  expect(different.headers).toEqual([]);
});

it("leaves out a summary sheet only beside a statement, and never its movements", () => {
  const totals = csvSheet(
    "Cliente;Ana;\nCuenta;123;\nCorte;20261231;\nDesde;01/12/2026;31/12/2026\n14/12/2026;Taxi;-9.000\nlun 14/12/2026;Taxi;9.000 CR\n14 dic 2019;Taxi;-9.000\n14/12/2026;Nomina;20500000\n"
  );

  const pesos = bookSheet("Pesos", [day, buy, counted("-45000")]);
  const outflow = { movements: labelled("outflow") };
  const summarySheet = { isStatement: false };

  expect(summary(readSheets([totals, pesos], [summarySheet, outflow]))).toEqual([
    ...Array.from({ length: 4 }, () => "mapping-unavailable"),
    "outflow 45000 COP 2026-12-14",
  ]);
  expect(summary(readSheets([totals], [summarySheet]))).toHaveLength(7);
  expect(summary(readSheets([pesos, totals], [outflow]))).toHaveLength(8);
});

it("says whether the Currency was named or assumed", () => {
  const basisOf = (file: string, layout: Partial<StatementLayout>): ReadonlyArray<string> =>
    readRows(file, [{ ...layout, movements: labelled("outflow") }]).rows.map((row) =>
      row.outcome === "accepted" ? row.currencyBasis : row.reason
    );

  expect(basisOf("Fecha;Detalle;Valor\n14/12/2026;A;-9\n", {})).toEqual(["default"]);
  expect(basisOf("Fecha;Detalle;Valor COP\n14/12/2026;A;-9\n", {})).toEqual(["explicit"]);
  expect(basisOf("Fecha;Detalle;Valor\n14/12/2026;A;-9\n", { currencyCode: "COP" })).toEqual([
    "default",
  ]);
  expect(basisOf("Fecha;Detalle;Valor\n14/12/2026;A;-9\n", { currencyCode: "USD" })).toEqual([
    "explicit",
  ]);
  expect(basisOf("Fecha;Detalle;Valor;Saldo en pesos\n14/12/2026;A;-9;5\n", {})).toEqual([
    "explicit",
  ]);
  expect(basisOf("Fecha;Detalle;Valor;Moneda\n14/12/2026;A;-9;COP\n", { currency: 3 })).toEqual([
    "explicit",
  ]);
});

const readDate = (date: string): string =>
  summarized(`Fecha;Detalle;Valor\n${date};Compra;-5\n`, [
    { movements: labelled("outflow") },
  ]).join();

it.each(
  [
    ["enero", "January"],
    ["febrero", "February"],
    ["marzo", "March"],
    ["abril", "April"],
    ["mayo", "May"],
    ["junio", "June"],
    ["julio", "July"],
    ["agosto", "August"],
    ["septiembre", "September"],
    ["octubre", "October"],
    ["noviembre", "November"],
    ["diciembre", "December"],
  ].map((names, index) => ({ names, month: String(index + 1).padStart(2, "0") }))
)("reads the month $names", ({ names, month }) => {
  for (const name of names) {
    expect(readDate(`14 ${name.slice(0, 3)}. 2026`)).toBe(`outflow 5 COP 2026-${month}-14`);
    expect(readDate(`${name} 14 2026`)).toBe(`outflow 5 COP 2026-${month}-14`);
  }
});

it.each([
  "14 setiembre 2026",
  "14/09/2026 9:05 pm",
  "14/09/2026 9:05p.m.",
  "2026.09.14T09:05",
  "14-09-20",
  "14/09/2000",
])("reads the date %s", (date) => {
  expect(readDate(date)).toMatch(/^outflow 5 COP 20(?:26|20|00)-09-14$/u);
});

it.each([
  "x14 sep 2026",
  "14 sep 20261",
  "x14/09/2026",
  "120260914",
  "202609145",
  "sep 14, 20261",
  "2 sep 14, 2026",
  "14/09/1999",
  "31/04/2026",
  "14/009/2026",
  "014/09/2026",
])("reviews the date %s", (date) => {
  expect(readDate(date)).toBe("missing-required-fact");
});

it.each([
  "Saldo",
  "Saldos",
  "Nuevo  saldo",
  "Su saldo a la fecha",
  "Total",
  "Totales",
  "Subtotal",
  "Total :",
  "Total: 3",
  "Total de abonos",
  "Total debito",
  "Total débitos",
  "Total creditos",
  "Total crédito",
  "Total retiros",
  "Total abono",
  "Total cargo",
  "Total compras",
  "Total movimiento",
  "Disponible",
  "DISPONIBLE INICIAL",
  "Disponible:",
  "Disponible final",
  "Opening balance",
  "Closing  balance",
  " Previous balance ",
])("reviews the balance or total written %s past the sample", (words) => {
  expect(
    summarized(`Fecha;Detalle;Valor\n${purchases(20, "-45.000")}28/11/2026;${words};-9\n`, [
      { movements: nineteenOutflows },
    ]).at(-1)
  ).toBe("ambiguous-direction");
});

it("reviews a balance although the model calls it money in", () => {
  expect(
    summarized("Fecha;Detalle;Valor\n28/11/2026;DISPONIBLE INICIAL;9\n28/11/2026;Taxi;-9\n", [
      { movements: labelled("inflow", "outflow") },
    ])
  ).toEqual(["ambiguous-direction", "outflow 9 COP 2026-11-28"]);
});

it.each([
  "Pago saldo tarjeta",
  "Disponible Cafe",
  "Total Fitness",
  "Gran total de cosas",
  "Balance bikes",
])("records the purchase %s", (words) => {
  expect(
    summarized(`Fecha;Detalle;Valor\n28/11/2026;${words};-9\n`, [
      { movements: labelled("outflow") },
    ])
  ).toEqual(["outflow 9 COP 2026-11-28"]);
});

it("learns from spreadsheet numbers which sign is money out", () => {
  const sheet = bookSheet("Hoja", [day, buy, counted("-9")], [day, buy, counted("7")]);

  expect(summary(readSheets([sheet], [{ movements: labelled("outflow", "inflow") }]))).toEqual([
    "outflow 9 COP 2026-12-14",
    "inflow 7 COP 2026-12-14",
  ]);
});

it.each<readonly [name: string, change: Partial<StatementLayout>]>([
  ["no header", { header: null }],
  ["no date", { date: null }],
  ["a header past the sample", { header: 20 }],
  ["a header the file does not reach", { header: 9 }],
  ["no amount at all", { amount: null }],
  ["no credit column", { amount: null, debit: 2 }],
  ["no debit column", { amount: null, credit: 2 }],
  ["one column for debit and credit", { amount: null, debit: 2, credit: 2 }],
  ["a column before the first", { description: -1 }],
  ["a column just past the last", { currency: 3 }],
  ["something else", { isStatement: false }],
])("reviews a file described with %s", (_name, change) => {
  expect(
    summarized("Fecha;Detalle;Valor\n14/12/2026;Compra;-9\n", [
      { movements: labelled("outflow"), ...change },
    ])
  ).toEqual(["mapping-unavailable"]);
});

it("trusts separate columns only when a label agrees with one of them", () => {
  const read = (...labels: ReadonlyArray<Label>): ReadonlyArray<string> =>
    summarized("Fecha;Detalle;Retiros;Abonos\n14/12/2026;A;9;\n15/12/2026;B;;7\n", [
      { ...separate, movements: labelled(...labels) },
    ]);

  expect(read("inflow", "outflow")).toEqual(["ambiguous-direction", "ambiguous-direction"]);
  expect(read("inflow", "inflow")).toEqual(["ambiguous-direction", "inflow 7 COP 2026-12-15"]);
  expect(read("outflow", "outflow")).toEqual(["outflow 9 COP 2026-12-14", "ambiguous-direction"]);
});

it("reads a debit column that mixes signs as positive debits", () => {
  expect(
    summarized("Fecha;Detalle;Retiros;Abonos\n14/12/2026;A;9;\n15/12/2026;B;-7;\n", [
      { ...separate, movements: labelled("outflow", "outflow") },
    ])
  ).toEqual(["outflow 9 COP 2026-12-14", "ambiguous-direction"]);
});

it.each(["45.000,00abc", "45.0000", "x45.000", "(45.000", "--45.000", "1.234,567,89", "12.34"])(
  "reads the odd amount %s only when it is certain",
  (amount) => {
    expect(
      summarized(`Fecha;Detalle;Valor\n14/12/2026;Compra;${amount}\n`, [
        { movements: labelled("outflow") },
      ])
    ).toEqual([amount === "12.34" ? "outflow 12.34 COP 2026-12-14" : "missing-required-fact"]);
  }
);

it("explains why it reviews a row", () => {
  const { rows } = readRows("Fecha;Detalle;Valor\n14/12/2026;Compra;abc\n", [
    { movements: labelled("outflow") },
  ]);

  expect(rows).toMatchObject([
    { issues: [{ path: "", message: "The row is missing a valid amount." }] },
  ]);
});

it("records a movement without a name", () => {
  const read = readRows("Fecha;Detalle;Valor\n14/12/2026;;-9\n", [
    { movements: labelled("outflow") },
  ]);

  expect(read.rows).toMatchObject([{ extraction: { counterparty: Option.none() } }]);
  expect(
    readRows("Fecha;Detalle;Valor\n14/12/2026;Taxi;-9\n", [
      { description: null, movements: labelled("outflow") },
    ]).rows
  ).toMatchObject([{ extraction: { counterparty: Option.none() } }]);
});

it("leaves out the dates of a card statement above its header", () => {
  expect(
    summarized(
      "Fecha de corte;30/11/2026;Cupo;5.000.000\nFecha;Detalle;Valor\n01/12/2026;Compra;-5\n",
      [below(1, "outflow")]
    )
  ).toEqual(["outflow 5 COP 2026-12-01"]);
});

it.each(["10:30", ""])("leaves out a dated line with nothing but %s", (rest) => {
  const statement = csvSheet("Fecha;Detalle;Valor\n01/12/2026;Compra;-5\n");
  const other = csvSheet(`Concepto;Dato;Otro\n14 de diciembre de 2026;Generado;${rest}\n`);

  expect(
    summary(
      readSheets([statement, other], [{ movements: labelled("outflow") }, { isStatement: false }])
    )
  ).toEqual(["outflow 5 COP 2026-12-01"]);
});

it("keeps a labelled movement above the header when its date column holds a date", () => {
  const file =
    "PAGO TOTAL TARJETA;14/12/2026;-45.000,00\nDetalle;Fecha;Valor\nTaxi;15/12/2026;-9,50\n";

  expect(summarized(file, [{ ...below(1, "outflow"), date: 1, description: 0 }])).toEqual([
    "malformed-source-row",
    "outflow 9.5 COP 2026-12-15",
  ]);
});

it("reads a file with an enormous title quickly", () => {
  const title = `Moneda: ${"- ".repeat(60_000)}\u2028x`;
  const started = performance.now();

  summarized(`${title}\nFecha;Detalle;Valor\n01/12/2026;Compra;-5\n`, [below(1, "outflow")]);

  expect(performance.now() - started).toBeLessThan(2000);
});

it("reads a file with an enormous heading quickly", () => {
  const heading = "ab ".repeat(20_000);
  const file = `Fecha;Detalle;Valor;${heading}\n${"01/12/2026;Compra;-5;x\n".repeat(10_000)}`;
  const started = performance.now();

  expect(summarized(file, [{ movements: labelled("outflow") }])).toHaveLength(10_000);
  expect(performance.now() - started).toBeLessThan(10_000);
});
