import { expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import {
  type Category,
  CategoryTaxonomyRelease,
  type CategoryTaxonomyRevision,
  categoryIds,
} from "~/categories/model.pure";
import { canOverlap, interpretReference, writingTaxonomy } from "./taxonomy.pure";

type Row = readonly [string, string];

const mercado: Row = [categoryIds.mercado, "Mercado"];

const alimentos: Row = [categoryIds.mercado, "Alimentos"];

const viajes: Row = [categoryIds.viajes, "Viajes"];

const fallbacks: ReadonlyArray<Row> = [
  [categoryIds.ingresos, "Ingresos"],
  [categoryIds.otros, "Otros"],
];

const release = (
  write: string,
  revisions: Readonly<Record<string, ReadonlyArray<Row>>>
): CategoryTaxonomyRelease =>
  Schema.decodeSync(CategoryTaxonomyRelease)({
    write,
    revisions: Object.entries(revisions).map(([id, rows]) => ({
      id,
      categories: [...fallbacks, ...rows].map(([category, label]) => ({ id: category, label })),
    })),
  });

const first = [mercado, viajes];

const second = [viajes, alimentos];

const shipped = release("co-1", { "co-1": first });

const reader = release("co-1", { "co-1": first, "co-2": second });

const writer = release("co-2", { "co-1": first, "co-2": second });

it("reads a Category reference exactly as its own revision defined it", () => {
  const read = (
    revision: CategoryTaxonomyRevision["id"],
    categoryId: Category["id"]
  ): Option.Option<string> =>
    interpretReference({ release: writer, reference: { revision, categoryId } }).pipe(
      Option.map(({ id, label }) => `${id} ${label}`)
    );

  expect(read("co-1", categoryIds.mercado)).toStrictEqual(
    Option.some(`${categoryIds.mercado} Mercado`)
  );
  expect(read("co-2", categoryIds.mercado)).toStrictEqual(
    Option.some(`${categoryIds.mercado} Alimentos`)
  );
  expect(read("co-3", categoryIds.mercado)).toStrictEqual(Option.none());
  expect(read("co-2", categoryIds.salud)).toStrictEqual(Option.none());
});

it("writes the revision that the release names, wherever it is listed", () => {
  expect([shipped, reader, writer].map((item) => writingTaxonomy(item).id)).toEqual([
    "co-1",
    "co-1",
    "co-2",
  ]);
});

it.each([
  ["the same release", shipped, shipped, true],
  ["a new revision written at once", shipped, writer, false],
  ["a new revision shipped for reading", shipped, reader, true],
  ["a revision written after every reader has it", reader, writer, true],
  ["a rollback of the writing revision", writer, reader, true],
  ["a dropped revision that is still served", reader, shipped, false],
])("lets releases overlap only when each reads what the other writes: %s", (...overlap) => {
  const [, serving, candidate, accepted] = overlap;

  expect(canOverlap({ serving, candidate })).toBe(accepted);
});

it.each([
  ["a shorter list", [viajes]],
  ["a longer list", [viajes, alimentos, [categoryIds.salud, "Salud"] as const]],
  ["another label", [viajes, mercado]],
  ["another order", [alimentos, viajes]],
  [
    "swapped ids",
    [[categoryIds.mercado, "Viajes"] as const, [categoryIds.viajes, "Alimentos"] as const],
  ],
])("refuses another definition of a revision that nobody writes yet: %s", (_, changed) => {
  expect(
    canOverlap({
      serving: reader,
      candidate: release("co-1", { "co-1": first, "co-2": changed }),
    })
  ).toBe(false);
});
