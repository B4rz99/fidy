import type { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { UpdateTransactionsInput } from "~/transactions/declarations";

import { collectLayoutWidgets } from "~/dashboard/decisions.pure";
import { UserPreferences } from "~/identity/model.pure";
import { DashboardDocument, DashboardEdit, type Widget } from "~/dashboard/model.pure";
import { ReminderScheduleEdit } from "~/insights/model.pure";
import {
  NeedsReviewItem,
  ReviewCommand,
  ReviewDetail,
  StatementSubmission,
  SubmitForExtractionInput,
} from "~/ingestion/model.pure";
import { ResolveNeedsReviewItemInput } from "~/ingestion/declarations";
import { CanonicalToolEvidence } from "~/agent/model.pure";
import { Array as Arr, type Data, Effect, Option, Predicate, Schema } from "effect";
import { CanonicalOperationId } from "~/canonical-operations/model.pure";
import {
  Budget,
  type BudgetGroupChange,
  CreateBudgetInput,
  UpdateBudgetInput,
} from "~/budgets/model.pure";
import { CreateKeywordRuleInput } from "~/categories/model.pure";
import { Memory, RememberInput, ReviseInput } from "~/memory/model.pure";
import {
  CreateTransactionInput,
  Transaction,
  TransactionPairInput,
  UpdateTransactionInput,
} from "~/transactions/model.pure";
import { AtomicBatchAdmission } from "~/operations/declarations";
import {
  formatWhatsAppCategory as categoryText,
  formatWhatsAppDate as dateText,
  formatWhatsAppLocalDate as localDateText,
  formatWhatsAppMoney as moneyText,
  formatWhatsAppMonth as monthText,
  quoteWhatsAppText as quote,
  quoteUntrustedWhatsAppText as quoteUntrusted,
  formatWhatsAppTimeZone as timeZoneName,
} from "~/whatsapp/operations";
import type { StoreAlarm } from "~/runtime/sqlite/sqlite-contract";

export type ConfirmationRead = (
  operation: CanonicalOperationId,
  input: Schema.Json
) => Effect.Effect<Option.Option<Schema.Json>, never, SqliteClient | StoreAlarm>;

export type Context = Readonly<{ read: ConfirmationRead; timeZone: string }>;

const allPresent = <Item, Value>(
  items: Iterable<Item>,
  present: (item: Item) => Effect.Effect<Option.Option<Value>, never, SqliteClient | StoreAlarm>
): Effect.Effect<Option.Option<ReadonlyArray<Value>>, never, SqliteClient | StoreAlarm> =>
  Effect.reduce(
    items,
    () => Option.some<ReadonlyArray<Value>>([]),
    (collected, item) =>
      Option.match(collected, {
        onNone: () => Effect.succeedNone,
        onSome: (prior) => present(item).pipe(Effect.map(Option.map((value) => [...prior, value]))),
      })
  );

export const addressed = Schema.Struct({ params: Schema.Struct({ id: Schema.String }) });

const decode = <A>(schema: Schema.Decoder<A>, input: unknown): Option.Option<A> =>
  Schema.decodeUnknownOption(schema)(input);

export const load =
  (context: Context) =>
  <A>(
    operation: string,
    input: Schema.Json,
    schema: Schema.Codec<A, Schema.Json>
  ): Effect.Effect<Option.Option<A>, never, SqliteClient | StoreAlarm> =>
    context
      .read(CanonicalOperationId.make(operation), input)
      .pipe(Effect.map(Option.flatMap(Schema.decodeUnknownOption(schema))));

const budgetName = (budget: Budget): Option.Option<string> =>
  Option.map(
    categoryText(budget.categoryId),
    (name) => `${name}, de ${moneyText(budget.cap)}, grupo ${quote(budget.groupName)}`
  );

const newBudget = ({
  categoryId,
  cap,
  month,
  groupName,
}: CreateBudgetInput): Option.Option<string> =>
  Option.map(
    categoryText(categoryId),
    (name) =>
      `${name}: ${moneyText(cap)} para ${monthText(month)}${groupName === undefined ? "" : `, grupo ${quote(groupName)}`}`
  );

const budgetChange = (
  current: Budget,
  { categoryId = current.categoryId, cap, month, groupName }: UpdateBudgetInput
): Option.Option<string> =>
  Option.map(
    categoryText(categoryId),
    (name) =>
      `${name}${cap === undefined ? "" : `: ${moneyText(cap)}`} para ${monthText(month)}${groupName === undefined ? "" : `, grupo ${quote(groupName)}`}`
  );

const groupChange = Effect.fn(function* (
  context: Context,
  current: Budget,
  { month, group }: Readonly<{ month: string; group: BudgetGroupChange }>
) {
  const listed = yield* load(context)(
    "budgets.listBudgets",
    {},
    Schema.Struct({ data: Budget.pipe(Schema.Array, Schema.toCodecJson) })
  );

  return Option.gen(function* () {
    const { data } = yield* listed;
    const name = yield* categoryText(current.categoryId);

    const members = yield* Option.all(
      Arr.dedupe(
        data.flatMap(({ categoryId, groupName }) =>
          groupName === current.groupName ? [categoryId] : []
        )
      ).map(categoryText)
    );

    return `${name} para ${monthText(month)}, grupo ${quote(group.name)}. El grupo incluye ${members.join(", ")}${group.currency === undefined ? "" : `. La moneda del grupo será ${group.currency}; se conservan los importes sin conversión`}`;
  });
});

const transactionName = (transaction: Transaction, timeZone: string): Option.Option<string> =>
  Option.gen(function* () {
    const date = yield* localDateText({ date: transaction.occurredAt, timeZone });
    const category = yield* categoryText(transaction.categoryId);

    return `${transaction.direction === "inflow" ? "ingreso" : "gasto"} de ${moneyText(transaction.money)} en ${category}, del ${date}${Option.isSome(transaction.counterparty) ? `, con ${quoteUntrusted(transaction.counterparty.value)}` : ""}${Option.isSome(transaction.notes) ? `, nota ${quote(transaction.notes.value)}` : ""}`;
  });

const describeBudgetCreation = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.sync(() =>
    Option.flatMap(
      decode(Schema.Struct({ payload: Schema.toCodecJson(CreateBudgetInput) }), input),
      ({ payload }) => Option.map(newBudget(payload), (text) => `Crear el presupuesto de ${text}.`)
    )
  );

const describeBudgetChange = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const target = decode(addressed, input);

    if (Option.isNone(target)) return Option.none();

    const found = yield* load(context)(
      "budgets.getBudget",
      { params: target.value.params },
      Schema.Struct({ data: Schema.toCodecJson(Budget) })
    );

    if (Option.isNone(found)) return Option.none();
    const current = budgetName(found.value.data);

    if (Option.isNone(current)) return Option.none();

    if (operation === "budgets.deleteBudget") {
      return Option.some(
        `Eliminar el presupuesto de ${current.value}. Se borrará definitivamente.`
      );
    }

    const change = decode(Schema.Struct({ payload: Schema.toCodecJson(UpdateBudgetInput) }), input);

    if (Option.isNone(change)) return Option.none();
    const { payload } = change.value;
    const { month, group } = payload;

    const text =
      group === undefined
        ? budgetChange(found.value.data, payload)
        : yield* groupChange(context, found.value.data, { month, group });

    return Option.map(
      text,
      (text) => `Cambiar el presupuesto de ${current.value}. Quedará en ${text}.`
    );
  });

