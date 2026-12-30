import { Data, DateTime, Option, Result, Schema } from "effect";
import { Currency, Money, type ReadonlyMoney, encodeMoneyAmount } from "~/kernel/money.pure";
import type {
  CurrencyBasis,
  InterpretedStatementRow,
  ParsedStatementRow,
  ReviewDraft,
  StatementLayout,
  StatementSheet,
} from "./model.pure";
import { Counterparty, TransactionExtraction } from "~/transactions/model.pure";
import {
  type DateOrder,
  type Doubt,
  type Notation,
  SourceCell,
  type WrittenAmount,
  type WrittenDate,
  mayBeMovement,
  missingAmount,
  missingDate,
  resolve,
  settle,
  settleNotation,
  sourceCell,
  unsafeCell,
  writtenAmount,
  writtenDate,
} from "~/ingestion/internal/statement-cells.pure";
import { type CurrencyProof, proveCurrency } from "~/ingestion/internal/statement-currency.pure";

type Direction = TransactionExtraction["direction"];

type ReadingContext = Readonly<{ timeZone: string; readAt: DateTime.Utc }>;

export type SheetReading = Readonly<{
  sheet: StatementSheet;
  layout: Option.Option<StatementLayout>;
}>;

export type StatementReading = Readonly<{
  headers: ReadonlyArray<string>;
  rows: ReadonlyArray<InterpretedStatementRow>;
}>;

const unclearDirection: Doubt = {
  reason: "ambiguous-direction",
  message: "The row does not say whether money came in or went out.",
};

const unclearMovement: Doubt = {
  reason: "ambiguous-direction",
  message: "The row may be a balance or a total.",
};

const misaligned: Doubt = {
  reason: "malformed-source-row",
  message: "The row's cells do not line up with the statement's columns.",
};

const aboveHeader: Doubt = {
  reason: "malformed-source-row",
  message: "The row is above the statement's header.",
};

const invalidFacts: Doubt = {
  reason: "canonical-validation-failed",
  message: "The row's facts failed canonical Transaction validation.",
};

type MovementStrategy = Data.TaggedEnum<{
  SignedColumn: Readonly<{ amount: number }>;
  MarkedColumn: Readonly<{ amount: number; marker: number }>;
  SeparateColumns: Readonly<{ debit: number; credit: number }>;
}>;

const MovementStrategy = Data.taggedEnum<MovementStrategy>();

type Movement = Readonly<{ amount: WrittenAmount; column: number; signal: string }>;

type Meanings = Readonly<Record<string, Direction>>;

const oppositeDirection = (direction: Direction): Direction =>
  direction === "inflow" ? "outflow" : "inflow";

const amountColumns = MovementStrategy.$match({
  SignedColumn: ({ amount }): ReadonlyArray<number> => [amount],
  MarkedColumn: ({ amount }) => [amount],
  SeparateColumns: ({ debit, credit }) => [debit, credit],
});

type AmountCell = Readonly<{ row: ParsedStatementRow; column: number; title: string }>;

const splitByComma = ({ row, column, title }: AmountCell): boolean => {
  const { fields, evidence } = row;
  const [head = "", tail = ""] = fields.slice(column, column + 2);

  if (evidence.sourceFormat !== "csv" || !evidence.rawRecord.includes(`${head},${tail}`)) {
    return false;
  }

  const splitsThousands = /(?:^|[^\d.,])\d{1,3}$/u.test(head) && /^\d{3}(?:\.\d+)?-?$/u.test(tail);

  return splitsThousands || (/^\s/u.test(head) && !/^\s/u.test(title));
};

const markerIn = (cell: SourceCell): Result.Result<string, Doubt> => {
  if (SourceCell.$is("Unsafe")(cell)) return Result.fail(unsafeCell);

  return Result.succeed(SourceCell.$is("Text")(cell) ? cell.text.toLocaleUpperCase("en-US") : "");
};

type AmountRead = Readonly<{ amount: Option.Option<WrittenAmount>; column: number }>;

