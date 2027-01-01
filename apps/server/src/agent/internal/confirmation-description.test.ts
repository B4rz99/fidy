import { type SqliteClient, layer } from "@effect/sql-sqlite-do/SqliteClient";
import { it } from "@effect/vitest";
import { Effect, Layer, Option, type Schema } from "effect";
import { expect } from "vitest";
import { StoreAlarm } from "~/runtime/sqlite/sqlite-contract";
import {
  InProcessStorage,
  asDurableObjectStorage,
} from "~/test-support/in-process-storage.test-fixture";
import { type ConfirmationRead, describeConfirmation } from "./confirmation-description";

const coffee = "22460000-0000-4000-8000-000000000001";

const refund = "22460000-0000-4000-8000-000000000002";

const photo = "22460000-0000-4000-8000-000000000003";

const mail = "22460000-0000-4000-8000-000000000004";

const absent = "22460000-0000-4000-8000-000000000005";

const restaurantes = "10000000-0000-4000-8000-000000000001";

const mercado = "10000000-0000-4000-8000-000000000003";

const createdAt = "2026-12-01T15:00:00.000Z";

const budgetOf = (id: string, categoryId: string, groupName: string): Schema.Json => ({
  id,
  categoryId,
  cap: { amount: "900000", currency: "COP" },
  createdAt,
  updatedAt: createdAt,
  groupName,
});

const planned = budgetOf(coffee, mercado, "Casa");

const review = (id: string, item: Readonly<Record<string, Schema.Json>>): Schema.Json => ({
  data: {
    revision: 1,
    item: {
      id,
      revision: 1,
      reason: "missing-required-fact",
      status: "pending",
      timeZone: "America/Bogota",
      createdAt: "2026-12-04T03:00:00.000Z",
      expiresAt: "2027-01-04T03:00:00.000Z",
      ...item,
    },
  },
});

const records = new Map<string, Schema.Json>([
  [
    coffee,
    {
      data: {
        id: coffee,
        money: { amount: "12500", currency: "COP" },
        direction: "outflow",
        categoryId: restaurantes,
        counterparty: "Café Sol",
        notes: "Con Ana",
        occurredAt: "2026-12-02T02:00:00.000Z",
        createdAt,
        revision: 0,
      },
    },
  ],
  [
    refund,
    {
      data: {
        id: refund,
        money: { amount: "7000.5", currency: "USD" },
        direction: "inflow",
        categoryId: mercado,
        occurredAt: "2026-12-05T15:00:00.000Z",
        createdAt,
        revision: 0,
      },
    },
  ],
  [
    photo,
    review(photo, {
      source: "media",
      preview: { counterparty: "Tienda Luz", amount: "45.900", currency: "COP" },
    }),
  ],
  [mail, review(mail, { source: "email", createdAt: "2026-12-06T15:00:00.000Z" })],
]);

const budgets = new Map<string, Schema.Json>([
  ["budgets.getBudget", { data: planned }],
  [
    "budgets.listBudgets",
    { data: [planned, budgetOf(refund, restaurantes, "Casa"), budgetOf(mail, mercado, "Viaje")] },
  ],
]);

const read: ConfirmationRead = (operation, input) => {
  const budget = Option.fromUndefinedOr(budgets.get(operation));

  if (Option.isSome(budget)) return Effect.succeed(budget);

  return Effect.succeed(
    ["transactions.getTransaction", "ingestion.getReviewItem"].includes(operation)
      ? Option.fromUndefinedOr([...records].find(([id]) => JSON.stringify(input).includes(id))?.[1])
      : Option.none()
  );
};

const described = (
  operation: string,
  input: Schema.Json
): Effect.Effect<string, never, SqliteClient | StoreAlarm> =>
  describeConfirmation({ context: { timeZone: "America/Bogota", read }, operation, input }).pipe(
    Effect.map(Option.getOrElse(() => "undescribed"))
  );

const extraction = {
  money: { amount: "45900", currency: "COP" },
  direction: "outflow",
  counterparty: "Tienda Luz",
  occurredAt: "2026-12-04T01:00:00.000Z",
};

const edit = (
  tag: "Create" | "SaveDraft" | "Skip" | "Restore",
  fields: Readonly<Record<string, Schema.Json>>
): readonly [string, Schema.Json] => [
  "ingestion.applyReviewEdit",
  { payload: Object.fromEntries([["_tag", tag], ...Object.entries(fields)]) },
];

const photoName =
  "registro pendiente de un archivo, recibido el 3 de diciembre de 2026, con importe «45.900» COP, de «Tienda Luz»";

const mailName = "registro pendiente de un correo, recibido el 6 de diciembre de 2026";

