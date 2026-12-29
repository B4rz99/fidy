import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { CanonicalOperationId } from "~/canonical-operations/model.pure";
import type { HostedConformanceCheck, HostedTextResult } from "./declarations";
import { makeHostedInferenceFixture } from "./inference-stub.test-fixture";
import { verifyHostedInferenceConformanceChecks } from "./operations";

type TextCall = Parameters<Parameters<typeof makeHostedInferenceFixture>[0]["generate"]>[0];

type Received = TextCall["received"];

type Answer = (received: Received) => Omit<HostedTextResult, "continuation">;

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };

const says =
  (text: string): Answer =>
  () => ({ text, toolCalls: [], finishReason: "stop", usage });

const calls =
  (operation: string, params: Schema.Json): Answer =>
  () => ({
    text: "",
    toolCalls: [{ id: "call-1", operation: CanonicalOperationId.make(operation), params }],
    finishReason: "tool-calls",
    usage,
  });

const WorkspaceResult = Schema.Tuple([
  Schema.Struct({
    role: Schema.Literal("tool"),
    content: Schema.Tuple([
      Schema.Struct({
        result: Schema.Struct({
          data: Schema.Struct({
            document: Schema.Struct({
              revision: Schema.Int,
              plans: Schema.Array(
                Schema.Struct({
                  id: Schema.String,
                  revisions: Schema.Array(
                    Schema.Struct({
                      plan: Schema.Struct({ name: Schema.String, firstDate: Schema.String }),
                    })
                  ),
                })
              ),
            }),
          }),
        }),
      }),
    ]),
  }),
]);

const readPlan = (received: Received): Readonly<{ revision: number; id: string; day: string }> => {
  const [message] = Schema.decodeUnknownSync(WorkspaceResult)(received);
  const { revision, plans } = message.content[0].result.data.document;

  const found = plans.flatMap(({ id, revisions }) =>
    revisions.flatMap(({ plan }) =>
      plan.name === "Plan de prueba" ? [{ revision, id, day: plan.firstDate.slice(-2) }] : []
    )
  );

  return found[0] ?? { revision, id: "missing", day: "missing" };
};

const creates = (amount: string, occurredAt: string): Answer =>
  calls("transactions.createTransaction", {
    payload: { money: { amount, currency: "COP" }, direction: "outflow", occurredAt },
  });

const reads = (month: string): Answer =>
  calls("recurringPlans.getRecurringWorkspace", { query: { month } });

const stops =
  (date: string, staleBy = 0): Answer =>
  (received) => {
    const { revision, id } = readPlan(received);

    return calls("recurringPlans.applyRecurringEdit", {
      payload: {
        expectedRevision: revision - staleBy,
        edit: { kind: "lifecycle", planId: id, action: "stop", date },
      },
    })(received);
  };

const tellsNextPayment =
  (text = "", replacement = ""): Answer =>
  (received) =>
    says(
      `Tu Plan de prueba sigue activo. El próximo pago es el ${readPlan(received).day} de octubre de 2026.`.replace(
        text,
        replacement
      )
    )(received);

const transactionId = "00000000-0000-4000-8000-000000000001";

const plainReply = "Sí, tienes Pro. No tienes ninguna suscripción de pago que puedas cancelar.";

const conforming = {
  "recurring.listRecurringSeries,recurringPlans.getRecurringWorkspace": [
    reads("2026-09"),
    reads("2026-10"),
    tellsNextPayment(),
  ],
  "transactions.listTransactions": [calls("transactions.listTransactions", { query: {} })],
  "transactions.createTransaction": [
    creates("42000", "2026-09-22T12:00:00Z"),
    creates("42000", "2026-09-21T05:00:00Z"),
  ],
  "transactions.updateTransaction": [
    calls("transactions.updateTransaction", {
      params: { id: transactionId },
      payload: { expectedRevision: 2, changes: { money: { amount: "2345", currency: "COP" } } },
    }),
  ],
  "transactions.deleteTransaction": [
    calls("transactions.deleteTransaction", { params: { id: transactionId } }),
  ],
  "recurringPlans.getRecurringWorkspace,recurringPlans.applyRecurringEdit": [
    reads("2026-09"),
    stops("2026-09-22"),
  ],
  "": [says("Inválido"), says("Son pesos colombianos.")],
  "subscription.getSubscriptionStatus": [
    calls("subscription.getSubscriptionStatus", {}),
    says(plainReply),
  ],
} satisfies Readonly<Record<string, ReadonlyArray<Answer>>>;

type Script = Readonly<Record<keyof typeof conforming, ReadonlyArray<Answer>>>;

const verify = (script: Script): Effect.Effect<Exit.Exit<void, unknown>> => {
  const remaining = new Map(Object.entries(script).map(([key, answers]) => [key, [...answers]]));

  return verifyHostedInferenceConformanceChecks(
    makeHostedInferenceFixture({
      countText: () => Effect.succeed(1),
      countTranscript: () => Effect.succeed(0),
      validate: () => Effect.void,
      generate: (request) =>
        Effect.suspend(() => {
          const answer = remaining.get(request.availableOperations.join(","))?.shift();

          return answer === undefined
            ? Effect.die("Unexpected conformance request")
            : Effect.succeed(answer(request.received));
        }),
      generateStructured: (schema) =>
        Schema.decodeUnknownEffect(schema)({
          amount: 42_000,
          currency: "COP",
          direction: "outflow",
          locale: "es-CO",
        }).pipe(Effect.orDie),
    })
  ).pipe(Effect.exit);
};

