import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option } from "effect";
import { normalizeSearchText } from "~/search/decisions.pure";
import {
  type KeywordRuleChange,
  categorizeCapture,
  currentCategoryRelease,
  listLaunchCategories,
  validateKeywordRuleChange,
} from "./decisions.pure";
import {
  CategoryKeyword,
  type KeywordRule,
  KeywordRuleAlreadyExists,
  KeywordRuleId,
  KeywordRuleLimitReached,
  KeywordRuleNotFound,
  categoryIds,
} from "./model.pure";

const ruleId = (index: number): KeywordRuleId =>
  KeywordRuleId.make(`30000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

const at = DateTime.makeUnsafe("2026-07-01T12:00:00Z");

const rule = (
  index: number,
  keyword: string,
  categoryId: KeywordRule["categoryId"] = categoryIds.compras
): KeywordRule => ({
  id: ruleId(index),
  keyword: CategoryKeyword.make(keyword),
  categoryId,
  createdAt: at,
  updatedAt: at,
});

const create = (index: number, keyword: string): KeywordRuleChange => ({
  operation: "categories.createKeywordRule",
  ruleId: ruleId(index),
  keyword: CategoryKeyword.make(keyword),
});

const update = (index: number, keyword: string): KeywordRuleChange => ({
  operation: "categories.updateKeywordRule",
  ruleId: ruleId(index),
  keyword: CategoryKeyword.make(keyword),
});

const remove = (index: number): KeywordRuleChange => ({
  operation: "categories.deleteKeywordRule",
  ruleId: ruleId(index),
});

const exists = (keyword: string): KeywordRuleAlreadyExists =>
  new KeywordRuleAlreadyExists({ keyword: CategoryKeyword.make(keyword) });

const notFound = (index: number): KeywordRuleNotFound =>
  new KeywordRuleNotFound({ keywordRuleId: ruleId(index) });

const manyRules = (count: number): ReadonlyArray<KeywordRule> =>
  Array.from({ length: count }, (_, index) => rule(index, `regla ${index}`));

it("folds case and accents of a keyword and keeps its surrounding spaces", () => {
  expect(normalizeSearchText("  RÁPPI Ñ  ")).toBe("  rappi n  ");
});

const rappi = [rule(1, "rappi", categoryIds.domicilios)];

const noCounterparty = Option.none<string>();

const noCaller = Option.none<(typeof categoryIds)["viajes"]>();

const explicit = Option.some(categoryIds.viajes);

it.each([
  ["the explicit Category", explicit, Option.some("Rappi"), "outflow", categoryIds.viajes],
  ["the matching rule", noCaller, Option.some("Rappi"), "inflow", categoryIds.domicilios],
  ["Ingresos for an inflow", noCaller, Option.some("Uber"), "inflow", categoryIds.ingresos],
  ["Otros for an outflow", noCaller, Option.some("Uber"), "outflow", categoryIds.otros],
  ["the fallback without Counterparty", noCaller, noCounterparty, "outflow", categoryIds.otros],
] as const)("categorizes a capture by %s", (...capture) => {
  const [, caller, counterparty, direction, expected] = capture;

  expect(Effect.runSync(categorizeCapture({ caller, counterparty, direction, rules: rappi }))).toBe(
    expected
  );
});

const general = rule(1, "rappi", categoryIds.domicilios);

const specific = rule(9, "RÁPPI Turbo", categoryIds.mercado);

const padded = rule(1, "ééé", categoryIds.salud);

it.each([
  ["accents and case do not matter", "PAGO ràppi turbo SAS", [specific], categoryIds.mercado],
  [
    "the longest keyword wins when it is last",
    "Rappi Turbo",
    [general, specific],
    categoryIds.mercado,
  ],
  [
    "the longest keyword wins when it is first",
    "Rappi Turbo",
    [specific, general],
    categoryIds.mercado,
  ],
  ["part of the keyword is not enough", "Rappi", [specific], categoryIds.otros],
  [
    "length counts normalized characters",
    "eee abcd",
    [rule(1, "ééé", categoryIds.salud), rule(2, "abcd", categoryIds.viajes)],
    categoryIds.viajes,
  ],
  [
    "the smallest id wins between equal lengths",
    "uno dos",
    [rule(3, "dos", categoryIds.viajes), rule(2, "uno", categoryIds.salud), padded],
    categoryIds.salud,
  ],
])("selects the keyword rule of a Counterparty: %s", (...selection) => {
  const [, counterparty, rules, expected] = selection;

  expect(
    Effect.runSync(
      categorizeCapture({
        caller: Option.none(),
        counterparty: Option.some(counterparty),
        direction: "outflow",
        rules,
      })
    )
  ).toBe(expected);
});

const pair = [rule(1, "café"), rule(2, "rappi")];

it.each([
  ["creates a new keyword", pair, create(3, "uber"), Option.none()],
  ["refuses to create an equivalent", pair, create(3, "RÁPPI"), Option.some(exists("RÁPPI"))],
  [
    "refuses an equivalent under its own id",
    pair,
    create(2, "Rappi"),
    Option.some(exists("Rappi")),
  ],
  ["updates to an equivalent of itself", pair, update(1, "CAFE"), Option.none()],
  ["refuses to update to another rule", pair, update(1, "Rappi"), Option.some(exists("Rappi"))],
  ["refuses to update an unknown rule", pair, update(3, "rappi"), Option.some(notFound(3))],
  ["refuses to delete an unknown rule", pair, remove(3), Option.some(notFound(3))],
  ["deletes a rule", pair, remove(2), Option.none()],
  ["creates the 100th rule", manyRules(99), create(100, "uber"), Option.none()],
  [
    "refuses the 101st rule",
    manyRules(100),
    create(100, "uber"),
    Option.some(new KeywordRuleLimitReached({ maximum: 100 })),
  ],
  ["updates at 100 rules", manyRules(100), update(99, "uber"), Option.none()],
  ["deletes at 100 rules", manyRules(100), remove(99), Option.none()],
])("validates a keyword rule change: %s", (...validation) => {
  const [, rules, change, expected] = validation;

  expect(
    Effect.runSync(validateKeywordRuleChange({ rules, change, earlierOperations: [] }))
  ).toStrictEqual(expected);
});

const creation = "categories.createKeywordRule";

const deletion = "categories.deleteKeywordRule";

it.each([
  [100, [deletion], true],
  [100, [deletion, creation], false],
  [100, ["categories.updateKeywordRule", "memory.forget"], false],
  [99, [creation], false],
  [98, [creation], true],
])("with %i rules, after %j in the same batch, one more fits: %s", (...batch) => {
  const [count, earlierOperations, fits] = batch;
  const rules = manyRules(count);
  const change = create(200, "uber");

  expect(
    Option.isNone(Effect.runSync(validateKeywordRuleChange({ rules, change, earlierOperations })))
  ).toBe(fits);
});

it("freezes every level of the current taxonomy release", () => {
  const { revisions } = currentCategoryRelease;

  const levels = [
    currentCategoryRelease,
    revisions,
    ...revisions.flatMap((revision) => [revision, revision.categories, ...revision.categories]),
  ];

  expect(levels.length).toBeGreaterThanOrEqual(20);
  expect(levels.filter((level) => !Object.isFrozen(level))).toEqual([]);
});

it("offers exactly the sixteen launch Categories in presentation order", () => {
  expect(listLaunchCategories().map(({ id, label }) => `${id.slice(-2)} ${label}`)).toEqual([
    "01 Restaurantes",
    "02 Domicilios",
    "03 Mercado",
    "04 Transporte",
    "05 Vivienda",
    "06 Servicios",
    "07 Salud",
    "08 Educación",
    "09 Compras",
    "10 Entretenimiento",
    "11 Viajes",
    "12 Impuestos",
    "13 Transferencias",
    "14 Retiros de efectivo",
    "15 Ingresos",
    "16 Otros",
  ]);
});
