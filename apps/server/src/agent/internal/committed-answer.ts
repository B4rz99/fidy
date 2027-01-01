import { Array as Arr, BigDecimal, DateTime, Option, Predicate, Schema } from "effect";
import { TranscriptText } from "~/agent/model.pure";
import { Budget, CreateBudgetInput } from "~/budgets/model.pure";
import {
  CreateKeywordRuleInput,
  KeywordRule,
  maximumKeywordRulesPerUser,
} from "~/categories/model.pure";
import type {
  HostedConversationChannel,
  HostedTextToolCall,
} from "~/hosted-inference/declarations";
import { type ReadonlyMoney, formatMoneyWithCode } from "~/kernel/money.pure";
import { Memory, RememberInput } from "~/memory/model.pure";
import { CreateTransactionInput, Transaction } from "~/transactions/model.pure";
import {
  formatWhatsAppCategory,
  formatWhatsAppCounterparty,
  formatWhatsAppLocalDate,
  formatWhatsAppMoney,
  formatWhatsAppMonth,
  formatWhatsAppWords,
  quoteWhatsAppText as quote,
} from "~/whatsapp/operations";
import { payloadOf } from "./confirmation-facts";
import {
  type HostedToolAction,
  confirmedQueryResult,
  isChange,
  markNoticesSeenOperation,
  nextStepReply,
} from "./tool-reply";
import type { CreatedBudget } from "./turn-cards";

type Setting = Readonly<{
  timeZone: string;
  locale: string;
  channel: HostedConversationChannel;
  now: number;
}>;

export type SettledTool = Readonly<{
  action: HostedToolAction;
  call: HostedTextToolCall;
  iteration: number;
}>;

type Asked = Readonly<{ settled: ReadonlyArray<SettledTool>; startedAt: number }>;

type Change = SettledTool & Pick<Asked, "startedAt">;

const outputOf =
  <Value>(schema: Schema.Codec<Value, unknown>) =>
  ({ action }: Change): Option.Option<Value> => {
    const { outcome } = action.event;

    return Predicate.isTagged(outcome, "Succeeded")
      ? Option.map(
          Schema.decodeUnknownOption(Schema.Struct({ data: Schema.toCodecJson(schema) }))(
            outcome.output
          ),
          ({ data }) => data
        )
      : Option.none();
  };

const askedOf =
  <Payload>(schema: Schema.Codec<Payload, unknown>) =>
  ({ call }: Change): Option.Option<Payload> =>
    payloadOf({ schema, input: call.params });

const isEarlierBudget = (change: Change): boolean =>
  change.call.operation === "budgets.createBudget" &&
  Option.exists(
    outputOf(Budget)(change),
    ({ createdAt }) => DateTime.toEpochMillis(createdAt) < change.startedAt
  );

const wasMade = (change: Change): boolean =>
  Predicate.isTagged(change.action.event.outcome, "Succeeded") && !isEarlierBudget(change);

const moneyText = (money: ReadonlyMoney, { channel, locale }: Setting): string =>
  channel === "whatsapp"
    ? formatWhatsAppMoney(money)
    : formatMoneyWithCode({ money, locale }).replaceAll("\u00a0", " ");

const categoryText = (id: string): string =>
  Option.getOrElse(formatWhatsAppCategory(id), () => "la categoría elegida");

const quotedLength = 120;

const quoteBriefly = (text: string, { channel }: Setting): string => {
  const shown = channel === "whatsapp" ? formatWhatsAppWords(text) : text;
  const letters = Array.from(shown);

  if (letters.length === 0) return quote("…");

  return quote(
    letters.length > quotedLength ? `${letters.slice(0, quotedLength).join("")}…` : shown
  );
};

const groupText = (name: string): string =>
  Option.match(formatWhatsAppCounterparty(name), {
    onNone: () => "",
    onSome: (shown) => `, en el grupo ${shown}`,
  });

const yearLength = 4;

const monthText = (month: string, { timeZone, now }: Setting): string => {
  const today = DateTime.makeUnsafe(now).pipe(
    DateTime.setZone(DateTime.zoneMakeNamedUnsafe(timeZone)),
    DateTime.formatIsoDate
  );

  const text = formatWhatsAppMonth(month);

  return month.slice(0, yearLength) === today.slice(0, yearLength)
    ? text.replace(/ de \d{4}$/u, "")
    : text;
};

