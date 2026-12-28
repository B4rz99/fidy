import { Option, Result, Schema } from "effect";
import { Currency } from "~/kernel/money.pure";
import type { CurrencyBasis, ParsedStatementRow } from "~/ingestion/model.pure";
import { type Doubt, SourceCell, sourceCell, writtenDate } from "./statement-cells.pure";

const unprovedCurrency: Doubt = {
  reason: "ambiguous-currency",
  message: "The row has no recognized Currency.",
};

type Mention = Currency | "unproved";

type Mentions = ReadonlyArray<Mention>;

type Place = "cell" | "amount-heading" | "prose";

const currencyCode = Schema.decodeUnknownOption(Currency);

const folded = (text: string): string => text.normalize("NFD").replaceAll(/\p{M}/gu, "");

const lowerWords = (text: string): ReadonlyArray<string> =>
  folded(text)
    .toLowerCase()
    .match(/[a-z]+/gu) ?? [];

type CurrencyName = Readonly<{ currency: Currency; qualifiers: ReadonlyArray<string> }>;

const qualifierLength = 5;

const shortestQualifier = 4;

const ordinaryNouns = /^(?:unidad|unit|units|oro|gold|marcos?|leones|cordoba|real)$/u;

const namesOfCurrencies = (): ReadonlyMap<string, ReadonlyArray<CurrencyName>> => {
  const known = new Map<string, ReadonlyArray<CurrencyName>>();

  for (const locale of ["es", "en"]) {
    const display = new Intl.DisplayNames(locale, { type: "currency" });

    for (const currency of Currency.literals) {
      const words = lowerWords(display.of(currency) ?? "").filter((word) => word !== "nuevo");
      const noun = words.at(locale === "es" ? 0 : -1) ?? "";

      const qualifiers = words
        .filter((word) => word !== noun && word.length >= shortestQualifier)
        .map((word) => word.slice(0, qualifierLength));

      for (const name of [noun, `${noun}s`, `${noun}es`]) {
        const others = known.get(name) ?? [];

        known.set(name, [...others, { currency, qualifiers }]);
      }
    }
  }

  return known;
};

const currencyNames = namesOfCurrencies();

const wordlikeCode = /^(?:ALL|BAM|BOB|CUP|GEL|MAD|MOP|PEN|RON|SOS|TOP|TRY)$/u;

const commonName = /^(?:pesos?|dolar(?:es)?|dollars?|euros?)$/u;

const currencyNoun = /^(?:monedas?|divisas?|currency)$/u;

const homeKind = /^(?:local|legal|nacional|corriente|colombian[ao]s?)$/u;

const introducer =
  /^(?:en|in|monedas?|divisas?|currency|cuentas?|ahorros?|tarjetas?|extracto|saldo|account|statement)$/u;

const harmlessWord =
  /^(?:a|ab|abo|al|atm|aut|b|bre|c|car|con|cr|cta|cte|d|db|de|deb|del|dep|dia|dr|dto|e|egr|el|en|fte|gmf|hoy|imp|in|inc|ing|iva|la|las|los|m|mes|ml|mov|mt[oc]|mvto?|net|no|nro|num|o|of|op|out|pag|por|ppal|pse|r|ref|ret|rte|sal|sin|sub|tc|the|tot|trans|trf|trn|trx|tx|txn|und|v|val|vlr|vr|x|y)$/u;

const afterIn = /^(?:la|el|linea|cuenta|efectivo|caja|cajero|oficina|extracto)$/u;

const connective = /^(?:de|del|la|los|las|el|of|the|unidos|america|cr|db|c|d|moneda)$/u;

const objection =
  /moneda extranjera|(?<!\p{L})en bs(?!\p{L})|(?<!\p{L})(?:s\/|b\/|bs)\.?(?!\s*\p{L})|(?<![\p{L}.])(?:q|kr|lps?|rs)\.? ?\d[\d.,]{0,16}[.,]\d{2}(?!\d)|(?<!\p{L})(?!(?:vlr|vr)\$)\p{L}{1,3}\$/iu;

const foreignSign = /[^\P{Sc}$]/u;

