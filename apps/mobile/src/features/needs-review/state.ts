import type { Category } from "@fidy/server/client";
import { Array as Arr, DateTime, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { type Day, dayAt } from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import { historyAtom } from "@/features/transactions/model";
import type { NeedsReviewState, OpenedReview, PendingItem, SentReview } from "./contract";
import { missingFacts } from "./facts";

export type ReviewQueue = Omit<NeedsReviewState, "open" | "pendingCount"> &
  Readonly<{
    total: number;
    items: ReadonlyArray<PendingItem>;
    open: Option.Option<OpenedReview>;
    ahead: Option.Option<OpenedReview>;
  }>;

type Update = (queue: ReviewQueue) => Partial<ReviewQueue>;

const unread: ReviewQueue = {
  loading: "Idle",
  opening: "Idle",
  total: 0,
  items: [],
  done: 0,
  open: Option.none(),
  ahead: Option.none(),
  openedFact: Option.none(),
  currencySearch: "",
  sent: [],
  confirmations: 0,
  latestAction: Option.none(),
};

export const reviewQueueAtom: Atom.Writable<ReviewQueue, Update> = Atom.writable(
  () => unread,
  (context, update: Update) => {
    const queue = context.get(reviewQueueAtom);

    context.setSelf({ ...queue, ...update(queue) });
  }
).pipe(Atom.keepAlive);

const isBackInQueue = ({ status }: SentReview): boolean =>
  status === "Failed" || status === "FailureHidden";

export const waiting = ({
  items,
  sent,
}: Pick<ReviewQueue, "items" | "sent">): ReadonlyArray<PendingItem> =>
  items.filter(({ id }) => !sent.some((each) => each.review.id === id && !isBackInQueue(each)));

export const pendingCountOf = (queue: Pick<ReviewQueue, "items" | "sent" | "total">): number =>
  queue.total - queue.items.length + waiting(queue).length;

export const latestSent = (
  { sent }: Pick<ReviewQueue, "sent">,
  ...statuses: ReadonlyArray<SentReview["status"]>
): Option.Option<SentReview> => Arr.findLast(sent, ({ status }) => statuses.includes(status));

export const reviewCategoriesAtom = Atom.make((get): ReadonlyArray<Category> => {
  const history = get(historyAtom);

  return Predicate.isTagged(history, "Ready")
    ? history.categories
    : Option.getOrElse(get.self<ReadonlyArray<Category>>(), () => []);
});

export const reviewTodayAtom = Atom.make((get): Day => {
  const today = get(todayAtom);

  return Option.match(get(reviewQueueAtom).open, {
    onNone: () => today,
    onSome: ({ timeZone }) => dayAt({ instant: DateTime.nowUnsafe(), timeZone }),
  });
});

export const needsReviewAtom = Atom.make((get): NeedsReviewState => {
  const queue = get(reviewQueueAtom);
  const { total: _total, items: _items, ahead: _ahead, open, ...shown } = queue;

  return {
    ...shown,
    pendingCount: pendingCountOf(queue),
    open: Option.map(open, (review) => ({ ...review, missing: missingFacts(review.facts) })),
  };
});
