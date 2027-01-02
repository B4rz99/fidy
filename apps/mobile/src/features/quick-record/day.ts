import { Array as Arr, DateTime, Option } from "effect";
import type { Day } from "./draft";

export const dayAt = ({
  instant,
  timeZone,
}: Readonly<{ instant: DateTime.DateTime; timeZone: string }>): Day =>
  instant.pipe(DateTime.setZoneNamedUnsafe(timeZone), DateTime.formatIsoDate);

export const startOfDay = ({
  day,
  timeZone,
}: Readonly<{ day: Day; timeZone: string }>): DateTime.Zoned =>
  DateTime.makeZonedUnsafe(`${day}T00:00:00.000Z`, { timeZone, adjustForTimeZone: true });

export const phoneTimeZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

const calendarDate = (day: Day): DateTime.Utc => DateTime.toUtc(DateTime.makeUnsafe(day));

const locale = "es-CO";

const formatted = (day: Day, options: Intl.DateTimeFormatOptions): string =>
  new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(
    DateTime.toEpochMillis(calendarDate(day))
  );

const yearOf = (day: Day): string => day.slice(0, "YYYY".length);

export const dayBefore = (day: Day): Day =>
  calendarDate(day).pipe(DateTime.subtract({ days: 1 }), DateTime.formatIsoDateUtc);

const abbreviated = (date: string): string => date.replace(/de ([a-z]+)\.?/u, "de $1.");

export const dayLabel = ({
  chosen,
  today,
}: Readonly<{ chosen: Option.Option<Day>; today: Day }>): string => {
  const day = Option.getOrElse(chosen, () => today);

  if (day === today) return "Hoy";

  if (day === dayBefore(today)) return "Ayer";

  return abbreviated(
    formatted(
      day,
      yearOf(day) === yearOf(today)
        ? { day: "numeric", month: "short" }
        : { day: "numeric", month: "short", year: "numeric" }
    )
  );
};

export const fullDayLabel = (day: Day): string =>
  formatted(day, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

export const longDay = (day: Day): string =>
  formatted(day, { day: "numeric", month: "long", year: "numeric" });

const monthsInYear = 12;

const monthNumber = (day: string): number => {
  const [year = 0, month = 0] = day.split("-").map(Number);

  return year * monthsInYear + month;
};

export const withoutObviousYear = ({
  label,
  day,
  today,
}: Readonly<{ label: string; day: string; today: Day }>): string =>
  Math.abs(monthNumber(day) - monthNumber(today)) < monthsInYear
    ? label.replace(/ de \d{4}$/u, "")
    : label;

const dayTitle = ({ day, today }: Readonly<{ day: Day; today: Day }>): string => {
  const label = dayLabel({ chosen: Option.some(day), today });

  if (!/^\d/u.test(label)) return label;

  return withoutObviousYear({ label: longDay(day), day, today });
};

export const groupByDay = <Entry>({
  entries,
  dayOf,
  today,
}: Readonly<{
  entries: ReadonlyArray<Entry>;
  dayOf: (entry: Entry) => Day;
  today: Day;
}>): ReadonlyArray<Readonly<{ label: string; entries: ReadonlyArray<Entry> }>> =>
  Arr.isReadonlyArrayNonEmpty(entries)
    ? Arr.groupWith(entries, (left, right) => dayOf(left) === dayOf(right)).map((group) => ({
        label: dayTitle({ day: dayOf(group[0]), today }),
        entries: group,
      }))
    : [];

export const weekdayName = (day: Day): string => formatted(day, { weekday: "long" });

export const dayOfYear = (day: Day): string => formatted(day, { day: "numeric", month: "long" });

const firstOfMonth = (day: Day): Day => `${day.slice(0, "YYYY-MM".length)}-01`;

export const monthFrom = ({ day, months }: Readonly<{ day: Day; months: number }>): Day =>
  calendarDate(firstOfMonth(day)).pipe(DateTime.add({ months }), DateTime.formatIsoDateUtc);

export const monthLabel = (day: Day): string => {
  const label = formatted(day, { month: "long", year: "numeric" });

  return `${label.slice(0, 1).toLocaleUpperCase(locale)}${label.slice(1)}`;
};

export const lastDayOf = (day: Day): Day =>
  calendarDate(firstOfMonth(day)).pipe(DateTime.endOf("month"), DateTime.formatIsoDateUtc);

export const weekDays = ["DOM", "LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];

type CalendarMonth = Readonly<{
  title: string;
  blanks: number;
  days: ReadonlyArray<Readonly<{ day: Day; number: number }>>;
}>;

export const calendarMonth = (shown: Day): CalendarMonth => {
  const first = firstOfMonth(shown);

  const length = calendarDate(first).pipe(DateTime.endOf("month"), DateTime.getPartUtc("day"));

  return {
    title: monthLabel(first),
    blanks: DateTime.getPartUtc(calendarDate(first), "weekDay"),
    days: Array.from({ length }, (_, index) => ({
      day: calendarDate(first).pipe(DateTime.add({ days: index }), DateTime.formatIsoDateUtc),
      number: index + 1,
    })),
  };
};
