import type { RecurringDraft, RecurringEntry } from "./contract";

export const uncategorizedEmoji = "🔁";

export const statusLabels: Readonly<Record<RecurringEntry["status"], string>> = {
  completed: "Completado",
  partial: "Parcial",
  unconfirmed: "Sin confirmar",
  upcoming: "Próximo",
  detected: "Detectado",
  unsaved: "Sin guardar",
};

export const kindLabels: Readonly<Record<RecurringDraft["kind"], string>> = {
  expense: "Gasto",
  income: "Ingreso",
  transfer: "Transferencia",
};

export const amountModeLabels: Readonly<Record<RecurringDraft["amountMode"], string>> = {
  fixed: "Fijo",
  estimated: "Aproximado",
  unknown: "Por confirmar",
};

export const frequencyLabels: Readonly<Record<RecurringDraft["frequency"], string>> = {
  weekly: "Cada semana",
  fortnightly: "Cada 2 semanas",
  "twice-monthly": "Dos veces al mes",
  monthly: "Cada mes",
  quarterly: "Cada 3 meses",
  "half-yearly": "Cada 6 meses",
  yearly: "Cada año",
};

export const monthDaysText = ({
  monthDays,
  last,
}: Pick<RecurringDraft, "monthDays"> & Readonly<{ last: string }>): string =>
  `El ${monthDays.map((day) => (day === "last" ? last : day)).join(" y el ")}`;

export const repeatText = ({
  frequency,
  monthDays,
}: Pick<RecurringDraft, "frequency" | "monthDays">): string =>
  frequency === "twice-monthly"
    ? monthDaysText({ monthDays, last: "último" })
    : frequencyLabels[frequency];
