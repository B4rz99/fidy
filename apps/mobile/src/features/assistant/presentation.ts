import type { Category, HostedCard } from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { Array as Arr, DateTime, Match, Option, Order, Predicate, Schema } from "effect";
import { Atom } from "effect/reactivity";
import { figureOf } from "@/features/budgets/model";
import { dayAt, dayLabel, longDay, monthFrom, monthLabel } from "@/features/quick-record/contract";
import { quickRecordAtom, todayAtom } from "@/features/quick-record/model";
import { frequencyLabels } from "@/features/recurring/model";
import { presentFeedRows, signedAmount, uncategorized } from "@/features/transactions/contract";
import type { SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import { categoryEmoji } from "@/ui/category-tone";
import {
  AnswerLink,
  type AssistantView,
  BudgetsLink,
  type CardLine,
  type ConversationRow,
  type ConversationSummary,
  type FactsCard,
  RecurringLink,
  type ReviewRow,
  type ReviewView,
  type ShownTurn,
  SpendingLink,
  TransactionLink,
  type TurnView,
  answerLinkPattern,
} from "./contract";
import { inicioPeriod } from "./open-card";
import {
  type OpenChat,
  assistantAtom,
  canRetry,
  canSend,
  chatAtom,
  endsUnsent,
  isUnsettled,
} from "./state";
import type { Confirmation } from "./turns";

type CardOf<Kind extends HostedCard["kind"]> = Extract<HostedCard, { kind: Kind }>;

type Review = CardOf<"review">;

type Fact = Review["facts"][number];

type Shown = Readonly<{
  categories: ReadonlyArray<Category>;
  user: SignedInUser;
  today: string;
}>;

type Money = Parameters<typeof formatMoneyWithCode>[0]["money"];

const recentCount = 3;

const monthsInYear = 12;

const monthNumber = (day: string): number => {
  const [year = 0, month = 0] = day.split("-").map(Number);

  return year * monthsInYear + month;
};

const monthOf = (day: string): string => day.slice(0, "YYYY-MM".length);

const withoutObviousYear = ({
  label,
  day,
  today,
}: Readonly<{ label: string; day: string; today: string }>): string =>
  Math.abs(monthNumber(day) - monthNumber(today)) < monthsInYear
    ? label.replace(/ de \d{4}$/u, "")
    : label;

const monthText = (month: string, { today }: Shown): string =>
  withoutObviousYear({ label: monthLabel(`${month}-01`), day: month, today });

const dayText = (day: string, { today }: Shown): string =>
  withoutObviousYear({ label: dayLabel({ chosen: Option.some(day), today }), day, today });

const moneyText = (money: Money, { user: { locale } }: Shown): string =>
  formatMoneyWithCode({ money, locale });

const findCategory = (id: string, { categories }: Shown): Option.Option<Category> =>
  Arr.findFirst(categories, (category) => category.id === id);

const categoryName = (id: string, shown: Shown): string =>
  Option.match(findCategory(id, shown), {
    onNone: () => uncategorized,
    onSome: ({ label }) => label,
  });

const categoryWithEmoji = (id: string, shown: Shown): string =>
  Option.match(findCategory(id, shown), {
    onNone: () => uncategorized,
    onSome: (category) => `${categoryEmoji(category.id)} ${category.label}`,
  });

const capitalized = (text: string): string =>
  `${text.slice(0, 1).toLocaleUpperCase("es-CO")}${text.slice(1)}`;

const inSentences = (parts: ReadonlyArray<string>): string =>
  parts
    .map((part, index) => (index === parts.length - 1 || part.endsWith(".") ? part : `${part}.`))
    .join(" ");

const plainLine = { detail: Option.none(), figure: Option.none() };

const spendingCard = (card: CardOf<"spending">, shown: Shown): FactsCard => ({
  heading: Option.some({
    label: `Gastos de ${monthText(card.month, shown).toLowerCase()}`,
    amount: moneyText(card.total, shown),
  }),
  lines: card.rows.map(({ categoryId, spent }) => ({
    ...plainLine,
    category: Option.some(categoryId),
    name: categoryName(categoryId, shown),
    amount: Option.some(moneyText(spent, shown)),
  })),
  open: Option.liftPredicate(
    { label: "Ver en Inicio", link: SpendingLink.make({ month: card.month }) },
    () => Option.isSome(inicioPeriod({ month: card.month, today: shown.today }))
  ),
});

const budgetsCard = (card: CardOf<"budgets">, shown: Shown): FactsCard => ({
  heading: Option.none(),
  lines: card.rows.map(({ categoryId, cap, spent }): CardLine => {
    const figure = figureOf({
      cap: cap.amount,
      spent: spent.amount,
      currency: cap.currency,
      locale: shown.user.locale,
    });

    return {
      category: Option.some(categoryId),
      name: categoryName(categoryId, shown),
      amount: Option.some(figure.left),
      detail: Option.none(),
      figure: Option.some(figure),
    };
  }),
  open: Option.some({ label: "Ver Presupuestos", link: BudgetsLink.make({ month: card.month }) }),
});

const recurringCard = (card: CardOf<"recurring">, shown: Shown): FactsCard => ({
  heading: Option.some({
    label: `Por pagar en ${monthText(card.month, shown).toLowerCase()}`,
    amount: moneyText(card.total, shown),
  }),
  lines: card.rows.map(({ name, date, categoryId, remaining, approximate }) => ({
    category: Option.flatMap(categoryId, (id) =>
      Option.map(findCategory(id, shown), ({ id: known }) => known)
    ),
    name,
    amount: Option.map(remaining, (money) => moneyText(money, shown)),
    detail: Option.some(
      inSentences(approximate ? [dayText(date, shown), "Aprox."] : [dayText(date, shown)])
    ),
    figure: Option.none(),
  })),
  open: Option.some({ label: "Ver Recurrentes", link: RecurringLink.make({ month: card.month }) }),
});

const transactionCard = ({ transaction }: CardOf<"transaction">, shown: Shown): FactsCard => ({
  heading: Option.none(),
  lines: presentFeedRows({ transactions: [transaction], ...shown }).map((row) => ({
    category: Option.some(row.categoryId),
    name: Option.getOrElse(row.counterparty, () => row.categoryLabel),
    amount: Option.some(signedAmount(row)),
    detail: Option.some(
      inSentences([
        ...Option.toArray(row.counterparty).map(() => row.categoryLabel),
        dayText(row.day, shown),
        ...Option.toArray(transaction.notes).map(capitalized),
      ])
    ),
    figure: Option.none(),
  })),
  open: Option.some({
    label: "Ver el movimiento",
    link: TransactionLink.make({ id: transaction.id }),
  }),
});

const namesCategories = ({ kind }: HostedCard): boolean => kind !== "recurring";

const factsCards = (cards: ReadonlyArray<HostedCard>, shown: Shown): ReadonlyArray<FactsCard> =>
  cards
    .filter((card) => shown.categories.length > 0 || !namesCategories(card))
    .flatMap((card) =>
      Match.value(card).pipe(
        Match.when({ kind: "spending" }, (each) => [spendingCard(each, shown)]),
        Match.when({ kind: "budgets" }, (each) => [budgetsCard(each, shown)]),
        Match.when({ kind: "recurring" }, (each) => [recurringCard(each, shown)]),
        Match.when({ kind: "transaction" }, (each) => [transactionCard(each, shown)]),
        Match.orElse(() => [])
      )
    );

const factLabels: Readonly<Record<Fact["fact"], string>> = {
  name: "Nombre",
  counterparty: "Contraparte",
  money: "Monto",
  category: "Categoría",
  date: "Fecha",
  month: "Mes",
  group: "Grupo",
  notes: "Notas",
  since: "Desde",
  occurrence: "Pago del",
  frequency: "Se repite",
};

const dayFacts: ReadonlyArray<Fact["fact"]> = ["date", "since", "occurrence"];

const factText = (fact: Fact["fact"], value: string, shown: Shown): string => {
  if (fact === "category") return categoryWithEmoji(value, shown);

  if (fact === "month") return monthText(value, shown);

  return dayFacts.includes(fact) ? dayText(value, shown) : value;
};

const reviewRow = (fact: Fact, shown: Shown): ReviewRow => {
  const label = factLabels[fact.fact];

  if (fact.fact === "money") {
    const written = (money: Money): string =>
      `${moneyText(money, shown)}${fact.approximate ? " aprox." : ""}`;

    return {
      label,
      before: Option.map(fact.before, written),
      after: Option.map(fact.after, written),
    };
  }

  if (fact.fact === "frequency") {
    return {
      label,
      before: Option.map(fact.before, (frequency) => frequencyLabels[frequency]),
      after: Option.map(fact.after, (frequency) => frequencyLabels[frequency]),
    };
  }

  return {
    label,
    before: Option.map(fact.before, (value) => factText(fact.fact, value, shown)),
    after: Option.map(fact.after, (value) => factText(fact.fact, value, shown)),
  };
};

type ReviewCopy = Readonly<{
  question: string;
  accept: string;
  done: string;
  destructive: boolean;
}>;

const reviewCopy: Readonly<Record<Review["change"], ReviewCopy>> = {
  "correct-transaction": {
    question: "¿Corrijo este movimiento?",
    accept: "Corregir",
    done: "Movimiento corregido",
    destructive: false,
  },
  "delete-transaction": {
    question: "¿Elimino este movimiento? No se puede recuperar.",
    accept: "Eliminar",
    done: "Movimiento eliminado",
    destructive: true,
  },
  "change-budget": {
    question: "¿Cambio este presupuesto?",
    accept: "Cambiar",
    done: "Presupuesto cambiado",
    destructive: false,
  },
  "delete-budget": {
    question: "¿Elimino este presupuesto? No se puede recuperar.",
    accept: "Eliminar",
    done: "Presupuesto eliminado",
    destructive: true,
  },
  "create-recurring": {
    question: "¿Creo este recurrente?",
    accept: "Crear",
    done: "Recurrente creado",
    destructive: false,
  },
  "change-recurring": {
    question: "¿Cambio este recurrente?",
    accept: "Cambiar",
    done: "Recurrente cambiado",
    destructive: false,
  },
  "mark-payment": {
    question: "¿Marco este pago como hecho?",
    accept: "Marcar",
    done: "Pago marcado",
    destructive: false,
  },
  "stop-recurring": {
    question: "¿Dejo de seguir este recurrente?",
    accept: "Dejar de seguir",
    done: "Ya no lo sigues",
    destructive: true,
  },
  other: { question: "", accept: "Confirmar", done: "Cambio hecho", destructive: false },
  "other-deletion": {
    question: "",
    accept: "Confirmar",
    done: "Cambio hecho",
    destructive: true,
  },
};

const isReview = (card: HostedCard): card is Review => card.kind === "review";

const isEarlier = (card: HostedCard): card is CardOf<"earlier"> => card.kind === "earlier";

const reviewView = ({ change, facts }: Review, shown: Shown): ReviewView => ({
  rows: facts.map((fact) => reviewRow(fact, shown)),
  accept: reviewCopy[change].accept,
  destructive: reviewCopy[change].destructive,
  done: reviewCopy[change].done,
});

const isLegible = ({ facts }: Review, shown: Shown): boolean =>
  facts.every(
    (fact) =>
      fact.fact !== "category" ||
      [...Option.toArray(fact.before), ...Option.toArray(fact.after)].every((id) =>
        Option.isSome(findCategory(id, shown))
      )
  );

const withoutEarlier = (answer: string, earlier: Option.Option<string>): string => {
  const told = Option.match(earlier, { onNone: () => "", onSome: (text) => `${text}\n\n` });

  return answer.startsWith(told) ? answer.slice(told.length) : answer;
};

export const answerPieces = (text: string): ReadonlyArray<string> =>
  text.split(answerLinkPattern).filter((piece) => piece !== "");

export const isLink = Schema.is(AnswerLink);

const presentTurn = (
  { key, text, answer, status, change, cards }: ShownTurn,
  shown: Shown
): TurnView => {
  const review = Option.map(Arr.findFirst(cards, isReview), (reviewed) =>
    isLegible(reviewed, shown) ? reviewed : { ...reviewed, facts: [] }
  );

  const asked = Option.filter(review, ({ facts }) => facts.length > 0);

  const earlier = Option.flatMap(review, () =>
    Option.map(Arr.findFirst(cards, isEarlier), ({ text: told }) => told)
  );

  return {
    key,
    text,
    status,
    change,
    earlier,
    links: Option.toArray(answer).flatMap(answerPieces).filter(isLink),
    answer: asked.pipe(
      Option.map((reviewed) => reviewCopy[reviewed.change].question),
      Option.orElse(() => Option.map(answer, (told) => withoutEarlier(told, earlier)))
    ),
    cards: factsCards(cards, shown),
    review: Option.map(review, (reviewed) => reviewView(reviewed, shown)),
  };
};

export const noChange = "No se hizo ningún cambio";

export const thinking = "Fidy está pensando…";

type Trouble = Pick<ConversationRow, "tone" | "detail">;

const unfinished: Readonly<Record<Exclude<ConversationSummary["status"], "completed">, Trouble>> = {
  pending: { tone: "Quiet", detail: Option.some(thinking) },
  failed: { tone: "Error", detail: Option.some("Fidy no pudo responder") },
  unsure: { tone: "Warning", detail: Option.some("No sabemos si el cambio se hizo") },
};

const unsent: Trouble = { tone: "Error", detail: Option.some("Sin enviar") };

const conversationRow = (
  { id, cursor, title, answer, review, status }: ConversationSummary,
  confirmations: ReadonlyArray<Confirmation>
): ConversationRow => {
  if (status !== "completed") return { id, title, ...unfinished[status] };

  return {
    id,
    title,
    tone: "Quiet",
    detail: Option.match(review, {
      onNone: () => answer,
      onSome: ({ change, confirmed, earlier }) => {
        if (confirmed) return Option.some(reviewCopy[change].done);

        return confirmations.some(({ turn }) => turn === cursor)
          ? Option.some("Falta tu confirmación")
          : Option.orElseSome(earlier, () => noChange);
      },
    }),
  };
};

type Listed = Readonly<{ row: ConversationRow; at: number }>;

const latestFirst = Order.flip(Order.mapInput(Order.Number, ({ at }: Listed) => at));

const heldConversation = (chat: OpenChat): Listed => {
  const trouble = endsUnsent(chat) ? unsent : unfinished.pending;

  return {
    row: { id: chat.id, title: chat.title, ...trouble },
    at: Option.match(Arr.last(chat.turns), { onNone: () => 0, onSome: ({ at }) => at }),
  };
};

const listedConversations = ({
  conversations,
  aside,
  confirmations,
}: Readonly<{
  conversations: ReadonlyArray<ConversationSummary>;
  aside: ReadonlyArray<OpenChat>;
  confirmations: ReadonlyArray<Confirmation>;
}>): ReadonlyArray<Listed> => {
  const held = aside.filter(isUnsettled);
  const ids = new Set(held.map(({ id }) => id));

  return Arr.sort(
    [
      ...held.map(heldConversation),
      ...conversations.flatMap((conversation) =>
        ids.has(conversation.id)
          ? []
          : [{ row: conversationRow(conversation, confirmations), at: conversation.at }]
      ),
    ],
    latestFirst
  );
};

const dayTitle = (day: string, today: string): string => {
  const label = dayLabel({ chosen: Option.some(day), today });

  if (!/^\d/u.test(label)) return label;

  return withoutObviousYear({ label: longDay(day), day, today });
};

const byDay = (
  conversations: ReadonlyArray<Listed>,
  { user: { timeZone }, today }: Shown
): AssistantView["days"] => {
  const dayOf = ({ at }: Listed): string => dayAt({ instant: DateTime.makeUnsafe(at), timeZone });

  return Arr.isReadonlyArrayNonEmpty(conversations)
    ? Arr.groupWith(conversations, (left, right) => dayOf(left) === dayOf(right)).map((group) => ({
        label: dayTitle(dayOf(group[0]), today),
        conversations: group.map(({ row }) => row),
      }))
    : [];
};

export const assistantViewAtom = Atom.make((get): Option.Option<AssistantView> => {
  const session = get(sessionAtom);

  if (!Predicate.isTagged(session, "SignedIn")) return Option.none();

  const { open, conversations, more } = get(assistantAtom);
  const chat = get(chatAtom);
  const { aside, confirmations } = chat;
  const listed = listedConversations({ conversations, aside, confirmations });

  const shown: Shown = {
    user: session.user,
    today: get(todayAtom),
    categories: get(quickRecordAtom).categories,
  };

  return Option.some({
    turns: Option.match(open, {
      onNone: () => [],
      onSome: ({ turns }) => turns.map((turn) => presentTurn(turn, shown)),
    }),
    recent: listed.slice(0, recentCount).map(({ row }) => row),
    days: byDay(listed, shown),
    canSend: canSend(chat),
    canRetry: canRetry(chat),
    nextMonth: monthText(monthOf(monthFrom({ day: shown.today, months: 1 })), shown).toLowerCase(),
    hasMoreThanRecent: more || listed.length > recentCount,
  });
});
