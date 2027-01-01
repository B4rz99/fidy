import { type CanonicalInput, Transaction, type TransactionId } from "@fidy/server/client";
import { encodeMoneyAmount } from "@fidy/server/money";
import { Array as Arr, DateTime, Equal, Option, Order, Schema, Struct } from "effect";
import { Atom } from "effect/reactivity";
import {
  Detail,
  Draft,
  amountText,
  dayAt,
  draftMoney,
  nonBlankText,
  startOfDay,
} from "@/features/quick-record/contract";
import { Asistente, Movimientos } from "@/navigation/routes";

const StoredTransaction = Transaction.pipe(Schema.toCodecJson);

const Question = Schema.Literals([
  "Discard",
  "Delete",
  "Deleting",
  "DeletionFailed",
  "DeletionRefused",
]);

export type Question = typeof Question.Type;

export const OpenedCorrection = Schema.Struct({
  transaction: StoredTransaction,
  initial: Draft,
  draft: Draft,
  opened: Schema.OptionFromNullOr(Detail),
  missingAmount: Schema.Boolean,
  question: Schema.OptionFromNullOr(Question),
  from: Schema.Union([Asistente, Movimientos]),
});

export type OpenedCorrection = typeof OpenedCorrection.Type;

export const SentCorrection = Schema.Struct({
  key: Schema.String,
  original: StoredTransaction,
  corrected: StoredTransaction,
  status: Schema.Literals(["Sending", "Failed", "FailureHidden", "Gone"]),
});

export type SentCorrection = typeof SentCorrection.Type;

export const Corrections = Schema.Struct({
  open: Schema.OptionFromNullOr(OpenedCorrection),
  sent: Schema.Array(SentCorrection),
  confirmed: Schema.Struct({
    outcome: Schema.Literals(["Corrected", "Deleted"]),
    count: Schema.Int,
  }),
});

export type Corrections = typeof Corrections.Type;

export const noCorrections: Corrections = {
  open: Option.none(),
  sent: [],
  confirmed: { outcome: "Corrected", count: 0 },
};

export type UpdateCorrections = (state: Corrections) => Partial<Corrections>;

export const correctionsAtom: Atom.Writable<Corrections, UpdateCorrections> = Atom.writable(
  () => noCorrections,
  (context, update: UpdateCorrections) => {
    const state = context.get(correctionsAtom);

    context.setSelf({ ...state, ...update(state) });
  }
).pipe(Atom.keepAlive);

export const sentCorrectionsAtom = Atom.make((get) => get(correctionsAtom).sent);

export const nextUnsavedCorrection = ({
  sent,
}: Pick<Corrections, "sent">): Option.Option<SentCorrection> =>
  Arr.findFirst(sent, ({ status }) => status === "Failed" || status === "Gone");

export const draftOf = ({
  transaction,
  timeZone,
}: Readonly<{ transaction: Transaction; timeZone: string }>): Draft => ({
  direction: transaction.direction,
  amount: transaction.money.amount.pipe(encodeMoneyAmount, amountText),
  day: Option.some(dayAt({ instant: transaction.occurredAt, timeZone })),
  category: Option.some(transaction.categoryId),
  counterparty: Option.getOrElse(transaction.counterparty, () => ""),
  notes: Option.getOrElse(transaction.notes, () => ""),
});

type InZone = Readonly<{ correction: OpenedCorrection; timeZone: string }>;

export const correctedBy = ({
  correction: { transaction, initial, draft },
  timeZone,
}: InZone): Option.Option<Transaction> => {
  const money =
    draft.amount === initial.amount
      ? Option.some(transaction.money)
      : draftMoney({ amount: draft.amount, currency: transaction.money.currency });

  return Option.map(money, (corrected) => ({
    ...transaction,
    money: corrected,
    direction: draft.direction,
    categoryId: Option.getOrElse(draft.category, () => transaction.categoryId),
    counterparty: nonBlankText(draft.counterparty),
    notes: nonBlankText(draft.notes),
    occurredAt: draft.day.pipe(
      Option.filter((day) => !Option.contains(initial.day, day)),
      Option.match({
        onNone: () => transaction.occurredAt,
        onSome: (day) => DateTime.toUtc(startOfDay({ day, timeZone })),
      })
    ),
  }));
};