type RowOfTable = Readonly<{
  row: ParsedStatementRow;
  strategy: MovementStrategy;
  header: ReadonlyArray<string>;
}>;

const movementIn = ({ row, strategy, header }: RowOfTable): Result.Result<Movement, Doubt> =>
  Result.gen(function* () {
    const written = yield* Result.all(
      amountColumns(strategy).map((column) =>
        splitByComma({ row, column, title: header[column] ?? "" })
          ? Result.fail(misaligned)
          : Result.map(
              writtenAmount(sourceCell({ row, column })),
              (amount: Option.Option<WrittenAmount>) => ({ amount, column })
            )
      )
    );

    const [only, ...others] = written.flatMap(({ amount, column }: AmountRead) =>
      amount.pipe(
        Option.filter(({ zero }) => !zero),
        Option.map((value) => ({ amount: value, column })),
        Option.toArray
      )
    );

    if (only === undefined || others.length > 0) return yield* Result.fail(missingAmount);

    const sign = only.amount.negative ? "-" : "+";

    const source = MovementStrategy.$is("MarkedColumn")(strategy)
      ? yield* markerIn(sourceCell({ row, column: strategy.marker }))
      : String(only.column);

    return { ...only, signal: `${source}${sign}` };
  });

const agreementsPerConflict = 5;

const leaning = (directions: ReadonlyArray<Direction>): Option.Option<Direction> => {
  const inflows = directions.filter((direction) => direction === "inflow").length;
  const outflows = directions.length - inflows;

  if (inflows > outflows * agreementsPerConflict) return Option.some("inflow");

  return outflows > inflows * agreementsPerConflict ? Option.some("outflow") : Option.none();
};

type SampleLabel = StatementLayout["movements"][number]["direction"];

type LabelledSignals = Readonly<{ label: SampleLabel; signals: ReadonlyArray<string> }>;

type LearningInput = Readonly<{
  evidence: ReadonlyArray<LabelledSignals>;
  movements: ReadonlyArray<Movement>;
}>;

const labelsOf = (evidence: LearningInput["evidence"], signal: string): ReadonlyArray<Direction> =>
  evidence.flatMap(({ label, signals }) =>
    label !== "unclear" && signals.includes(signal) ? [label] : []
  );

const isUnclear = (evidence: LearningInput["evidence"], signal: string): boolean =>
  evidence.some(({ label, signals }) => label === "unclear" && signals.includes(signal));

const unanimous = (directions: ReadonlyArray<Direction>): Option.Option<Direction> => {
  const [only, ...others] = new Set(directions);

  return others.length > 0 ? Option.none() : Option.fromUndefinedOr(only);
};

type Meaning = readonly [signal: string, direction: Direction];

const signedMeanings = (
  column: number,
  sampled: LearningInput["evidence"]
): ReadonlyArray<Meaning> => {
  const evidence = sampled.filter(({ signals }) => signals.length === 1);
  const [plus, minus] = [`${column}+`, `${column}-`];
  const positives = labelsOf(evidence, plus);
  const negatives = labelsOf(evidence, minus);

  const signsSeparate =
    Option.contains(unanimous(positives), "inflow") && negatives.includes("outflow");

  const seen = [...positives, ...negatives];

  const isUnexplained = sampled.some(
    ({ label, signals }) => signals.length > 1 && label !== "unclear" && !seen.includes(label)
  );

  const positive =
    isUnexplained || (isUnclear(evidence, plus) && !signsSeparate)
      ? Option.none()
      : unanimous(positives.length > 0 ? positives : negatives.map(oppositeDirection));

  const negative =
    negatives.length > 0 ? leaning(negatives) : Option.map(positive, oppositeDirection);

  const outvoted = (direction: Direction, votes: ReadonlyArray<Direction>): boolean =>
    votes.filter((vote) => vote === direction).length * 2 <= votes.length;

  return [
    ...Option.toArray(positive)
      .filter((way) => !outvoted(way, [...positives, ...negatives.map(oppositeDirection)]))
      .map((way): Meaning => [plus, way]),
    ...Option.toArray(negative)
      .filter((way) => !outvoted(way, [...negatives, ...positives.map(oppositeDirection)]))
      .map((way): Meaning => [minus, way]),
  ];
};

