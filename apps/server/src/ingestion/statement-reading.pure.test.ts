import { expect, it } from "@effect/vitest";
import { Array as Arr, DateTime, Option, Predicate } from "effect";
import { encodeMoneyAmount } from "~/kernel/money.pure";
import type {
  InterpretedStatementRow,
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

type Line = string | ReadonlyArray<XlsxCellEvidence>;

type Table = Partial<
  StatementLayout & {
    titles: ReadonlyArray<string>;
    heading: Line;
    body: ReadonlyArray<Line>;
    labels: string;
    delimiter: string;
    sheetName: string;
  }
>;

const malformed = "malformed-source-row";

const missing = "missing-required-fact";

const unclear = "ambiguous-direction";

const noCurrency = "ambiguous-currency";

const unavailable = "mapping-unavailable";

const purchase = "01/12/2026;Cafe;-9.000";

const recorded = "outflow 9000 COP 2026-12-01";

const directions = new Map<string, StatementLayout["movements"][number]["direction"]>([
  ["i", "inflow"],
  ["o", "outflow"],
  ["u", "unclear"],
]);

const cell = (
  cellType: XlsxCellEvidence["cellType"],
  value: string,
  { shown, formula }: Partial<{ shown: string; formula: string }> = {}
): XlsxCellEvidence => ({
  address: "A1",
  cellType,
  value,
  formattedText: Option.fromUndefinedOr(shown),
  numberFormat: Option.none(),
  formula: Option.fromUndefinedOr(formula),
});

const parsedRow = (line: Line, recordNumber: number, delimiter: string): ParsedStatementRow => {
  if (Predicate.isString(line)) {
    const fields = line.split(delimiter);
    const place = { recordNumber, startLine: recordNumber, endLine: recordNumber };

    return {
      recordNumber,
      fields,
      evidence: { sourceFormat: "csv", ...place, rawRecord: line, fields },
    };
  }

  const sheet = { sheetName: "Hoja1", sheetIndex: 0, rowNumber: recordNumber, hidden: false };

  return {
    recordNumber,
    fields: line.map(({ value }) => value),
    evidence: { sourceFormat: "xlsx", ...sheet, cells: line },
  };
};

const sheetOf = ({
  titles = [],
  heading = "Fecha;Detalle;Valor",
  body = [purchase],
  delimiter = ";",
  sheetName,
}: Table): StatementSheet => ({
  name: Option.fromUndefinedOr(sheetName),
  rows: Arr.map(Arr.appendAll(Arr.append(titles, heading), body), (line, index) =>
    parsedRow(line, index + 1, delimiter)
  ),
});

const unmapped = (table: Table): SheetReading => ({ sheet: sheetOf(table), layout: Option.none() });

const mapped = (table: Table): SheetReading => {
  const { titles = [], body = [purchase], labels = "o".repeat(body.length) } = table;

  const layout = {
    isStatement: true,
    header: titles.length,
    date: 0,
    description: 1,
    amount: 2,
    debit: null,
    credit: null,
    type: null,
    currency: null,
    currencyCode: null,
    dateOrder: "day-first" as const,
    movements: labels.split("").flatMap((label, index) => {
      const direction = directions.get(label);

      return direction === undefined ? [] : [{ row: titles.length + 1 + index, direction }];
    }),
  };

  return { sheet: sheetOf(table), layout: Option.some({ ...layout, ...table }) };
};

const context = {
  timeZone: "America/Bogota",
  readAt: DateTime.makeUnsafe("2026-12-31T23:00:00.000Z"),
};

const read = (table: Table, at: Partial<typeof context> = {}): StatementReading["rows"] =>
  readStatement({ sheets: [mapped(table)], ...context, ...at }).rows;

const readUnmapped = (table: Table): StatementReading["rows"] =>
  readStatement({ sheets: [unmapped(table)], ...context }).rows;

const facts = ["direction", "amount", "currency", "day"] as const;

const summary = (row: InterpretedStatementRow): string => {
  if (row.outcome === "needs-review") return row.reason;

  const { money, direction, occurredAt } = row.extraction;
  const amount = encodeMoneyAmount(money.amount);

  return `${direction} ${amount} ${money.currency} ${DateTime.formatIsoDateUtc(occurredAt)}`;
};

const summaries = (table: Table): ReadonlyArray<string> => read(table).map((row) => summary(row));

const only = (fact: (typeof facts)[number], table: Table): ReadonlyArray<string> =>
  summaries(table).map((text) => text.split(" ")[facts.indexOf(fact)] ?? text);

const inOwnFile =
  (fact: (typeof facts)[number], table: (example: string) => Table) =>
  (examples: ReadonlyArray<string>): ReadonlyArray<string> =>
    examples.map((example) => only(fact, table(example)).join(", "));

const inOneFile =
  (fact: (typeof facts)[number], table: Table, line: (example: string) => string) =>
  (examples: ReadonlyArray<string>): ReadonlyArray<string> =>
    only(fact, { ...table, body: examples.map((example) => line(example)) });

const expectOutcomes = (
  expected: Readonly<Record<string, ReadonlyArray<string>>>,
  found: (examples: ReadonlyArray<string>) => ReadonlyArray<string>
): void => {
  const pairs = Object.entries(expected).flatMap(([outcome, names]) =>
    names.map((name) => [name, outcome] as const)
  );

  const outcomes = found(pairs.map(([name]) => name));

  expect(Object.fromEntries(pairs.map(([name], at) => [name, outcomes[at]]))).toStrictEqual(
    Object.fromEntries(pairs)
  );
};

const expectEach = <A>(cases: Readonly<Record<string, readonly [found: A, expected: A]>>): void => {
  const entries = Object.entries(cases);

  expect(Object.fromEntries(entries.map(([name, [found]]) => [name, found]))).toStrictEqual(
    Object.fromEntries(entries.map(([name, [, expected]]) => [name, expected]))
  );
};

const list = (text: string): ReadonlyArray<string> =>
  text.split(/ ?[|\n] */u).filter((example) => example !== "");

const times = <A>(count: number, value: A): ReadonlyArray<A> =>
  Array.from({ length: count }, () => value);

const sampledRows = 19;

const pastSample = (sampled: string, ...later: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...times(sampledRows, sampled),
  ...later,
];

const day = cell("date", "2026-12-01");

const cafe = cell("string", "Cafe");

const movements = (written: ReadonlyArray<string>): ReadonlyArray<string> =>
  written.map((amount) => `01/12/2026;Cafe;${amount}`);

const signed = (labels: string, written: string): ReadonlyArray<string> =>
  only("direction", { body: movements(list(written)), labels });

const withCommas = (columns: string, ...body: ReadonlyArray<string>): Table => ({
  delimiter: ",",
  heading: `Fecha,Detalle,${columns}`,
  body: body.map((line) => `01/12/2026,${line}`),
});

it("reviews an amount that its own unquoted comma split", () => {
  expectOutcomes(
    {
      [malformed]: ["-45,000", "-45,000.50", "45,000-", "Q45,000"],
      "45": ["-45,00", "-45,0000", "-$ 45,00"],
      "4500": ["-4500,000"],
    },
    (examples) =>
      only("amount", withCommas("Valor,Saldo", ...examples.map((amount) => `Cafe,${amount}`)))
  );
  expectEach({
    wider: [summaries(withCommas("Valor", "Cafe,-45,000", "Cafe,-9000")), [malformed, recorded]],
    separated: [
      only("amount", {
        heading: "Fecha;Detalle;Valor;Saldo",
        body: movements(["-45;000", " -9;000"]),
      }),
      ["45", "9"],
    ],
  });
});

it("reviews only the row whose description carries an unquoted comma", () => {
  const beside = (columns: string, line: string): ReadonlyArray<string> =>
    summaries(withCommas(columns, line, "Cafe,-9000", "Cafe,-9000"));

  expectEach({
    wider: [beside("Valor", "CRA 7, Bogota,-9000"), [malformed, recorded, recorded]],
    asWide: [beside("Valor,Saldo", "CRA 7, 45,-9000"), [malformed, recorded, recorded]],
    spacedHeading: [beside("Valor neto,Saldo", "CRA 7, 45,-9000").slice(0, 1), [malformed]],
    spacedFile: [summaries(withCommas(" Valor, Saldo", " Cafe, -9000, 100")), [recorded]],
  });
});

it("reviews a row that is wider than its header or spans lines, but not a spare delimiter", () => {
  const body = [`${purchase};x`, `${purchase};;x`, "01/12/2026;Ca\nfe;-9.000"];
  const spare = [`${purchase};`, `${purchase}; ;`, `${purchase}\r`];

  expect(summaries({ body: [...body, ...spare] })).toStrictEqual([
    ...times(body.length, malformed),
    ...times(spare.length, recorded),
  ]);
});

it("learns from the labels which sign is money out and applies it past the sample", () => {
  const later = (label: string, sampled: string): ReadonlyArray<string> =>
    only("direction", {
      body: movements(pastSample(sampled, "-7.000", "(7.000)", "7.000")),
      labels: label.repeat(sampledRows),
    }).slice(sampledRows);

  const mixed = [cell("number", "-9000"), cell("string", "-7.000"), cell("number", "7")];

  expectEach({
    negativeOut: [later("o", "-9.000"), ["outflow", "outflow", "inflow"]],
    parenthesesOut: [later("o", "(9.000)"), ["outflow", "outflow", "inflow"]],
    cardPositiveOut: [later("o", "9.000"), ["inflow", "inflow", "outflow"]],
    negativeIn: [later("i", "-9.000"), ["inflow", "inflow", "outflow"]],
    contradictoryUnread: [
      signed("oi".repeat(9), `${"45.000,00 DB | 45.000,00 CR | ".repeat(9)}s/n | 7 | -7`).slice(19),
      times(2, unclear),
    ],
    unlisted: [later("x", "-9.000"), times(3, unclear)],
    besideUnread: [
      signed("o".repeat(19), `${"9.000 | ".repeat(18)}s/n | -7.000`).slice(18),
      [missing, "inflow"],
    ],
    numbers: [
      only("direction", { body: mixed.map((paid) => [day, cafe, paid]), labels: "ooi" }),
      ["outflow", "outflow", "inflow"],
    ],
    unclear: [signed("oux", "-9.000 | -9.000 | -9.000"), ["outflow", unclear, unclear]],
  });
});

it("outvotes one contrary label only among six or more amounts with the same sign", () => {
  const split = (agreeing: number, later: ReadonlyArray<string> = []): ReadonlyArray<string> =>
    only("direction", {
      body: movements([...times(agreeing + 1, "-9.000"), ...later]),
      labels: `i${"o".repeat(agreeing)}`,
    });

  expectEach({
    one: [split(1), times(2, unclear)],
    five: [split(5), times(6, unclear)],
    six: [split(6), [unclear, ...times(6, "outflow")]],
    seven: [split(7), [unclear, ...times(7, "outflow")]],
    fiveInflows: [signed("oiiiii", "-9 | ".repeat(6)), times(6, unclear)],
    sixInflows: [signed("oiiiiii", "-9 | ".repeat(7)), [unclear, ...times(6, "inflow")]],
    positives: [split(18, ["-7", "7"]), [unclear, ...times(19, "outflow"), unclear]],
  });
});

it("reviews unsigned amounts when even one of the sampled ones went the other way", () => {
  const split = (inflows: number): ReadonlyArray<string> =>
    signed("i".repeat(inflows) + "o".repeat(19 - inflows), "9.000 | ".repeat(19));

  expect([split(1), split(3)]).toStrictEqual(times(2, times(sampledRows, unclear)));
});

it("trusts a sign only while no label or unread movement contradicts it", () => {
  expectOutcomes(
    {
      [`${unclear}, ${unclear}`]: ["ou = 9.000 / 7.000", "ii = -9.000 / 9.000"],
      [`${unclear}, ${missing}`]: list(`
        oi = 9.000 / COP 2.400.000 | io = 9.000 / COP 2.400.000 | ou = 9.000 / COP 2.400.000
        oi = 9.000 / s/n
        oi = 9.000 / 7.000 (abono)
      `),
      [`inflow, ${missing}`]: list(`
        io = 120.000 / COP -9.000 | io = 120.000 / -45.000,00 COP | io = 120.000 / COP 9.000-
        io = 120.000 / COP −9.000 | io = 120.000 / 0,00
        io = 120.000 / 9.000- COP
      `),
      [`${unclear}, inflow, ${missing}`]: ["oii = 9.000 / -7.000 / COP 120.000"],
      [`inflow, outflow, ${unclear}, ${unclear}`]: ["iouu = 120.000 / -9.000 / 7.000 / -7.000"],
      [`inflow, inflow, inflow, ${unclear}`]: ["iiii = -9 / -9 / -9 / 9"],
      [`outflow, outflow, outflow, ${unclear}`]: ["oooo = 9 / 9 / 9 / -9"],
    },
    (examples) =>
      examples.map((example) => {
        const [labels = "", written = ""] = example.split(" = ");

        return signed(labels, written.replaceAll(" / ", " | ")).join(", ");
      })
  );
});

it("keeps unsigned purchases beside rows that say nothing against them", () => {
  const beside = (line: string, label: string): ReadonlyArray<string> =>
    only("direction", { body: [...movements(["9.000"]), line], labels: `o${label}` });

  expectEach({
    note: [beside("05/12/2026;Gracias por su pago;", "u"), ["outflow", missing]],
    noteWithBalance: [
      only("direction", {
        heading: "Fecha;Detalle;Valor;Saldo",
        body: ["01/12/2026;Cafe;9.000;", "05/12/2026;Intereses;;120.000"],
        labels: "ou",
      }),
      ["outflow", missing],
    ],
    balance: [beside("05/12/2026;Saldo;120.000", "u"), ["outflow", unclear]],
    undatedLimit: [beside(";Cupo;5.000.000", "u"), ["outflow", missing]],
    unreadPurchase: [beside("05/12/2026;Taxi;COP 7.000", "o"), ["outflow", missing]],
  });
});

it("takes the sign of an unread or split movement from its amount alone", () => {
  const besideSplit = (
    split: string,
    labels = "oo",
    columns = "Valor neto"
  ): ReadonlyArray<string> =>
    only("direction", { ...withCommas(columns, "Cafe,9000", split), labels });

  expectEach({
    negativeBalance: [
      only("direction", {
        heading: "Fecha;Detalle;Valor;Saldo",
        body: ["01/12/2026;Cafe;9.000;-100", "01/12/2026;Nomina;COP 2.400.000;-100"],
        labels: "oi",
      }),
      [unclear, missing],
    ],
    contrary: [besideSplit("Nomina,2,400,000", "oi"), [unclear, malformed]],
    positive: [besideSplit("CRA 7, Bogota,9000"), ["outflow", malformed]],
    negative: [besideSplit("CRA 7, Bogota,-9000"), [unclear, malformed]],
    afterNumber: [besideSplit("CRA 7, 45,-9000"), [unclear, malformed]],
    afterLetters: [besideSplit("CRA 7,45B,-9000"), [unclear, malformed]],
    withCode: [besideSplit("CRA 7, Bogota,COP -9000"), [unclear, malformed]],
    range: [signed("oi", "-9 | 100-200"), ["outflow", missing]],
    beforeNote: [besideSplit("Cafe,- 9000,x,y", "oo", "Valor,Nota"), [unclear, malformed]],
    spacedFile: [besideSplit("Cafe, -9000, x, y", "oo", " Valor, Nota"), [unclear, malformed]],
  });
});

it("gives each marker the meaning of its labels", () => {
  const marked = (labels: string, written: string): ReadonlyArray<string> =>
    only("direction", {
      heading: "Fecha;Detalle;Valor;Tipo",
      type: 3,
      body: movements(list(written)),
      labels,
    });

  const known = "9;D | 9; c  | ".repeat(9);
  const withoutAmount = `${";E | ".repeat(19)}9;E`;
  const bothKept = [unclear, unclear, "outflow", "inflow"];

  expectEach({
    pastSample: [
      marked("oi".repeat(9), `${known}9;x | 9;d | 9;C | -9;D | 9;X`).slice(sampledRows),
      ["outflow", "inflow", unclear, unclear],
    ],
    bothWays: [marked("oioi", "9;D | 9;D | 9;E | 9;C"), bothKept],
    onceUnclear: [marked("ouoi", "9;D | 9;D | 9;E | 9;C"), bothKept],
    unreadUnclear: [marked("ouoi", "9;D | COP 7; D | 9;E | 9;C"), bothKept.with(1, missing)],
    misaligned: [marked("oioi", "9;D | x;9;D | 9;E | 9;C"), bothKept.with(1, malformed)],
    blank: [marked("oo", "9; | 9;D"), [unclear, "outflow"]],
    withoutAmount: [marked("ou", "9;D | ;D"), ["outflow", missing]],
    zero: [marked("oi", "9;D | 0,00;D"), ["outflow", missing]],
    onlyWithoutAmount: [marked("i".repeat(19), withoutAmount).slice(19), [unclear]],
  });
});

const separate = (labels: string, written: string): ReadonlyArray<string> =>
  only("direction", {
    heading: "Fecha;Detalle;Debito;Credito",
    amount: null,
    debit: 2,
    credit: 3,
    body: movements(list(written)),
    labels,
  });

it("takes the direction from separate debit and credit columns", () => {
  expectEach({
    either: [
      separate("oiiiiii", "9; | ;9 | -;9 | $ -;9 | 0,00;9 | —;9 | $-;9"),
      ["outflow", ...times(6, "inflow")],
    ],
    unusable: [separate("oooi", "9; | 9;7 | ; | ;-9"), ["outflow", missing, missing, unclear]],
    negativeDebits: [separate("ooi", "-9; | -7; | ;9"), ["outflow", "outflow", "inflow"]],
    mixedDebits: [separate("ooi", "9; | -7; | ;9"), ["outflow", unclear, "inflow"]],
  });
});

it("trusts separate columns only as far as the labels agree with them", () => {
  const afterDebits = (label: string): ReadonlyArray<string> =>
    separate(label.repeat(sampledRows), `${"9; | ".repeat(sampledRows)}9; | ;9`).slice(sampledRows);

  expectEach({
    creditContradicted: [separate("oo", "9; | ;9"), ["outflow", unclear]],
    debitContradicted: [separate("ii", "9; | ;9"), [unclear, "inflow"]],
    bothContradicted: [separate("io", "9; | ;9"), times(2, unclear)],
    noneAgrees: [afterDebits("i"), times(2, unclear)],
    oneAgrees: [afterDebits("o"), ["outflow", "inflow"]],
    outvoted: [separate("ioooooo", "9; | ".repeat(7)), [unclear, ...times(6, "outflow")]],
    unreadAgainst: [separate("oii", "9; | COP 9; | ;9"), [unclear, missing, "inflow"]],
    unreadCredit: [separate("ooi", "9; | 0,00;COP 7 | ;9"), ["outflow", missing, unclear]],
    splitCredit: [separate("ooi", "9; | ;9;;x | ;9"), ["outflow", malformed, unclear]],
    bothFilled: [separate("oii", "9; | 9;7 | ;9"), ["outflow", missing, "inflow"]],
    unreadAgrees: [
      separate("o".repeat(19), `${"COP 9; | ".repeat(19)};9`).slice(sampledRows),
      ["inflow"],
    ],
  });
});

it("reviews a balance or a total although its sign was learned", () => {
  const balances = list(`
    Saldo | Saldos | SALDO FINAL | Nuevo  saldo | Su saldo a la fecha | Total | Totales | Subtotal
    Total : | Total: 3 | Total de abonos | Total debito | Total débitos | Total creditos
    Total crédito | Total retiros | Total abono | Total cargo | Total compras | Total movimiento
    Disponible | Disponible: | DISPONIBLE INICIAL | Disponible final | Opening balance
    Closing  balance | Disponible  final | Disponible : | Total  de abonos | Total retiro
    Total compra | Total movimientos | Cupo | CUPO DISPONIBLE | Cupo  total : | Cupo utilizado:
  `);

  const purchases = list(`
    Cafe | Pago saldo tarjeta | Disponible Cafe | Total Fitness | Gran total de cosas | Balance bikes
    Tienda Disponible | Gimnasio Closing Balance | Cupon Exito | Pago cupo rotativo | Cupo Brilla
    Recarga cupo
  `);

  expectOutcomes(
    { [unclear]: [...balances, " Previous balance "], outflow: purchases },
    (examples) => {
      const body = pastSample("Cafe", ...examples).map((name) => `01/12/2026;${name};-9.000`);

      return only("direction", { body }).slice(sampledRows);
    }
  );
  expect(
    only("direction", { body: [purchase, "01/12/2026;Saldo;9.000"], labels: "oi" })
  ).toStrictEqual(["outflow", unclear]);
});

it("reads the known header without the model", () => {
  const known = (...body: ReadonlyArray<string>): ReadonlyArray<string> =>
    readUnmapped({ heading: " Fecha;VALOR;moneda ;Contraparte", body }).map((row) => summary(row));

  expectEach({
    named: [
      known("2026-12-01;-9000;COP;Cafe", "2026-12-04;7000;;Cafe", "21/04/26;-9000;COP;Cafe"),
      [recorded, noCurrency, missing],
    ],
    unnamed: [
      known("2026-12-01;-9000;;Cafe", "2026-12-04;7000;;Cafe"),
      [recorded, "inflow 7000 COP 2026-12-04"],
    ],
  });
});

it("samples the first 20 rows of any table but the known one", () => {
  const body = Array.from({ length: 20 }, (_, index) => `${index}`);

  const sample = (heading: string): ReadonlyArray<ReadonlyArray<string>> =>
    Option.getOrElse(statementSample(sheetOf({ heading, body })), () => []);

  expect([
    sample("fecha;valor;moneda;contraparte"),
    sample("fecha;valor;moneda;contraparte;saldo").length,
    sample("fecha;valor;moneda").length,
    sample("fecha;valor;moneda;detalle"),
  ]).toStrictEqual([
    [],
    20,
    20,
    [["fecha", "valor", "moneda", "detalle"], ...body.slice(0, 19).map((field) => [field])],
  ]);
});

it("reviews every row of a file without a usable description", () => {
  const body = [purchase, "Gracias"];
  const separated = { amount: null, debit: 1, credit: 2 };
  const columns = list("date | description | amount | type | currency");

  const layouts = [
    { isStatement: false },
    { header: null },
    { header: 1 },
    { header: 3 },
    { date: null },
    { description: 9 },
    { amount: null },
    { ...separated, credit: null },
    { ...separated, debit: null },
    { ...separated, credit: 1 },
    ...[-1, 3].flatMap((at) => [
      ...columns.map((column) => ({ [column]: at })),
      { ...separated, debit: at },
      { ...separated, credit: at },
    ]),
  ];

  expect(readUnmapped({ body }).map((row) => summary(row))).toStrictEqual(times(2, unavailable));
  expectOutcomes(
    { [`${unavailable}, ${unavailable}`]: layouts.map((layout) => JSON.stringify(layout)) },
    () => layouts.map((layout) => summaries({ body, ...layout }).join(", "))
  );
});

it("reads a header in the last sampled row and none after it", () => {
  const under = (titles: number): ReadonlyArray<string> =>
    summaries({ titles: times(titles, "Banco"), body: pastSample(purchase) }).slice(-1);

  expect([under(19), under(20)]).toStrictEqual([[unclear], [unavailable]]);
});

it("leaves out the first row of an unmapped file only when it holds no digit", () => {
  const lines = (heading: string): ReadonlyArray<number> =>
    readUnmapped({ heading, body: ["Gracias"] }).map(({ recordNumber }) => recordNumber);

  expect([lines("Cuenta;Ana"), lines("Cuenta;123")]).toStrictEqual([[2], [1, 2]]);
});

const above = (titles: ReadonlyArray<string>, table: Table = {}): ReadonlyArray<string> =>
  read({ titles, ...table })
    .slice(0, -1)
    .map((row) => `${titles[row.recordNumber - 1] ?? ""} = ${summary(row)}`);

it("reviews movements above the header and gives no row for anything else there", () => {
  const possible = list(`
    01/12/2026;Cafe;-9.000 = ${malformed} | 20261214 10:15;Taxi;-9.000 = ${malformed}
    01/12/2026;CORTE DE CABELLO;-45.000 = ${malformed} | 01/12/2026;Cafe;9.000 DB = ${missing}
    2026-12-01T03:15:00Z;Cafe;-9.000 = ${missing} | 14/12/19;Taxi;-9.000 = ${missing}
    Corteza;30/11/2026;-9.000 = ${missing} | 01/12/2026;Cafe;9000.50 = ${missing}
  `);

  const repeated = [purchase, "Fecha;Detalle;Valor", purchase];
  const titles = possible.map((example) => example.split(" = ")[0] ?? "");

  const others = list(`
    Banco;; | Desde 01/12/2026 | 30/11/2026;Corte;
    Fecha de corte;30/11/2026;Cupo;5.000.000 | Vencimiento;30/11/2026;5.000.000
    ; ; Pago mínimo;30/11/2026;5.000.000 | 1 dic-31/12
  `);

  expectEach({
    firstColumn: [above([...others, ...titles]), possible],
    secondColumn: [
      above(["PAGO TOTAL TARJETA;14/12/2026;-45.000,00", "Corte;Cupo;-9.000"], {
        heading: "Detalle;Fecha;Valor",
        date: 1,
        description: 0,
        body: ["Cafe;01/12/2026;-9.000"],
      }),
      [`PAGO TOTAL TARJETA;14/12/2026;-45.000,00 = ${malformed}`],
    ],
    repeatedHeader: [summaries({ body: repeated }), [recorded, recorded]],
    emptyTable: [summaries({ titles: ["01/12/2026;Cafe;-9000"], body: [] }), [unclear]],
  });
});

it("reads each sheet by its own layout and keeps headings only when all agree", () => {
  const plain = mapped({});
  const swapped = { amount: 0, date: 1, description: null };
  const other = mapped({ heading: "Valor;Fecha", body: ["7.000;04/12/2026"], ...swapped });
  const longer = mapped({ heading: "Fecha;Detalle;Valor;" });
  const { headers, rows } = readStatement({ sheets: [plain, plain, other], ...context });

  expect(rows.map((row) => summary(row))).toStrictEqual([
    recorded,
    recorded,
    "outflow 7000 COP 2026-12-04",
  ]);
  expect([
    headers,
    readStatement({ sheets: [plain, longer], ...context }).headers,
    readStatement({ sheets: [longer, plain], ...context }).headers,
    readStatement({ sheets: [plain, plain], ...context }).headers,
    readStatement({ sheets: [mapped({ titles: ["Banco"], body: [] })], ...context }).headers,
    readStatement({ sheets: [unmapped({ body: [] })], ...context }).headers,
  ]).toStrictEqual([[], [], [], ...times(3, ["Fecha", "Detalle", "Valor"])]);
});

it("leaves out a summary sheet beside a mapped statement except its possible movements", () => {
  const possible = list(`
    14/12/2026;Nomina;20150000 COP | 14/12/2026;Nomina;20500000 CR
    20500000;Nomina;14/12/2026 | Nomina;14 dic;45.000 | 14/12/2026 Nomina 45.000
    14 dic Nomina 45.000 | lun 14/12/2026;Taxi;9.000 CR | 14 dic 2019;Taxi;-9.000
    14/12/2026;Nomina;20500000 | 14/12/2026 Nomina 45.000;; | Nomina; 14/12/2026;45.000
    14/12;Nomina;45.000 | 14/12 Nomina 45.000 | dic 14;Nomina;45.000 | diciembre 14;Nomina;45.000
    14/12/2026;Nomina;45.000 10:30 | 14/dic/2026;Taxi;9.000 | 14-dic-2026 Taxi 9.000
    14-dic-45.000 | 14 dic-45 Taxi | 14/12/2026;Cuota;1:6
  `);

  const others = list(`
    Cliente;Ana | Cuenta;123 | Corte;20261231 | Desde;01/12/2026;31/12/2026
    14/12/2026;Generado;10:30 | 14 de diciembre de 2026;Generado;
    14/dic/2026;Generado; | 14-dic-2026 Generado | Desde;01-dic.-2026;31/diciembre/2026
    14 dic 2026 Generado | 14 dic.2026;Generado; | Ref20261214;Ana;45.000 | 14/12,500;Ana;45.000
  `);

  const table = { heading: "Resumen;Banco", body: [...others, ...possible], isStatement: false };

  const kept = (
    ...sheets: readonly [SheetReading, ...ReadonlyArray<SheetReading>]
  ): ReadonlyArray<string> =>
    readStatement({ sheets, ...context }).rows.flatMap((row) =>
      summary(row) === unavailable && row.evidence.sourceFormat === "csv"
        ? [row.evidence.rawRecord]
        : []
    );

  const statement = mapped({});
  const unusable = mapped({ ...table, isStatement: true, date: null });

  expectEach({
    besideStatement: [kept(mapped(table), statement), possible],
    alone: [kept(mapped(table)), table.body],
    withoutLayout: [kept(statement, unmapped(table)), table.body],
    unusableLayout: [kept(statement, unusable), table.body],
  });
});

const dated = (...days: ReadonlyArray<string>): Table => ({
  body: days.map((day) => `${day};Cafe;-9.000`),
});

it("lets the dates of the file settle their order", () => {
  const days = (dateOrder: StatementLayout["dateOrder"], written: string): ReadonlyArray<string> =>
    only("day", { ...dated(...list(written)), dateOrder });

  const contradictory = "14/12/2026 | 12/14/2026 | 01/12/2026 | 05/05/2026";

  expectEach({
    overLayout: [days("day-first", "12/14/2026 | 12/01/2026"), ["2026-12-14", "2026-12-01"]],
    open: [days("day-first", contradictory), ["2026-12-14", "2026-12-14", missing, "2026-05-05"]],
    fromLayout: [days("month-first", "04/12/2026"), ["2026-04-12"]],
    unsettled: [days(null, "04/12/2026"), [missing]],
    proven: [days(null, "14/12/2026 | 04/12/2026"), ["2026-12-14", "2026-12-04"]],
    misaligned: [
      only("day", {
        body: ["04/12/2026;Cafe;-9.000", "14/12/2026;Cafe;-9.000;x"],
        dateOrder: null,
      }),
      [missing, malformed],
    ],
  });
});

it("reads the ways in which statements write a day", () => {
  const days = {
    "2026-12-01": list(`
      01 DIC 2026 | 01  DIC 2026 | 01-dic-26 | 1 de diciembre de 2026 | 1 de diciembre del 2026
      Dec 1, 2026 | 01-Dec-2026 | 20261201 | 01/12/2026 10:15 AM | 01/12/2026 10:15:00
      01/12/2026 10:15:00.000 | 01/12/2026 3:15 p. m.
    `),
    "2026-12-04": ["04/12/26", "4-12-26", "04/12/2026 18:42"],
    "2026-09-14": list(`
      14 setiembre 2026 | 14/09/2026 9:05 pm | 14/09/2026 9:05p.m. | 2026.09.14T09:05
    `),
    "2020-09-14": ["14-09-20"],
    "2000-09-14": ["14/09/2000"],
  };

  expectOutcomes(days, inOwnFile("day", dated));
});

it("reads every month in Spanish and in English", () => {
  const names = `
    ene feb mar abr may jun jul ago sep oct nov dic jan feb mar apr may jun jul aug sep oct nov dec
    enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre
    january february march april may june july august september october november december`;

  const written = names
    .trim()
    .split(/\s+/u)
    .map((name, at) => (at < 24 ? `14 ${name}. 2026` : `${name} 14 2026`));

  const months = list("01 | 02 | 03 | 04 | 05 | 06 | 07 | 08 | 09 | 10 | 11 | 12");

  expect(only("day", dated(...written))).toStrictEqual(
    times(4, months).flatMap((year) => year.map((month) => `2026-${month}-14`))
  );
});

it("reviews a date that is impossible, implausible or written in another way", () => {
  const examples = list(`
    31 feb 2026 | 01 xyz 2026 | 01 di 2026 | 20261301 | 2026-12-01T03:15:00Z | 04/12/0026
    04/12/026 | 31/02/2026 | x14 sep 2026 | 14 sep 20261 | x14/09/2026 | 120260914
    202609145 | sep 14, 20261 | 2 sep 14, 2026 | 14/09/1999 | 31/04/2026 | 14/009/2026
    014/09/2026 | 26-12-01 | 26-11-15 | 012/05/2026 | 01/12/2026 10:15 x
    14 sep 10:15 2026
  `);

  expectOutcomes({ [missing]: examples }, inOwnFile("day", dated));
});

it("reads a day in the time zone of the User, unless that zone skipped it", () => {
  const instants = ["America/Bogota", "Pacific/Apia"].map((timeZone) =>
    read(dated("29/12/2011", "30/12/2011"), { timeZone }).map((row) =>
      row.outcome === "accepted" ? DateTime.formatIso(row.extraction.occurredAt) : row.reason
    )
  );

  expect(instants).toStrictEqual([
    ["2011-12-29T05:00:00.000Z", "2011-12-30T05:00:00.000Z"],
    ["2011-12-29T10:00:00.000Z", missing],
  ]);
});

it("reviews a movement after the moment of reading", () => {
  const at = (readAt: string): ReadonlyArray<string> =>
    read({}, { readAt: DateTime.makeUnsafe(readAt) }).map((row) => summary(row));

  expect([at("2026-12-01T05:00:00.000Z"), at("2026-12-01T04:59:59.999Z")]).toStrictEqual([
    [recorded],
    ["canonical-validation-failed"],
  ]);
  expect([
    summaries({ body: ["01/12/2026;Cafe;-9,50"], currencyCode: "JPY" }),
    summaries({ body: [`01/12/2026;${"x".repeat(1000)};-9.000`] }),
  ]).toStrictEqual(times(2, ["canonical-validation-failed"]));
});

it("lets the amounts of the file settle what groups thousands", () => {
  const together = (...written: ReadonlyArray<string>): ReadonlyArray<string> =>
    only("amount", { body: movements(written) });

  expectEach({
    pointAlone: [together("-45.000"), ["45000"]],
    commaAlone: [together("-45,000"), ["45000"]],
    decimalComma: [together("-45.000", "-1250,50"), ["45000", "1250.5"]],
    decimalPoint: [together("-45.000", "-1250.50"), [missing, "1250.5"]],
    either: [together("-45.000", "-45,000"), [missing, missing]],
    pointTwice: [together("-45.000", "-1.234.56"), ["45000", missing]],
    decimalsDisagree: [together("-1250.50", "-1250,50"), ["1250.5", "1250.5"]],
    groupsDisagree: [together("-1.250.000", "-1,250,000"), ["1250000", "1250000"]],
    points: [together("-45,000", "-1.250.000"), [missing, "1250000"]],
  });
});

it("reads only amounts that are written completely", () => {
  const refused = list(`
    -1250,500 | -12.34.567 | -1.234.5 | US$ -45000 | -045 | 1-2 | 45.000,00abc | 45.0000 | x45.000
    (45.000 | --45.000 | 1.234,567,89
  `);

  expectOutcomes(
    {
      "1250.75": ["$ -1.250,75"],
      "1250000": ["-$1 250 000"],
      "45000": list(
        "45.000,00- | $ (45.000) | $(45.000) | ($ 45.000) | ($45.000) | ( 45.000 ) | -  $  45.000"
      ),
      "12.34": ["12.34"],
      ["1".repeat(47)]: [`-${"1".repeat(47)}`],
      [missing]: [...refused, `-${"1".repeat(48)}`],
    },
    inOwnFile("amount", (amount) => ({ body: movements([amount]) }))
  );
});

const underHeading = (name: string): Table => ({ heading: `Fecha;Detalle;${name}` });

const underTitle = (title: string): Table => ({ titles: [title] });

it("reviews amounts that the statement gives in thousands", () => {
  const headings = ["Valor en miles de pesos", "Valor (miles)"];

  const titles = [
    "Cifras en miles de pesos",
    "Valores expresados en miles",
    "Banco;Cifras en miles",
  ];

  const separated = { amount: null, debit: 2, credit: 3, body: movements(["9;", ";9"]) };

  expectOutcomes({ [missing]: headings }, inOwnFile("amount", underHeading));
  expectOutcomes({ [missing]: titles }, inOwnFile("amount", underTitle));
  expect(
    only("amount", { heading: "Fecha;Detalle;Debito (miles);Credito", ...separated, labels: "oi" })
  ).toStrictEqual([missing, missing]);
});

const inCurrency = (table: Table): string => only("currency", table).join(", ");

const withCell = (heading: string, value: string): Table => ({
  heading: `Fecha;Detalle;Valor;${heading}`,
  body: [`${purchase};${value}`],
});

it("says whether the Currency was named or assumed", () => {
  const basis = (table: Table): ReadonlyArray<string> =>
    read(table).map((row) =>
      row.outcome === "accepted"
        ? `${row.extraction.money.currency} ${row.currencyBasis}`
        : row.reason
    );

  expectEach({
    nothing: [basis({}), ["COP default"]],
    layoutSaysPesos: [basis({ currencyCode: "COP" }), ["COP default"]],
    amountHeading: [basis({ heading: "Fecha;Detalle;Valor en pesos" }), ["COP explicit"]],
    currencyColumn: [basis({ ...withCell("Moneda", "COP"), currency: 3 }), ["COP explicit"]],
    blankColumn: [basis({ ...withCell("Moneda", ""), currency: 3 }), ["COP default"]],
    otherHeading: [basis(withCell("Saldo en pesos", "100")), ["COP explicit"]],
    title: [basis({ titles: ["Cuenta en pesos"] }), ["COP explicit"]],
    titleInOneWord: [basis({ titles: ["Peso"] }), ["COP explicit"]],
    label: [basis({ titles: ["Moneda: Legal"] }), ["COP explicit"]],
    section: [basis({ body: [purchase, "MOVIMIENTOS EN PESOS;;"] }), ["COP explicit", missing]],
    layoutSaysDollars: [basis({ currencyCode: "USD" }), ["USD explicit"]],
  });
});

it("uses the Currency of the layout for a blank column, checked against titles and cells", () => {
  const blank = { ...withCell("Moneda", ""), currency: 3 };

  expectEach({
    blankColumn: [inCurrency({ ...blank, currencyCode: "USD" }), "USD"],
    unknownCode: [inCurrency({ ...blank, currencyCode: "pesos" }), noCurrency],
    againstCell: [inCurrency({ ...withCell("Nota", "USD 20"), currencyCode: "COP" }), noCurrency],
    besideSplitRow: [
      inCurrency({ ...blank, body: [`${purchase};`, `${purchase};;x`] }),
      `COP, ${malformed}`,
    ],
    dollarsWithTitle: [inCurrency({ titles: ["Cuenta en dólares"], currencyCode: "USD" }), "USD"],
    dollarsWithUnclearLabel: [
      inCurrency({ titles: ["Moneda;Dollar account"], currencyCode: "USD" }),
      noCurrency,
    ],
  });
});

it("reads the heading of the amount for its Currency", () => {
  const foreign = list(`
    USD | AUD | BOB | en soles | (reales) | en libras | R$ | S/ | en bolívares | Bs | yenes
    U$S | U$ | DLLS | en Dlrs | (U.S.$) | $US | RON | US $ | en dólares
    en pesos dominicanos | (Bs) | (S/.) | libras | bolivianos | en pesos (Chile)
    en moneda extranjera | extranjero | M.E. | moneda | divisa | en bitcoin | UVR | CLPS
    total de las compras del mes R$ | en subcuenta | en cajas
  `).map((name) => `Valor ${name}`);

  const home = list(`
    Valor | Monto | Vlr. movto. | Vlr Tot | Valor M.N. | Valor COL$ | Valor contable | Plata
    Valor compra(s) | Valor en línea | Valor orden servicio | Valor interés mora | Valor mto
    Valor mvt | Valor divisado | Valor minimoneda
  `);

  expectOutcomes({ [noCurrency]: foreign, COP: home }, inOwnFile("currency", underHeading));
});

const innocent = list(`
    RON MEDELLIN VIEJO | SMART FIT ALL | EPS SOS | OFICINA BS AS | 2 LIBRAS CAFE
    MERCADO S/ REF | Cuenta corriente empresas | Extracto en PDF | CASA DE LA MONEDA
    INVERSIONES SEK SAS | Si tiene dudas sobre los movimientos en su cuenta llame al 018000
    Las compras en moneda extranjera se liquidan con la TRM del dia | Tasa EA 25,50%
    Defensor del consumidor KR 7 71-21 | Extracto Q4 2026 | Cuenta Cordoba
    Moneda: COP Oficina: Bogota | Moneda: 170 | Moneda: COP Fecha de corte: 30/11/2026
    Seguro de depositos hasta 50 millones de pesos | Moneda: COP - TRM 4.100
    Cupo total de 5.000.000,00 | Moneda: Legal | Moneda: $ | Moneda: Legal - TRM 4.100
    Moneda: Legal Oficina: Bogota | GUIA MXN123 | Compras en moneda extranjera segun TRM vigente
    TOYS R US | ALMACEN RON VIEJO | DOLAR CITY MEDELLIN | Cuenta Marco Perez | Extracto nuevo
    Cuenta top | Moneda: cop | Moneda: ML | Moneda: Colombiana | Monto: 840
  `);

it("reads the titles above a table for a Currency other than pesos", () => {
  const foreign = list(`
    Account currency: US Dollars | Cuenta en dólares | Valores en pesos mexicanos
    Moneda: PAB | Moneda: 840 | Moneda (S/) | Cuenta en GTQ | Cuenta ahorros HKD
    Amounts in Swiss francs | Valor (€) | Extracto de la cuenta de ahorros en £ No 123
    Cuenta en reais | Cuenta en moneda extranjera | Moneda;840 | Moneda cuenta;Dolar
    Moneda de la cuenta;Dólar USA | Extracto de la cuenta de ahorros en dolares No 123
    Saldo;Q 1.200,00 | Compras en moneda extranjera segun TRM
    Divisa: 840 | Divisa RON | Cuenta RON | Ahorro BOB | Tarjeta BOB | Cuenta en rubles
    Movimientos dólares | Euro | Dollar | Bolívares | Moneda: Internacional
    Moneda: Nacional, extranjera | Moneda; 840;Ana | Moneda; ;840 | Tipo de moneda cuenta: 840
    Codigo de la moneda;840 | Cuenta en shekels | Moneda: 1170 | Moneda: 1701
  `);

  const home = [
    ...innocent,
    ...list("Moneda;Ahorros | Moneda;84012 | Moneda;Pesos corrientes | CASA DE MONEDA BOGOTA;123"),
    ...list("Moneda;Petrodolares | Moneda;Europa | Limon: 840"),
  ];

  expectOutcomes({ [noCurrency]: foreign, COP: home }, inOwnFile("currency", underTitle));
});

it("reads the other headings and cells of a row for a Currency other than pesos", () => {
  const foreign = list(`
    U$ 120,50 | USD120,50 | 120,50USD | RON | 35 RON | $120 PAB | (Bs) 120 | USD
    Compra de ropa en USD 20
  `);

  const home = [...innocent, "Compra de ropas en USD 20", "Compra internacional facturada en USD"];

  expectOutcomes(
    { [noCurrency]: foreign, COP: home },
    inOneFile("currency", { heading: "Fecha;Detalle;Valor;Nota" }, (note) => `${purchase};${note}`)
  );
  expectOutcomes(
    { [noCurrency]: ["Saldo USD", "amount_usd", "SaldoUSD", "Saldo RON"] },
    inOwnFile("currency", (name) => withCell(name, ""))
  );
  expect([
    inCurrency({ body: ["01/12/2026;Recarga USD 20;-9.000"] }),
    inCurrency(withCell("Nota", `USD 20${" ".repeat(20)}`)),
  ]).toStrictEqual(["COP", noCurrency]);
});

it("reads a Currency column cell by cell", () => {
  const column = { heading: "Fecha;Detalle;Valor;Moneda", currency: 3 };

  const unnamed = list(`
    Pesosmex | Megapesos | Petrodolares | Dolarusa | Pesos nacionales | Pesos digitales | S
  `);

  expect(inCurrency({ ...withCell("", "USD"), currency: 3 })).toBe("USD");
  expectOutcomes(
    {
      USD: [
        "USD.",
        "USD - Dolar",
        "US Dollar",
        "Dólares",
        "Dólares americanos",
        "Dólar americano",
        "Dólar de Estados Unidos",
      ],
      PEN: ["Soles", "PEN - Sol peruano"],
      EUR: ["eur"],
      TTD: ["Dólar de Trinidad"],
      CAD: ["Dólar canadiense"],
      CVE: ["Escudo de Cabo Verde"],
      COP: ["Pesos colombianos"],
      [noCurrency]: ["Bs", "840", "ME", "$", "", "COP/USD", "COP/BTC", ...unnamed],
    },
    inOneFile("currency", column, (name) => `${purchase};${name}`)
  );
});

it("reviews every row of a table that has a section in dollars", () => {
  const around = (section: string, heading = "Fecha;Detalle;Valor"): ReadonlyArray<string> =>
    only("currency", { heading, body: [purchase, section, purchase] });

  expect([
    around("COMPRAS EN DOLARES;;"),
    around("COMPRAS EN DOLARES;;", "Fecha;Detalle;Valor en pesos"),
    around("Fecha;Detalle;Valor USD"),
  ]).toStrictEqual(times(3, [noCurrency, missing, noCurrency]));
});

it("puts the heading of the amount before titles, cells and the Currency column", () => {
  const under = (heading: string, table: Table): string =>
    inCurrency({ heading: `Fecha;Detalle;${heading}`, ...table });

  const column = (heading: string, name: string): string =>
    under(`${heading};Moneda`, { body: [`${purchase};${name}`], currency: 3 });

  const separated = (name: string, table: Table): string =>
    under("Debito en pesos;Credito;Moneda", {
      amount: null,
      debit: 2,
      credit: 3,
      body: [`01/12/2026;Cafe;9.000;;${name}`],
      ...table,
    });

  expectEach({
    sheetName: [inCurrency({ sheetName: "Dolares" }), noCurrency],
    twoTitles: [inCurrency({ titles: ["Cuenta en pesos", "Tarjeta en dolares"] }), noCurrency],
    dollarsOverTitle: [under("Valor USD", { titles: ["Cuenta en pesos"] }), noCurrency],
    pesosOverTitle: [under("Valor COP", { titles: ["Cuenta en dolares"] }), "COP"],
    pesosOverCell: [under("Valor COP;Nota", { body: [`${purchase};USD 20`] }), "COP"],
    pesosInWords: [under("Valor en peso", { titles: ["Cuenta en dolares"] }), "COP"],
    pesosTwice: [under("Valor COP;Total en pesos", { body: [`${purchase};100`] }), "COP"],
    eitherUnderTitle: [under("Valor (COP/USD)", { titles: ["Cuenta en dolares"] }), noCurrency],
    onlyDebits: [separated("", { titles: ["Cuenta en dolares"] }), noCurrency],
    contradictedDebits: [separated("USD", { currency: 4 }), noCurrency],
    dollarsInPesos: [column("Valor COP", "USD"), noCurrency],
    pesosInDollars: [column("Valor USD", "COP"), noCurrency],
    eitherPesos: [column("Valor (COP/USD)", "COP"), "COP"],
    eitherDollars: [column("Valor (COP/USD)", "USD"), "USD"],
  });
});

const besideColumn = (example: string): string => {
  const [headings = "", ...cells] = example.split(" = ");

  return only("currency", {
    heading: `Fecha;Detalle;${headings}`,
    currency: headings.split(";").length + 1,
    body: cells.map((written) => `01/12/2026;Cafe;-9.000;${written}`),
  }).join(", ");
};

it("believes a foreign Currency column only when no other amount may own it", () => {
  const doubted = list(`
    Valor;Moneda origen = USD | Valor;Valor original;Moneda = 120;USD
    Valor;Valor moneda origen;Moneda = 120;USD | Valor cargado;Valor transaccion;Moneda = 120;USD
    VALOR_COBRADO;VALOR_TRANSACCION;Moneda = 120;USD | Total cobrado;Total compra;Moneda = 120;USD
    Cargo;Compra;Moneda = 120;USD | Cargo;Compra;Moneda = 120,00 DB;USD
    Cargo;Compra;Moneda = 120,0000;USD | Cargo;Compra;Moneda = Cargo COP 36.000;USD
    Valor;Valor original;Moneda = 120,00 DB;USD | Valor;Valor original;Moneda = 120,0000;USD
    Valor;Valor original;Moneda = N/A;USD | Valor;Valor original;Moneda = ;USD
    Valor;Valor original;Moneda = TRM 4.100,1234;USD
    Valor;Valor original;Moneda = Valor cuota 36.000;USD | Valor;Moneda destino = USD
    Valor;Moneda hotel = USD
  `);

  const believed = list(`
    Valor;Fecha valor;Moneda = 02/12/2026;USD | Valor;Saldo;Moneda = 120,50;USD
    Valor;Cuenta origen;Moneda = 123456;USD | Valor;Tasa;Moneda = 25,50%;USD
    Valor;Cuotas;Moneda = 12;USD | Cargo;Compra;Moneda = ;USD
    Valor original;Saldo;Moneda original = 120,50;USD | Valor;Fecha valor;Moneda = 20261202;USD
    Valor original;Comercio original;Moneda original = Cafe;USD
    Cargo;Comercio;Moneda = Exito 80 Bogota;USD
  `);

  const mixed = ["Valor;Moneda origen = USD = COP", "Cargo;Compra;Moneda = 120;USD = 120;COP"];

  expectOutcomes(
    { [noCurrency]: doubted, USD: believed, [`${noCurrency}, COP`]: mixed },
    (examples) => examples.map((example) => besideColumn(example))
  );
  expect([
    inCurrency({
      heading: "Fecha;Comercio original;Valor;Moneda",
      currency: 3,
      body: [`${purchase};USD`],
    }),
    inCurrency({
      heading: "Fecha;Detalle;Valor;Tipo;Moneda",
      type: 3,
      currency: 4,
      body: [`${purchase};1;USD`],
    }),
    inCurrency({
      heading: "Fecha;Detalle;Debito original;Credito;Valor original;Moneda",
      amount: null,
      debit: 2,
      credit: 3,
      currency: 5,
      body: ["01/12/2026;Cafe;9.000;;;USD"],
    }),
  ]).toStrictEqual(["USD", "USD", "USD"]);
});

it("tells by its heading whether a number beside a Currency column is another amount", () => {
  const amounts = list(`
    Abono | Nomina | Monto cuota | Importe factura | Total factura | Compra tarjeta
    Consumo tarjeta | Cargo tarjeta | Cuota valor
  `);

  const others = list(`
    Fecha | Cuota | Tarjeta | Producto | Referencia | Documento | Factura | Cheque | Numero | Codigo
    Oficina | Sucursal | Cajero | Detalle | Concepto | Nota | Observacion | Comprador documento
    Cuota plusvalor | Fecha de valoracion | Descargo documento
  `);

  expectOutcomes({ [noCurrency]: amounts, USD: others }, (examples) =>
    examples.map((name) => besideColumn(`Valor;${name};Moneda = 12;USD`))
  );
});

it("does not assume pesos when another amount may be the one in pesos", () => {
  const balance = withCell("Saldo en pesos", "100");

  expectEach({
    headedInPesos: [inCurrency(withCell("Valor en pesos", "100")), noCurrency],
    debitsInPesos: [
      inCurrency({
        heading: "Fecha;Detalle;Debito en pesos;Credito;Total en pesos",
        amount: null,
        debit: 2,
        credit: 3,
        body: ["01/12/2026;Cafe;9.000;;100"],
      }),
      "COP",
    ],
    emptyColumn: [besideColumn("Cargo;Compra;Moneda = 120; = ;"), `${noCurrency}, COP`],
    besideLabel: [inCurrency({ ...balance, titles: ["Moneda"] }), "COP"],
    besidePesos: [inCurrency({ ...balance, titles: ["Moneda;Pesos"] }), "COP"],
  });
});

const nine = cell("number", "-9000");

it("reads the number and date cells of a spreadsheet", () => {
  const shown = list("-9 COP | 9 DB | US$ -9 | R$ -9").map((text) =>
    cell("number", "-9000", { shown: text })
  );

  const numbers = list("-1250.55 | -1e21").map((value) => cell("number", value));
  const written = [...numbers, cell("string", "-45.000"), day];
  const percentage = cell("number", "0.255", { shown: "25,50%" });
  const rated = { currency: 4, body: [[day, cafe, nine, percentage, cell("string", "USD")]] };
  const days = [cell("number", "20261214"), cell("number", "46000")];

  const unnamed = { currency: 3, body: [[day, cafe, nine, cell("blank", "")]] };

  const beside = [
    cell("number", "12"),
    cell("number", "12", { formula: "A1" }),
    cell("number", "0"),
    cell("number", "0.255", { shown: "25,50% " }),
    day,
  ].map((other) => [day, cafe, nine, other, cell("string", "USD")]);

  const dollars = [day, cafe, cell("number", "9", { shown: "US$ 9" }), cell("blank", "")];
  const separated = { amount: null, debit: 2, credit: 3, body: [dollars] };

  const paid = (cells: ReadonlyArray<XlsxCellEvidence>): Table => ({
    body: cells.map((amount) => [day, cafe, amount]),
  });

  expectEach({
    shown: [summaries(paid(shown)), [recorded, recorded, noCurrency, noCurrency]],
    numbers: [only("amount", paid(written)), ["1250.55", missing, "45000", missing]],
    blankCurrency: [[inCurrency({ ...withCell("Moneda", ""), ...unnamed })], ["COP"]],
    besideRate: [[inCurrency({ ...withCell("Tasa;Moneda", ""), ...rated })], ["USD"]],
    besideAmount: [
      only("currency", { heading: "Fecha;Detalle;Cargo;Compra;Moneda", currency: 4, body: beside }),
      [noCurrency, noCurrency, "USD", "USD", "USD"],
    ],
    shownDebit: [[inCurrency({ ...withCell("Credito", ""), ...separated })], [noCurrency]],
    shortRow: [summaries({ body: [[day, cafe]] }), [missing]],
    days: [only("day", { body: days.map((on) => [on, cafe, nine]) }), ["2026-12-14", missing]],
  });
});

it("reviews a formula, boolean or error in a mapped cell", () => {
  const formula = "A1";
  const marker = cell("string", "D");

  const cells = [
    [day, cafe, nine, marker],
    [day, cafe, cell("number", "-9000", { formula }), marker],
    [cell("date", "2026-12-01", { formula }), cafe, nine, marker],
    [day, cell("string", "Cafe", { formula }), nine, marker],
    [day, cafe, nine, cell("string", "D", { formula })],
    [day, cafe, cell("boolean", "1"), marker],
    [day, cafe, cell("error", "#REF!"), marker],
  ];

  expect(summaries({ heading: "Fecha;Detalle;Valor;Tipo", type: 3, body: cells })).toStrictEqual([
    recorded,
    ...times(6, malformed),
  ]);
});

it("reviews a date cell that may swap day and month where other days are text", () => {
  const cells = ["2026-12-12", "2026-12-13"].map((iso) => [cell("date", iso), cafe, nine]);
  const text = [cell("string", "14/12/2026"), cafe, nine];

  expectEach({
    alone: [only("day", { body: cells }), ["2026-12-12", "2026-12-13"]],
    besideText: [only("day", { body: [...cells, text] }), [missing, "2026-12-13", "2026-12-14"]],
  });
});

it("keeps what a row in review says and every fact that could be read", () => {
  const line = "01/12/2026; Cafe ;-1.250,50;USD 20";

  const [, first, ...others] = read({
    heading: "Fecha;Detalle;Valor;Nota",
    body: [purchase, line, "01/12/2026;Taxi;s/n;", ";;-1.250,50;", "01/12/2026;Taxi;-9.000;;x"],
  });

  const place = { recordNumber: 3, startLine: 3, endLine: 3 };

  const draft = {
    amount: "1250.50",
    currency: Option.none(),
    direction: Option.some("outflow"),
    counterparty: "Cafe",
    occurredAt: "2026-12-01T05:00:00.000Z",
    categoryId: Option.none(),
    userProvidedFields: [],
  };

  const inPesos = { currency: Option.some("COP") };

  expect(first).toStrictEqual({
    outcome: "needs-review",
    recordNumber: 3,
    evidence: { sourceFormat: "csv", ...place, rawRecord: line, fields: line.split(";") },
    reason: noCurrency,
    issues: [{ path: "", message: "The row has no recognized Currency." }],
    suggestions: Option.some(draft),
  });
  expect(
    others.flatMap((row) => (row.outcome === "accepted" ? [] : Option.toArray(row.suggestions)))
  ).toStrictEqual([
    { ...draft, ...inPesos, amount: "", direction: Option.none(), counterparty: "Taxi" },
    { ...draft, ...inPesos, amount: "1250.5", counterparty: "", occurredAt: "" },
    { ...draft, amount: "", direction: Option.none(), counterparty: "", occurredAt: "" },
  ]);
});

it("says in one sentence why a row is in review", () => {
  const messages = (table: Table): ReadonlyArray<string> =>
    read(table).flatMap((row) =>
      row.outcome === "accepted" ? [] : row.issues.map(({ path, message }) => path + message)
    );

  const body = list(`
    ;Cafe;-9.000 | 01/12/2026;Cafe; | 01/12/2026;Cafe;7.000 | 01/12/2026;Saldo;-9.000
    01/12/2026;Cafe;-9.000;x | 01/01/2027;Cafe;-9.000 | 01/12/2026;Cafe;-9.000
  `);

  expect([
    ...messages({ titles: [purchase], body, labels: "oouooou" }),
    ...messages({ body: [[day, cafe, cell("error", "#REF!")]] }),
    ...messages({ body: [purchase], date: null }),
  ]).toStrictEqual([
    ...list(`
      The row is above the statement's header. | The row is missing a valid date.
      The row is missing a valid amount. | The row does not say whether money came in or went out.
      The row may be a balance or a total.
      The row's cells do not line up with the statement's columns.
      The row's facts failed canonical Transaction validation. | The row may be a balance or a total.
      A mapped cell is a formula, boolean, or spreadsheet error. | Statement mapping is unavailable.
    `),
  ]);
});

it("reads a long title and a long heading in time that grows with the size of the file", () => {
  const title = `Moneda: ${"mov ".repeat(4000)}${" ".repeat(104_000)}x:x`;
  const heading = `Fecha;Detalle;Cargo;${"á".repeat(480_000)};Moneda`;

  expect(inCurrency({ titles: [title] })).toBe(noCurrency);
  expect(summaries({ heading, currency: 4, body: times(1500, purchase) })).toStrictEqual(
    times(1500, recorded)
  );
});

it("records a movement without Counterparty when the statement does not describe it", () => {
  const names = (table: Table): ReadonlyArray<string> =>
    read({ body: ["01/12/2026; Cafe ;-9.000", "01/12/2026; ;-9.000"], ...table }).map((row) =>
      row.outcome === "accepted"
        ? Option.getOrElse(row.extraction.counterparty, () => "none")
        : row.reason
    );

  expect([names({}), names({ description: null })]).toStrictEqual([
    ["Cafe", "none"],
    ["none", "none"],
  ]);
});
