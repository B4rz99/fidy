import { Array as Arr, Data, DateTime, Option, Result } from "effect";
import type {
  NeedsReviewReason,
  ParsedStatementRow,
  XlsxCellEvidence,
} from "~/ingestion/model.pure";

export type Doubt = Readonly<{ reason: NeedsReviewReason; message: string }>;

type Reading<Choice extends string> = Readonly<{ choice: Choice; value: Option.Option<string> }>;

export type Admitted<Choice extends string> = ReadonlyArray<Reading<Choice>>;

export type Notation = "." | ",";

export type DateOrder = "day-first" | "month-first" | "year-first";

export type WrittenAmount = Readonly<{
  negative: boolean;
  zero: boolean;
  digits: Admitted<Notation>;
}>;

export type WrittenDate = Readonly<{ source: "text" | "sheet"; days: Admitted<DateOrder> }>;

export type SourceCell = Data.TaggedEnum<{
  Blank: Readonly<Record<never, never>>;
  Unsafe: Readonly<Record<never, never>>;
  Text: Readonly<{ text: string }>;
  Number: Readonly<{ digits: string }>;
  Day: Readonly<{ iso: string }>;
}>;

export const SourceCell = Data.taggedEnum<SourceCell>();

export const unsafeCell: Doubt = {
  reason: "malformed-source-row",
  message: "A mapped cell is a formula, boolean, or spreadsheet error.",
};

export const missingAmount: Doubt = {
  reason: "missing-required-fact",
  message: "The row is missing a valid amount.",
};

export const missingDate: Doubt = {
  reason: "missing-required-fact",
  message: "The row is missing a valid date.",
};

const textCell = (text: string): SourceCell =>
  text === "" ? SourceCell.Blank() : SourceCell.Text({ text });

const isUnsafe = ({ cellType, formula }: XlsxCellEvidence): boolean =>
  Option.isSome(formula) || cellType === "boolean" || cellType === "error";

const sheetCell = (text: string, cell: XlsxCellEvidence): SourceCell => {
  if (isUnsafe(cell)) return SourceCell.Unsafe();

  if (text === "") return SourceCell.Blank();

  if (cell.cellType === "number") return SourceCell.Number({ digits: text });

  return cell.cellType === "date" ? SourceCell.Day({ iso: text }) : SourceCell.Text({ text });
};

export const sourceCell = ({
  row,
  column,
}: Readonly<{ row: ParsedStatementRow; column: number }>): SourceCell => {
  const text = (row.fields[column] ?? "").trim();
  const cell = row.evidence.sourceFormat === "xlsx" ? row.evidence.cells[column] : undefined;

  return cell === undefined ? textCell(text) : sheetCell(text, cell);
};

const notations: ReadonlyArray<Notation> = [".", ","];

const maximumCellCharacters = 48;

const sheetNumber = /^(?<minus>-?)(?<digits>(?:0|[1-9]\d*)(?:\.\d+)?)$/u;

const signedText =
  /^(?:\$\s*)?(?:\((?<inner>[^()+-]+)\)|[-+]?\s*\$?\s*[-+]?\s*(?<body>[^()+-]+?)\s*[-+]?)$/u;