const markedMeanings = (evidence: LearningInput["evidence"]): ReadonlyArray<Meaning> => {
  const certain = evidence.flatMap(({ signals: [signal, ...others] }) =>
    signal !== undefined && others.length === 0 ? [signal] : []
  );

  return [...new Set(certain)]
    .filter((signal) => signal.length > 1 && !isUnclear(evidence, signal))
    .flatMap((signal) =>
      Option.toArray(unanimous(labelsOf(evidence, signal))).map((way): Meaning => [signal, way])
    );
};

const separateMeanings = (
  { debit, credit }: Readonly<{ debit: number; credit: number }>,
  { evidence, movements }: LearningInput
): ReadonlyArray<Meaning> => {
  const debits = movements.filter(({ column }) => column === debit);
  const debitSign = debits.length > 0 && debits.every(({ amount }) => amount.negative) ? "-" : "+";

  const meanings: ReadonlyArray<Meaning> = [
    [`${debit}${debitSign}`, "outflow"],
    [`${credit}+`, "inflow"],
  ];

  return meanings.some(([signal, way]) => labelsOf(evidence, signal).includes(way))
    ? meanings.filter(([signal, way]) => {
        const labels = labelsOf(evidence, signal);

        return labels.length === 0 || Option.contains(leaning(labels), way);
      })
    : [];
};

const learnMeanings = (strategy: MovementStrategy, input: LearningInput): Meanings =>
  Object.fromEntries(
    MovementStrategy.$match(strategy, {
      SignedColumn: ({ amount }) => signedMeanings(amount, input.evidence),
      MarkedColumn: () => markedMeanings(input.evidence),
      SeparateColumns: (columns) => separateMeanings(columns, input),
    })
  );

const statementSampleRows = 20;

const currencyCode = Schema.decodeUnknownOption(Currency);

type DirectionRule = Data.TaggedEnum<{
  Known: Readonly<{ meanings: Meanings }>;
  Learned: Readonly<{ labels: StatementLayout["movements"] }>;
}>;

const DirectionRule = Data.taggedEnum<DirectionRule>();

type Plan = Readonly<{
  header: number;
  date: number;
  description: Option.Option<number>;
  currencyColumn: Option.Option<number>;
  currency: Option.Option<Currency>;
  strategy: MovementStrategy;
  dateOrder: Option.Option<DateOrder>;
  directionRule: DirectionRule;
}>;

const knownHeader = ["fecha", "valor", "moneda", "contraparte"];

const knownPlan: Plan = {
  header: 0,
  date: 0,
  description: Option.some(3),
  currencyColumn: Option.some(2),
  currency: Option.some("COP"),
  strategy: MovementStrategy.SignedColumn({ amount: 1 }),
  dateOrder: Option.some("year-first"),
  directionRule: DirectionRule.Known({ meanings: { "1+": "inflow", "1-": "outflow" } }),
};

const hasKnownHeader = ({ rows: [first] }: StatementSheet): boolean =>
  first.fields.length === knownHeader.length &&
  first.fields.every(
    (field, index) => field.trim().toLocaleLowerCase("es-CO") === knownHeader[index]
  );

export const statementSample = (
  sheet: StatementSheet
): Option.Option<ReadonlyArray<ReadonlyArray<string>>> =>
  hasKnownHeader(sheet)
    ? Option.none()
    : Option.some(sheet.rows.slice(0, statementSampleRows).map(({ fields }) => fields));

