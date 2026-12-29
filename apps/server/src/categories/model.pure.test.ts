import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  CategoryKeyword,
  CategoryTaxonomyRelease,
  CategoryTaxonomyRevision,
  CreateKeywordRuleInput,
  UpdateKeywordRuleInput,
  categoryIds,
} from "./model.pure";

type Categories = (typeof CategoryTaxonomyRevision.Encoded)["categories"];

const ingresos = { id: categoryIds.ingresos, label: "Ingresos" };

const otros = { id: categoryIds.otros, label: "Otros" };

const added = (count: number): Categories =>
  Array.from({ length: count }, (_, index) => ({
    id: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    label: "Prueba",
  }));

const revision = (
  id: string,
  categories: Categories = [ingresos, otros]
): typeof CategoryTaxonomyRevision.Encoded => ({ id, categories });

const validRevision = Schema.is(CategoryTaxonomyRevision);

const validRelease = Schema.is(CategoryTaxonomyRelease);

it.each([
  ["80 characters", "a".repeat(80), true],
  ["81 characters", "a".repeat(81), false],
  ["80 characters once normalized", "آ".repeat(40), true],
  ["82 characters once normalized", "آ".repeat(41), false],
  ["one character", "a", true],
  ["no characters", "", false],
  ["no characters once normalized", "́", false],
  ["a leading space", " a", false],
  ["a trailing space", "a ", false],
  ["a leading space once normalized", "́ a", false],
  ["a trailing space once normalized", "a ́", false],
])("bounds a CategoryKeyword by its normalized form: %s", (_, keyword, valid) => {
  expect(Schema.is(CategoryKeyword)(keyword)).toBe(valid);
});

it.each([
  ["create", CreateKeywordRuleInput],
  ["update", UpdateKeywordRuleInput],
])("carries only the keyword and the Category in a rule %s", (_, input) => {
  const rule = { keyword: "RÁPPI Turbo", categoryId: categoryIds.domicilios };

  const decoded = Schema.decodeUnknownSync(input)({
    ...rule,
    id: "10000000-0000-4000-8000-000000000099",
    createdAt: "2026-07-01T12:00:00.000Z",
    updatedAt: "2026-07-01T12:00:00.000Z",
  });

  expect(decoded).toStrictEqual(rule);
  expect(Schema.encodeSync(input)(decoded)).toStrictEqual(rule);
});

it.each([
  ["co-1", true],
  ["co-12", true],
  ["co-0", false],
  ["co-", false],
  ["xco-1", false],
  ["co-1x", false],
])("identifies a taxonomy revision by co- and a positive number: %s", (id, valid) => {
  expect(validRevision(revision(id))).toBe(valid);
});

it.each([
  ["both fallbacks", [ingresos, otros], true],
  ["100 Categories", [ingresos, otros, ...added(98)], true],
  ["101 Categories", [ingresos, otros, ...added(99)], false],
  ["no Ingresos", [otros, ...added(1)], false],
  ["no Otros", [ingresos, ...added(1)], false],
  ["a repeated Category", [ingresos, otros, { ...otros, label: "Repetida" }], false],
])("requires unique Categories and both fallbacks in a revision: %s", (_, categories, valid) => {
  expect(validRevision(revision("co-1", categories))).toBe(valid);
});

it.each([
  ["the writing revision last", "co-2", ["co-1", "co-2"], true],
  ["a repeated revision", "co-1", ["co-1", "co-1"], false],
  ["an undefined writing revision", "co-3", ["co-1", "co-2"], false],
])("requires one definition per revision of a release: %s", (...definition) => {
  const [, write, ids, valid] = definition;

  expect(validRelease({ write, revisions: ids.map((id) => revision(id)) })).toBe(valid);
});