const describeRemember = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.sync(() =>
    Option.map(
      decode(Schema.Struct({ payload: RememberInput }), input),
      ({ payload }) => `Recordar ${quote(payload.text)}.`
    )
  );

const describeMemoryChange = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const target = decode(addressed, input);

    if (Option.isNone(target)) return Option.none();

    const found = yield* load(context)(
      "memory.recall",
      {},
      Schema.Struct({ data: Memory.pipe(Schema.toCodecJson, Schema.Array) })
    );

    const memory = Option.flatMap(found, ({ data }) =>
      Option.fromUndefinedOr(data.find(({ id }) => id === target.value.params.id))
    );

    if (Option.isNone(memory)) return Option.none();

    if (operation === "memory.forget") {
      return Option.some(
        `Olvidar el recuerdo ${quote(memory.value.text)}. Se borrará definitivamente.`
      );
    }

    return Option.map(
      decode(Schema.Struct({ payload: ReviseInput }), input),
      ({ payload }) => `Cambiar el recuerdo ${quote(memory.value.text)} por ${quote(payload.text)}.`
    );
  });

const describeKeywordCreation = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.sync(() =>
    Option.flatMap(
      decode(Schema.Struct({ payload: Schema.toCodecJson(CreateKeywordRuleInput) }), input),
      ({ payload }) =>
        Option.map(
          categoryText(payload.categoryId),
          (category) =>
            `Crear una regla: clasificar los próximos registros que incluyan ${quote(payload.keyword)} como ${category}. Los gastos ya guardados se conservan.`
        )
    )
  );