const oneTransaction = (
  { money, direction, counterparty, categoryId, occurredAt }: Transaction,
  setting: Setting
): string => {
  const isInflow = direction === "inflow";
  const category = formatWhatsAppCategory(categoryId);

  const destination = counterparty.pipe(
    Option.flatMap(formatWhatsAppCounterparty),
    Option.match({
      onNone: () => ` en ${categoryText(categoryId)}`,
      onSome: (name) =>
        `${isInflow ? " de" : " en"} ${name}${Option.match(category, {
          onNone: () => "",
          onSome: (label) => ` (${label})`,
        })}`,
    })
  );

  const day = Option.match(
    formatWhatsAppLocalDate({ date: occurredAt, timeZone: setting.timeZone }),
    { onNone: () => "", onSome: (date) => `, del ${date}` }
  );

  return `Registré ${isInflow ? "un ingreso" : "un gasto"} de ${moneyText(money, setting)}${destination}${day}.`;
};

const listed = new Intl.ListFormat("es");

const transactionTexts = (
  transactions: ReadonlyArray<Transaction>,
  setting: Setting
): ReadonlyArray<string> => {
  if (!Arr.isReadonlyArrayNonEmpty(transactions)) return [];

  if (transactions.length === 1) return [oneTransaction(transactions[0], setting)];

  const totals = Object.values(Arr.groupBy(transactions, ({ money }) => money.currency)).map(
    (group) =>
      moneyText(
        {
          currency: group[0].money.currency,
          amount: BigDecimal.sumAll(group.map(({ money }) => money.amount)),
        },
        setting
      )
  );

  const kind = transactions[0].direction === "inflow" ? "ingresos" : "gastos";

  return [`Registré ${transactions.length} ${kind}, por ${listed.format(totals)} en total.`];
};

const recordedTransaction = (change: Change): Option.Option<Transaction> =>
  change.call.operation === "transactions.createTransaction"
    ? outputOf(Transaction)(change)
    : Option.none();

const recordedTexts = (changes: ReadonlyArray<Change>, setting: Setting): ReadonlyArray<string> => {
  const recorded = changes.flatMap((change) => Option.toArray(recordedTransaction(change)));

  return ["outflow", "inflow"].flatMap((wanted) =>
    transactionTexts(
      recorded.filter(({ direction }) => direction === wanted),
      setting
    )
  );
};

const createdBudget = (
  change: Change
): Option.Option<Readonly<{ budget: Budget; month: string }>> =>
  change.call.operation !== "budgets.createBudget" || isEarlierBudget(change)
    ? Option.none()
    : Option.map(
        Option.all({ budget: outputOf(Budget)(change), asked: askedOf(CreateBudgetInput)(change) }),
        ({ budget, asked: { month } }) => ({ budget, month })
      );

const Refusal = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    fields: Schema.Struct({ path: Schema.optionalKey(Schema.String) }).pipe(
      Schema.Array,
      Schema.optionalKey
    ),
  }),
});

const refusalOf = ({ action }: Change): Option.Option<typeof Refusal.Type.error> => {
  const { outcome } = action.event;

  return "failure" in outcome
    ? Option.map(Schema.decodeUnknownOption(Refusal)(outcome.failure), ({ error }) => error)
    : Option.none();
};

const isRefusedFor = (change: Change, path: string): boolean =>
  Option.exists(refusalOf(change), ({ fields = [] }) =>
    fields.some((field) => field.path === path)
  );

const budgetRefusal = (change: Change, month: string): string => {
  if (isRefusedFor(change, "categoryId")) return `: ya tienes uno en ${month}`;

  if (isRefusedFor(change, "month")) return ": ya tienes uno en un mes posterior";

  return isRefusedFor(change, "groupName") ? ": su grupo usa otra moneda" : "";
};

const ruleRefusal = (change: Change): string => {
  if (!Predicate.isTagged(change.action.event.outcome, "CanonicalOperationFailed")) return "";

  if (isRefusedFor(change, "keyword")) return ": ya existe";

  return isRefusedFor(change, "keywordRules")
    ? `: ya tienes ${maximumKeywordRulesPerUser} reglas`
    : "";
};