const strategyOf = ({
  amount,
  debit,
  credit,
  type,
}: StatementLayout): Option.Option<MovementStrategy> => {
  if (amount !== null) {
    return Option.some(
      type === null
        ? MovementStrategy.SignedColumn({ amount })
        : MovementStrategy.MarkedColumn({ amount, marker: type })
    );
  }

  return debit === null || credit === null || debit === credit
    ? Option.none()
    : Option.some(MovementStrategy.SeparateColumns({ debit, credit }));
};

const columnsFit = (layout: StatementLayout, width: number): boolean =>
  [
    layout.date,
    layout.description,
    layout.amount,
    layout.debit,
    layout.credit,
    layout.type,
    layout.currency,
  ].every((column) => column === null || (column >= 0 && column < width));

const layoutPlan = (sheet: StatementSheet, layout: StatementLayout): Option.Option<Plan> => {
  const { header, date } = layout;

  if (!layout.isStatement || header === null || date === null || header >= statementSampleRows) {
    return Option.none();
  }

  const top = sheet.rows[header];

  if (
    top === undefined ||
    !columnsFit(layout, top.fields.length) ||
    Result.isSuccess(writtenDate(sourceCell({ row: top, column: date })))
  ) {
    return Option.none();
  }

  return Option.map(strategyOf(layout), (strategy) => ({
    header,
    date,
    strategy,
    description: Option.fromNullOr(layout.description),
    currencyColumn: Option.fromNullOr(layout.currency),
    currency: currencyCode(layout.currencyCode ?? "COP"),
    dateOrder: Option.fromNullOr(layout.dateOrder),
    directionRule: DirectionRule.Learned({ labels: layout.movements }),
  }));
};

const planOf = ({ sheet, layout }: SheetReading): Option.Option<Plan> =>
  hasKnownHeader(sheet)
    ? Option.some(knownPlan)
    : Option.flatMap(layout, (seen) => layoutPlan(sheet, seen));

const summaryText =
  /^(?:(?:nuevo|su)\s+)?saldos?\b|^cupo(?:\s+(?:disponible|total|utilizado))?\s*:?$|^disponible(?:\s+(?:inicial|final|anterior|actual|total))?\s*:?$|^(?:sub)?total(?:es)?(?:\s*:|\s+(?:de|d[eé]bitos?|cr[eé]ditos?|retiros?|abonos?|cargos?|compras?|movimientos?)\b|$)|^(?:opening|closing|beginning|ending|previous)\s+balance\b/iu;

type RowFacts = Readonly<{
  standing: Result.Result<void, Doubt>;
  amount: Result.Result<string, Doubt>;
  currency: Result.Result<Currency, Doubt>;
  direction: Result.Result<Direction, Doubt>;
  occurredAt: Result.Result<DateTime.Utc, Doubt>;
  counterparty: Result.Result<Option.Option<Counterparty>, Doubt>;
}>;

const noFacts = (doubt: Doubt): RowFacts => ({
  standing: Result.fail(doubt),
  amount: Result.fail(doubt),
  currency: Result.fail(doubt),
  direction: Result.fail(doubt),
  occurredAt: Result.fail(doubt),
  counterparty: Result.fail(doubt),
});

const moneyOf = ({ amount, currency }: RowFacts): Result.Result<Money, Doubt> =>
  Result.flatMap(Result.all({ amount, currency }), (money) =>
    Result.fromOption(Schema.decodeOption(Money)(money), () => invalidFacts)
  );

const draftText = (text: Result.Result<string, Doubt>): string => Result.getOrElse(text, () => "");

const draftOf = (facts: RowFacts): ReviewDraft => ({
  amount: draftText(
    Result.isSuccess(facts.currency)
      ? Result.map(moneyOf(facts), ({ amount }: ReadonlyMoney) => encodeMoneyAmount(amount))
      : facts.amount
  ),
  currency: Result.getSuccess(facts.currency),
  direction: Result.getSuccess(facts.direction),
  counterparty: Result.getSuccess(facts.counterparty).pipe(
    Option.flatten,
    Option.getOrElse(() => "")
  ),
  occurredAt: facts.occurredAt.pipe(Result.map(DateTime.formatIso), draftText),
  categoryId: Option.none(),
  userProvidedFields: [],
});

