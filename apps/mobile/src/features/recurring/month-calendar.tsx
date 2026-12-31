import type { CategoryId } from "@fidy/server/client";
import { Array as Arr, Option } from "effect";
import type { JSX } from "react";
import { View } from "react-native";
import { calendarMonth, weekDays } from "@/features/quick-record/contract";
import { categoryEmoji } from "@/ui/category-tone";
import { Control } from "@/ui/control";
import { decorative } from "@/ui/decorative";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { fontFamily, rounded } from "@/ui/tokens";
import type { RecurringView } from "./contract";
import { uncategorizedEmoji } from "./labels";

type Day = RecurringView["days"][number];

const cell = { width: "14.28%", padding: 1 } as const;

const cellHeight = 48;

const cellPadding = 2;

const markSize = { minWidth: 24, height: 22, borderRadius: 7 } as const;

const markText = { fontSize: 15, lineHeight: 22 } as const;

const numberText = { fontSize: 13, lineHeight: 18 } as const;

const nameText = { fontSize: 11 } as const;

const emojiOf = (category: Option.Option<CategoryId>): string =>
  Option.match(category, { onNone: () => uncategorizedEmoji, onSome: categoryEmoji });

const Mark = ({ entries }: Pick<Day, "entries">): JSX.Element => {
  const { chart, onPastel, text } = usePalette();
  const isDetected = entries.some(({ status }) => status === "detected");

  return (
    <View
      style={[
        markSize,
        { alignItems: "center", justifyContent: "center" },
        isDetected ? { backgroundColor: chart.lavender } : null,
      ]}
    >
      <Text
        variant="caption"
        tone="primary"
        allowFontScaling={false}
        style={[markText, { color: isDetected ? onPastel : text }]}
      >
        {entries.length > 1
          ? `+${entries.length}`
          : Option.match(Arr.head(entries), {
              onNone: () => "",
              onSome: ({ category }) => emojiOf(category),
            })}
      </Text>
    </View>
  );
};

const DayNumber = ({
  number,
  isToday,
}: Readonly<{ number: number; isToday: boolean }>): JSX.Element => (
  <Text
    variant="caption"
    tone="primary"
    allowFontScaling={false}
    style={[
      numberText,
      isToday ? { fontFamily: fontFamily.semibold, textDecorationLine: "underline" } : null,
    ]}
  >
    {number}
  </Text>
);

const PaymentDay = ({
  day: { label, entries },
  number,
  isToday,
  selected,
  onPress,
}: Readonly<{
  day: Day;
  number: number;
  isToday: boolean;
  selected: boolean;
  onPress: () => void;
}>): JSX.Element => {
  const palette = usePalette();

  const restingFill = (pressed: boolean): string =>
    pressed ? palette.secondaryPressed : "transparent";

  return (
    <Control
      testID={`recurring-day-${number}`}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${entries.map(({ name }) => name).join(", ")}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        height: cellHeight,
        alignItems: "center",
        paddingTop: cellPadding,
        borderRadius: rounded.control,
        borderWidth: 1,
        borderColor: selected ? palette.text : "transparent",
        backgroundColor: selected ? palette.selected : restingFill(pressed),
      })}
    >
      <DayNumber {...{ number, isToday }} />
      <Mark entries={entries} />
    </Control>
  );
};

export const RecurringCalendar = ({
  view: { firstDay, picked, days: paid },
  today,
  onPick,
}: Readonly<{
  view: RecurringView;
  today: string;
  onPick: (day: RecurringView["picked"]) => void;
}>): JSX.Element => {
  const { blanks, days } = calendarMonth(firstDay);

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
      {weekDays.map((name) => (
        <View key={name} style={[cell, { alignItems: "center" }]} {...decorative}>
          <Text variant="label" tone="secondary" allowFontScaling={false} style={nameText}>
            {name}
          </Text>
        </View>
      ))}
      {weekDays.slice(0, blanks).map((name) => (
        <View key={`blank-${name}`} style={cell} />
      ))}
      {days.map(({ day, number }) => {
        const payments = paid.find((each) => each.day === day);
        const selected = Option.contains(picked, day);
        const isToday = day === today;

        return (
          <View key={day} style={cell}>
            {payments === undefined ? (
              <View
                {...decorative}
                style={{ height: cellHeight, alignItems: "center", paddingTop: cellPadding + 1 }}
              >
                <DayNumber {...{ number, isToday }} />
              </View>
            ) : (
              <PaymentDay
                {...{ number, isToday, selected }}
                day={payments}
                onPress={() => onPick(selected ? Option.none() : Option.some(day))}
              />
            )}
          </View>
        );
      })}
    </View>
  );
};
