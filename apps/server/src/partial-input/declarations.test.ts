import { expect, expectTypeOf, it } from "vitest";
import { Exit, type Option, Schema } from "effect";
import { type PartialInput, makePartialInputSchema } from "./declarations";

type Tree = Readonly<{ name: string; children: ReadonlyArray<Tree> }>;

const Tree: Schema.Codec<Tree> = Schema.Struct({
  name: Schema.String,
  children: Schema.Array(Schema.suspend(() => Tree)),
});

const Pair = Schema.Struct({ left: Schema.String, right: Schema.String });

type Pair = typeof Pair.Type;

const pair = { left: "a", right: "b" };

const half = { left: "a" };

const End = Schema.Struct({ end: Pair });

const Shallow = Schema.Struct({ id: Schema.String });

const Deep = Schema.Struct({ id: Schema.String, pair: Pair });

const LongId = Schema.Struct({ id: Schema.String.check(Schema.isMinLength(2)) });

const Prefixed = Schema.TemplateLiteral(["x-", Schema.String]);

const Hexadecimal = Schema.TemplateLiteral(["0x", Schema.String]);

const symbol = Symbol("key");

const refusal = Schema.makeFilter(() => false);

const accepts = (schema: Schema.Top, input: unknown): boolean =>
  Exit.isSuccess(
    Schema.decodeUnknownExit(makePartialInputSchema(schema), { onExcessProperty: "error" })(input)
  );

const keyed = (key: Schema.Record.Key, other: Schema.Record.Key): Schema.Top =>
  Schema.StructWithRest(Schema.Struct({}), [
    Schema.Record(key, Pair),
    Schema.Record(other, Schema.String),
  ]).check(refusal);

type Case = readonly [
  name: string,
  schema: Schema.Top,
  complete: ReadonlyArray<unknown>,
  incomplete: ReadonlyArray<unknown>,
];

const cases: ReadonlyArray<Case> = [
  ["a struct", End.check(refusal), [{ end: pair }], [{}, { end: {} }, { end: half }]],
  [
    "an optional member",
    Schema.Struct({ id: Schema.String, pair: Schema.optionalKey(Pair) }).check(refusal),
    [{ id: "a" }, { id: "a", pair }],
    [{ pair }, { id: "a", pair: half }],
  ],
  [
    "an array",
    Schema.Array(Pair).check(Schema.makeFilterGroup([refusal])),
    [[], [pair, pair]],
    [[pair, half]],
  ],
  [
    "a fixed tuple",
    Schema.Tuple([Schema.String, Pair]).check(refusal),
    [["a", pair]],
    [["a", half]],
  ],
  [
    "a variadic tuple",
    Schema.TupleWithRest(Schema.Tuple([Pair]), [Pair, End]).check(refusal),
    [
      [pair, { end: pair }],
      [pair, pair, { end: pair }],
    ],
    [
      [half, pair, { end: pair }],
      [pair, half, { end: pair }],
      [pair, pair, { end: half }],
    ],
  ],
  [
    "a recursive schema",
    Tree.check(refusal),
    [{ name: "a", children: [{ name: "b", children: [] }] }],
    [{ name: "a", children: [{ name: "b" }] }],
  ],
  [
    "a union with a shallower member",
    Schema.Union([Shallow, Deep]).check(refusal),
    [{ id: "a" }, { id: "a", pair }],
    [{ id: "a", pair: half }, { pair }],
  ],
  [
    "a union with a member that the input does not match",
    Schema.Union([LongId, Deep]).check(refusal),
    [{ id: "ab" }],
    [{ id: "a" }],
  ],
  [
    "string keys",
    keyed(Schema.String, Schema.Symbol),
    [{ key: pair, [symbol]: "text" }],
    [{ key: half, [symbol]: "text" }],
  ],
  [
    "template keys",
    keyed(Prefixed, Hexadecimal),
    [{ "x-a": pair, "0xa": "text" }],
    [{ "x-a": half }],
  ],
  ["number keys", keyed(Schema.Finite, Hexadecimal), [{ 1: pair, "0xa": "text" }], [{ 1: half }]],
  [
    "symbol keys",
    keyed(Schema.Symbol, Schema.String),
    [{ [symbol]: pair, key: "text" }],
    [{ [symbol]: half, key: "text" }],
  ],
  [
    "a union of keys",
    keyed(Schema.Union([Prefixed, Schema.Finite, Schema.Symbol]), Hexadecimal),
    [{ "x-a": pair, 1: pair, [symbol]: pair, "0xa": "text" }],
    [
      { "x-a": half, 1: pair, [symbol]: pair },
      { "x-a": pair, 1: half, [symbol]: pair },
      { "x-a": pair, 1: pair, [symbol]: half },
    ],
  ],
];

it.each(cases)("runs the checks of %s only once its input is complete", (...entry) => {
  const [, schema, complete, incomplete] = entry;

  expect(complete.map((input) => accepts(schema, input))).toEqual(complete.map(() => false));
  expect(incomplete.map((input) => accepts(schema, input))).toEqual(incomplete.map(() => true));
});

it("publishes a partial schema without required members under the suffix Partial", () => {
  const partial = makePartialInputSchema(Pair.annotate({ identifier: "Pair" }));
  const document = Schema.toJsonSchemaDocument(partial);

  expect(document.schema).toEqual({ $ref: "#/$defs/PairPartial" });
  expect(document.definitions.PairPartial).toHaveProperty("properties.right");
  expect(document.definitions.PairPartial).not.toHaveProperty("required");
});

it("keeps the length and order of a tuple and leaves an Option alone", () => {
  const tuple = Schema.Tuple([Schema.String, Pair]);

  expect(
    [["a", {}], ["a"], [{}, "a"], ["a", {}, {}]].map((input) => accepts(tuple, input))
  ).toEqual([true, false, false, false]);
  expectTypeOf<PartialInput<readonly [string, Pair]>>().toEqualTypeOf<
    readonly [string, Partial<Pair>]
  >();
  expectTypeOf<PartialInput<readonly [Pair, ...ReadonlyArray<Pair>, number]>>().toEqualTypeOf<
    readonly [Partial<Pair>, ...ReadonlyArray<Partial<Pair>>, number]
  >();
  expectTypeOf<PartialInput<Option.Option<Pair>>>().toEqualTypeOf<Option.Option<Pair>>();
});
