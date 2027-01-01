import { Effect, Match, Option } from "effect";
import { BudgetsModel } from "@/features/budgets/model";
import { DashboardModel } from "@/features/dashboard/model";
import { monthFrom } from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import { RecurringModel } from "@/features/recurring/model";
import { CorrectionModel } from "@/features/transactions/model";
import { Navigator } from "@/navigation/navigator";
import { Inicio, Presupuestos, Recurrentes } from "@/navigation/routes";
import { WebSessionOwner } from "@/session/owner";
import type { CardLink } from "./contract";

const monthLength = 7;

export const inicioPeriod = ({
  month,
  today,
}: Readonly<{ month: string; today: string }>): Option.Option<"this-month" | "last-month"> => {
  if (today.startsWith(month)) return Option.some("this-month");

  return monthFrom({ day: today, months: -1 }).slice(0, monthLength) === month
    ? Option.some("last-month")
    : Option.none();
};

export const cardOpener = Effect.gen(function* () {
  const owner = yield* WebSessionOwner;
  const navigator = yield* Navigator;
  const dashboard = yield* DashboardModel;
  const budgets = yield* BudgetsModel;
  const recurring = yield* RecurringModel;
  const corrections = yield* CorrectionModel;

  const showSpending = Effect.fnUntraced(function* (month: string) {
    const today = (yield* owner.registry).get(todayAtom);

    yield* Option.match(inicioPeriod({ month, today }), {
      onNone: () => Effect.void,
      onSome: dashboard.selectPeriod,
    });
  });

  return (link: CardLink): Effect.Effect<void> =>
    Match.valueTags(link, {
      spending: ({ month }) => Effect.andThen(navigator.open(Inicio.make({})), showSpending(month)),
      budgets: ({ month }) =>
        Effect.andThen(navigator.open(Presupuestos.make({})), budgets.showMonth(month)),
      recurring: ({ month }) =>
        Effect.andThen(navigator.open(Recurrentes.make({})), recurring.showMonth(month)),
      transaction: ({ id }) => corrections.open(id),
    }).pipe(Effect.withSpan("AssistantModel.openCard"));
});