type Sentence = Readonly<{ one: string; many: (count: number) => string }>;

const refusedChange: Sentence = {
  one: "No pude hacer uno de los cambios.",
  many: (count) => `No pude hacer ${count} de los cambios.`,
};

const refusedQuery: Sentence = {
  one: "No pude completar una de las consultas.",
  many: (count) => `No pude completar ${count} de las consultas.`,
};

const otherChange: Sentence = {
  one: "También hice otro cambio.",
  many: (count) => `También hice otros ${count} cambios.`,
};

const oneConfirmation =
  "Solo puedo confirmar un cambio a la vez. Pídeme primero uno y después el otro.";

const always = (text: string): Sentence => ({ one: text, many: () => text });

type Telling = Readonly<{
  subject: (change: Change) => Option.Option<string>;
  done: (change: Change, setting: Setting) => Option.Option<string>;
  refused: (change: Change, setting: Setting) => Option.Option<Sentence>;
}>;

const tellings = new Map<string, Telling>([
  [
    "transactions.createTransaction",
    {
      subject: (change): Option.Option<string> =>
        Option.map(
          askedOf(CreateTransactionInput)(change),
          ({ money }) => `${BigDecimal.format(money.amount)} ${money.currency}`
        ),
      done: (): Option.Option<string> => Option.none(),
      refused: (change, setting): Option.Option<Sentence> =>
        Option.map(askedOf(CreateTransactionInput)(change), ({ money, direction }) => {
          const [one, many] =
            direction === "inflow" ? ["el ingreso", "ingresos"] : ["el gasto", "gastos"];

          const amount = moneyText(money, setting);

          return {
            one: `No pude registrar ${one} de ${amount}.`,
            many: (count) => `No pude registrar ${count} ${many} de ${amount} cada uno.`,
          };
        }),
    },
  ],
  [
    "budgets.createBudget",
    {
      subject: (change): Option.Option<string> =>
        Option.map(
          askedOf(CreateBudgetInput)(change),
          ({ categoryId, cap, month }) => `${categoryId} ${cap.currency} ${month}`
        ),
      done: (change, setting): Option.Option<string> =>
        Option.map(
          createdBudget(change),
          ({ budget: { cap, categoryId, groupName }, month }) =>
            `Creé un presupuesto de ${moneyText(cap, setting)} para ${categoryText(categoryId)} en ${monthText(month, setting)}${groupText(groupName)}.`
        ),
      refused: (change, setting): Option.Option<Sentence> =>
        Option.map(askedOf(CreateBudgetInput)(change), ({ categoryId, month }) =>
          always(
            `No pude crear el presupuesto de ${categoryText(categoryId)}${budgetRefusal(change, monthText(month, setting))}.`
          )
        ),
    },
  ],
  [
    "memory.remember",
    {
      subject: (change): Option.Option<string> =>
        Option.map(askedOf(RememberInput)(change), ({ text }) => text),
      done: (change, setting): Option.Option<string> =>
        Option.map(
          outputOf(Memory)(change),
          ({ text }) => `Lo voy a recordar: ${quoteBriefly(text, setting)}.`
        ),
      refused: (change, setting): Option.Option<Sentence> =>
        Option.map(askedOf(RememberInput)(change), ({ text }) =>
          always(
            `No pude recordar ${quoteBriefly(text, setting)}${Option.exists(refusalOf(change), ({ code }) => code === "quota_exhausted") ? ": la memoria está llena" : ""}.`
          )
        ),
    },
  ],
  [
    "categories.createKeywordRule",
    {
      subject: (change): Option.Option<string> =>
        Option.map(askedOf(CreateKeywordRuleInput)(change), ({ keyword }) => keyword.toLowerCase()),
      done: (change, setting): Option.Option<string> =>
        Option.map(
          outputOf(KeywordRule)(change),
          ({ keyword, categoryId }) =>
            `Voy a clasificar como ${categoryText(categoryId)} los próximos registros que incluyan ${quoteBriefly(keyword, setting)}.`
        ),
      refused: (change, setting): Option.Option<Sentence> =>
        Option.map(askedOf(CreateKeywordRuleInput)(change), ({ keyword }) =>
          always(
            `No pude crear la regla para ${quoteBriefly(keyword, setting)}${ruleRefusal(change)}.`
          )
        ),
    },
  ],
]);

