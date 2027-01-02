import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import "~/api";
import { type SuggestedOperationCaller, freePatCaller } from "~/canonical-operations/operations";
import { OperationAccessCaller } from "~/canonical-policy/declarations";
import {
  CategoryKeyword,
  CategoryNotFound,
  KeywordRuleAlreadyExists,
  KeywordRuleId,
  KeywordRuleLimitReached,
  KeywordRuleNotFound,
  categoryIds,
} from "./model.pure";
import { listCategoriesResponse, toApiFailure } from "./operations";

const browser: SuggestedOperationCaller = {
  accessCaller: OperationAccessCaller.WebSession({ fresh: false, carrier: "browser" }),
  tier: "free",
};

const ruleId = KeywordRuleId.make("30000000-0000-4000-8000-000000000001");

const alreadyExists = new KeywordRuleAlreadyExists({ keyword: CategoryKeyword.make("rappi") });

const listRules = ["categories.listKeywordRules"];

const listCategories = ["categories.listCategories"];

it.each([
  [
    new CategoryNotFound({ categoryId: categoryIds.viajes }),
    "not_found",
    categoryIds.viajes,
    listCategories,
  ],
  [new KeywordRuleNotFound({ keywordRuleId: ruleId }), "not_found", ruleId, listRules],
  [alreadyExists, "validation_failed", "already have an equivalent keyword rule", listRules],
  [new KeywordRuleLimitReached({ maximum: 100 }), "validation_failed", "at most 100", listRules],
] as const)("explains $0._tag and suggests only what its caller may do", (...refusal) => {
  const [failure, code, message, recovery] = refusal;

  const suggested = (caller: SuggestedOperationCaller): ReadonlyArray<string> =>
    toApiFailure({ failure, caller }).next.flatMap((next) => ("tool" in next ? [next.tool] : []));

  const { error } = toApiFailure({ failure, caller: browser });

  expect(error.code).toBe(code);
  expect(error.message).toContain(message);
  expect(suggested(browser)).toEqual(recovery);
  expect(suggested(freePatCaller(["read"]))).toEqual(recovery);
  expect(suggested(freePatCaller(["write"]))).toEqual([]);
});

it("names the keyword field and the existing keyword in a duplicate refusal", () => {
  expect(toApiFailure({ failure: alreadyExists, caller: browser }).error.fields).toEqual([
    {
      path: "keyword",
      message: "A case- and accent-insensitive rule for rappi already exists.",
    },
  ]);
});

it("lists the launch Categories without storage or SuggestedOperations", () => {
  const { data, next } = Effect.runSync(listCategoriesResponse);

  expect(data).toHaveLength(16);
  expect(data[0]).toEqual({ id: categoryIds.restaurantes, label: "Restaurantes" });
  expect(next).toEqual([]);
});