const describeTransactionCreation = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.sync(() => {
    const value = decode(
      Schema.Struct({ payload: Schema.toCodecJson(CreateTransactionInput) }),
      input
    );

    return Option.flatMap(value, ({ payload }) =>
      Option.gen(function* () {
        const date = yield* localDateText({
          date: payload.occurredAt,
          timeZone: context.timeZone,
        });

        return `Registrar ${payload.direction === "inflow" ? "un ingreso" : "un gasto"} de ${moneyText(payload.money)}, del ${date}${Option.isSome(payload.counterparty) ? `, con ${quote(payload.counterparty.value)}` : ""}${Option.isSome(payload.notes) ? `, nota ${quote(payload.notes.value)}` : ""}${Option.isNone(payload.categoryId) ? "" : `, en ${yield* categoryText(payload.categoryId.value)}`}.`;
      })
    );
  });

const transactionTextChanges = (changes: UpdateTransactionInput["changes"]): Array<string> => {
  const fields: Array<string> = [];

  if (changes.counterparty !== undefined) {
    fields.push(
      changes.counterparty === null
        ? "quitar la persona o negocio"
        : "persona o negocio " + quote(changes.counterparty)
    );
  }

  if (changes.notes !== undefined) {
    fields.push(changes.notes === null ? "quitar la nota" : "nota " + quote(changes.notes));
  }

  return fields;
};

const transactionChanges = ({
  changes,
  timeZone,
}: Readonly<{ changes: UpdateTransactionInput["changes"]; timeZone: string }>): Option.Option<
  ReadonlyArray<string>
> =>
  Option.gen(function* () {
    const fields: Array<string> = [];

    if (changes.money !== undefined) fields.push(`importe ${moneyText(changes.money)}`);

    if (changes.categoryId !== undefined) {
      fields.push(`categoría ${yield* categoryText(changes.categoryId)}`);
    }

    if (changes.direction !== undefined) {
      fields.push(changes.direction === "inflow" ? "será un ingreso" : "será un gasto");
    }

    if (changes.occurredAt !== undefined) {
      fields.push(`fecha ${yield* localDateText({ date: changes.occurredAt, timeZone })}`);
    }

    fields.push(...transactionTextChanges(changes));

    return fields;
  });

const describeTransactionChange = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const target = decode(addressed, input);

    if (Option.isNone(target)) return Option.none();

    const found = yield* load(context)(
      "transactions.getTransaction",
      { params: target.value.params },
      Schema.Struct({ data: Schema.toCodecJson(Transaction) })
    );

    if (Option.isNone(found)) return Option.none();
    const current = transactionName(found.value.data, context.timeZone);

    if (Option.isNone(current)) return Option.none();

    if (operation === "transactions.deleteTransaction") {
      return Option.some(
        `Eliminar el ${current.value}. Se borrará definitivamente de tu historial.`
      );
    }

    const change = decode(
      Schema.Struct({ payload: Schema.toCodecJson(UpdateTransactionInput) }),
      input
    );

    return Option.flatMap(change, ({ payload }) =>
      Option.gen(function* () {
        const fields = yield* transactionChanges({
          changes: payload.changes,
          timeZone: context.timeZone,
        });

        return `Corregir el ${current.value}. Cambios: ${fields.join("; ")}.`;
      })
    );
  });

type RecordDescription = (
  context: Context,
  operation: string,
  input: unknown
) => Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm>;

const recordDescriptions = new Map<string, RecordDescription>(
  Object.entries({
    "budgets.createBudget": describeBudgetCreation,
    "budgets.updateBudget": describeBudgetChange,
    "budgets.deleteBudget": describeBudgetChange,
    "memory.remember": describeRemember,
    "memory.forget": describeMemoryChange,
    "memory.revise": describeMemoryChange,
    "categories.createKeywordRule": describeKeywordCreation,
    "transactions.createTransaction": describeTransactionCreation,
    "transactions.updateTransaction": describeTransactionChange,
    "transactions.deleteTransaction": describeTransactionChange,
  })
);