const tellingOf = ({ call }: Change): Option.Option<Telling> =>
  Option.fromUndefinedOr(tellings.get(call.operation));

const isSameChange = (one: Change, other: Change): boolean => {
  if (one.call.operation !== other.call.operation) return false;

  if (!isChange(one.call.operation)) return true;

  return Option.exists(tellingOf(one), ({ subject }) => {
    const [first, second] = [subject(one), subject(other)];

    return Option.isNone(first) || Option.isNone(second) || first.value === second.value;
  });
};

const wasTriedAgain = (change: Change, changes: ReadonlyArray<Change>): boolean =>
  !wasMade(change) &&
  changes.some((later) => later.iteration > change.iteration && isSameChange(change, later));

const changesIn = ({ settled, startedAt }: Asked): ReadonlyArray<Change> => {
  const changes = settled.map((tool) => ({ ...tool, startedAt }));

  return changes.filter(
    (change) =>
      change.call.operation !== markNoticesSeenOperation && !wasTriedAgain(change, changes)
  );
};

export const createdBudgets = (asked: Asked): ReadonlyArray<CreatedBudget> =>
  changesIn(asked).flatMap((change) =>
    Option.toArray(createdBudget(change)).map(({ budget, month }) => ({ id: budget.id, month }))
  );

const refusedSentence = (change: Change, setting: Setting): Sentence =>
  isChange(change.call.operation)
    ? tellingOf(change).pipe(
        Option.flatMap(({ refused }) => refused(change, setting)),
        Option.getOrElse(() => refusedChange)
      )
    : refusedQuery;

const counted = (sentences: ReadonlyArray<Sentence>): ReadonlyArray<string> =>
  Object.values(Arr.groupBy(sentences, ({ one }) => one)).map((equal) =>
    equal.length === 1 ? equal[0].one : equal[0].many(equal.length)
  );

const isFailed = (change: Change): boolean =>
  !wasMade(change) &&
  (isChange(change.call.operation) || !confirmedQueryResult(change.action.event.outcome));

const afterCreatedBudget = (text: string): string =>
  text.replace(/^No pude crear el presupuesto de /u, "No pude crear el de ");

export const committedAnswer = ({
  settled,
  startedAt,
  dropped,
  asksSeveral,
  ...setting
}: Asked & Setting & Readonly<{ dropped: number; asksSeveral: boolean }>): TranscriptText => {
  const changes = changesIn({ settled, startedAt });
  const [failed, done] = [changes.filter(isFailed), changes.filter(wasMade)];

  const describe = (change: Change): Option.Option<string> =>
    tellingOf(change).pipe(
      Option.flatMap(({ done: tell }) => tell(change, setting)),
      Option.orElse(() => nextStepReply({ action: change.action, channel: setting.channel }))
    );

  const told = [
    ...recordedTexts(done, setting),
    ...done.flatMap((change) => Option.toArray(describe(change))),
  ];

  const untold = done.filter(
    (change) =>
      isChange(change.call.operation) &&
      Option.isNone(describe(change)) &&
      Option.isNone(recordedTransaction(change))
  );

  const plain = "Listo, apliqué los cambios.";

  const other =
    told.length === 0 && untold.length > 0 ? [plain] : counted(untold.map(() => otherChange));

  const createdOne = done.some((change) => Option.isSome(createdBudget(change)));

  const refusals = counted([
    ...failed.map((change) => refusedSentence(change, setting)),
    ...Array.from({ length: dropped }, () => refusedChange),
  ]).map((text) => (createdOne ? afterCreatedBudget(text) : text));

  const asText = Schema.decodeOption(TranscriptText);

  const confirmationLimit = asksSeveral ? [oneConfirmation] : [];

  return asText([...Arr.dedupe(told), ...other, ...refusals, ...confirmationLimit].join(" ")).pipe(
    Option.orElse(() =>
      asText([...counted(failed.map(() => refusedChange)), ...confirmationLimit].join(" "))
    ),
    Option.getOrElse(() => TranscriptText.make(plain))
  );
};
