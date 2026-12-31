import { Option } from "effect";
import type { JSX } from "react";
import type { CalendarProps } from "./calendar";
import { MonthCalendar } from "./month-calendar";

export const Calendar = ({ day, today, onChoose }: CalendarProps): JSX.Element => (
  <MonthCalendar
    start={day}
    chosen={Option.some(day)}
    today={today}
    min={Option.none()}
    max={Option.some(today)}
    onChoose={onChoose}
  />
);
