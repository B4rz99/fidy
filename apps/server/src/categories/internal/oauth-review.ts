import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Option, Schema } from "effect";
import {
  CategoryKeyword,
  type CategoryLabel,
  CategoryReference,
  KeywordRuleId,
  maximumKeywordRulesPerUser,
} from "~/categories/model.pure";
import { CategoriesUnavailable, type KeywordRuleOutcome } from "~/categories/categories-contract";
import { currentCategoryRelease, interpretCategory } from "~/categories/decisions.pure";

const Snapshot = Schema.Array(
  Schema.Struct({
    id: KeywordRuleId,
    keyword: CategoryKeyword,
    category_id: CategoryReference.fields.categoryId,
    category_revision: CategoryReference.fields.revision,
    created_at_ms: Schema.Int,
    updated_at_ms: Schema.Int,
  })
);

const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const futureOnly = "Solo afecta los próximos registros; los ya guardados no cambian.";

const labelOf = (
  reference: CategoryReference
): Effect.Effect<CategoryLabel, CategoriesUnavailable> =>
  Effect.fromOption(
    Option.map(
      interpretCategory({ release: currentCategoryRelease, reference }),
      ({ label }) => label
    ),
    () => new CategoriesUnavailable()
  );

const exactEffect = Effect.fn(function* (
  outcome: KeywordRuleOutcome,
  snapshot: typeof Snapshot.Type
) {
  const previous = snapshot.find((rule) => rule.id === outcome.ruleId);

  if (previous === undefined) return yield* new CategoriesUnavailable();

  const before = yield* labelOf({
    revision: previous.category_revision,
    categoryId: previous.category_id,
  });

  if (outcome.operation === "categories.deleteKeywordRule") {
    return `Eliminar la regla de ${quoted(previous.keyword)}, que clasifica en ${before}. ${futureOnly}`;
  }

  const after = yield* labelOf(outcome.category);
  const keyword = outcome.keyword === previous.keyword ? "" : ` por ${quoted(outcome.keyword)}`;
  const category = after === before ? `sigue en ${after}` : `pasa de ${before} a ${after}`;

  return `Cambiar la regla de ${quoted(previous.keyword)}${keyword}: ${category}. ${futureOnly}`;
});

export const localRuleReview = Effect.fn(function* (user: string, outcome: KeywordRuleOutcome) {
  const sql = yield* SqliteClient;

  const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
    yield* sql`SELECT id,keyword,category_id,category_revision,created_at_ms,updated_at_ms FROM keyword_rules WHERE user_id=${user} ORDER BY id LIMIT ${maximumKeywordRulesPerUser + 1}`
  );

  return {
    revision: yield* Schema.encodeEffect(Schema.fromJsonString(Snapshot))(snapshot),
    effect: yield* exactEffect(outcome, snapshot),
  };
});