const cases: ReadonlyArray<readonly [readonly [string, Schema.Json], string]> = [
  [
    [
      "transactions.createTransaction",
      {
        payload: {
          money: { amount: "2500000", currency: "COP" },
          direction: "inflow",
          occurredAt: "2026-12-01T04:59:59.000Z",
        },
      },
    ],
    "Registrar un ingreso de 2.500.000 pesos, del 30 de noviembre de 2026.",
  ],
  [
    [
      "budgets.createBudget",
      {
        payload: {
          categoryId: mercado,
          cap: { amount: "150.25", currency: "USD" },
          month: "2027-03",
          groupName: "Casa",
        },
      },
    ],
    "Crear el presupuesto de Mercado: 150,25 USD para marzo de 2027, grupo «Casa».",
  ],
  [
    [
      "budgets.updateBudget",
      {
        params: { id: coffee },
        payload: { month: "2027-03", cap: { amount: "80", currency: "COP" }, groupName: "Viaje" },
      },
    ],
    "Cambiar el presupuesto de Mercado, de 900.000 pesos, grupo «Casa». Quedará en Mercado: 80 pesos para marzo de 2027, grupo «Viaje».",
  ],
  [
    [
      "budgets.updateBudget",
      {
        params: { id: coffee },
        payload: { month: "2027-03", group: { from: "Casa", name: "Hogar", currency: "USD" } },
      },
    ],
    "Cambiar el presupuesto de Mercado, de 900.000 pesos, grupo «Casa». Quedará en Mercado para marzo de 2027, grupo «Hogar». El grupo incluye Mercado, Restaurantes. La moneda del grupo será USD; se conservan los importes sin conversión.",
  ],
  [
    [
      "transactions.linkTransactions",
      { payload: { firstTransactionId: coffee, secondTransactionId: refund } },
    ],
    "Vincular estos dos registros: gasto de 12.500 pesos en Restaurantes, del 1 de diciembre de 2026, con «Café Sol», nota «Con Ana»; ingreso de 7.000,5 USD en Mercado, del 5 de diciembre de 2026. Los importes guardados se conservan.",
  ],
  [
    [
      "transactions.unlinkTransactions",
      { payload: { firstTransactionId: refund, secondTransactionId: coffee } },
    ],
    "Separar estos dos registros: ingreso de 7.000,5 USD en Mercado, del 5 de diciembre de 2026; gasto de 12.500 pesos en Restaurantes, del 1 de diciembre de 2026, con «Café Sol», nota «Con Ana». Los importes guardados se conservan.",
  ],
  [
    [
      "identity.updateUserPreferences",
      { payload: { locale: "es-CO", timeZone: "America/New_York" } },
    ],
    "Usar español de Colombia y cambiar tu horario al de New York.",
  ],
  [
    ["ingestion.enableEmailForwarding", {}],
    "Activar tu dirección de reenvío para recibir los comprobantes que reenvíes.",
  ],
  [
    ["connections.connectInstitution", { payload: { institutionId: "bancolombia" } }],
    "Iniciar la conexión con «bancolombia» para que autorices el acceso en tu navegador.",
  ],
  [
    [
      "ingestion.submitForExtraction",
      {
        payload: {
          idempotencyKey: coffee,
          reference: { stagingId: photo, byteLength: 1, sha256: "a".repeat(64) },
        },
      },
    ],
    "Procesar el extracto que adjuntaste a esta conversación. Guardaré los gastos e ingresos que pueda leer y dejaré los demás para que los revises.",
  ],
  [
    edit("Create", { id: photo, revision: 1, extraction, categoryId: restaurantes }),
    `Guardar el ${photoName} como gasto de 45.900 pesos, del 3 de diciembre de 2026, con «Tienda Luz», en Restaurantes.`,
  ],
  [
    edit("SaveDraft", {
      id: mail,
      revision: 1,
      draft: {
        amount: "88000",
        currency: "COP",
        direction: "inflow",
        counterparty: "Beto",
        occurredAt: "2026-12-05",
        categoryId: mercado,
        userProvidedFields: ["money"],
      },
    }),
    `Guardar un borrador para el ${mailName}: importe «88000», moneda COP, ingreso, persona o negocio «Beto», fecha «2026-12-05», categoría Mercado. Todavía no se registra como gasto o ingreso.`,
  ],
  [
    edit("Skip", {
      items: [
        { id: photo, revision: 1 },
        { id: mail, revision: 1 },
      ],
    }),
    `Omitir estos registros:\n- ${photoName}\n- ${mailName}.`,
  ],
  [
    edit("Restore", { items: [{ id: mail, revision: 1 }] }),
    `Restablecer estos registros:\n- ${mailName}.`,
  ],
];

const store = Layer.merge(
  layer({ db: asDurableObjectStorage(new InProcessStorage()).sql }),
  Layer.succeed(StoreAlarm, { preserve: () => Effect.succeed(true) })
);

it.layer(store)((test) => {
  test.effect.each(cases)(
    "names every fact the User confirms in %j",
    ([[operation, input], text]) =>
      Effect.gen(function* () {
        expect(yield* described(operation, input)).toBe(text);
      })
  );

  test.effect("leaves a change undescribed when one of its records cannot be read", () =>
    Effect.gen(function* () {
      const pair = { firstTransactionId: coffee, secondTransactionId: absent };

      const items = [
        { id: photo, revision: 1 },
        { id: absent, revision: 1 },
      ];

      expect([
        yield* described("transactions.linkTransactions", { payload: pair }),
        yield* described(...edit("Skip", { items })),
      ]).toEqual(["undescribed", "undescribed"]);
    })
  );
});