const spelled = (text: string, place: Place): string => {
  const plain = folded(text)
    .replaceAll(/_|(?<=\p{Ll})(?=\p{Lu})/gu, " ")
    .replaceAll(/usd|(?<!\p{L})u\.?s?\.? ?\$[sd]?|\$ ?us(?!\p{L})/giu, " USD ")
    .replaceAll(/(?<!\p{L})d(?:ol|ollar|l+r?s)(?!\p{L})/giu, " dolares ")
    .replaceAll(/dolar(?:es)? american[oa]s?/giu, " USD ")
    .replaceAll(/\(e?s\)/giu, "")
    .replaceAll(/(?<!\p{L})reais(?!\p{L})/giu, "reales")
    .replaceAll("€", " EUR ")
    .replaceAll(/(?<!\p{L})(?:col\$?|cop\$|m\/l|m\/?cte|m[/.]?n)(?!\p{L})/giu, " COP ");

  return place === "prose"
    ? plain
    : plain
        .replaceAll(/(?<!\p{L})(\p{L})\.(\p{L})(?!\p{L})/gu, "$1$2")
        .replaceAll(/(?<!\p{L})us(?!\p{L})/giu, " USD ");
};

type Word = Readonly<{ written: string; word: string; closes: boolean }>;

type Token = Word & Readonly<{ before: string }>;

const lookahead = 3;

const tokensOf = (text: string): ReadonlyArray<Token> => {
  const all = [...text.matchAll(/\p{L}+/gu)].map(
    (match: Readonly<{ 0: string; index: number }>): Word => {
      const { 0: written, index } = match;
      const end = index + written.length;

      return {
        written,
        word: written.toLowerCase(),
        closes: !/^(?:\d{3}|\.?\s?\p{L})/u.test(text.slice(end, end + lookahead)),
      };
    }
  );

  const starts = new Set(
    all.flatMap(({ word }: Word) =>
      (currencyNames.get(word) ?? []).flatMap(({ qualifiers }) => qualifiers)
    )
  );

  const found = all.filter(
    ({ word }: Word) =>
      !homeKind.test(word) &&
      (currencyNames.has(word) || !starts.has(word.slice(0, qualifierLength)))
  );

  return found.map((token: Word, index) => ({ ...token, before: found[index - 1]?.word ?? "" }));
};

type NamedIn = Readonly<{ certain: ReadonlyArray<Mention>; assumed: ReadonlyArray<Mention> }>;

const nothing: NamedIn = { certain: [], assumed: [] };

type Words = Readonly<{ hasStart: (start: string) => boolean; isAlone: boolean }>;

const nameIn = (word: string, { hasStart }: Words): NamedIn => {
  const names = ordinaryNouns.test(word) ? [] : (currencyNames.get(word) ?? []);

  const qualified = names.filter(({ qualifiers }) => qualifiers.some(hasStart));

  if (qualified.length > 0) {
    return { certain: qualified.map(({ currency }) => currency), assumed: [] };
  }

  if (/^pesos?$/u.test(word)) return { certain: [], assumed: ["COP"] };

  if (/^dol?lar(?:es|s)?$/u.test(word)) return { certain: [], assumed: ["USD"] };

  return { certain: names.map(({ currency }) => currency), assumed: [] };
};

const isAbbreviation = (word: string): boolean => word.length <= 3 || !/[aeiou]/u.test(word);

const isUnknownInHeading = ({ word, before }: Token): boolean =>
  currencyNoun.test(word) ||
  word.startsWith("extranjer") ||
  (/^(?:en|in)$/u.test(before) && !afterIn.test(word)) ||
  (isAbbreviation(word) && !harmlessWord.test(word));

const isUnknownIn: Readonly<Record<Place, (token: Token) => boolean>> = {
  cell: ({ word }) => !connective.test(word),
  "amount-heading": isUnknownInHeading,
  prose: () => false,
};

type Naming = Readonly<{ token: Token; words: Words; place: Place }>;

const saysCode = ({ token: { written, before, closes }, words, place }: Naming): boolean =>
  place !== "prose" ||
  words.isAlone ||
  introducer.test(before) ||
  (closes && !wordlikeCode.test(written));