const correctable = [
  "money",
  "direction",
  "categoryId",
  "counterparty",
  "notes",
  "occurredAt",
] as const;

type Versions = Pick<SentCorrection, "original" | "corrected">;

type Fact = (typeof correctable)[number];

const changedFacts = ({ original, corrected }: Versions): ReadonlyArray<Fact> =>
  correctable.filter((fact) => !Equal.equals(original[fact], corrected[fact]));

export const changesBetween = ({
  original,
  corrected,
}: Versions): CanonicalInput<"transactions.updateTransaction">["payload"]["changes"] =>
  Struct.pick(
    {
      money: corrected.money,
      direction: corrected.direction,
      categoryId: corrected.categoryId,
      counterparty: Option.getOrNull(corrected.counterparty),
      notes: Option.getOrNull(corrected.notes),
      occurredAt: corrected.occurredAt,
    },
    changedFacts({ original, corrected })
  );

export const hasChanges = (facts: Versions): boolean => changedFacts(facts).length > 0;

const withChangedFacts = (transaction: Transaction, correction: Versions): Transaction => ({
  ...transaction,
  ...Struct.pick(correction.corrected, changedFacts(correction)),
});

export const rebased = ({
  correction,
  current,
}: Readonly<{ correction: Versions; current: Transaction }>): Versions => ({
  original: current,
  corrected: withChangedFacts(current, correction),
});

const withoutFactsOf =
  (later: ReadonlyArray<SentCorrection>) =>
  (failed: SentCorrection): SentCorrection => ({
    ...failed,
    corrected: {
      ...failed.corrected,
      ...Struct.pick(failed.original, later.flatMap(changedFacts)),
    },
  });

export const withoutSuperseded = (
  sent: ReadonlyArray<SentCorrection>
): ReadonlyArray<SentCorrection> =>
  sent.flatMap((each, index) => {
    const later = sent.slice(index + 1).filter(({ original }) => original.id === each.original.id);

    if (each.status === "Sending" || later.length === 0) return [each];

    return Option.toArray(Option.liftPredicate(withoutFactsOf(later)(each), hasChanges));
  });

export const isChanged = ({ correction, timeZone }: InZone): boolean =>
  Option.match(correctedBy({ correction, timeZone }), {
    onNone: () => true,
    onSome: (corrected) => hasChanges({ original: correction.transaction, corrected }),
  });

export type Replacement = Readonly<{ id: TransactionId; by: Option.Option<Transaction> }>;

export const withReplacement = ({
  transactions,
  replacement: { id, by },
}: Readonly<{
  transactions: ReadonlyArray<Transaction>;
  replacement: Replacement;
}>): ReadonlyArray<Transaction> =>
  transactions.flatMap((each) => {
    if (each.id === id) return Option.toArray(by);

    return Option.exists(by, (saved) => saved.id === each.id) ? [] : [each];
  });

const newestFirst = Order.combineAll<Transaction>([
  Order.mapInput(Order.flip(DateTime.Order), ({ occurredAt }) => occurredAt),
  Order.mapInput(Order.flip(DateTime.Order), ({ createdAt }) => createdAt),
]);

export const withCorrections = ({
  transactions,
  sent,
}: Readonly<{
  transactions: ReadonlyArray<Transaction>;
  sent: ReadonlyArray<SentCorrection>;
}>): ReadonlyArray<Transaction> => {
  const sending = sent.filter(({ status }) => status === "Sending");

  return Arr.sort(
    transactions.map((transaction) =>
      sending
        .filter(({ original }) => original.id === transaction.id)
        .reduce(withChangedFacts, transaction)
    ),
    newestFirst
  );
};
