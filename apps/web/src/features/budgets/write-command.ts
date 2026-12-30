import { Option, Schema } from "effect";
import { type CanonicalInput, Currency } from "@/transport/client";
import { isCanonicalInput } from "@/transport/canonical-input";
import { parseMoneyInput } from "@/transport/money-input";
import type { BudgetEdit } from "./model";

export type ValidWrite =
  | Readonly<{ type: "delete"; input: CanonicalInput<"budgets.deleteBudget"> }>
  | Readonly<{ type: "create"; input: CanonicalInput<"budgets.createBudget"> }>
  | Readonly<{ type: "update"; input: CanonicalInput<"budgets.updateBudget"> }>;

type Budget = Option.Option.Value<BudgetEdit["target"]["budget"]>;

type Update = Extract<ValidWrite, { type: "update" }>["input"]["payload"];

const updated = (
  { edit, month, currency }: Readonly<{ edit: BudgetEdit; month: string; currency: Currency }>,
  budget: Budget
): Option.Option<Update> => {
  const { amount, groupName: name, target } = edit;

  if (Option.isSome(target.wholeGroup)) {
    const from = target.wholeGroup.value;

    return Option.some({
      month,
      group: currency === budget.cap.currency ? { from, name } : { from, name, currency },
    });
  }

  return Option.map(parseMoneyInput({ text: amount, currency }), (cap) =>
    name === budget.groupName ? { month, cap } : { month, cap, groupName: name }
  );
};

export const validatedWrite = ({
  edit,
  month,
}: Readonly<{ edit: BudgetEdit; month: string }>): Option.Option<ValidWrite> => {
  const { target, amount, groupName } = edit;

  return Option.gen(function* () {
    const currency = yield* Schema.decodeUnknownOption(Currency)(edit.currency);

    if (Option.isSome(target.budget)) {
      const { id } = target.budget.value;
      const payload = yield* updated({ edit, month, currency }, target.budget.value);
      const input = { params: { id }, payload };

      return yield* Option.liftPredicate({ type: "update" as const, input }, () =>
        isCanonicalInput("budgets.updateBudget", input)
      );
    }

    const cap = yield* parseMoneyInput({ text: amount, currency });
    const input = { payload: { categoryId: target.category.id, cap, month, groupName } };

    return yield* Option.liftPredicate({ type: "create" as const, input }, () =>
      isCanonicalInput("budgets.createBudget", input)
    );
  });
};
