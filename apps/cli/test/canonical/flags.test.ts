import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Schema, SchemaTransformation } from "effect";
import { type FlagPlan, assembleFlags, deriveFlags } from "../../src/canonical/internal/flags";

const planOf = (schema: Schema.Top): FlagPlan =>
  schema.pipe(Schema.toJsonSchemaDocument, deriveFlags);

const namesOf = (schema: Schema.Top): ReadonlyArray<string> =>
  planOf(schema).flags.map((flag) => flag.name);

const Id = Schema.String.check(Schema.isUUID()).annotate({ identifier: "SharedId" });

const id = "20000000-0000-4000-8000-000000000001";

const otherId = "20000000-0000-4000-8000-000000000002";

const scalars = (count: number): Schema.Top =>
  Schema.Struct(
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${index}`, Schema.Int]))
  );

const nested = (levels: number): Schema.Top =>
  levels === 0 ? Schema.Int : Schema.Struct({ inner: nested(levels - 1) });

describe("flag names", () => {
  it("prefixes colliding fields with their nearest parent and refuses the bare alias", () => {
    const Side = Schema.Struct({ categoryId: Id });

    const plan = planOf(
      Schema.Struct({ payload: Schema.Struct({ left: Side, right: Side, accountURLValue: Id }) })
    );

    expect(plan.flags.map((flag) => flag.name)).toEqual([
      "left-category-id",
      "right-category-id",
      "account-url-value",
    ]);
    expect(
      assembleFlags({
        args: ["--right-category-id", otherId, "--account-url-value", id, "--left-category-id", id],
        plan,
      })
    ).toEqual({
      payload: { left: { categoryId: id }, right: { categoryId: otherId }, accountURLValue: id },
    });
    expect(() => assembleFlags({ args: ["--category-id", id], plan })).toThrow();
  });

  it("prefixes reserved names and fields shared by two containers with their container", () => {
    expect(
      namesOf(
        Schema.Struct({
          params: Schema.Struct({ revision: Schema.Int }),
          query: Schema.Struct({ id: Id }),
          payload: Schema.Struct({
            input: Schema.Int,
            json: Schema.Boolean,
            help: Schema.Boolean,
            id: Id,
          }),
          headers: Schema.Struct({ version: Schema.Int }),
        })
      )
    ).toEqual([
      "revision",
      "query-id",
      "payload-input",
      "payload-json",
      "payload-help",
      "payload-id",
      "version",
    ]);
  });

  it("offers at most 24 flags and 8 levels, and structured input beyond either", () => {
    expect(namesOf(scalars(24))).toHaveLength(24);
    expect(planOf(scalars(25))).toEqual({
      flags: [],
      structured: [{ path: [], required: true }],
      containers: [],
    });
    expect(namesOf(nested(8))).toEqual(["inner"]);
    expect(planOf(nested(9)).flags).toEqual([]);
    expect(planOf(nested(9)).structured).toEqual([
      { path: Array.from({ length: 9 }, () => "inner"), required: true },
    ]);
  });
});

const Defaults = Schema.Struct({
  payload: Schema.Struct({
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    offset: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(7))),
    view: Schema.Literals(["", "all"]).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("all" as const))
    ),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 5 })),
    note: Schema.optionalKey(Id),
    range: Schema.optionalKey(Schema.Struct({ upTo: Schema.Int })),
  }),
});

describe("flag values", () => {
  it("requires only plain fields whose parents are required", () => {
    expect(planOf(Defaults).flags.map(({ name, required }) => [name, required])).toEqual([
      ["enabled", false],
      ["offset", false],
      ["view", false],
      ["limit", true],
      ["note", false],
      ["up-to", false],
    ]);
  });

  it.effect("applies schema defaults to omitted fields and keeps explicit empty values", () =>
    Effect.gen(function* () {
      const plan = planOf(Defaults);

      const decode = (args: ReadonlyArray<string>): Effect.Effect<unknown, Schema.SchemaError> =>
        Schema.decodeUnknownEffect(Defaults)(assembleFlags({ args, plan }));

      expect(yield* decode(["--limit", "2"])).toStrictEqual({
        payload: { enabled: true, offset: 7, view: "all", limit: 2 },
      });
      expect(
        yield* decode([
          "--limit",
          "5",
          "--enabled",
          "false",
          "--offset",
          "0",
          "--view",
          "",
          "--up-to",
          "0",
        ])
      ).toStrictEqual({
        payload: { enabled: false, offset: 0, view: "", limit: 5, range: { upTo: 0 } },
      });

      const accepted = [["--limit", "1"], ["--limit", "6"], []].map((args) =>
        Result.isSuccess(Schema.decodeUnknownResult(Defaults)(assembleFlags({ args, plan })))
      );

      expect(accepted).toEqual([false, false, false]);
    })
  );

  it("publishes the tightest numeric bounds, also when they come from combined constraints", () => {
    expect(planOf(Defaults).flags.find((flag) => flag.name === "limit")?.constraints).toEqual({
      type: "integer",
      minimum: 2,
      maximum: 5,
    });

    const combined = deriveFlags({
      dialect: "draft-2020-12",
      definitions: {},
      schema: {
        type: "object",
        properties: {
          amount: {
            type: "number",
            minimum: 1,
            maximum: 9,
            allOf: [{ minimum: 3 }, { minimum: 2, maximum: 6 }, { maximum: 8 }],
          },
        },
      },
    });

    expect(combined.flags[0]?.constraints).toMatchObject({ minimum: 3, maximum: 6 });
  });

  it("keeps text as given and refuses values that are not of the flag's type", () => {
    const plan = planOf(
      Schema.Struct({
        params: Schema.Struct({ code: Schema.String.check(Schema.isPattern(/^[0-9]{4}$/u)) }),
        payload: Schema.Struct({ count: Schema.optionalKey(Schema.Int) }),
      })
    );

    expect(assembleFlags({ args: ["--code", "0012"], plan })).toStrictEqual({
      params: { code: "0012" },
      payload: {},
    });
    expect(() => assembleFlags({ args: ["--code", "0012", "--count", "many"], plan })).toThrow();
    expect(() => assembleFlags({ args: ["--code", "0012", "--count"], plan })).toThrow();
    expect(() => assembleFlags({ args: ["--code", "0012", "--code", "0012"], plan })).toThrow();
  });
});

describe("structured input", () => {
  const Trimmed = Schema.String.pipe(
    Schema.decodeTo(Schema.NonEmptyString, SchemaTransformation.trim())
  );

  const Payloads = Schema.Struct({
    payload: Schema.Struct({
      items: Id.pipe(Schema.Array, Schema.optionalKey),
      choice: Schema.optionalKey(
        Schema.Union([Schema.Struct({ left: Schema.Int }), Schema.Struct({ right: Schema.Int })])
      ),
      either: Schema.Union([Schema.Int, Schema.Boolean, Schema.Null]).pipe(Schema.optionalKey),
      word: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\S+$/u))),
      phrase: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z\s]+$/u))),
      reviewedAt: Schema.optionalKey(Schema.String.annotate({ format: "date-time" })),
      note: Schema.optionalKey(Trimmed),
      label: Schema.optionalKey(Schema.String.check(Schema.isTrimmed())),
      clearable: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
      status: Schema.NullOr(Schema.Literals(["open", "closed"])),
    }),
  });

  it("lists arrays, unions and free text by path instead of offering them as flags", () => {
    const plan = planOf(Payloads);

    expect(plan.flags.map(({ name, type }) => [name, type])).toEqual([
      ["reviewed-at", "string"],
      ["status", "string"],
    ]);
    expect(plan.structured).toEqual(
      ["items", "choice", "either", "word", "phrase", "note", "label", "clearable"].map(
        (field) => ({
          path: ["payload", field],
          required: false,
        })
      )
    );
    expect(assembleFlags({ args: ["--status", "open"], plan })).toEqual({
      payload: { status: "open" },
    });
  });

  it("cannot assemble an operation whose structured field is required", () => {
    const plan = planOf(
      Schema.Struct({ payload: Schema.Struct({ id: Id, items: Schema.Array(Id) }) })
    );

    expect(plan.structured).toEqual([{ path: ["payload", "items"], required: true }]);
    expect(() => assembleFlags({ args: ["--id", id], plan })).toThrow();
  });

  it("offers a newly added optional field as a flag without any registration", () => {
    const plan = planOf(
      Schema.Struct({
        payload: Schema.Struct({
          ...Payloads.fields.payload.fields,
          reviewedOnDay: Schema.optionalKey(Schema.Int),
        }),
      })
    );

    expect(plan.flags.at(-1)).toMatchObject({ name: "reviewed-on-day", required: false });
    expect(assembleFlags({ args: ["--status", "closed", "--reviewed-on-day", "3"], plan })).toEqual(
      { payload: { status: "closed", reviewedOnDay: 3 } }
    );
  });
});
