import type { Budget } from "@fidy/server/client";
import { Effect, Match, Option, Struct } from "effect";
import type { SessionFailure } from "@/session/contract";
import {
  type LedgerClient,
  type SessionOf,
  ifStillCurrent,
  retryUnanswered,
} from "@/session/ledger-client";
import { type BearerMissing, RetryKey } from "@/transport/http";
import type { SentBudgetEdit } from "./contract";

type Budgets = LedgerClient["budgets"];

type WriteFailure = Effect.Error<
  ReturnType<Budgets["createBudget"] | Budgets["updateBudget"] | Budgets["deleteBudget"]>
>;

export type SendFailure = WriteFailure | BearerMissing | SessionFailure;

export const isRefusal = ({ _tag }: SendFailure): boolean =>
  _tag === "NotFound" || _tag === "ValidationFailed";

export const sendEdit = ({
  client: { budgets },
  session,
  sent: { key, edit },
}: Readonly<{
  client: LedgerClient;
  session: SessionOf;
  sent: Pick<SentBudgetEdit, "key" | "edit">;
}>): Effect.Effect<void, SendFailure> => {
  const answered = <A, E extends WriteFailure>(
    request: Effect.Effect<A, E>
  ): Effect.Effect<void, E | BearerMissing> =>
    ifStillCurrent({ ...session, request }).pipe(retryUnanswered, Effect.asVoid);

  const once = Effect.provideService(RetryKey, Option.some(key));

  return Match.value(edit).pipe(
    Match.tagsExhaustive({
      Saved: ({ id, month, category, group, cap, created, changed }) =>
        created
          ? budgets
              .createBudget({
                payload: { id, categoryId: category, cap, month, groupName: group },
              })
              .pipe(answered, once)
          : budgets
              .updateBudget({
                params: { id },
                payload: { month, ...Struct.pick({ cap, groupName: group }, changed) },
              })
              .pipe(answered, once),
      GroupChanged: ({ month, group, to, members }) => {
        const names = { from: group.name, name: to.name };

        const changed =
          to.currency === group.currency ? names : { ...names, currency: to.currency };

        const changedThrough = (
          id: Budget["id"],
          retryKey: string
        ): Effect.Effect<void, SendFailure> =>
          budgets
            .updateBudget({ params: { id }, payload: { month, group: changed } })
            .pipe(answered, Effect.provideService(RetryKey, Option.some(retryKey)));

        const [first, ...others] = members;

        return others.reduce(
          (attempt, id) =>
            Effect.catchTag(attempt, "NotFound", () => changedThrough(id, `${key}_${id}`)),
          changedThrough(first, key)
        );
      },
      Removed: (removed) =>
        Effect.forEach(
          removed.budgets,
          (id) =>
            budgets.deleteBudget({ params: { id } }).pipe(
              answered,
              Effect.catchTag("NotFound", () => Effect.void)
            ),
          { discard: true }
        ),
    })
  );
};
