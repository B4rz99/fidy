import { expect, it } from "@effect/vitest";
import { type JsonSchema, Schema } from "effect";
import { operationCatalog } from "~/api";
import { hostedOperationBindings } from "~/canonical-operations/operations";
import { openAiProviderSchema } from "~/hosted-inference/internal/provider-schema";
import { RecurringDate, RecurringMonth } from "~/recurring-plans/model.pure";
import { makeHostedToolParameters } from "./operations";

const constrainedBy = (constraint: JsonSchema.JsonSchema): Schema.Annotations.Filter => ({
  toJsonSchema: () => constraint,
});

const accepted = Schema.makeFilter<unknown>(() => true);

const conjunction = (
  root: Schema.Codec<number> | Schema.Codec<string>,
  members: ReadonlyArray<unknown>
): Schema.Top => root.pipe(Schema.check(accepted.annotate(constrainedBy({ allOf: members }))));

const FourDigits = Schema.String.check(Schema.isPattern(/^\d{4}$/u)).annotate({
  identifier: "FourDigits",
});

it("publishes recurring dates and months with the calendar patterns they are decoded by", () => {
  expect(openAiProviderSchema(RecurringDate)).toMatchObject({
    type: "string",
    pattern: String.raw`^20\d{2}-\d{2}-\d{2}$`,
  });
  expect(openAiProviderSchema(RecurringMonth)).toMatchObject({
    type: "string",
    pattern: String.raw`^20\d{2}-(0[1-9]|1[0-2])$`,
  });
  expect(
    ["2028-02-29", "2026-02-30", "2026-03-01T00:00:00Z"].map(Schema.is(RecurringDate))
  ).toStrictEqual([true, false, false]);
});

it.each([
  {
    label: "nested plain bounds",
    schema: conjunction(Schema.Int, [
      { minimum: 3, maximum: 90 },
      { maximum: 7 },
      { minimum: -2 },
      { maximum: 8 },
    ]),
    published: { type: "integer", minimum: 3, maximum: 7 },
  },
  {
    label: "one plain lower bound on an unbounded number",
    schema: conjunction(Schema.Finite, [{ minimum: 3 }]),
    published: { type: "number", minimum: 3 },
  },
  {
    label: "a bare integer",
    schema: Schema.Int,
    published: {
      type: "integer",
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    },
  },
  {
    label: "repeated exclusive bounds",
    schema: Schema.Finite.check(
      Schema.isGreaterThan(4),
      Schema.isGreaterThan(1),
      Schema.isLessThan(6),
      Schema.isLessThan(9)
    ),
    published: { type: "number", exclusiveMinimum: 4, exclusiveMaximum: 6 },
  },
])("publishes only the narrowest numeric range: $label", ({ schema, published }) => {
  expect(openAiProviderSchema(schema)).toStrictEqual(published);
});

it.each([
  { label: "an exclusive bound", root: Schema.Finite, member: { exclusiveMaximum: 7 } },
  { label: "a multiple", root: Schema.Finite, member: { multipleOf: 5 } },
  { label: "a reference", root: Schema.Finite, member: { $ref: "#/$defs/Limit" } },
  { label: "an annotation", root: Schema.Finite, member: { maximum: 7, title: "Limit" } },
  { label: "a boolean", root: Schema.Finite, member: true },
  { label: "another type", root: Schema.Finite, member: { type: "string" } },
  { label: "a non-numeric root", root: Schema.String, member: { maximum: 7 } },
])("keeps a numeric conjunction as written with $label", ({ root, member }) => {
  const { description: _description, ...published } = openAiProviderSchema(
    conjunction(root, [{ minimum: 3 }, member])
  );

  expect(published).toStrictEqual({
    type: root === Schema.String ? "string" : "number",
    allOf: [{ minimum: 3 }, member],
  });
});

it("describes every union alternative by its discriminant and patterns", () => {
  const union = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("card"), ending: FourDigits }),
    Schema.Struct({ kind: Schema.Literal("cash"), note: Schema.optionalKey(Schema.String) }),
  ]);

  expect(openAiProviderSchema(union)).toStrictEqual({
    anyOf: [
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["card"] },
          ending: { type: "string", pattern: String.raw`^\d{4}$` },
        },
        required: ["kind", "ending"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { kind: { type: "string", enum: ["cash"] }, note: { type: "string" } },
        required: ["kind"],
        additionalProperties: false,
      },
    ],
    description: String.raw`Shape: ({kind:"card",ending:string matching /^\d{4}$/}|{kind:"cash",note?:string})`,
  });
});

it("shares a repeated shape while describing it at each use", () => {
  const description = String.raw`Shape: string matching /^\d{4}$/`;
  const use = { $ref: "#/$defs/FourDigits", description };

  expect(
    openAiProviderSchema(Schema.Struct({ issued: FourDigits, renewed: FourDigits }))
  ).toStrictEqual({
    type: "object",
    properties: { issued: use, renewed: use },
    required: ["issued", "renewed"],
    additionalProperties: false,
    $defs: { FourDigits: { type: "string", pattern: String.raw`^\d{4}$`, description } },
  });
});

it("publishes a non-empty list by its item type and a tuple by its positions", () => {
  expect(
    openAiProviderSchema(Schema.NonEmptyArray(Schema.String).check(Schema.isMaxLength(4)))
  ).toStrictEqual({ type: "array", items: { type: "string" }, minItems: 1, maxItems: 4 });
  expect(openAiProviderSchema(Schema.Tuple([Schema.String, Schema.Boolean]))).toStrictEqual({
    type: "array",
    prefixItems: [{ type: "string" }, { type: "boolean" }],
    minItems: 2,
    maxItems: 2,
  });
  expect(
    openAiProviderSchema(Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.Boolean]))
  ).toStrictEqual({
    type: "array",
    prefixItems: [{ type: "string" }],
    items: { type: "boolean" },
    minItems: 1,
  });
});

it("leaves annotation examples that look like schemas untouched", () => {
  const examples = [
    {
      type: "array",
      prefixItems: [{ type: "integer", allOf: [{ minimum: 1 }] }],
      items: { type: "integer", allOf: [{ minimum: 1 }] },
      properties: { pattern: "^a$" },
    },
  ];

  expect(
    openAiProviderSchema(Schema.Record(Schema.String, Schema.Json).annotate({ examples })).examples
  ).toStrictEqual(examples);
});

it("gives each hosted operation its own provider tool name", () => {
  const names = makeHostedToolParameters().map(({ wireName }) => wireName);
  const operations = hostedOperationBindings(operationCatalog).map(({ operation }) => operation.id);

  expect(operations.length).toBeGreaterThan(1);
  expect(new Set(names).size).toBe(operations.length);
});
