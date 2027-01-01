import { DateTime, Duration, Match, Option } from "effect";
import type { Draft } from "@/features/quick-record/contract";
import type {
  NeedsReviewState,
  OpenedReview,
  PendingItem,
  RequiredFact,
  ReviewFact,
  ReviewFacts,
  SentReview,
} from "./contract";

export const factLabels: Readonly<Record<ReviewFact, string>> = {
  amount: "Monto",
  currency: "Moneda",
  direction: "Tipo",
  day: "Fecha",
  category: "Categoría",
  counterparty: "Contraparte",
};

export const questions: Readonly<Record<RequiredFact, string>> = {
  amount: "¿De cuánto fue?",
  currency: "¿En qué moneda?",
  direction: "¿Fue un gasto o un ingreso?",
  day: "¿Cuándo fue?",
};

export const nothingMissing = "¿Está bien así?";

export const directionLabels: Readonly<Record<Draft["direction"], string>> = {
  outflow: "Gasto",
  inflow: "Ingreso",
};

export const sourceLabels: Readonly<Record<PendingItem["source"], string>> = {
  statement: "Extracto",
  email: "Correo",
  media: "Imagen",
};

export const waitingTitle = (count: number): string =>
  count === 1 ? "Movimiento por revisar" : "Movimientos por revisar";

export type Step = Readonly<{ step: number; total: number }>;

export const stepOf = ({
  done,
  pendingCount,
}: Pick<NeedsReviewState, "done" | "pendingCount">): Step => ({
  step: done + 1,
  total: done + pendingCount,
});

export const deadlineLabel = ({
  expiresAt,
  now,
}: Pick<PendingItem, "expiresAt"> & Readonly<{ now: DateTime.Utc }>): string => {
  const left = DateTime.distance(now, expiresAt);
  const days = Math.round(Duration.toDays(left));

  if (DateTime.isLessThanOrEqualTo(expiresAt, now)) return "Venció";

  if (Duration.toDays(left) < 1) {
    return `Vence en ${Math.max(1, Math.round(Duration.toHours(left)))} h`;
  }

  return days === 1 ? "Vence en 1 día" : `Vence en ${days} días`;
};

const imageNotKept = "Fidy no guardó la imagen";

export const originalText = ({ source, original }: OpenedReview): string =>
  Match.value(original).pipe(
    Match.tagsExhaustive({
      Missing: () =>
        source === "media"
          ? `${imageNotKept} que enviaste por WhatsApp.`
          : "El original ya no está disponible.",
      Unread: () => "No pudimos cargar el original.",
      Text: ({ text, truncated }) => {
        const written = truncated ? `${text}…` : text;

        return source === "media"
          ? `${imageNotKept}. La enviaste por WhatsApp con este mensaje:\n\n«${written}»`
          : written;
      },
    })
  );

const withCurrency = ({ currency }: ReviewFacts, amount: string): string =>
  [...Option.toArray(currency), amount].join(" ");

export const shownAmount = (facts: ReviewFacts): string =>
  withCurrency(facts, facts.amount.replace(/,$/u, ""));

export const typedAmount = (facts: ReviewFacts): string =>
  withCurrency(facts, facts.amount === "" ? "0" : facts.amount);

export const failureTitle = ({ action, status, review }: SentReview): string => {
  if (status === "Gone") return "Este pendiente ya no está disponible";

  return action === "Confirm"
    ? `No se registró ${shownAmount(review.facts)}`
    : "No se omitió el pendiente";
};

export const reviewName = ({ facts, source }: OpenedReview): string =>
  facts.counterparty.trim() === "" ? sourceLabels[source] : facts.counterparty.trim();