const reviewRow = (
  { recordNumber, evidence }: ParsedStatementRow,
  { reason, message }: Doubt,
  suggestions: Option.Option<ReviewDraft>
): InterpretedStatementRow => ({
  outcome: "needs-review",
  recordNumber,
  evidence,
  reason,
  issues: [{ path: "", message }],
  suggestions,
});

type RowToConclude = Readonly<{
  row: ParsedStatementRow;
  facts: RowFacts;
  currencyBasis: CurrencyBasis;
  readAt: DateTime.Utc;
}>;

const concludeRow = ({
  row,
  facts,
  currencyBasis,
  readAt,
}: RowToConclude): InterpretedStatementRow => {
  const accepted = Result.gen(function* () {
    const complete = {
      money: yield* moneyOf(facts),
      direction: yield* facts.direction,
      occurredAt: yield* facts.occurredAt,
      counterparty: yield* facts.counterparty,
    };

    yield* facts.standing;

    if (DateTime.isGreaterThan(complete.occurredAt, readAt)) {
      return yield* Result.fail(invalidFacts);
    }

    return {
      outcome: "accepted" as const,
      recordNumber: row.recordNumber,
      evidence: row.evidence,
      currencyBasis,
      extraction: yield* Result.fromOption(
        TransactionExtraction.makeOption(complete),
        () => invalidFacts
      ),
    };
  });

  return Result.getOrElse(accepted, (doubt) => reviewRow(row, doubt, Option.some(draftOf(facts))));
};

const localMidnight = (iso: string, timeZone: string): Option.Option<DateTime.Utc> => {
  const [year = 0, month = 0, day = 0] = iso.split("-").map(Number);

  const midnight = DateTime.makeZoned({ year, month, day }, { timeZone, adjustForTimeZone: true });

  return Option.isSome(midnight) && DateTime.formatIsoDate(midnight.value) === iso
    ? Option.map(midnight, DateTime.toUtc)
    : Option.none();
};

const sameFields = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((field, index) => field === right[index]);

type Entry = Readonly<{
  row: ParsedStatementRow;
  index: number;
  aligned: boolean;
  movement: Result.Result<Movement, Doubt>;
  date: Result.Result<WrittenDate, Doubt>;
}>;

const successes = <A>(facts: ReadonlyArray<Result.Result<A, Doubt>>): ReadonlyArray<A> =>
  facts.flatMap((fact) => fact.pipe(Result.getSuccess, Option.toArray));

const lastAmbiguousDay = 12;

const maySwapDayAndMonth = (iso: string): boolean =>
  Number(iso.split("-").at(2)) <= lastAmbiguousDay;

const counterpartyIn = (
  row: ParsedStatementRow,
  column: number
): Result.Result<Option.Option<Counterparty>, Doubt> => {
  if (SourceCell.$is("Unsafe")(sourceCell({ row, column }))) return Result.fail(unsafeCell);

  const text = (row.fields[column] ?? "").trim();

  return text === ""
    ? Result.succeed(Option.none())
    : Schema.decodeOption(Counterparty)(text).pipe(
        Option.map(Option.some),
        Result.fromOption(() => invalidFacts)
      );
};

const labelOf = ({ directionRule }: Plan, index: number): Option.Option<SampleLabel> =>
  DirectionRule.$match(directionRule, {
    Known: () => Option.none(),
    Learned: ({ labels }) =>
      index < statementSampleRows
        ? Option.some(labels.find(({ row }) => row === index)?.direction ?? "unclear")
        : Option.none(),
  });

const spansLines = ({ evidence }: ParsedStatementRow): boolean =>
  evidence.sourceFormat === "csv" && /[\r\n]/u.test(evidence.rawRecord.trim());

type TableInput = Readonly<{ sheet: StatementSheet; plan: Plan }>;

type TableEntries = Readonly<{
  header: ReadonlyArray<string>;
  above: ReadonlyArray<Entry>;
  body: ReadonlyArray<Entry>;
}>;

