import { DateTime, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { CapturedInterpretationContext } from "~/interpretation-evidence/model.pure";
import { type EmailDocument, parseEmailDocument } from "./document";
import {
  type AmountStyle,
  decodeAccountHints,
  findCounterparty,
  findField,
  makeInterpretation,
  parseAmount,
  resolveCurrency,
} from "./format-support";

const tableOf = (rows: string): EmailDocument =>
  Option.getOrThrow(parseEmailDocument(`<table>${rows}</table>`));

const currencyDefault = { currency: "COP", basis: "format-cop-default-v1" } as const;

it.each([
  { rows: "<tr><td>Comercio</td><td> Café  Ñandú </td></tr>", counterparty: "Café Ñandú" },
  { rows: "<tr><td>Comercio:</td><td>Café</td></tr>", counterparty: "none" },
  { rows: "<tr><td>Comercio</td><td></td></tr>", counterparty: "none" },
  { rows: "<tr><td>Comercio</td><td>&nbsp; </td></tr>", counterparty: "none" },
  { rows: "<tr><td>Comercio</td><td>Café</td></tr>".repeat(2), counterparty: "none" },
])("finds the Counterparty $counterparty in $rows", ({ rows, counterparty }) => {
  const document = tableOf(rows);

  expect(Option.getOrElse(findCounterparty(document, ["comercio"]), () => "none")).toBe(
    counterparty
  );
  expect(Option.getOrElse(findField(document, ["comercio"]), () => "none")).toBe(
    counterparty.toLowerCase()
  );
});

it.each<readonly [AmountStyle, string, string]>([
  ["comma-grouped", "1,234", "1234"],
  ["comma-grouped", "1,234,567", "1234567"],
  ["comma-grouped", "1234", "1234"],
  ["comma-grouped", "0", "0"],
  ["comma-grouped", "1,234.50", "none"],
  ["comma-grouped", "1.234", "none"],
  ["comma-grouped", "12,34", "none"],
  ["comma-grouped", "01", "none"],
  ["comma-grouped-decimal", "1,234.50", "1234.50"],
  ["comma-grouped-decimal", "1234.5", "1234.5"],
  ["comma-grouped-decimal", "1.234", "none"],
  ["comma-grouped-decimal", "01", "none"],
  ["dot-grouped", "1.234", "1234"],
  ["dot-grouped", "1.234.567", "1234567"],
  ["dot-grouped", "1,234", "none"],
  ["dot-grouped", "1.23", "none"],
  ["dot-grouped", "01", "none"],
])("reads the %s amount %s as %s", (style, value, amount) => {
  expect(Option.getOrElse(parseAmount(value, style), () => "none")).toBe(amount);
});

const currencyRow = (value: string): string => `<tr><td>Moneda:</td><td>${value}</td></tr>`;

const explicitDollars = { currency: "USD", basis: "explicit", numericText: "1" };

it.each([
  { amountText: "$1", rows: "", evidence: { ...currencyDefault, numericText: "1" } },
  { amountText: "usd $1", rows: "", evidence: explicitDollars },
  { amountText: "USD 1", rows: currencyRow("usd"), evidence: explicitDollars },
  { amountText: "ABC 1", rows: "", evidence: null },
  { amountText: "USD COP 1", rows: "", evidence: null },
  { amountText: "USD 1", rows: currencyRow("COP"), evidence: null },
  { amountText: "€1", rows: "", evidence: null },
  { amountText: "$1", rows: currencyRow(""), evidence: null },
  { amountText: "$1", rows: currencyRow("US$"), evidence: null },
])("resolves the Currency of $amountText beside '$rows'", ({ amountText, rows, evidence }) => {
  expect(
    Option.getOrNull(
      resolveCurrency({ document: tableOf(rows), amountText, defaultRule: currencyDefault })
    )
  ).toStrictEqual(evidence);
});

const context = Schema.decodeSync(CapturedInterpretationContext)({
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
});

it.each([
  ["2026/01/15", "10:15", "2026-01-15T15:15:00.000Z"],
  ["2026/01/15", "23:59:58", "2026-01-16T04:59:58.000Z"],
  ["hoy", "10:15", "none"],
  ["2026/01/15", "tarde", "none"],
  ["2026-01-15", "10:15", "none"],
  ["2026/02/29", "10:15", "none"],
  ["2026/13/01", "10:15", "none"],
  ["2026/01/15", "24:00", "none"],
  ["2026/01/15", "10:60", "none"],
])("reads the local date %s with the time %s as %s", (dateText, timeText, instant) => {
  const interpretation = makeInterpretation({
    document: tableOf(""),
    amountText: "$1",
    amountStyle: "comma-grouped",
    dateText,
    timeText,
    dateStyle: "slash",
    context,
    accountHints: Option.getOrThrow(decodeAccountHints({})),
    counterparty: Option.none(),
    currencyDefault,
  });

  expect(
    Option.match(interpretation, {
      onNone: () => "none",
      onSome: ({ occurredAt }) => DateTime.formatIso(occurredAt),
    })
  ).toBe(instant);
});

it("takes exactly four digits as a card hint", () => {
  const accepted = ["0056", "056", "00056", "005x"].map((cardLastFour) =>
    Option.isSome(decodeAccountHints({ cardLastFour }))
  );

  expect(accepted).toStrictEqual([true, false, false, false]);
});

it.each([
  { markup: "<tr><th>Valor</th><td>1</td></tr>", fields: [["Valor", "1"]] },
  { markup: "<tr><td>Valor</td></tr>", fields: [] },
  { markup: "<tr><td>Valor</td><td>1</td><td>2</td></tr>", fields: [] },
  { markup: "<tr hidden><td>Valor</td><td>1</td></tr>", fields: [] },
  {
    markup: "<tr><td>A<table><tr><td>B</td><td>1</td></tr></table></td></tr>",
    fields: [["B", "1"]],
  },
  {
    markup:
      "<tr><td>Valor<!-- x --><script>x</script><style>x</style></td><td>1<title>x</title><link title='x'><i hidden>2</i><b style='visibility:hidden'>3</b></td></tr>",
    fields: [["Valor", "1"]],
  },
])("makes fields of the visible direct cells of $markup", ({ markup, fields }) => {
  expect(
    tableOf(markup).rows.map(({ label, value }) => [label.readable, value.readable])
  ).toStrictEqual(fields);
});
