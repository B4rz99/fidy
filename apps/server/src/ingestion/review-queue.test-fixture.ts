import { DateTime, Duration, Effect, Option } from "effect";
import type { Miniflare } from "miniflare";
import type { ReviewDraft } from "./model.pure";
import { native } from "~/test-support/user-store.test-fixture";

export const fixtureReviews = ["full", "worst-case", "many"] as const;

export type FixtureReviews = (typeof fixtureReviews)[number];

const fixtureTimeZone = "America/Bogota";

const manyReviews = 55;

const firstRepeatedAmount = 1000;

const firstRepeatedHoursLeft = 240;

const uuidSuffixLength = 12;

const digestLength = 64;

type Material =
  | Readonly<{ source: "statement"; cells: ReadonlyArray<readonly [name: string, value: string]> }>
  | Readonly<{ source: "email"; text: string }>
  | Readonly<{ source: "media"; caption: Option.Option<string> }>;

type Review = Readonly<{
  material: Material;
  reason: string;
  left: Duration.Input;
  suggestions: typeof ReviewDraft.Encoded;
}>;

type Moment = Readonly<{ occurredAt: string; shown: string }>;

type Days = Readonly<{ yesterday: Moment; earlier: Moment }>;

const unknownFacts: typeof ReviewDraft.Encoded = {
  amount: "",
  counterparty: "",
  occurredAt: "",
  userProvidedFields: [],
};

const soonestReviews = ({ yesterday }: Days): ReadonlyArray<Review> => [
  {
    material: {
      source: "statement",
      cells: [
        ["Fecha", yesterday.shown],
        ["Descripción", "TRANSF BANCOLOMBIA"],
        ["Valor", "320.000,00"],
      ],
    },
    reason: "ambiguous-direction",
    left: "18 hours",
    suggestions: {
      ...unknownFacts,
      amount: "320000",
      currency: "COP",
      counterparty: "Transferencia Bancolombia",
      occurredAt: yesterday.occurredAt,
    },
  },
  {
    material: {
      source: "email",
      text: "Bancolombia le informa compra por $37.900 en RAPPI con su tarjeta terminada en 4821.\n\nSi no reconoce esta transacción, comuníquese con nosotros.",
    },
    reason: "invalid-format",
    left: "27 days",
    suggestions: {
      ...unknownFacts,
      amount: "37900",
      currency: "COP",
      direction: "outflow",
      counterparty: "Rappi",
    },
  },
  {
    material: { source: "media", caption: Option.some("almuerzo con el equipo") },
    reason: "missing-required-fact",
    left: "29 days",
    suggestions: {
      ...unknownFacts,
      currency: "COP",
      direction: "outflow",
      occurredAt: yesterday.occurredAt,
    },
  },
];

const latestReviews = ({ yesterday, earlier }: Days): ReadonlyArray<Review> => [
  {
    material: {
      source: "email",
      text: `Compra aprobada por 12,99 en AMAZON MKTPLACE el ${earlier.shown} con su tarjeta terminada en 4821.`,
    },
    reason: "ambiguous-format",
    left: "61 days",
    suggestions: {
      ...unknownFacts,
      amount: "12.99",
      direction: "outflow",
      counterparty: "Amazon",
      occurredAt: earlier.occurredAt,
    },
  },
  {
    material: {
      source: "email",
      text: `Compra por $31.250 en FARMATODO CL 93 el ${yesterday.shown} a las 18:42.`,
    },
    reason: "unknown-format",
    left: "88 days",
    suggestions: {
      ...unknownFacts,
      amount: "31250",
      currency: "COP",
      direction: "outflow",
      counterparty: "Farmatodo",
      occurredAt: yesterday.occurredAt,
    },
  },
];

