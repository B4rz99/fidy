import { Array as Arr, BigDecimal, DateTime, Option, Predicate, Schema } from "effect";
import { assert, expect, it } from "vitest";
import { CapturedInterpretationContext } from "~/interpretation-evidence/model.pure";
import { AccountHints } from "~/transactions/model.pure";
import { NotificationEmailInterpretation } from "./declarations";
import { readModelSafeText } from "./model.pure";
import { readNotificationEmail } from "./operations";

type Change = readonly [from: string, to: string];

const formats = new URL("./internal/email-interpretation/formats/", import.meta.url);

const folders = [...new Bun.Glob("*").scanSync({ cwd: formats.pathname, onlyFiles: false })];

const readFixtures = (extension: string): Promise<ReadonlyArray<string>> =>
  Promise.all(
    folders.map((folder) =>
      Bun.file(new URL(`${folder}/fixtures/positive.synthetic.${extension}`, formats)).text()
    )
  );

const emails = await readFixtures("html");

const ExpectedReading = Schema.Record(Schema.String, Schema.Json).pipe(Schema.fromJsonString);

const readings = (await readFixtures("expected.json")).map((text) =>
  Schema.decodeSync(ExpectedReading)(text)
);

const fixtures = Arr.zipWith(Arr.zip(folders, emails), readings, ([folder, html], expected) => ({
  folder,
  html,
  expected,
}));

const htmlOf = (folder: string): string => {
  const fixture = fixtures.find((candidate) => candidate.folder === folder);
  assert(fixture !== undefined, `no format folder ${folder}`);

  return fixture.html;
};

const bbvaCard = htmlOf("bbva-card-purchase");

const pse = htmlOf("bbva-pse");

const davibank = htmlOf("davibank-card");

const rappicard = htmlOf("rappicard-purchase");

const change = (html: string, [from, to]: Change): string => {
  assert(html.split(from).length === 2, `the fixture must hold "${from}" exactly once`);

  return html.replace(from, () => to);
};

const append = (html: string, extra: string): string =>
  change(html, ["</body>", `${extra}</body>`]);

const row = (label: string, value: string): string =>
  `<table><tr><td>${label}</td><td>${value}</td></tr></table>`;

const context = Schema.decodeSync(CapturedInterpretationContext)({
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
});

const receivedAt = DateTime.makeUnsafe("2026-12-31T23:00:00Z");

type Email = Parameters<typeof readNotificationEmail>[0]["email"];

const interpret = (html: string, parts: Partial<Email> = {}): NotificationEmailInterpretation =>
  readNotificationEmail({
    email: {
      subject: Option.none(),
      text: Option.none(),
      html: Option.some(html),
      receivedAt,
      ...parts,
    },
    context,
  });

const summarize = NotificationEmailInterpretation.$match({
  Interpreted: ({ extraction, evidence }) => ({
    formatId: evidence.formatId,
    revision: evidence.revision,
    amount: BigDecimal.format(extraction.money.amount),
    currency: extraction.money.currency,
    basis: evidence.currencyBasis,
    direction: extraction.direction,
    occurredAt: DateTime.formatIso(extraction.occurredAt),
    counterparty: Option.getOrNull(extraction.counterparty),
    accountHints: Schema.encodeSync(AccountHints)(evidence.accountHints),
  }),
  NeedsReview: ({ reason }) => ({ reason }),
  Unrecognized: ({ modelInput }) => ({
    model: readModelSafeText(modelInput.text),
    receivedAt: modelInput.receivedAt,
  }),
});

const read = (...input: Parameters<typeof interpret>): ReturnType<typeof summarize> =>
  summarize(interpret(...input));

const invalid = { reason: "invalid-format" };

const cardPurchase = {
  formatId: "rappicard-purchase",
  revision: "rappicard-purchase-v2",
  amount: "42500",
  currency: "COP",
  basis: "format-cop-default-v1",
  direction: "outflow",
  occurredAt: "2026-01-17T19:30:20.000Z",
  counterparty: "TIENDA FICTICIA",
  accountHints: { cardLastFour: "0034", instrumentLabel: "rappicard" },
};

it.each(fixtures)("reads the $folder email as its expected outflow", ({ html, expected }) => {
  const { basis: _, ...reading } = { basis: "", ...read(html) };

  expect(reading).toStrictEqual({ ...expected, direction: "outflow" });
});

it("says that COP was assumed when a bank writes no Currency", () => {
  expect([bbvaCard, pse, davibank, rappicard].map((html) => read(html))).toMatchObject(
    Array.from({ length: 4 }, () => ({ basis: "format-cop-default-v1" }))
  );
});

it.each([
  { html: change(rappicard, ["$42.500", "USD 42.500"]), currency: "USD" },
  { html: change(rappicard, ["$42.500", "$42.500 COP"]), currency: "COP" },
  { html: append(rappicard, row("Currency", "EUR")), currency: "EUR" },
])("takes a written $currency as explicit", ({ html, currency }) => {
  expect(read(html)).toStrictEqual({ ...cardPurchase, currency, basis: "explicit" });
});