const saysName = ({ token: { word, before }, words, place }: Naming): boolean =>
  place !== "prose" ||
  introducer.test(before) ||
  (commonName.test(word) && (words.isAlone || word.endsWith("s"))) ||
  (words.isAlone && word.endsWith("s"));

const namedBy = (naming: Naming): NamedIn => {
  const { token, words, place } = naming;
  const code = currencyCode(place === "prose" ? token.written : token.written.toUpperCase());

  if (Option.isSome(code) && saysCode(naming)) return { certain: [code.value], assumed: [] };

  const named = saysName(naming) ? nameIn(token.word, words) : nothing;

  if (named.certain.length + named.assumed.length > 0) return named;

  return isUnknownIn[place](token) ? { certain: ["unproved"], assumed: [] } : nothing;
};

const noteWords = 7;

const homeCurrency = /(?<!\p{L})moneda (?:local|legal|nacional|corriente|colombiana)(?!\p{L})/giu;

const mentionsIn = (text: string, place: Place): Mentions => {
  const written = spelled(text.replaceAll(homeCurrency, " COP "), place);
  const tokens = tokensOf(written);

  const starts = new Set(lowerWords(written).map((word) => word.slice(0, qualifierLength)));

  const words = {
    hasStart: (start: string): boolean => starts.has(start),
    isAlone: tokens.length === 1,
  };

  const named = tokens.map((token) => namedBy({ token, words, place }));
  const certain = named.flatMap((mention) => mention.certain);

  const isNote = place === "prose" && tokens.length >= noteWords;

  if (foreignSign.test(written) || (!isNote && objection.test(written))) {
    return ["unproved"];
  }

  return certain.length > 0
    ? [...new Set(certain)]
    : [...new Set(named.flatMap((mention) => mention.assumed))];
};

const statedIn = (text: string): Option.Option<Currency> => {
  const [only, ...others] = mentionsIn(text, "cell");

  return others.length > 0 || only === "unproved" ? Option.none() : Option.fromUndefinedOr(only);
};

const allows =
  (currency: Currency) =>
  (mentions: Mentions): boolean =>
    mentions.length === 0 || mentions.includes(currency);

const currencyHeading = /^(?:mon|mda|monedas?|divisas?|currency|curr|ccy)$/u;

const namesItsCurrency = (text: string): boolean =>
  lowerWords(text).some((word) => currencyHeading.test(word));

const otherNumber =
  /^(?:item|lote|mes|aprobacion|saldos?|balance|disponible|cupo|fechas?|date|hora|time|cuotas?|plazo|cuentas?|account|tarjetas?|card|productos?|ref|referencias?|reference|documentos?|doc|comprobante|recibo|facturas?|cheques?|numeros?|num|nro|no|id|codigos?|cod|code|nit|cedula|autorizacion|oficinas?|suc|sucursal(?:es)?|terminal|cajeros?|secuencia|consecutivo|mcc|puntos|descripcion|detalles?|conceptos?|notas?|observacion(?:es)?)$/u;

const amountNoun =
  /^(?:valor(?:es)?|vlr|vr|montos?|importes?|total(?:es)?|amount|value|compras?|consumos?|cargos?)$/u;

const isOtherNumber = (heading: string): boolean => {
  const words = lowerWords(heading);

  return (
    words.some((word) => otherNumber.test(word)) &&
    !(amountNoun.test(words[0] ?? "") || words.some((word) => /^valor(?:es)?$/u.test(word)))
  );
};

const numericCode = /^\d{3}$/u;

const homeCode = /^(?:170|m\/?l)$/iu;

const saysHome = (value: string): boolean => {
  const words = lowerWords(value);

  return homeCode.test(value) || (words.length > 0 && words.every((word) => homeKind.test(word)));
};

const labelledValue = (value: string, isBeside: boolean): Mentions => {
  if (saysHome(value)) {
    return ["COP"];
  }

  const stated = mentionsIn(value, "cell");

  if (!stated.includes("unproved") && stated.length > 0) {
    return stated;
  }

  const mayNameCurrency = isBeside
    ? numericCode.test(value) ||
      lowerWords(value).some((word) => commonName.test(word) && !word.startsWith("peso"))
    : /[\p{L}\d]/u.test(value);

  return mayNameCurrency ? ["unproved"] : [];
};