const describeRecord = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Option.match(Option.fromUndefinedOr(recordDescriptions.get(operation)), {
    onNone: () => Effect.succeedNone,
    onSome: (description) => description(context, operation, input),
  });

const periods = {
  "this-week": "esta semana",
  "this-month": "este mes",
  "last-week": "la semana pasada",
  "last-month": "el mes pasado",
  "last-7-days": "los últimos siete días",
  "last-30-days": "los últimos treinta días",
};

const widgetCategories = (widget: Widget): Option.Option<string> => {
  if (!("categories" in widget) || widget.categories === undefined) return Option.some("");

  return Option.map(
    Option.all(widget.categories.map(categoryText)),
    (names) => `, categorías ${names.join(", ")}`
  );
};

const widgetText = (widget: Widget): Option.Option<string> =>
  Option.gen(function* () {
    const categories = yield* widgetCategories(widget);
    const title = widget.title === undefined ? "" : ` ${quote(widget.title)}`;

    switch (widget.type) {
      case "budget-bar":
        return `presupuesto${title} de ${yield* categoryText(widget.categoryId)} en ${widget.currency}`;
      case "transaction-list":
        return `lista${title} de los últimos ${widget.limit} registros${categories}${widget.search === undefined ? "" : `, que contengan ${quote(widget.search)}`}`;
      case "spending-chart":
        return `gráfica${title} de ${periods[widget.period]}, agrupada por ${{ category: "categoría", day: "día", month: "mes" }[widget.groupBy]}${categories}`;
      case "custom-metric":
        return `indicador${title} ${quote(widget.label)}: ${{ sum: "total", average: "promedio", maximum: "máximo" }[widget.aggregation]} de ${periods[widget.period]}${categories}`;
    }
  });

const ratioText = {
  "one-quarter": "un cuarto",
  "one-third": "un tercio",
  "one-half": "la mitad",
  "two-thirds": "dos tercios",
  "three-quarters": "tres cuartos",
};

const sizeText = (size: Extract<DashboardEdit, { op: "resize-region" }>["size"]): string =>
  size.kind === "weight" ? `${size.weight} partes del espacio` : ratioText[size.ratio];

const describeDashboardChange = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const decoded = decode(Schema.Struct({ payload: Schema.toCodecJson(DashboardEdit) }), input);

    if (Option.isNone(decoded)) return Option.none();
    const edit = decoded.value.payload;

    const observed = yield* load(context)(
      "dashboard.getDashboard",
      {},
      Schema.Struct({ data: Schema.toCodecJson(DashboardDocument) })
    );

    const widgets = Option.match(observed, {
      onNone: () => [],
      onSome: ({ data }) => collectLayoutWidgets(data.layout),
    });

    const name = (id: string): Option.Option<string> =>
      Option.flatMap(
        Option.fromUndefinedOr(widgets.find((widget) => widget.id === id)),
        widgetText
      );

    const placement = (
      at: Extract<DashboardEdit, { op: "move-widget" }>["at"]
    ): Option.Option<string> =>
      Predicate.isString(at)
        ? Option.some(at === "top" ? "al principio del tablero" : "al final del tablero")
        : Option.map(
            name(at.besideWidget),
            (target) =>
              `${at.side === "before" ? "antes" : "después"} de ${target}, ${at.axis === "row" ? "en la misma fila" : "en la misma columna"}`
          );

    const text = Option.gen(function* () {
      switch (edit.op) {
        case "set-title":
          return `Cambiar el nombre de tu tablero a ${quote(edit.title)}.`;
        case "add-widget":
          return `Añadir ${yield* widgetText(edit.widget)} ${yield* placement(edit.at)}.`;
        case "update-widget":
          return `Cambiar ${yield* name(edit.widget.id)} por ${yield* widgetText(edit.widget)}.`;
        case "remove-widget":
          return `Quitar ${yield* name(edit.widgetId)} del tablero. Tus registros y presupuestos se conservan.`;
        case "move-widget":
          return `Mover ${yield* name(edit.widgetId)} ${yield* placement(edit.at)}.`;
        case "swap-widgets":
          return `Intercambiar la posición de ${yield* name(edit.widgetId)} y ${yield* name(edit.withWidgetId)}.`;
        case "resize-region":
          return `Cambiar el tamaño de ${(yield* Option.all(edit.widgetIds.map(name))).join(" y ")} a ${sizeText(edit.size)}.`;
      }
    });

    return Option.isSome(observed)
      ? text
      : Option.map(text, (described) => `Preparar tu tablero inicial. ${described}`);
  });