const tableEntries = ({ sheet, plan }: TableInput): TableEntries => {
  const { strategy } = plan;
  const header = sheet.rows[plan.header]?.fields ?? [];

  const entries = sheet.rows.map((row, index): Entry => {
    const aligned =
      !spansLines(row) && row.fields.slice(header.length).every((field) => field.trim() === "");

    return {
      row,
      index,
      aligned,
      movement: aligned ? movementIn({ row, strategy, header }) : Result.fail(misaligned),
      date: writtenDate(sourceCell({ row, column: plan.date })),
    };
  });

  return {
    header,
    above: entries.slice(0, plan.header),
    body: entries.slice(plan.header + 1).filter(({ row }) => !sameFields(row.fields, header)),
  };
};

const dateLabel =
  /^(?:fecha|per[ií]odo|corte|desde|hasta|date|period|pague|vencimiento|pr[oó]ximo|pago (?:m[ií]nimo|oportuno|total))(?!\p{L})/iu;

const isLabelled = ({ fields }: ParsedStatementRow): boolean =>
  dateLabel.test((fields.find((field) => field.trim() !== "") ?? "").trim());

const scaledHeading = /(?<!\p{L})(?:miles|millones|thousands|millions)(?!\p{L})/iu;

const scaledTitle =
  /(?<!\p{L}|\d\)? ?)mil(?:es|lones) de (?:pesos|d[oó]lares)|^\P{L}*(?:cifras|valores)(?: expresad[oa]s)? en mil(?:es|lones)/iu;

const isScaled = (strategy: MovementStrategy, { header, above }: TableEntries): boolean =>
  amountColumns(strategy).some((column) => scaledHeading.test(header[column] ?? "")) ||
  above.some(({ row }) => row.fields.some((field) => scaledTitle.test(field)));

type TableRules = Readonly<{
  currency: CurrencyProof;
  isScaled: boolean;
  meanings: Meanings;
  notation: Option.Option<Notation>;
  dateOrder: Option.Option<DateOrder>;
  writesDates: boolean;
}>;

const isSummary = ({ fields }: ParsedStatementRow): boolean =>
  fields.some((field) => summaryText.test(field.trim()));

const letter = /\p{L}/u;

const amountPlace = ({ row, strategy, header }: RowOfTable, column: number): number => {
  const extra = Math.max(0, row.fields.length - header.length);
  const isIndented = /^\s/u.test(header[column] ?? "");

  const found = row.fields
    .slice(column, column + extra + 1)
    .findIndex(
      (field) => /\d/u.test(field) && !letter.test(field) && (isIndented || !/^\s/u.test(field))
    );

  return extra === 0 || MovementStrategy.$is("SeparateColumns")(strategy)
    ? column
    : column + (found < 0 ? extra : found);
};

type Sign = "+" | "-";

type WrittenSigns = Readonly<{ column: number; signs: ReadonlyArray<Sign> }>;

