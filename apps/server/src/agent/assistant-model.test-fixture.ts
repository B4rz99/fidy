import { Array as Arr, Clock, DateTime, Effect, Option, Schema } from "effect";
import { categoryIds } from "~/categories/model.pure";

const Conversation = Schema.fromJsonString(
  Schema.Struct({
    messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
  })
);

type Message = (typeof Conversation.Type)["messages"][number];

type Asked = Readonly<{ text: string; results: ReadonlyArray<string>; now: DateTime.Zoned }>;

type Call = Readonly<{ name: string; arguments: Schema.Json }>;

type Script = Readonly<{
  asks: RegExp;
  calls: (asked: Asked) => ReadonlyArray<Call>;
  answer: string;
}>;

const onlyFirst =
  (...calls: ReadonlyArray<(now: DateTime.Zoned, text: string) => Call>): Script["calls"] =>
  ({ text, results, now }) =>
    results.length === 0 ? calls.map((call) => call(now, text)) : [];

const foundRecord = /"id":"([^"]+)".*?"revision":(\d+)/u;

const recordFound = (
  results: ReadonlyArray<string>
): Option.Option<Readonly<{ id: string; revision: number }>> =>
  Arr.head(results).pipe(
    Option.flatMapNullishOr((result) => foundRecord.exec(result.replaceAll("\\", ""))),
    Option.flatMap(([, id, revision]) =>
      id === undefined ? Option.none() : Option.some({ id, revision: Number(revision) })
    )
  );

const lastWord = /[\p{L}\d]+(?=\P{L}*$)/u;

const afterFinding =
  (wanted: (text: string) => string) =>
  (change: (record: Readonly<{ id: string; revision: number }>) => Call): Script["calls"] =>
  ({ text, results }) => {
    if (results.length === 0) {
      return [
        {
          name: "transactions__searchTransactions",
          arguments: { query: { q: wanted(text) } },
        },
      ];
    }

    return results.length === 1
      ? recordFound(results).pipe(Option.map(change), Option.toArray)
      : [];
  };

const deleteNamedLast = afterFinding((text) => lastWord.exec(text)?.[0] ?? text)(({ id }) => ({
  name: "transactions__deleteTransaction",
  arguments: { params: { id } },
}));

const monthLength = 7;

const nextMonth = (now: DateTime.Zoned): string =>
  now.pipe(DateTime.add({ months: 1 }), DateTime.formatIsoDate).slice(0, monthLength);

const expense =
  (amount: string, categoryId: string, notes: string) =>
  (now: DateTime.Zoned): Call => ({
    name: "transactions__createTransaction",
    arguments: {
      payload: {
        money: { amount, currency: "COP" },
        direction: "outflow",
        categoryId,
        notes,
        occurredAt: DateTime.formatIso(now),
      },
    },
  });

const budget =
  (amount: string, categoryId: string) =>
  (now: DateTime.Zoned): Call => ({
    name: "budgets__createBudget",
    arguments: {
      payload: {
        categoryId,
        cap: { amount, currency: "COP" },
        month: DateTime.formatIsoDate(now).slice(0, monthLength),
      },
    },
  });

const fact = /(?<=recuerda que )[^"\\]+/iu;

const scripts: ReadonlyArray<Script> = [
  {
    asks: /recuerda/iu,
    calls: onlyFirst((_, text) => ({
      name: "memory__remember",
      arguments: { payload: { text: fact.exec(text)?.[0] ?? text } },
    })),
    answer: "No pude recordarlo.",
  },
  {
    asks: /gast[eé] \d.* y \d/iu,
    calls: onlyFirst(
      expense("45000", categoryIds.restaurantes, "almuerzo"),
      expense("12000", categoryIds.mercado, "mercado")
    ),
    answer: "No pude registrarlos.",
  },
  {
    asks: /presupuesto de \d.* y \d/iu,
    calls: onlyFirst(
      budget("400000", categoryIds.viajes),
      budget("400000", categoryIds.restaurantes)
    ),
    answer: "No pude crearlos: ya tienes presupuestos en esas categorías.",
  },
  {
    asks: /presupuesto de \d/iu,
    calls: onlyFirst(budget("400000", categoryIds.viajes)),
    answer: "No pude crearlo: ya tienes uno en esa categoría.",
  },
  {
    asks: /gast[eé] \d.* y elimina/iu,
    calls: (asked): ReadonlyArray<Call> => {
      const deletion = deleteNamedLast(asked);

      return asked.results.length === 1
        ? [expense("45000", categoryIds.restaurantes, "almuerzo")(asked.now), ...deletion]
        : deletion;
    },
    answer: "No encontré ese movimiento.",
  },
  {
    asks: /elimina/iu,
    calls: deleteNamedLast,
    answer: "No encontré ese movimiento.",
  },
  {
    asks: /cabify fue/iu,
    calls: afterFinding(() => "cabify")(({ id, revision }) => ({
      name: "transactions__updateTransaction",
      arguments: {
        params: { id },
        payload: {
          expectedRevision: revision,
          changes: {
            money: { amount: "32500", currency: "COP" },
            categoryId: categoryIds.restaurantes,
          },
        },
      },
    })),
    answer: "No encontré ese movimiento.",
  },
  {
    asks: /gast[eé] \d/iu,
    calls: onlyFirst(expense("45000", categoryIds.restaurantes, "almuerzo")),
    answer: "Listo, lo registré.",
  },
  {
    asks: /presupuesto/iu,
    calls: onlyFirst(() => ({
      name: "budgets__getBudgetStatus",
      arguments: { query: { timeZone: "America/Bogota" } },
    })),
    answer: "Así van tus presupuestos.",
  },
  {
    asks: /pagos/iu,
    calls: onlyFirst((now) => ({
      name: "recurringPlans__getRecurringWorkspace",
      arguments: { query: { month: nextMonth(now) } },
    })),
    answer: "Estos son tus próximos pagos.",
  },
  {
    asks: /gastos/iu,
    calls: onlyFirst(() => ({
      name: "transactions__summarizeTransactions",
      arguments: { query: { period: "this-month" } },
    })),
    answer: "Esto es lo que has gastado este mes.",
  },
];

const failing = /falla/iu;

const failedStatus = 500;

const textOf = ({ content }: Message): string =>
  Schema.is(Schema.String)(content) ? content : JSON.stringify(content);

const scriptOf = (text: string): Script =>
  scripts.find(({ asks }) => asks.test(text)) ?? {
    asks: /./u,
    calls: () => [],
    answer: "Puedo contarte de tus gastos, tus presupuestos y tus pagos.",
  };

const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };

export const assistantModelReply = Effect.fnUntraced(function* (body: string) {
  const { messages } = yield* Schema.decodeEffect(Conversation)(body);

  const asked = Option.getOrElse(
    Arr.findLastIndex(messages, ({ role }) => role === "user"),
    () => 0
  );

  const text = Option.match(Arr.get(messages, asked), { onNone: () => "", onSome: textOf });

  if (failing.test(text)) return new Response(null, { status: failedStatus });

  const { calls, answer } = scriptOf(text);

  const results = messages
    .slice(asked)
    .flatMap((message) => (message.role === "tool" ? [textOf(message)] : []));

  const now = DateTime.makeZonedUnsafe(yield* Clock.currentTimeMillis, {
    timeZone: "America/Bogota",
  });

  const asking = calls({ text, results, now });

  if (asking.length === 0) {
    return Response.json({
      choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }],
      usage,
    });
  }

  return Response.json({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: asking.map((call, index) => ({
            id: `call-${results.length + index}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        },
        finish_reason: "tool_calls",
      },
    ],
    usage,
  });
});
