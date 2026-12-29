import {
  type CanonicalInput,
  type CanonicalSuccess,
  type Transaction,
  TransactionId,
  categoryIds,
} from "@fidy/server/client";
import { Array as Arr, DateTime, Match, Option, Order } from "effect";

type Detail = CanonicalSuccess<"ingestion.getReviewItem">["data"];

type Material = CanonicalSuccess<"ingestion.getReviewMaterial">["data"];

type Edit = CanonicalInput<"ingestion.applyReviewEdit">["payload"];

type Workspace = CanonicalSuccess<"ingestion.getReviewWorkspace">["data"];

export type ServedReview = Readonly<{ detail: Detail; material: Material }>;

const soonestFirst = Order.mapInput(
  DateTime.Order,
  ({ detail }: ServedReview) => detail.item.expiresAt
);

const isPending = ({ detail }: ServedReview): boolean => detail.item.status === "pending";

export const readWorkspace = ({
  reviews,
  reviewsPerPage,
}: Readonly<{ reviews: ReadonlyArray<ServedReview>; reviewsPerPage: number }>): Workspace => {
  const pending = reviews.filter(isPending).toSorted(soonestFirst);

  return {
    pendingCount: pending.length,
    total: pending.length,
    items: pending.slice(0, reviewsPerPage).map(({ detail }) => detail.item),
    selectedDetail: Option.none(),
  };
};

export const reviewNumbered = ({
  reviews,
  id,
}: Readonly<{ reviews: ReadonlyArray<ServedReview>; id: string }>): Option.Option<ServedReview> =>
  Arr.findFirst(reviews, ({ detail }) => detail.item.id === id);

type Resolution = Readonly<{
  reviews: ReadonlyArray<ServedReview>;
  detail: Detail;
  recorded: Option.Option<Transaction>;
}>;

const recordedFrom = (edit: Edit, now: DateTime.Utc): Option.Option<Transaction> =>
  Match.value(edit).pipe(
    Match.tag("Create", ({ id, extraction, categoryId }) =>
      Option.some({
        ...extraction,
        id: TransactionId.make(id.replace(/^./u, "9")),
        categoryId: Option.getOrElse(categoryId, () => categoryIds.otros),
        notes: Option.none(),
        createdAt: now,
        revision: 0,
      })
    ),
    Match.orElse(() => Option.none())
  );

const resolvedItem = (
  { item, revision }: Detail,
  recorded: Option.Option<Transaction>
): Detail["item"] => {
  const { status: _status, transactionId: _transactionId, ...metadata } = item;
  const next = { ...metadata, revision: revision + 1 };

  return Option.match(recorded, {
    onNone: () => ({ ...next, status: "skipped", transactionId: Option.none() }),
    onSome: ({ id }) => ({ ...next, status: "created", transactionId: id }),
  });
};

const referencesOf = (edit: Edit): ReadonlyArray<Readonly<{ id: string; revision: number }>> =>
  "items" in edit ? edit.items : [edit];

export const resolveReview = ({
  reviews,
  edit,
  now,
}: Readonly<{
  reviews: ReadonlyArray<ServedReview>;
  edit: Edit;
  now: DateTime.Utc;
}>): Option.Option<Resolution> =>
  Arr.head(referencesOf(edit)).pipe(
    Option.flatMap(({ id, revision }) =>
      reviewNumbered({ reviews: reviews.filter(isPending), id }).pipe(
        Option.filter(({ detail }) => detail.revision === revision)
      )
    ),
    Option.map((review) => {
      const recorded = recordedFrom(edit, now);

      const detail: Detail = {
        ...review.detail,
        revision: review.detail.revision + 1,
        item: resolvedItem(review.detail, recorded),
      };

      return {
        reviews: reviews.map((each) => (each === review ? { ...review, detail } : each)),
        detail,
        recorded,
      };
    })
  );