const signsPossible = (field: string): ReadonlyArray<Sign> => {
  const shown = field.replaceAll("\u2212", "-").trim();

  if (!/\d/u.test(shown)) return ["+", "-"];

  if (!/[1-9]/u.test(shown)) return [];

  return /^\D*[-(]|\d-\D*$/u.test(shown) ? ["-"] : ["+"];
};

const possibleSignals = (table: RowOfTable): ReadonlyArray<string> => {
  const { row, strategy, header } = table;
  const extra = Math.max(0, row.fields.length - header.length);

  const written = amountColumns(strategy).map((column) => ({
    column,
    signs: signsPossible(row.fields[amountPlace(table, column)] ?? ""),
  }));

  return MovementStrategy.$match(strategy, {
    SignedColumn: () =>
      written.flatMap(({ column, signs }: WrittenSigns) => signs.map((sign) => `${column}${sign}`)),
    MarkedColumn: ({ marker }) =>
      [...new Set([marker, marker + extra])].flatMap((at) =>
        written.flatMap(({ signs }: WrittenSigns) =>
          signs.map((sign) => `${(row.fields[at] ?? "").trim().toLocaleUpperCase("en-US")}${sign}`)
        )
      ),
    SeparateColumns: () => {
      const signals = written.flatMap(({ column, signs: [sign, ...others] }: WrittenSigns) =>
        sign === undefined || others.length > 0 ? [] : [`${column}${sign}`]
      );

      return signals.length === 1 ? signals : [];
    },
  });
};

type LabelledEntry = Readonly<{ entry: Entry; label: SampleLabel }>;

const countsAsEvidence = ({ entry: { row, date, movement }, label }: LabelledEntry): boolean =>
  label !== "unclear" ||
  (Result.isSuccess(date) &&
    !isSummary(row) &&
    (Result.isSuccess(movement) || mayBeMovement(row.fields)));

const evidenceOf = (
  { plan, header }: Readonly<{ plan: Plan; header: ReadonlyArray<string> }>,
  entry: Entry
): ReadonlyArray<LabelledSignals> =>
  Option.toArray(labelOf(plan, entry.index))
    .filter((label) => countsAsEvidence({ entry, label }))
    .map((label) => ({
      label,
      signals: Result.match(entry.movement, {
        onFailure: () => possibleSignals({ row: entry.row, strategy: plan.strategy, header }),
        onSuccess: ({ signal }) => [signal],
      }),
    }));

const currencyProof = (
  { sheet, plan }: TableInput,
  { header, above, body }: TableEntries
): CurrencyProof => {
  const undated = (entries: ReadonlyArray<Entry>): ReadonlyArray<ParsedStatementRow> =>
    entries.flatMap(({ row, date }) => (Result.isFailure(date) ? [row] : []));

  const marker = MovementStrategy.$is("MarkedColumn")(plan.strategy) ? [plan.strategy.marker] : [];

  return proveCurrency({
    name: sheet.name,
    header,
    amounts: amountColumns(plan.strategy),
    known: [plan.date, ...Option.toArray(plan.description), ...marker],
    column: plan.currencyColumn,
    claim: plan.currency,
    above: undated(above),
    between: undated(body),
    rows: body.flatMap(({ row, aligned }) => (aligned ? [row] : [])),
  });
};

const tableRules = (input: TableInput, entries: TableEntries): TableRules => {
  const { plan } = input;
  const { body } = entries;
  const table = body.filter(({ aligned }) => aligned);
  const movements = successes(table.map(({ movement }) => movement));
  const dates = successes(table.map(({ date }) => date));

  return {
    currency: currencyProof(input, entries),
    isScaled: isScaled(plan.strategy, entries),
    meanings: DirectionRule.$match(plan.directionRule, {
      Known: ({ meanings }) => meanings,
      Learned: () =>
        learnMeanings(plan.strategy, {
          movements,
          evidence: body.flatMap((entry) => evidenceOf({ plan, header: entries.header }, entry)),
        }),
    }),
    notation: settleNotation(movements.map(({ amount }) => amount.digits)),
    dateOrder: settle({ cells: dates.map(({ days }) => days), claim: plan.dateOrder }),
    writesDates: dates.some(({ source }) => source === "text"),
  };
};

const standingOf = (
  { row, index }: Entry,
  plan: Plan,
  direction: Result.Result<Direction, Doubt>
): Result.Result<void, Doubt> => {
  if (index < plan.header) return Result.fail(aboveHeader);

  if (isSummary(row)) return Result.fail(unclearMovement);

  return Option.match(labelOf(plan, index), {
    onNone: () => Result.void,
    onSome: (label) => {
      if (label === "unclear") return Result.fail(unclearMovement);

      return Result.isSuccess(direction) && direction.success !== label
        ? Result.fail(unclearDirection)
        : Result.void;
    },
  });
};

const occurredAtIn = (
  { date }: Entry,
  { dateOrder, writesDates }: TableRules,
  timeZone: string
): Result.Result<DateTime.Utc, Doubt> =>
  Result.flatMap(date, ({ source, days }) =>
    resolve({ cell: days, settled: dateOrder }).pipe(
      Option.filter((iso) => !(writesDates && source === "sheet" && maySwapDayAndMonth(iso))),
      Option.flatMap((iso) => localMidnight(iso, timeZone)),
      Result.fromOption(() => missingDate)
    )
  );

const readTable = (
  input: TableInput,
  { timeZone, readAt }: ReadingContext
): ReadonlyArray<InterpretedStatementRow> => {
  const { plan } = input;
  const entries = tableEntries(input);
  const rules = tableRules(input, entries);

  const factsOf = (entry: Entry): RowFacts => {
    const { row, movement } = entry;

    if (!entry.aligned) return noFacts(misaligned);

    const direction = Result.flatMap(movement, ({ signal }) =>
      Result.fromOption(Option.fromUndefinedOr(rules.meanings[signal]), () => unclearDirection)
    );

    return {
      standing: standingOf(entry, plan, direction),
      direction,
      amount: Result.flatMap(movement, ({ amount }) =>
        Result.fromOption(
          rules.isScaled
            ? Option.none()
            : resolve({ cell: amount.digits, settled: rules.notation }),
          () => missingAmount
        )
      ),
      currency: rules.currency.inRow(row),
      occurredAt: occurredAtIn(entry, rules, timeZone),
      counterparty: Option.match(plan.description, {
        onNone: () => Result.succeed(Option.none()),
        onSome: (column) => counterpartyIn(row, column),
      }),
    };
  };

  const datedAbove = entries.above.filter(
    ({ row, date }) => mayBeMovement(row.fields) && !(isLabelled(row) && Result.isFailure(date))
  );

  return [...datedAbove, ...entries.body].map((entry) =>
    concludeRow({
      row: entry.row,
      facts: factsOf(entry),
      currencyBasis: rules.currency.basis,
      readAt,
    })
  );
};

type PlannedSheet = SheetReading & Readonly<{ plan: Option.Option<Plan> }>;

const unmappedRow = (row: ParsedStatementRow): InterpretedStatementRow =>
  reviewRow(
    row,
    { reason: "mapping-unavailable", message: "Statement mapping is unavailable." },
    Option.none()
  );

const unmappedRows = ({ rows }: StatementSheet): ReadonlyArray<InterpretedStatementRow> =>
  rows
    .filter(({ fields }, index) => index > 0 || fields.some((field) => /\d/u.test(field)))
    .map(unmappedRow);

const summaryRows = ({ rows }: StatementSheet): ReadonlyArray<InterpretedStatementRow> =>
  rows.filter(({ fields }) => mayBeMovement(fields)).map(unmappedRow);

const headingsOf = ({ sheet, plan }: PlannedSheet): ReadonlyArray<string> => {
  const header = Option.match(plan, { onNone: () => 0, onSome: (found: Plan) => found.header });

  return sheet.rows[header]?.fields ?? [];
};

export const readStatement = ({
  sheets,
  ...context
}: ReadingContext &
  Readonly<{
    sheets: readonly [SheetReading, ...ReadonlyArray<SheetReading>];
  }>): StatementReading => {
  const planned = sheets.map((reading): PlannedSheet => ({ ...reading, plan: planOf(reading) }));
  const oneIsMapped = planned.some(({ plan }: PlannedSheet) => Option.isSome(plan));
  const [headers = [], ...others] = planned.map(headingsOf);

  return {
    headers: others.every((other) => sameFields(other, headers)) ? headers : [],
    rows: planned.flatMap(({ sheet, layout, plan }: PlannedSheet) => {
      if (Option.isSome(plan)) return readTable({ sheet, plan: plan.value }, context);

      return oneIsMapped &&
        Option.exists(layout, ({ isStatement }: StatementLayout) => !isStatement)
        ? summaryRows(sheet)
        : unmappedRows(sheet);
    }),
  };
};