const afterDash = /\s[-|]\s[^]*$/u;

const nextLabel = /[,;|\s]\s?\p{L}{2,20}$/u;

const nextWritten = (fields: ReadonlyArray<string>, index: number): string =>
  (fields.slice(index + 1).find((field) => field.trim() !== "") ?? "").trim();

const valueAfterColon = ([value = "", ...labels]: ReadonlyArray<string>): string =>
  (labels.length > 0 ? value.replace(nextLabel, "") : value).replace(afterDash, "").trim();

const titlesIn = ({ fields }: ParsedStatementRow): ReadonlyArray<Mentions> =>
  fields.flatMap((field, index) => {
    const [title = "", ...values] = field.split(":");
    const words = lowerWords(title);

    const isLabel =
      values.length > 0 ||
      [words.at(0), words.at(-1)].some((word) => currencyHeading.test(word ?? ""));

    const whole = mentionsIn(field, "prose");

    if (whole.length > 0 || !isLabel || !namesItsCurrency(title)) {
      return [whole];
    }

    const own = valueAfterColon(values);

    return [
      whole,
      own === "" ? labelledValue(nextWritten(fields, index), true) : labelledValue(own, false),
    ];
  });

export type CurrencyTable = Readonly<{
  name: Option.Option<string>;
  header: ReadonlyArray<string>;
  amounts: ReadonlyArray<number>;
  known: ReadonlyArray<number>;
  column: Option.Option<number>;
  claim: Option.Option<Currency>;
  above: ReadonlyArray<ParsedStatementRow>;
  between: ReadonlyArray<ParsedStatementRow>;
  rows: ReadonlyArray<ParsedStatementRow>;
}>;

export type CurrencyProof = Readonly<{
  basis: CurrencyBasis;
  inRow: (row: ParsedStatementRow) => Result.Result<Currency, Doubt>;
}>;

const shownIn = ({ evidence }: ParsedStatementRow, column: number): string =>
  evidence.sourceFormat === "xlsx"
    ? Option.getOrElse(evidence.cells[column]?.formattedText ?? Option.none(), () => "")
    : "";