const reminderCadence = (cadence: ReminderScheduleEdit["cadence"]): string => {
  switch (cadence.kind) {
    case "every-three-days":
      return `cada tres días desde el ${dateText(cadence.anchorDate)}`;
    case "weekly":
      return `cada ${["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"][cadence.weekday]}`;
    case "weekdays":
      return "de lunes a viernes";
    case "daily":
      return "cada día";
  }
};

const describeInsightChange = (operation: string, input: unknown): Option.Option<string> =>
  operation === "insights.updateReminderSchedule"
    ? Option.map(
        decode(Schema.Struct({ payload: Schema.toCodecJson(ReminderScheduleEdit) }), input),
        ({ payload }) =>
          `Cambiar tus recordatorios para recibirlos ${reminderCadence(payload.cadence)} a las ${String(payload.timing.hour).padStart(2, "0")}:${String(payload.timing.minute).padStart(2, "0")}, hora de ${timeZoneName(payload.timeZone)}.`
      )
    : Option.none();

const reviewSource = (item: NeedsReviewItem): string => {
  if ("recordNumber" in item) return `de la fila ${item.recordNumber} del extracto`;

  return item.sourceChannel === "forwarded-email" ? "del correo" : "del archivo";
};

const heldReviewName = (item: NeedsReviewItem): Option.Option<string> =>
  Option.map(
    localDateText({ date: item.createdAt, timeZone: item.timeZone }),
    (date) =>
      `registro pendiente ${reviewSource(item)}, recibido el ${date}${"knownMoney" in item && Option.isSome(item.knownMoney) ? `, por ${moneyText(item.knownMoney.value)}` : ""}`
  );

const previewText = (preview: ReviewDetail["item"]["preview"]): string =>
  Option.match(preview, {
    onNone: () => "",
    onSome: (value) =>
      `, con importe ${quoteUntrusted(value.amount)}${Option.isSome(value.currency) ? ` ${value.currency.value}` : ""}${value.counterparty === "" ? "" : `, de ${quoteUntrusted(value.counterparty)}`}`,
  });

const reviewName = (
  context: Context,
  id: string
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const observed = yield* load(context)(
      "ingestion.getReviewItem",
      { params: { id } },
      Schema.Struct({ data: Schema.toCodecJson(ReviewDetail) })
    );

    if (Option.isSome(observed)) {
      const { item } = observed.value.data;

      return Option.map(
        localDateText({ date: item.createdAt, timeZone: item.timeZone }),
        (date) =>
          `registro pendiente de ${{ statement: "un extracto", email: "un correo", media: "un archivo" }[item.source]}, recibido el ${date}${previewText(item.preview)}`
      );
    }

    const rows = yield* load(context)(
      "ingestion.listNeedsReviewItems",
      { query: { status: "pending", limit: 100 } },
      Schema.Struct({ data: NeedsReviewItem.pipe(Schema.toCodecJson, Schema.Array) })
    );

    if (Option.isNone(rows)) return Option.none();
    const item = Option.fromUndefinedOr(rows.value.data.find((item) => item.id === id));

    return Option.flatMap(item, heldReviewName);
  });

