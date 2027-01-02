import {
  type CanonicalSuccess,
  type Currency,
  type ListedNotice,
  NeedsReviewItemId,
  ReviewDraft,
  Transaction,
  TransactionId,
  User,
  categoryIds,
} from "@fidy/server/client";
import { DateTime, Option, Schema } from "effect";
import type { Account } from "./in-process-server";
import { servedAgent } from "./served-conversations";
import { servedConsent } from "./served-consent";
import type { ServedBudget } from "./served-budgets";
import type { ServedRecurring } from "./served-recurring";
import type { ServedReview } from "./served-reviews";

const uuidSuffixLength = 12;

const numbered = (prefix: string, index: number): string =>
  `${prefix}-0000-4000-8000-${String(index).padStart(uuidSuffixLength, "0")}`;

export const now = DateTime.makeUnsafe("2026-03-18T15:00:00.000Z");

export const idOf = (index: number): TransactionId =>
  TransactionId.make(numbered("10000001", index));

export const reviewIdOf = (index: number): NeedsReviewItemId =>
  NeedsReviewItemId.make(numbered("20000001", index));

export const alice = numbered("30000001", 1);

export const bob = numbered("30000001", 2);

const user = (id: string): User =>
  Schema.decodeSync(User)({
    id,
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone: "America/Bogota",
    trialPeriod: { startedAt: "2026-01-01T00:00:00.000Z", endsAt: "2026-01-08T00:00:00.000Z" },
    createdAt: "2026-01-01T00:00:00.000Z",
  });

type Movement = Partial<
  typeof Transaction.Encoded & Readonly<{ amount: string; currency: Currency }>
> &
  Readonly<{ index: number }>;

export const movement = ({
  index,
  amount = "1000",
  currency = "COP",
  ...facts
}: Movement): Transaction =>
  Schema.decodeSync(Transaction)({
    id: idOf(index),
    money: { amount, currency },
    direction: "outflow",
    categoryId: categoryIds.mercado,
    occurredAt: now.pipe(DateTime.subtract({ minutes: index }), DateTime.formatIso),
    createdAt: "2026-03-18T14:59:00.000Z",
    revision: 0,
    ...facts,
  });

export const usualMovements: ReadonlyArray<Transaction> = [
  movement({
    index: 1,
    amount: "4800000",
    counterparty: "Acme S.A.",
    direction: "inflow",
    categoryId: categoryIds.ingresos,
    occurredAt: "2026-03-18T14:00:00.000Z",
  }),
  movement({
    index: 2,
    amount: "48500",
    counterparty: "El Corral",
    categoryId: categoryIds.restaurantes,
    notes: "Almuerzo con Laura",
    occurredAt: "2026-03-18T13:30:00.000Z",
  }),
  movement({
    index: 3,
    amount: "92000",
    counterparty: "Crepes & Waffles",
    categoryId: categoryIds.restaurantes,
    occurredAt: "2026-03-17T23:00:00.000Z",
  }),
  movement({
    index: 4,
    amount: "236400",
    counterparty: "Éxito",
    occurredAt: "2026-03-17T16:00:00.000Z",
  }),
  movement({
    index: 5,
    amount: "18000",
    counterparty: "Cabify",
    categoryId: categoryIds.transporte,
    occurredAt: "2026-02-10T12:00:00.000Z",
  }),
];

export const manyMovements = (count: number): ReadonlyArray<Transaction> =>
  Array.from({ length: count }, (_, index) =>
    movement({ index: index + 1, counterparty: `Comercio ${index + 1}` })
  );

export const namesOf = (
  records: ReadonlyArray<Pick<Transaction, "counterparty">>
): ReadonlyArray<string> =>
  records.map(({ counterparty }) => Option.getOrElse(counterparty, () => "Sin nombre"));

type Item = CanonicalSuccess<"ingestion.getReviewItem">["data"]["item"];

type Facts = Partial<typeof ReviewDraft.Encoded>;

type Waiting = Partial<
  Readonly<{ source: Item["source"]; text: string; suggestions: Facts; draft: Facts }>
> &
  Readonly<{ index: number }>;

const draftWith = (facts: Facts): ReviewDraft =>
  Schema.decodeSync(ReviewDraft)({
    amount: "",
    counterparty: "",
    occurredAt: "",
    userProvidedFields: [],
    ...facts,
  });

export const waitingReview = ({
  index,
  source = "email",
  text = `original ${index}`,
  suggestions,
  draft,
}: Waiting): ServedReview => ({
  detail: {
    revision: 0,
    draft: Option.map(Option.fromUndefinedOr(draft), draftWith),
    suggestions: Option.map(Option.fromUndefinedOr(suggestions), draftWith),
    item: {
      id: reviewIdOf(index),
      revision: 0,
      source,
      reason: "unknown-format",
      timeZone: user(alice).timeZone,
      createdAt: now,
      expiresAt: DateTime.add(now, { days: index }),
      preview: Option.none(),
      status: "pending",
      transactionId: Option.none(),
    },
  },
  material: { available: true, text, truncated: false },
});

const complete = {
  currency: "COP",
  direction: "outflow",
  occurredAt: "2026-03-17T23:42:00.000Z",
} as const;

export const usualReviews: ReadonlyArray<ServedReview> = [
  waitingReview({
    index: 1,
    source: "statement",
    text: "TRANSF BANCOLOMBIA 320.000,00",
    suggestions: {
      amount: "320000",
      currency: "COP",
      counterparty: "Transferencia Bancolombia",
      occurredAt: "2026-03-17T05:00:00.000Z",
    },
  }),
  waitingReview({
    index: 2,
    suggestions: { ...complete, amount: "37900", counterparty: "Rappi" },
  }),
  waitingReview({
    index: 3,
    source: "media",
    suggestions: { ...complete, amount: "31250", counterparty: "Farmatodo" },
  }),
];

const firstAmount = 1000;

export const manyReviews = (count: number): ReadonlyArray<ServedReview> =>
  Array.from({ length: count }, (_, index) =>
    waitingReview({
      index: index + 1,
      suggestions: {
        ...complete,
        amount: String(firstAmount + index),
        counterparty: `Recibo ${index + 1}`,
      },
    })
  );

type Contents = Readonly<{
  transactions: ReadonlyArray<Transaction>;
  reviews: ReadonlyArray<ServedReview>;
  reviewsPerPage: number;
  budgets: ReadonlyArray<ServedBudget>;
  recurring: ServedRecurring;
  notices: ReadonlyArray<ListedNotice>;
}>;

export const accountOf = ({
  id,
  transactions,
  reviews,
  reviewsPerPage,
  budgets,
  recurring,
  notices,
}: Contents & Readonly<{ id: string }>): Account => ({
  user: user(id),
  ledger: { transactions, version: 1 },
  reviews,
  reviewsPerPage,
  budgets,
  recurring,
  agent: servedAgent(),
  notices,
  consent: servedConsent(id === alice ? "alice" : "bob"),
  hasRecoveryCode: true,
});