const numberWithMark = /^\P{L}{0,4}\d[\d.,' ]*[^\d]{0,4}$/u;

const holdsAmount = (row: ParsedStatementRow, column: number): boolean =>
  SourceCell.$match(sourceCell({ row, column }), {
    Blank: () => false,
    Unsafe: () => true,
    Day: () => false,
    Number: ({ digits }) => /[1-9]/u.test(digits) && !shownIn(row, column).trim().endsWith("%"),
    Text: ({ text }) =>
      /[1-9]/u.test(text) &&
      !text.endsWith("%") &&
      Result.isFailure(writtenDate(SourceCell.Text({ text }))) &&
      (numberWithMark.test(text) || mentionsIn(text, "prose").length > 0),
  });

const isBlank = (row: ParsedStatementRow, column: number): boolean =>
  SourceCell.$is("Blank")(sourceCell({ row, column }));

const columnWords = /^(?:tipo|type|codigo|cod|code|de|del|la|el|valor|monto|amount|importe)$/u;

const stemLength = 4;

const originalAmount = /orig(?:en|inal)/iu;

const describesAmount = ({ header, amounts, known }: CurrencyTable, column: number): boolean => {
  const stems = (at: number): ReadonlyArray<string> =>
    lowerWords(header[at] ?? "").map((word) => word.slice(0, stemLength));

  const own = new Set(amounts.flatMap(stems));
  const isOriginal = amounts.some((at) => originalAmount.test(header[at] ?? ""));

  const showsOriginal = header.some(
    (heading, at) =>
      ![...amounts, ...known, column].includes(at) &&
      originalAmount.test(heading) &&
      !isOtherNumber(heading)
  );

  return (
    (isOriginal || !showsOriginal) &&
    lowerWords(header[column] ?? "").every(
      (word) =>
        columnWords.test(word) || currencyHeading.test(word) || own.has(word.slice(0, stemLength))
    )
  );
};

type Headings = Readonly<{
  own: ReadonlyArray<Mentions>;
  sections: ReadonlyArray<Mentions>;
  context: ReadonlyArray<Mentions>;
}>;

const headingsOf = ({ name, header, amounts, above, between }: CurrencyTable): Headings => ({
  own: amounts.map((column) => mentionsIn(header[column] ?? "", "amount-heading")),
  sections: between.flatMap(titlesIn),
  context: [
    ...Option.toArray(name).map((title) => mentionsIn(title, "prose")),
    ...header.flatMap((heading, at) =>
      amounts.includes(at) ? [] : [mentionsIn(heading, "prose")]
    ),
    ...above.flatMap(titlesIn),
  ],
});

const maximumCellCharacters = 24;

type Column = Readonly<{ heading: string; at: number; place: Place }>;

type BesideAmount = Readonly<{
  statesPesos: boolean;
  hasOtherAmount: (row: ParsedStatementRow) => boolean;
  allowsInRow: (row: ParsedStatementRow, currency: Currency) => boolean;
}>;

const besideAmount = ({ header, amounts, known, column }: CurrencyTable): BesideAmount => {
  const mapped = [...amounts, ...known, ...Option.toArray(column)];

  const others = header.flatMap((heading, at) =>
    mapped.includes(at)
      ? []
      : [{ heading, at, place: namesItsCurrency(heading) ? ("cell" as const) : ("prose" as const) }]
  );

  const otherAmounts = others.filter(({ heading }: Column) => !isOtherNumber(heading));

  return {
    statesPesos: otherAmounts.some(({ heading }: Column) =>
      mentionsIn(heading, "prose").includes("COP")
    ),
    hasOtherAmount: (row) => otherAmounts.some(({ at }: Column) => holdsAmount(row, at)),
    allowsInRow: ({ fields }, currency) =>
      others.every(({ at, place }: Column) => {
        const text = (fields[at] ?? "").trim();

        return text.length > maximumCellCharacters || allows(currency)(mentionsIn(text, place));
      }),
  };
};

export const proveCurrency = (table: CurrencyTable): CurrencyProof => {
  const { amounts, claim, rows } = table;
  const { own, sections, context } = headingsOf(table);
  const beside = besideAmount(table);
  const column = Option.filter(table.column, (at) => rows.some((row) => !isBlank(row, at)));
  const isBelieved = Option.exists(column, (at) => describesAmount(table, at));

  const namesPesos = own.every(
    (mentions: Mentions) => mentions.length === 1 && mentions.includes("COP")
  );

  const isContrasted = beside.statesPesos && own.every(({ length }: Mentions) => length === 0);

  const assumed = Option.filter(
    claim,
    (currency) =>
      !isContrasted &&
      [...own, ...sections].every(allows(currency)) &&
      (namesPesos || context.every(allows(currency)))
  );

  const assumedFor = (row: ParsedStatementRow): Option.Option<Currency> =>
    Option.filter(
      assumed,
      (currency) =>
        (namesPesos || beside.allowsInRow(row, currency)) &&
        !(Option.isSome(table.column) && beside.hasOtherAmount(row))
    );

  const statedBy = (row: ParsedStatementRow, at: number): Option.Option<Currency> => {
    const cell = sourceCell({ row, column: at });

    return Option.filter(
      SourceCell.$is("Text")(cell) ? statedIn(cell.text) : Option.none(),
      (currency) =>
        own.every((named: Mentions) => named.includes("unproved") || allows(currency)(named)) &&
        (currency === "COP" || (isBelieved && !beside.hasOtherAmount(row)))
    );
  };

  const isNamed =
    Option.isSome(column) ||
    !Option.contains(claim, "COP") ||
    [...own, ...sections, ...context].some(({ length }: Mentions) => length > 0);

  return {
    basis: isNamed ? "explicit" : "default",
    inRow: (row) =>
      Option.match(column, {
        onNone: () => assumedFor(row),
        onSome: (at) => statedBy(row, at),
      }).pipe(
        Option.filter((currency) =>
          amounts.every((at) => allows(currency)(mentionsIn(shownIn(row, at), "cell")))
        ),
        Result.fromOption(() => unprovedCurrency)
      ),
  };
};
