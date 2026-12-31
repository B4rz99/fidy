import { Option } from "effect";
import { type ComponentProps, type JSX, useState } from "react";
import { View } from "react-native";
import { Control } from "@/ui/control";
import { decorative } from "@/ui/decorative";
import { ArrowLeftIcon, ArrowRightIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, fontFamily, rounded } from "@/ui/tokens";
import type { Day } from "./contract";
import { calendarMonth, fullDayLabel, monthFrom, weekDays } from "./day";

export type MonthCalendarProps = Readonly<{
  start: Day;
  chosen: Option.Option<Day>;
  today: Day;
  min: Option.Option<Day>;
  max: Option.Option<Day>;
  onChoose: (day: Day) => void;
}>;

const cell = { width: "14.28%", alignItems: "center" } as const;

const unavailableOpacity = 0.45;

const largestCellScale = 1.3;

type ArrowProps = ComponentProps<typeof ArrowLeftIcon>;

const GreenLeftIcon = ({ size }: ArrowProps): JSX.Element => (
  <ArrowLeftIcon size={size} color={usePalette().primaryPressed} />
);

const GreenRightIcon = ({ size }: ArrowProps): JSX.Element => (
  <ArrowRightIcon size={size} color={usePalette().primaryPressed} />
);

const DayButton = ({
  day,
  number,
  selected,
  isToday,
  disabled,
  onPress,
}: Readonly<{
  day: Day;
  number: number;
  selected: boolean;
  isToday: boolean;
  disabled: boolean;
  onPress: () => void;
}>): JSX.Element => {
  const palette = usePalette();

  const pressedFill = (pressed: boolean): string =>
    pressed ? palette.secondaryPressed : "transparent";

  return (
    <Control
      accessibilityRole="button"
      accessibilityLabel={isToday ? `Hoy, ${fullDayLabel(day)}` : fullDayLabel(day)}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        width: control.minimumHeight,
        maxWidth: "100%",
        height: control.minimumHeight,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: rounded.full,
        opacity: disabled ? unavailableOpacity : 1,
        backgroundColor: selected ? palette.primaryPressed : pressedFill(pressed),
      })}
    >
      <Text
        variant="body"
        tone="primary"
        maxFontSizeMultiplier={largestCellScale}
        style={[
          selected || isToday ? { fontFamily: fontFamily.semibold } : null,
          isToday ? { color: palette.successForeground } : null,
          selected ? { color: palette.onPrimary } : null,
        ]}
      >
        {number}
      </Text>
    </Control>
  );
};

const MonthHead = ({
  title,
  isFirst,
  isLast,
  onMove,
}: Readonly<{
  title: string;
  isFirst: boolean;
  isLast: boolean;
  onMove: (months: number) => void;
}>): JSX.Element => (
  <View style={{ flexDirection: "row", alignItems: "center" }}>
    <Text
      variant="body"
      tone="primary"
      accessibilityLiveRegion="polite"
      style={{ flex: 1, fontFamily: fontFamily.semibold }}
    >
      {title}
    </Text>
    <IconButton
      label="Mes anterior"
      icon={isFirst ? ArrowLeftIcon : GreenLeftIcon}
      disabled={isFirst}
      onPress={() => onMove(-1)}
    />
    <IconButton
      label="Mes siguiente"
      icon={isLast ? ArrowRightIcon : GreenRightIcon}
      disabled={isLast}
      onPress={() => onMove(1)}
    />
  </View>
);

const isOutside = (day: Day, { min, max }: Pick<MonthCalendarProps, "min" | "max">): boolean =>
  Option.exists(min, (first) => day < first) || Option.exists(max, (last) => day > last);

export const MonthCalendar = ({
  start,
  chosen,
  today,
  min,
  max,
  onChoose,
}: MonthCalendarProps): JSX.Element => {
  const [shown, setShown] = useState(start);
  const { title, blanks, days } = calendarMonth(shown);
  const isFirstMonth = Option.exists(min, (first) => monthFrom({ day: shown, months: 0 }) <= first);
  const isLastMonth = Option.exists(max, (last) => monthFrom({ day: shown, months: 1 }) > last);

  return (
    <View>
      <MonthHead
        title={title}
        isFirst={isFirstMonth}
        isLast={isLastMonth}
        onMove={(months) => setShown(monthFrom({ day: shown, months }))}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 2 }}>
        {weekDays.map((name) => (
          <View key={name} style={cell} {...decorative}>
            <Text variant="caption" tone="secondary" maxFontSizeMultiplier={largestCellScale}>
              {name}
            </Text>
          </View>
        ))}
        {weekDays.slice(0, blanks).map((name) => (
          <View key={`blank-${name}`} style={cell} />
        ))}
        {days.map(({ day: each, number }) => (
          <View key={each} style={cell}>
            <DayButton
              day={each}
              number={number}
              selected={Option.contains(chosen, each)}
              isToday={each === today}
              disabled={isOutside(each, { min, max })}
              onPress={() => onChoose(each)}
            />
          </View>
        ))}
      </View>
    </View>
  );
};