const describeReviewSelection = (
  context: Context,
  edit: Data.TaggedEnum.Value<ReviewCommand, "Skip" | "Restore">
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  allPresent(edit.items, (item) => reviewName(context, item.id)).pipe(
    Effect.map(
      Option.map(
        (rows) => `${Predicate.isTagged(edit, "Skip") ? "Omitir" : "Restablecer"} estos registros:
${rows.map((name) => `- ${name}`).join("\n")}.`
      )
    )
  );

const describeReviewEdit = (
  context: Context,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const decoded = decode(Schema.Struct({ payload: Schema.toCodecJson(ReviewCommand) }), input);

    if (Option.isNone(decoded)) return Option.none();
    const edit = decoded.value.payload;

    if (Predicate.isTagged(edit, "Skip") || Predicate.isTagged(edit, "Restore")) {
      return yield* describeReviewSelection(context, edit);
    }

    const name = yield* reviewName(context, edit.id);

    if (Option.isNone(name)) return Option.none();

    if (Predicate.isTagged(edit, "Create")) {
      return Option.map(
        localDateText({ date: edit.extraction.occurredAt, timeZone: context.timeZone }),
        (date) =>
          `Guardar el ${name.value} como ${edit.extraction.direction === "inflow" ? "ingreso" : "gasto"} de ${moneyText(edit.extraction.money)}, del ${date}${Option.match(edit.extraction.counterparty, { onNone: () => "", onSome: (name) => `, con ${quoteUntrusted(name)}` })}${Option.isSome(edit.categoryId) ? `, en ${Option.getOrElse(categoryText(edit.categoryId.value), () => "la categoría elegida")}` : ""}.`
      );
    }

    return Option.some(
      `Guardar un borrador para el ${name.value}: importe ${quoteUntrusted(edit.draft.amount)}, moneda ${Option.getOrElse(edit.draft.currency, () => "por definir")}, ${Option.match(edit.draft.direction, { onNone: () => "tipo por definir", onSome: (direction) => (direction === "inflow" ? "ingreso" : "gasto") })}, persona o negocio ${quoteUntrusted(edit.draft.counterparty)}, fecha ${quoteUntrusted(edit.draft.occurredAt)}${Option.isSome(edit.draft.categoryId) ? `, categoría ${Option.getOrElse(categoryText(edit.draft.categoryId.value), () => "por definir")}` : ""}. Todavía no se registra como gasto o ingreso.`
    );
  });

const describeReviewChange = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    if (operation === "ingestion.applyReviewEdit") {
      return yield* describeReviewEdit(context, input);
    }

    const target = decode(addressed, input);

    if (Option.isNone(target)) return Option.none();

    if (operation === "ingestion.abandonStatementSubmission") {
      const found = yield* load(context)(
        "ingestion.getStatementSubmission",
        { params: target.value.params },
        Schema.Struct({ data: Schema.toCodecJson(StatementSubmission) })
      );

      return Option.map(
        found,
        ({ data }) =>
          `Dejar de procesar el extracto recibido el ${Option.getOrElse(localDateText({ date: data.submittedAt, timeZone: context.timeZone }), () => "día indicado")}. Se borrarán las filas pendientes; los gastos e ingresos ya registrados se conservan.`
      );
    }

    const name = yield* reviewName(context, target.value.params.id);

    if (Option.isNone(name)) return Option.none();

    if (operation === "ingestion.skipNeedsReviewItem") {
      return Option.some(
        `Omitir el ${name.value}. Se eliminará la información pendiente de esa fila; los gastos ya registrados se conservan.`
      );
    }

    if (operation === "ingestion.resolveNeedsReviewItem") {
      const value = decode(
        Schema.Struct({ payload: Schema.toCodecJson(ResolveNeedsReviewItemInput) }),
        input
      );

      return Option.flatMap(value, ({ payload }) =>
        Option.map(
          localDateText({ date: payload.extraction.occurredAt, timeZone: context.timeZone }),
          (date) =>
            `Guardar el ${name.value} como ${payload.extraction.direction === "inflow" ? "ingreso" : "gasto"} de ${moneyText(payload.extraction.money)}, del ${date}${Option.isSome(payload.extraction.counterparty) ? `, con ${quote(payload.extraction.counterparty.value)}` : ""}. Se eliminará la información original de esa fila.`
        )
      );
    }

    return Option.none();
  });

const describeFeature = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    if (operation === "dashboard.applyDashboardEdit") {
      return yield* describeDashboardChange(context, operation, input);
    }

    if (operation.startsWith("insights.")) {
      return describeInsightChange(operation, input);
    }

    if (operation.startsWith("ingestion.")) {
      return yield* describeReviewChange(context, operation, input);
    }

    return Option.none();
  });

const transactionNameFor = Effect.fnUntraced(function* (context: Context, id: string) {
  const found = yield* load(context)(
    "transactions.getTransaction",
    { params: { id } },
    Schema.Struct({ data: Schema.toCodecJson(Transaction) })
  );

  return Option.flatMap(found, ({ data }) => transactionName(data, context.timeZone));
});