it.each([
  ["two Currencies", change(rappicard, ["$42.500", "USD EUR 42.500"])],
  ["a foreign symbol", change(rappicard, ["$42.500", "€42.500"])],
  ["US$", change(rappicard, ["$42.500", "US$42.500"])],
  ["a Currency in words", change(rappicard, ["$42.500", "42.500 dólares"])],
  ["two Currency rows", append(rappicard, row("Currency", "COP") + row("Moneda", "COP"))],
  ["two amount rows", append(rappicard, row("Monto", "$42.500"))],
])("reviews an email with %s", (_, html) => {
  expect(read(html)).toStrictEqual(invalid);
});

it("does not take another format's words inside a field for a second format", () => {
  expect(read(change(rappicard, ["654321", "pago pse"]))).toStrictEqual(cardPurchase);
});

it.each([
  ["a RappiCard purchase beside a DAVIbank one", append(rappicard, davibank)],
  [
    "a BBVA card purchase with a PSE table",
    append(bbvaCard, row("Tipo de transacción:", "Pago PSE")),
  ],
  ["a PSE payment with a card line", append(pse, "<p>Tarjeta terminada en: *0056</p>")],
])("reviews %s as ambiguous", (_, html) => {
  expect(read(html)).toStrictEqual({ reason: "ambiguous-format" });
});

const cardNumber = "4111 1111 1111 1111";

it("refuses a complete card number in the card field", () => {
  expect(read(change(rappicard, ["*0034", "*4111111111111111"]))).toStrictEqual(invalid);
});

it.each([
  { place: "the authorization", html: change(rappicard, ["654321", "4111-1111-1111-1111"]) },
  { place: "an attribute", html: append(rappicard, `<p title="${cardNumber}">Gracias</p>`) },
  { place: "the subject", html: rappicard, parts: { subject: Option.some(cardNumber) } },
  { place: "the plain part", html: rappicard, parts: { text: Option.some(cardNumber) } },
  {
    place: "the Counterparty",
    html: change(rappicard, ["FICTICIA", "４１１１１１１１１１１１１１１１"]),
    counterparty: "TIENDA [número retirado]",
  },
])("still reads an email with a complete number in $place", ({ html, counterparty, parts }) => {
  expect(read(html, parts)).toStrictEqual({
    ...cardPurchase,
    counterparty: counterparty ?? "TIENDA FICTICIA",
  });
});

it.each([
  "4111111111111111",
  "4111 1111 1111 1111",
  "4111 1111 1111 1111",
  "4111‑1111‑1111‑1111",
  "4111–1111—1111/1111",
  "4111_1111 - 1111 / 1111",
])("sends an unknown email to the model without the number %s", (number) => {
  expect(
    read(`<p>Pagaste con ${number} en <b>Tienda</b></p>`, {
      subject: Option.some(`Aviso ${number}:`),
    })
  ).toStrictEqual({
    model: "Aviso [número retirado]: Pagaste con [número retirado] en Tienda",
    receivedAt,
  });
});

it("redacts the description of a recognized email and keeps its date and time", () => {
  const outcome = interpret(change(davibank, ["Apreciado(a) Cliente:", `Hola ${cardNumber}`]), {
    subject: Option.some(`Compra ${cardNumber}`),
  });

  assert(Predicate.isTagged(outcome, "Interpreted"));
  expect(readModelSafeText(outcome.description)).toBe(
    "Compra [número retirado] Hola [número retirado] DAVIbank te notifica que el día de hoy realizaste con tu tarjeta Visa Oro la siguiente transacción o compra recurrente: Comercio COMERCIO FICTICIO Monto 12,500 Fecha 2026/01/15 Hora 10:15:30"
  );
});

it.each([
  ["an empty HTML part", ""],
  ["a hidden body", "<body hidden>Hola</body>"],
  ["a body that is not displayed", '<body style="color: red; display: none">Hola</body>'],
  ["a body hidden from assistive technology", '<body aria-hidden="true">Hola</body>'],
  ["deeply nested text", `Hola${"<div>".repeat(100)}Hola`],
  ["20,000 nested elements", `Hola${"<div>".repeat(20_000)}`],
])("reviews an email with %s as unsupported content", (_, html) => {
  expect(read(html)).toStrictEqual({ reason: "unsupported-content" });
});

it("reviews an email without any part as unsupported content", () => {
  expect(read("", { html: Option.none() })).toStrictEqual({ reason: "unsupported-content" });
});

const unclosed = Array.from({ length: 100 }, (_, index) => `<b id="${index}">`).join("");

it.each([
  {
    limit: "512 open elements",
    markup: (over: number): string => `<div hidden>${"<div>".repeat(509 + over)}`,
  },
  {
    limit: "4,000 reopened elements",
    markup: (over: number): string =>
      `<div hidden>${unclosed}</div>${"<p hidden>x</p>".repeat(40 + over)}`,
  },
])("accepts hidden markup up to $limit beside visible text", ({ markup }) => {
  expect(read(`<p>Hola</p>${markup(0)}`)).toStrictEqual({ model: "Hola", receivedAt });
  expect(read(`<p>Hola</p>${markup(1)}`)).toStrictEqual({ reason: "unsupported-content" });
});