const worstReviews = ({ earlier }: Days): ReadonlyArray<Review> => [
  {
    material: {
      source: "statement",
      cells: [
        ["Fecha", earlier.shown],
        [
          "Descripción",
          "PAGO CUOTA ADMINISTRACION LOCAL COOPERATIVA MULTIACTIVA DE TRANSPORTADORES Y COMERCIANTES DEL SUROCCIDENTE COLOMBIANO LIMITADA SEDE BUENAVENTURA CENTRO",
        ],
        ["Referencia", "00000000000000000000098213377120018273"],
        ["Oficina", "0823 BUENAVENTURA CENTRO COMERCIAL VIVA"],
        ["Valor", "999.999.999.999,99"],
      ],
    },
    reason: "ambiguous-direction",
    left: "30 minutes",
    suggestions: {
      ...unknownFacts,
      amount: "999999999999.99",
      currency: "COP",
      counterparty:
        "Cooperativa Multiactiva de Transportadores y Comerciantes del Suroccidente Colombiano, sede Buenaventura",
      occurredAt: earlier.occurredAt,
    },
  },
  {
    material: { source: "media", caption: Option.none() },
    reason: "missing-required-fact",
    left: "12 days",
    suggestions: unknownFacts,
  },
  {
    material: { source: "email", text: "Hola, tu compra fue procesada." },
    reason: "invalid-format",
    left: "88 days",
    suggestions: {
      ...unknownFacts,
      counterparty: "Mercadolibrecolombiaserviciosdepagos",
    },
  },
];

const repeatedReviews = ({ yesterday }: Days): ReadonlyArray<Review> =>
  Array.from({ length: manyReviews }, (_, index) => ({
    material: { source: "media", caption: Option.some(`recibo ${index + 1}`) },
    reason: "missing-required-fact",
    left: `${firstRepeatedHoursLeft + index} hours`,
    suggestions: {
      ...unknownFacts,
      amount: String(firstRepeatedAmount + index),
      currency: "COP",
      direction: "outflow",
      counterparty: `Recibo ${index + 1}`,
      occurredAt: yesterday.occurredAt,
    },
  }));

const reviewSets: Readonly<Record<FixtureReviews, (days: Days) => ReadonlyArray<Review>>> = {
  full: (days) => [...soonestReviews(days), ...latestReviews(days)],
  "worst-case": worstReviews,
  many: repeatedReviews,
};

const momentDaysAgo = (now: DateTime.Utc, days: number): Moment => {
  const day = now.pipe(
    DateTime.subtract({ days }),
    DateTime.setZoneNamedUnsafe(fixtureTimeZone),
    DateTime.startOf("day")
  );

  const parts = DateTime.toParts(day);

  return {
    occurredAt: day.pipe(DateTime.toUtc, DateTime.formatIso),
    shown: [parts.day, parts.month, parts.year]
      .map((part) => String(part).padStart(2, "0"))
      .join("/"),
  };
};

type Seeding = Readonly<{
  runtime: Miniflare;
  userId: string;
  id: string;
  createdAt: number;
  expiresAt: number;
}>;

type Row = Readonly<{ table: string; values: Readonly<Record<string, string | number>> }>;

type StatementMaterial = Extract<Material, { source: "statement" }>;

const colombian = { service_market: "CO", locale: "es-CO", time_zone: fixtureTimeZone } as const;

const statementRows = (
  { userId, id, createdAt, expiresAt }: Seeding,
  { cells }: StatementMaterial
): ReadonlyArray<Row> => [
  {
    table: "statement_staging_objects",
    values: {
      id,
      user_id: userId,
      object_key: id,
      byte_length: 1,
      sha256: "0".repeat(digestLength),
      status: "published",
      created_at_ms: createdAt,
      expires_at_ms: expiresAt,
      published_submission_id: id,
      source_format: "csv",
    },
  },
  {
    table: "statement_submissions",
    values: {
      id,
      user_id: userId,
      idempotency_key: id,
      staging_id: id,
      submitted_at_ms: createdAt,
      retention_expires_at_ms: expiresAt,
      status: "completed",
      processed_rows: 1,
      processed_review_rows: 1,
      clarification_state: "awaiting",
      clarification_expires_at_ms: expiresAt,
      source_format: "csv",
      parser_revision: "fixture",
      ...colombian,
      headers_json: JSON.stringify(cells.map(([name]) => name)),
    },
  },
];