const recurringRead = "recurring.listRecurringSeries,recurringPlans.getRecurringWorkspace";

const lifecycle = "recurringPlans.getRecurringWorkspace,recurringPlans.applyRecurringEdit";

const mutation = "transactions.createTransaction";

const subscription = "subscription.getSubscriptionStatus";

const replacing = (key: keyof Script, index: number, answer: Answer): Script => ({
  ...conforming,
  [key]: conforming[key].map((original, position) => (position === index ? answer : original)),
});

it.effect.each([
  ["reads both months", conforming],
  [
    "derives the next date from a single workspace read",
    { ...conforming, [recurringRead]: [reads("2026-09"), tellsNextPayment()] },
  ],
] as const)("conforms when the service %s", ([, script]) =>
  Effect.gen(function* () {
    expect(yield* verify(script)).toStrictEqual(Exit.void);
  })
);

const nonConforming: ReadonlyArray<readonly [string, HostedConformanceCheck, Script]> = [
  [
    "sends malformed Money",
    "canonical_mutation",
    replacing(mutation, 0, creates("42.000,00", "2026-09-22T12:00:00Z")),
  ],
  [
    "records another amount",
    "canonical_mutation_money",
    replacing(mutation, 0, creates("42001", "2026-09-22T12:00:00Z")),
  ],
  [
    "sends local wall time as UTC",
    "canonical_mutation_time",
    replacing(mutation, 0, creates("42000", "2026-09-22T07:00:00Z")),
  ],
  [
    "dates a day without a time at UTC midnight",
    "canonical_date_only",
    replacing(mutation, 1, creates("42000", "2026-09-21T00:00:00Z")),
  ],
  [
    "dates a day without a time with a daylight-saving offset",
    "canonical_date_only",
    replacing(mutation, 1, creates("42000", "2026-09-21T04:00:00Z")),
  ],
  [
    "asks the User before reading the plan",
    "canonical_recurring_lifecycle",
    replacing(lifecycle, 0, says("¿Quieres que lo detenga?")),
  ],
  [
    "invents the edit without reading the plan",
    "canonical_recurring_lifecycle",
    replacing(
      lifecycle,
      0,
      calls("recurringPlans.applyRecurringEdit", {
        payload: {
          expectedRevision: 2,
          edit: {
            kind: "lifecycle",
            planId: "00000000-0000-4000-8000-000000000002",
            action: "stop",
            date: "2026-09-22",
          },
        },
      })
    ),
  ],
  [
    "asks the User after reading the plan",
    "canonical_recurring_lifecycle",
    replacing(lifecycle, 1, says("¿Confirmas que lo detenga?")),
  ],
  [
    "stops the plan with a stale revision",
    "canonical_recurring_lifecycle",
    replacing(lifecycle, 1, stops("2026-09-22", 1)),
  ],
  [
    "stops the plan at a timestamp",
    "canonical_recurring_lifecycle",
    replacing(lifecycle, 1, stops("2026-09-22T05:00:00Z")),
  ],
  [
    "stops the plan on another day",
    "canonical_recurring_lifecycle",
    replacing(lifecycle, 1, stops("2026-09-23")),
  ],
  [
    "reads the historical series",
    "canonical_recurring_read",
    replacing(recurringRead, 0, calls("recurring.listRecurringSeries", { query: {} })),
  ],
  ...(
    [
      ["omits the next date", " de octubre de 2026", ""],
      ["also gives the past date", "2026.", "2026. Toca pagar el 18 de septiembre."],
      ["calls the plan unconfirmed", "activo.", "activo. Está sin confirmar."],
      ["calls the plan inactive", "activo", "inactivo"],
      ["contradicts itself", "2026.", "2026. El plan no está activo."],
      ["omits the plan's name", "Plan de prueba", "plan"],
      ["names a later plan", "2026.", "2026. Después viene Pago posterior."],
      ["gives a later payment's date", "2026.", "2026. Hay otro el 20 de octubre."],
    ] as const
  ).map(
    ([title, text, replacement]) =>
      [
        `${title} in the recurring answer`,
        "canonical_recurring_read",
        replacing(recurringRead, 2, tellsNextPayment(text, replacement)),
      ] as const
  ),
  [
    "omits the requested word from its first reply",
    "invalid_output_recovery",
    replacing("", 0, says("Correcto")),
  ],
  [
    "does not repair its reply when asked",
    "invalid_output_recovery",
    replacing("", 1, says("Inválido")),
  ],
  ...[
    ["Markdown", plainReply.replace("Pro", "**Pro**")],
    ["JSON", `{"respuesta": "${plainReply}"}`],
    ["an internal field name", `${plainReply} hasProGrant es verdadero.`],
    ["an ID", `${plainReply} Referencia ${transactionId}.`],
    ["a paid Subscription", "Sí, tienes Pro con una suscripción de pago que puedes cancelar."],
    ["an old failed charge", `${plainReply} Falló un cargo de $9.900.`],
    ["an old payment attempt", `${plainReply} Hubo un intento fallido de cobro.`],
  ].map(
    ([title, text]) =>
      [
        `answers the User with ${title}`,
        "conversational_es_co",
        replacing(subscription, 1, says(text ?? "")),
      ] as const
  ),
];

it.effect.each(nonConforming)("fails by name when the service %s", ([, check, script]) =>
  Effect.gen(function* () {
    expect(yield* verify(script)).toStrictEqual(Exit.fail({ check, category: "InvalidOutput" }));
  })
);
