import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import {
  Budget,
  BudgetId,
  BudgetStatusQueryParameters,
  BudgetWorkspace,
  CreateBudgetInput,
  UpdateBudgetInput,
} from "./model.pure";

import {
  NotFound,
  OperationResponse,
  ValidationFailed,
  createdStatus,
} from "~/public-http/declarations";
import { operationPolicy, userOwnedAgentScoped } from "~/canonical-policy/declarations";

const read = operationPolicy({
  access: userOwnedAgentScoped("read"),
  requiredTier: "free",
  agentConfirmation: "not-required",
  kind: "query",
});

const unconfirmedWrite = operationPolicy({
  access: userOwnedAgentScoped("write"),
  requiredTier: "free",
  agentConfirmation: "not-required",
  kind: "mutation",
});

const hostedConfirmedWrite = operationPolicy({
  access: userOwnedAgentScoped("write"),
  requiredTier: "free",
  agentConfirmation: "hosted-only",
  kind: "mutation",
});

const confirmedWrite = operationPolicy({
  access: userOwnedAgentScoped("write"),
  requiredTier: "free",
  agentConfirmation: "required",
  kind: "mutation",
});

export const BudgetsGroup = HttpApiGroup.make("budgets")
  .add(
    HttpApiEndpoint.post("createBudget", "/budgets", {
      payload: CreateBudgetInput,
      success: OperationResponse(Budget).pipe(HttpApiSchema.status(createdStatus)),
      error: [NotFound, ValidationFailed],
    })
      .annotate(
        OpenApi.Description,
        "Create one positive Money cap for a stable Category and Currency. month (YYYY-MM) is the first month of the plan. groupName organizes the view and defaults to the Category's usual group; the Currency must be the one the group has in that month, and the amount must fit the Currency of every later month it applies to. Supply id to choose the identity: when it already exists, that Budget is returned unchanged. Other saved months retain their amounts; new plans inherit previous amounts without rollover."
      )
      .annotateMerge(unconfirmedWrite)
  )
  .add(
    HttpApiEndpoint.get("listBudgets", "/budgets", {
      success: Budget.pipe(Schema.Array, OperationResponse),
    })
      .annotate(
        OpenApi.Description,
        "List all of the caller's Budgets in deterministic Currency and Category order."
      )
      .annotateMerge(read)
  )
  .add(
    HttpApiEndpoint.get("getBudget", "/budgets/:id", {
      params: Schema.Struct({ id: BudgetId }),
      success: OperationResponse(Budget),
      error: NotFound,
    })
      .annotate(OpenApi.Description, "Fetch one caller-owned Budget by stable identity.")
      .annotateMerge(read)
  )
  .add(
    HttpApiEndpoint.put("updateBudget", "/budgets/:id", {
      params: Schema.Struct({ id: BudgetId }),
      payload: UpdateBudgetInput,
      success: OperationResponse(Budget),
      error: [NotFound, ValidationFailed],
    })
      .annotate(
        OpenApi.Description,
        "Change one Budget, or the whole Budget Group it belongs to, from month (YYYY-MM). For one Budget supply any of cap, in its current Currency and for that month's plan, categoryId, and groupName to move it to another group of the same Currency. For the whole group supply only group: from is its current name, name the one it will have in every month, which no other group may use, and currency the one its Budgets will have from that month until the group's next Currency change, without converting amounts. Every amount must fit the Currency of each month it applies to. Earlier months keep their Currency; reached monthly alert marks remain latched."
      )
      .annotateMerge(hostedConfirmedWrite)
  )
  .add(
    HttpApiEndpoint.delete("deleteBudget", "/budgets/:id", {
      params: Schema.Struct({ id: BudgetId }),
      success: OperationResponse(BudgetId),
      error: NotFound,
    })
      .annotate(
        OpenApi.Description,
        "Permanently delete one Budget and its operational monthly alert marks."
      )
      .annotateMerge(confirmedWrite)
  )
  .add(
    HttpApiEndpoint.get("getBudgetStatus", "/budget-status", {
      query: BudgetStatusQueryParameters,
      success: OperationResponse(BudgetWorkspace),
    })
      .annotate(
        OpenApi.Description,
        "Answer Budget status for an optional month (YYYY-MM), defaulting to the current month. Uninitialized plans preview previous planned amounts; an explicit month-scoped write freezes the plan. The report includes all monthly cash flow and a Category/Currency breakdown of outflows without a matching cap, so spending outside Budgets remains traceable. Supply the IANA time zone whose calendar boundaries apply; optional Category and Currency filters combine, and omitted Currency returns separate deterministically ordered results without conversion or aggregation."
      )
      .annotateMerge(read)
  );