const describeGroupCorrection = (
  context: Context,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const decoded = decode(
      Schema.Struct({ payload: Schema.toCodecJson(UpdateTransactionsInput) }),
      input
    );

    if (Option.isNone(decoded)) return Option.none();
    const { changes, transactions } = decoded.value.payload;
    const names = yield* allPresent(transactions, ({ id }) => transactionNameFor(context, id));

    return Option.map(
      Option.all([names, transactionChanges({ changes, timeZone: context.timeZone })]),
      ([listed, fields]) =>
        `Corregir juntos ${transactions.length} registros. Cambios: ${fields.join("; ")}. Se guardan todos o ninguno:\n${listed.map((name) => `- ${name}`).join("\n")}`
    );
  });

const describeTransactionPair = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const decoded = decode(Schema.Struct({ payload: TransactionPairInput }), input);

    if (Option.isNone(decoded)) return Option.none();

    const names = yield* allPresent(
      [decoded.value.payload.firstTransactionId, decoded.value.payload.secondTransactionId],
      (id) => transactionNameFor(context, id)
    );

    if (Option.isNone(names)) return Option.none();

    return Option.some(
      `${operation === "transactions.linkTransactions" ? "Vincular" : "Separar"} estos dos registros: ${names.value.join("; ")}. Los importes guardados se conservan.`
    );
  });

const describeAdditionalChange = (operation: string, input: unknown): Option.Option<string> => {
  if (operation === "connections.connectInstitution") {
    return Option.map(
      decode(Schema.Struct({ payload: Schema.Struct({ institutionId: Schema.String }) }), input),
      ({ payload }) =>
        `Iniciar la conexión con ${quote(payload.institutionId)} para que autorices el acceso en tu navegador.`
    );
  }

  if (operation === "ingestion.submitForExtraction") {
    return Option.map(
      decode(Schema.Struct({ payload: SubmitForExtractionInput }), input),
      () =>
        "Procesar el extracto que adjuntaste a esta conversación. Guardaré los gastos e ingresos que pueda leer y dejaré los demás para que los revises."
    );
  }

  return Option.none();
};

const describeOtherChange = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    if (operation === "dashboard.initializeDashboard") {
      return Option.some("Preparar tu tablero inicial. Si ya tienes uno, conservará tus cambios.");
    }

    if (operation === "identity.updateUserPreferences") {
      return Option.map(
        decode(Schema.Struct({ payload: UserPreferences }), input),
        ({ payload }) =>
          `Usar español de Colombia y cambiar tu horario al de ${timeZoneName(payload.timeZone)}.`
      );
    }

    if (operation === "ingestion.enableEmailForwarding") {
      return Option.some(
        "Activar tu dirección de reenvío para recibir los comprobantes que reenvíes."
      );
    }

    if (operation === "transactions.updateTransactions") {
      return yield* describeGroupCorrection(context, input);
    }

    if (
      operation === "transactions.linkTransactions" ||
      operation === "transactions.unlinkTransactions"
    ) {
      return yield* describeTransactionPair(context, operation, input);
    }

    return describeAdditionalChange(operation, input);
  });

const describeSingle = (
  context: Context,
  operation: string,
  input: unknown
): Effect.Effect<Option.Option<string>, never, SqliteClient | StoreAlarm> =>
  Effect.gen(function* () {
    const description = yield* describeRecord(context, operation, input);

    if (Option.isSome(description)) return description;
    const feature = yield* describeFeature(context, operation, input);

    return Option.isSome(feature) ? feature : yield* describeOtherChange(context, operation, input);
  });

export const describeConfirmation = ({
  context,
  operation,
  input,
}: Readonly<{ context: Context; operation: string; input: unknown }>): Effect.Effect<
  Option.Option<string>,
  never,
  SqliteClient | StoreAlarm
> =>
  Effect.gen(function* () {
    if (operation === "operations.executeAtomicBatch") {
      const batch = decode(AtomicBatchAdmission, input);

      if (Option.isNone(batch)) return Option.none();

      const descriptions = yield* allPresent(batch.value.payload.calls, (raw) =>
        Option.match(
          decode(Schema.Struct({ operation: Schema.String, input: CanonicalToolEvidence }), raw),
          {
            onNone: () => Effect.succeedNone,
            onSome: (call) => describeSingle(context, call.operation, call.input),
          }
        )
      );

      return Option.map(
        descriptions,
        (described) =>
          `Revisa estos cambios. Se aplicarán todos juntos:\n${described.map((description, index) => `${index + 1}. ${description}`).join("\n")}`
      );
    }

    return yield* describeSingle(context, operation, input);
  });