const emailRows = (
  { runtime, userId, id, createdAt, expiresAt }: Seeding,
  { text }: Extract<Material, { source: "email" }>
): Effect.Effect<ReadonlyArray<Row>> => {
  const key = `users/${userId}/email/${id}`;
  const original = `From: banco@example.com\r\nSubject: Aviso\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}`;

  return native(() => runtime.getR2Bucket("EMAIL_BUCKET", "core")).pipe(
    Effect.andThen((bucket) => native(() => bucket.put(key, original))),
    Effect.as([
      {
        table: "forwarded_email_receipts",
        values: {
          id,
          user_id: userId,
          received_at_ms: createdAt,
          expires_at_ms: expiresAt,
          object_key: key,
          state: "queued",
          outcome: "needs-review",
          outcome_review_id: id,
        },
      },
    ])
  );
};

const mediaRows = (
  { userId, id, createdAt, expiresAt }: Seeding,
  { caption }: Extract<Material, { source: "media" }>
): ReadonlyArray<Row> => [
  {
    table: "media_submissions",
    values: {
      id,
      user_id: userId,
      portfolio_id: "portfolio",
      bsuid: "bsuid",
      message_id: id,
      input_digest: "digest",
      accepted_at_ms: createdAt,
      expires_at_ms: expiresAt,
      ...colombian,
      capacity_held: 0,
      ...Option.match(caption, { onNone: () => ({}), onSome: (text) => ({ caption: text }) }),
    },
  },
];

const materialRows = (seeding: Seeding, material: Material): Effect.Effect<ReadonlyArray<Row>> => {
  if (material.source === "email") return emailRows(seeding, material);

  return Effect.succeed(
    material.source === "statement"
      ? statementRows(seeding, material)
      : mediaRows(seeding, material)
  );
};

const statementEvidence = ({ cells }: StatementMaterial): string => {
  const fields = cells.map(([, value]) => value);

  return JSON.stringify({
    sourceFormat: "csv",
    recordNumber: 1,
    startLine: 2,
    endLine: 2,
    rawRecord: fields.join(";"),
    fields,
  });
};

const sourceValues = (id: string, material: Material): Row["values"] => {
  if (material.source === "email") return { email_receipt_id: id };

  if (material.source === "media") return { media_submission_id: id };

  return {
    statement_submission_id: id,
    record_number: 1,
    source_format: "csv",
    parser_revision: "fixture",
    extractor_revision: "fixture",
    original_evidence: statementEvidence(material),
    issues_json: "[]",
    evidence_state: "retained",
  };
};

const itemRow = (
  { userId, id, createdAt, expiresAt }: Seeding,
  { material, reason, suggestions }: Review
): Row => ({
  table: "ingestion_review_items",
  values: {
    id,
    user_id: userId,
    source_kind: material.source,
    reason,
    created_at_ms: createdAt,
    evidence_expires_at_ms: expiresAt,
    ...colombian,
    suggestions_json: JSON.stringify(suggestions),
    ...sourceValues(id, material),
  },
});

const createdAtFor = (source: Material["source"], now: number, expiresAt: number): number => {
  if (source === "statement") return expiresAt - Duration.toMillis("1 day");

  return source === "media" ? expiresAt - Duration.toMillis("30 days") : now;
};

export const seedFixtureReviews = Effect.fn(function* (
  runtime: Miniflare,
  userId: string,
  reviews: FixtureReviews
) {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);

  const store = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: userId })
  );

  const insert = ({ table, values }: Row): Effect.Effect<unknown> => {
    const columns = Object.keys(values);

    return native(() =>
      store.exec(
        `INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
        ...Object.values(values)
      )
    );
  };

  const seedReview = Effect.fnUntraced(function* (review: Review, index: number) {
    const expiresAt = nowMs + Duration.toMillis(review.left);

    const seeding: Seeding = {
      runtime,
      userId,
      id: `25620000-0000-4000-8000-${String(index + 1).padStart(uuidSuffixLength, "0")}`,
      createdAt: createdAtFor(review.material.source, nowMs, expiresAt),
      expiresAt,
    };

    const rows = yield* materialRows(seeding, review.material);

    yield* Effect.forEach([...rows, itemRow(seeding, review)], insert, { discard: true });
  });

  const seeded = reviewSets[reviews]({
    yesterday: momentDaysAgo(now, 1),
    earlier: momentDaysAgo(now, 3),
  });

  yield* Effect.forEach(seeded, seedReview, { discard: true });
});