const magnitude =
  /^(?:\$\s*)?(?<whole>\d{1,3}(?<group>[.,' ])\d{3}(?:\k<group>\d{3})*|\d+)(?:(?<point>[.,])(?<fraction>\d{1,2}))?$/u;

const wholeNumber = /^(?:0|[1-9]\d*)$/u;

type WrittenMarks = Readonly<{
  value: string;
  point: Option.Option<string>;
  group: Option.Option<string>;
  groupedOnce: boolean;
}>;

const readingUnder = (
  { value, point, group, groupedOnce }: WrittenMarks,
  choice: Notation
): ReadonlyArray<Reading<Notation>> => {
  if (Option.isSome(point) && point.value !== choice) return [];

  if (!Option.contains(group, choice)) return [{ choice, value: Option.some(value) }];

  return groupedOnce ? [{ choice, value: Option.none() }] : [];
};

const admittedDigits = (written: string): Admitted<Notation> => {
  const { whole = "", group, point, fraction } = magnitude.exec(written)?.groups ?? {};
  const digits = whole.replaceAll(/\D/gu, "");

  if (!wholeNumber.test(digits) || (point !== undefined && point === group)) return [];

  const marks = {
    value: fraction === undefined ? digits : `${digits}.${fraction}`,
    point: Option.fromUndefinedOr(point),
    group: Option.fromUndefinedOr(group),
    groupedOnce: whole.replaceAll(/\d/gu, "").length === 1,
  };

  return notations.flatMap((notation) => readingUnder(marks, notation));
};

type SignedText = Readonly<{ negative: boolean; written: string }>;

const signedParts = (text: string): Option.Option<SignedText> => {
  const { inner, body } = signedText.exec(text)?.groups ?? {};
  const marks = text.replaceAll(/[^-+]/gu, "");

  if (inner !== undefined) return Option.some({ negative: true, written: inner });

  return body === undefined || marks.length > 1
    ? Option.none()
    : Option.some({ negative: marks === "-", written: body });
};

const singleSpaced = (text: string): string => text.replaceAll(/\s+/gu, " ");

const textAmount = (plain: string): Option.Option<WrittenAmount> =>
  plain.length > maximumCellCharacters
    ? Option.none()
    : Option.flatMap(signedParts(plain), ({ negative, written }) => {
        const digits = admittedDigits(written.trim());

        return digits.length === 0
          ? Option.none()
          : Option.some({ negative, zero: !/[1-9]/u.test(plain), digits });
      });

const emptyAmount = /^(?:\$ ?)?[-\u2013\u2014]$/u;

const numberAmount = (written: string): Option.Option<WrittenAmount> => {
  const { minus, digits } = sheetNumber.exec(written)?.groups ?? {};

  return Option.map(Option.fromUndefinedOr(digits), (value) => ({
    negative: minus === "-",
    zero: !/[1-9]/u.test(value),
    digits: notations.map((choice) => ({ choice, value: Option.some(value) })),
  }));
};

export const writtenAmount = (
  cell: SourceCell
): Result.Result<Option.Option<WrittenAmount>, Doubt> => {
  const read = (
    amount: Option.Option<WrittenAmount>
  ): Result.Result<Option.Option<WrittenAmount>, Doubt> =>
    amount.pipe(
      Option.map(Option.some),
      Result.fromOption(() => missingAmount)
    );

  return SourceCell.$match(cell, {
    Blank: () => Result.succeed(Option.none()),
    Unsafe: () => Result.fail(unsafeCell),
    Text: ({ text }) => {
      const plain = singleSpaced(text.replaceAll("\u2212", "-"));

      return emptyAmount.test(plain) ? Result.succeed(Option.none()) : read(textAmount(plain));
    },
    Number: ({ digits }) => read(numberAmount(digits)),
    Day: () => Result.fail(missingAmount),
  });
};

const earliestPlausibleYear = 2000;

const currentCentury = 2000;

const earliestShortYear = 2020;

const shortYearLength = 2;

const fullYearLength = 4;

type CalendarDay = Readonly<{ year: number; month: number; day: number }>;

const calendarDay = (parts: CalendarDay): Option.Option<string> =>
  DateTime.make(parts).pipe(
    Option.filter((date) => {
      const actual = DateTime.toPartsUtc(date);

      return (
        parts.year >= earliestPlausibleYear &&
        actual.year === parts.year &&
        actual.month === parts.month &&
        actual.day === parts.day
      );
    }),
    Option.map(DateTime.formatIsoDateUtc)
  );

const clockTime = /[T ]\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?(?: ?[ap](?:m|\.m\.|\. m\.))?$/iu;

const numericDate = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})$/u;

const compactDate = /^(?<year>\d{4})(?<month>\d{2})(?<day>\d{2})$/u;

const dayThenMonth =
  /^(?<day>\d{1,2})(?: de |[-/. ])(?<name>[a-z]{3,10})\.?(?: del? |[-/. ])(?<year>\d{4}|\d{2})$/iu;

const monthThenDay = /^(?<name>[a-z]{3,10})\.? (?<day>\d{1,2}),? (?<year>\d{4})$/iu;

const monthNames: ReadonlyArray<ReadonlyArray<string>> = [
  ["enero", "january"],
  ["febrero", "february"],
  ["marzo", "march"],
  ["abril", "april"],
  ["mayo", "may"],
  ["junio", "june"],
  ["julio", "july"],
  ["agosto", "august"],
  ["septiembre", "setiembre", "september"],
  ["octubre", "october"],
  ["noviembre", "november"],
  ["diciembre", "december"],
];

const dateOrders: ReadonlyArray<DateOrder> = ["day-first", "month-first", "year-first"];

const writtenYear = (year: string): Option.Option<number> => {
  if (year.length === shortYearLength) {
    return Option.liftPredicate(
      currentCentury + Number(year),
      (written) => written >= earliestShortYear
    );
  }

  return year.length === fullYearLength ? Option.some(Number(year)) : Option.none();
};

type WrittenParts = readonly [first: string, second: string, third: string];

const dayUnder = (
  [first, second, third]: WrittenParts,
  order: DateOrder
): Option.Option<string> => {
  const [year, month, day] = {
    "day-first": [third, second, first] as const,
    "month-first": [third, first, second] as const,
    "year-first": [first, second, third] as const,
  }[order];

  return day.length > 2 || month.length > 2
    ? Option.none()
    : Option.flatMap(writtenYear(year), (value) =>
        calendarDay({ year: value, month: Number(month), day: Number(day) })
      );
};

const inAnyOrder = (iso: string): Admitted<DateOrder> =>
  dateOrders.map((choice) => ({ choice, value: Option.some(iso) }));

const monthNumber = (name: string): number =>
  monthNames.findIndex((names) => names.some((full) => full.startsWith(name.toLowerCase()))) + 1;

const compactDay = (text: string): Option.Option<string> => {
  const { year, month, day } = compactDate.exec(text)?.groups ?? {};

  return calendarDay({ year: Number(year), month: Number(month), day: Number(day) });
};

const namedDay = (text: string): Option.Option<string> => {
  const {
    year = "",
    name = "",
    day,
  } = (dayThenMonth.exec(text) ?? monthThenDay.exec(text))?.groups ?? {};

  return Option.flatMap(writtenYear(year), (value) =>
    calendarDay({ year: value, month: monthNumber(name), day: Number(day) })
  );
};

const textDays = (text: string): Admitted<DateOrder> => {
  const date = singleSpaced(text).replace(clockTime, "");
  const certain = Option.orElse(compactDay(date), () => namedDay(date));

  if (Option.isSome(certain)) return inAnyOrder(certain.value);

  const [, first = "", second = "", third = ""] = numericDate.exec(date) ?? [];

  return dateOrders.flatMap((choice): Admitted<DateOrder> => {
    const day = dayUnder([first, second, third], choice);

    if (Option.isNone(day)) return [];

    return choice === "year-first" && first.length === shortYearLength
      ? [{ choice, value: Option.none() }]
      : [{ choice, value: day }];
  });
};

export const writtenDate = (cell: SourceCell): Result.Result<WrittenDate, Doubt> =>
  SourceCell.$match(cell, {
    Blank: () => Result.fail(missingDate),
    Unsafe: () => Result.fail(unsafeCell),
    Number: ({ digits }) =>
      compactDay(digits).pipe(
        Option.map((iso) => ({ source: "text" as const, days: inAnyOrder(iso) })),
        Result.fromOption(() => missingDate)
      ),
    Day: ({ iso }) =>
      Result.succeed({
        source: "sheet" as const,
        days: inAnyOrder(iso),
      }),
    Text: ({ text }) => {
      const days = textDays(text);

      return days.length === 0
        ? Result.fail(missingDate)
        : Result.succeed({ source: "text" as const, days });
    },
  });

export const settle = <Choice extends string>({
  cells,
  claim,
}: Readonly<{
  cells: ReadonlyArray<Admitted<Choice>>;
  claim: Option.Option<Choice>;
}>): Option.Option<Choice> => {
  const [first = [], ...others] = cells;

  const shared = first.flatMap(({ choice }) =>
    others.every((cell) => cell.some((reading) => reading.choice === choice)) ? [choice] : []
  );

  return Option.filter(claim, (choice) => shared.includes(choice)).pipe(
    Option.orElse(() => (shared.length === 1 ? Arr.head(shared) : Option.none()))
  );
};

export const resolve = <Choice extends string>({
  cell,
  settled,
}: Readonly<{
  cell: Admitted<Choice>;
  settled: Option.Option<Choice>;
}>): Option.Option<string> => {
  const candidates = Option.match(settled, {
    onNone: () => cell,
    onSome: (choice) => cell.filter((reading) => reading.choice === choice),
  });

  const [only, ...others] = new Set(candidates.map(({ value }) => Option.getOrNull(value)));

  return others.length > 0 ? Option.none() : Option.fromNullishOr(only);
};

export const settleNotation = (cells: ReadonlyArray<Admitted<Notation>>): Option.Option<Notation> =>
  settle({
    cells,
    claim: Arr.findFirst(notations, (notation) =>
      cells.every((cell) => Option.isSome(resolve({ cell, settled: Option.some(notation) })))
    ),
  });

const datedStart =
  /^(?:[a-záéíóú]{3,10}\.?,? )?(?:\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\d{1,2}[-/]\d{1,2}(?![\d.,])|\d{1,2}(?: de |[-/. ])(?:ene|feb|mar|abr|may|jun|jul|ago|sep|set|oct|nov|dic|jan|apr|aug|dec)|(?:ene|feb|mar|abr|may|jun|jul|ago|sep|set|oct|nov|dic|jan|apr|aug|dec)[a-z]{0,7}\.? \d{1,2}\b)/iu;

const dateEnd = /^[a-z]{0,7}\.?,?(?: del?)?[-/ ]?(?:20\d{2}(?!\d))?/iu;

const compactStart = /^20\d{6}(?!\d)/u;

const clockStart = /^\d{1,2}:\d{2}/u;

const isDated = (part: string): boolean => datedStart.test(part) || compactStart.test(part);

const mayBeAmount = (part: string): boolean =>
  /\d/u.test(part) && !datedStart.test(part) && !clockStart.test(part);

const indicesOf = (
  parts: ReadonlyArray<string>,
  holds: (part: string) => boolean
): ReadonlyArray<number> => parts.flatMap((part, index) => (holds(part) ? [index] : []));

export const mayBeMovement = (fields: ReadonlyArray<string>): boolean => {
  const cells = fields.map((field) => singleSpaced(field.trim()));
  const amounts = indicesOf(cells, mayBeAmount);

  return (
    indicesOf(cells, isDated).some((date) => amounts.some((amount) => amount !== date)) ||
    cells.some(
      (cell) =>
        isDated(cell) &&
        cell
          .replace(datedStart, "")
          .replace(compactStart, "")
          .replace(dateEnd, "")
          .split(" ")
          .some(mayBeAmount)
    )
  );
};

export const readsAsMovement = (fields: ReadonlyArray<string>): boolean => {
  const cells = fields.map((field) => textCell(field.trim()));

  return (
    cells.some((cell) => Result.isSuccess(writtenDate(cell))) &&
    cells.some((cell) => writtenAmount(cell).pipe(Result.getSuccess, Option.flatten, Option.isSome))
  );
};