it.each([
  ["a style sheet", "<style>davibank con tu tarjeta visa oro</style>"],
  ["a hidden table", `<div hidden>${row("Monto", "$1")}</div>`],
  ["a hidden paragraph", '<p style="display:none">Tarjeta terminada en: *0056</p>'],
])("ignores %s", (_, hidden) => {
  expect(read(append(rappicard, hidden))).toStrictEqual(cardPurchase);
});

it("reads a text-only bank email by its format, angle brackets included", () => {
  const text = [
    "A continuación encuentras el comprobante de la transacción que realizaste.",
    "Detalles de la operación:",
    "Tarjeta terminada en: *0056",
    "Fecha de la operación: 2026-01-19",
    "Establecimiento: CAFE <LA 14> &amp; CO",
    "Valor: $36,900.50\r\nHora: 18:45",
  ].join("\n");

  expect(read("", { html: Option.none(), text: Option.some(text) })).toStrictEqual({
    formatId: "bbva-card-purchase",
    revision: "bbva-card-purchase-v3",
    amount: "36900.5",
    currency: "COP",
    basis: "format-cop-default-v1",
    direction: "outflow",
    occurredAt: "2026-01-19T23:45:00.000Z",
    counterparty: "CAFE <LA 14> &amp; CO",
    accountHints: { cardLastFour: "0056" },
  });
});

it("sends a text-only email without a known format to the model", () => {
  expect(
    read("", { html: Option.none(), text: Option.some("Pagaste <hoy>\nen Tienda") })
  ).toStrictEqual({
    model: "Pagaste <hoy> en Tienda",
    receivedAt,
  });
});

const bbvaAmount = "$36,900.00";

const bbvaDetails = "Detalles de la operaci&oacute;n:";

const pseDate = "2026-01-16";

const rappicardDate = "2026-01-17 14:30:20";

it.each<readonly [problem: string, html: string, change: Change]>([
  ["a value before the details", bbvaCard, [bbvaDetails, `Valor: $1.00 ${bbvaDetails}`]],
  ["a value after the details", bbvaCard, ["</ul>", "</ul><p>Valor: $1.00</p>"]],
  ["a value in a table", bbvaCard, ["</body>", `${row("Valor:", "$1.00")}</body>`]],
  ["two amounts", bbvaCard, [bbvaAmount, `${bbvaAmount} $1.00`]],
  ["a dot-grouped amount", bbvaCard, [bbvaAmount, "$36.900"]],
  ["three decimals", bbvaCard, [bbvaAmount, "$36,900.000"]],
  ["two Currencies in the amount", bbvaCard, [bbvaAmount, "USD EUR 36,900.00"]],
  ["no value", bbvaCard, [bbvaAmount, ""]],
  ["no value label", bbvaCard, ["Valor:", ""]],
  ["no date", bbvaCard, ["2026-01-19", ""]],
  ["no time", bbvaCard, ["18:45", ""]],
  ["no Counterparty", bbvaCard, ["Comercio ficticio*dl", ""]],
  ["no card", bbvaCard, ["*0056", ""]],
  ["a day-first date", bbvaCard, ["2026-01-19", "19/01/2026"]],
  ["a day that does not exist", bbvaCard, ["2026-01-19", "2026-02-30"]],
  ["a twelve-hour time", bbvaCard, ["18:45", "6:45 p. m."]],
  ["two card digits", bbvaCard, ["*0056", "*56"]],
  ["card digits without asterisk", bbvaCard, ["*0056", "0056"]],
  ["a complete card number", bbvaCard, ["*0056", "4111111111111111"]],
  ["no receipt sentence", bbvaCard, ["encuentras el comprobante", "encuentras el resumen"]],
  ["no details heading", bbvaCard, [bbvaDetails, ""]],
  ["no RappiCard payment method", rappicard, ["M&eacute;todo de pago", "Medio"]],
  ["a RappiCard payment method without asterisk", rappicard, ["*0034", "0034"]],
  ["no RappiCard date", rappicard, [rappicardDate, ""]],
  ["a RappiCard date without time", rappicard, [rappicardDate, "2026-01-17"]],
  ["text after the RappiCard date", rappicard, [rappicardDate, `${rappicardDate} hoy`]],
  ["no PSE account", pse, ["Cuenta terminada en:", "Cuenta"]],
  ["a PSE account without asterisk", pse, ["*0012", "0012"]],
  ["no PSE date", pse, [pseDate, ""]],
  ["a garbled PSE date", pse, [pseDate, "2026-01-1x"]],
])("reviews a recognized bank email with %s as invalid", (_, html, replacement) => {
  expect(read(change(html, replacement))).toStrictEqual(invalid);
});

it.each([
  "DAVIbank te saluda",
  "Tu RappiCard te espera",
  "Tarjeta terminada en *0056",
  "Pago PSE recibido",
])("leaves '%s' to the model, for it lacks the phrase of its format", (text) => {
  expect(read(`<p>${text}</p>`)).toStrictEqual({ model: text, receivedAt });
});
