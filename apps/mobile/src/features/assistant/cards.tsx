import { Option } from "effect";
import type { JSX, ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import { Balance, Meter } from "@/features/budgets/feature";
import { uncategorizedEmoji } from "@/features/recurring/model";
import { Button } from "@/ui/button";
import { CategoryTile, EmojiTile } from "@/ui/category-tile";
import { TickIcon } from "@/ui/icon";
import { OpenRow } from "@/ui/open-row";
import { useStacked } from "@/ui/stacked";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, rounded, spacing } from "@/ui/tokens";
import { AnnouncedLatest } from "./announced-latest";
import type { CardLine, CardLink, FactsCard, ReviewRow, TurnView } from "./contract";
import { noChange } from "./presentation";

const rowPadding = 12;

const smallIcon = 20;

const meterHeight = 8;

const wideAmountLength = 18;

const headingAmount = { fontSize: 24, lineHeight: 32 } as const;

const Card = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View
    style={{
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: rounded.card,
      backgroundColor: usePalette().surface,
    }}
  >
    {children}
  </View>
);

const useDivider = (isFirst: boolean): Pick<ViewStyle, "borderTopWidth" | "borderColor"> => ({
  borderTopWidth: isFirst ? 0 : 1,
  borderColor: usePalette().border,
});

const PlainLine = ({
  line: { name, amount, detail },
}: Readonly<{ line: CardLine }>): JSX.Element => {
  const large = useStacked();
  const stacked = large || Option.exists(amount, ({ length }) => length >= wideAmountLength);

  return (
    <>
      <View style={{ flexDirection: stacked ? "column" : "row", columnGap: spacing.sm }}>
        <Text variant="label" tone="primary" style={stacked ? null : { flex: 1 }}>
          {name}
        </Text>
        {Option.match(amount, {
          onNone: () => null,
          onSome: (text) => (
            <Amount variant="label" tone="primary">
              {text}
            </Amount>
          ),
        })}
      </View>
      {Option.match(detail, {
        onNone: () => null,
        onSome: (text) => (
          <Text variant="caption" tone="secondary">
            {text}
          </Text>
        ),
      })}
    </>
  );
};

const Line = ({ line, isFirst }: Readonly<{ line: CardLine; isFirst: boolean }>): JSX.Element => (
  <View
    accessible
    style={{
      ...useDivider(isFirst),
      minHeight: control.recordRowHeight,
      flexDirection: "row",
      alignItems: "center",
      gap: rowPadding,
      paddingVertical: spacing.sm,
    }}
  >
    {Option.match(line.category, {
      onNone: () => <EmojiTile emoji={uncategorizedEmoji} tone="lavender" />,
      onSome: (category) => <CategoryTile category={category} />,
    })}
    <View style={{ flex: 1 }}>
      {Option.match(line.figure, {
        onNone: () => <PlainLine line={line} />,
        onSome: (figure) => (
          <>
            <Balance name={line.name} variant="label" figure={figure} />
            <View style={{ paddingTop: spacing.sm }}>
              <Meter figure={figure} height={meterHeight} />
            </View>
          </>
        ),
      })}
    </View>
  </View>
);

export const FactsCardView = ({
  card: { heading, lines, open },
  onOpen,
}: Readonly<{ card: FactsCard; onOpen: (link: CardLink) => void }>): JSX.Element => {
  const divider = useDivider(false);

  return (
    <Card>
      {Option.match(heading, {
        onNone: () => null,
        onSome: ({ label, amount }) => (
          <View accessible style={{ gap: 2, paddingVertical: rowPadding }}>
            <Text variant="caption" tone="secondary">
              {label}
            </Text>
            <Amount variant="sectionTitle" tone="primary" style={headingAmount}>
              {amount}
            </Amount>
          </View>
        ),
      })}
      {lines.map((line, index) => (
        <Line key={index} line={line} isFirst={index === 0 && Option.isNone(heading)} />
      ))}
      {Option.match(open, {
        onNone: () => null,
        onSome: ({ label, link }) => (
          <View style={divider}>
            <OpenRow testID="open-card" label={label} onPress={() => onOpen(link)} />
          </View>
        ),
      })}
    </Card>
  );
};

const withoutMark = (text: string): string =>
  text.replace(/^\p{Extended_Pictographic}[\u200d\ufe0f\p{Extended_Pictographic}]*\s*/u, "");

const spokenRow = ({ label, ...row }: ReviewRow): string => {
  const before = Option.map(row.before, withoutMark);
  const after = Option.map(row.after, withoutMark);

  return Option.match(before, {
    onNone: () => `${label}: ${Option.getOrElse(after, () => "")}`,
    onSome: (earlier) =>
      Option.match(after, {
        onNone: () => `${label}: se quita ${earlier}`,
        onSome: (later) => `${label}: antes ${earlier}, ahora ${later}`,
      }),
  });
};

const ReviewLine = ({
  row,
  isFirst,
}: Readonly<{ row: ReviewRow; isFirst: boolean }>): JSX.Element => {
  const stacked = useStacked();
  const value = { textAlign: stacked ? "left" : "right" } as const;

  return (
    <View
      accessible
      accessibilityLabel={spokenRow(row)}
      style={{
        ...useDivider(isFirst),
        minHeight: control.minimumHeight,
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
        justifyContent: "space-between",
        columnGap: spacing.md,
        paddingVertical: spacing.sm,
      }}
    >
      <Text variant="label" tone="primary">
        {row.label}
      </Text>
      <View style={stacked ? null : { flex: 1 }}>
        {Option.match(row.before, {
          onNone: () => null,
          onSome: (text) => (
            <Amount
              variant="body"
              tone="secondary"
              style={[value, { textDecorationLine: "line-through" }]}
            >
              {text}
            </Amount>
          ),
        })}
        {Option.match(row.after, {
          onNone: () => null,
          onSome: (text) => (
            <Amount variant="body" tone="primary" style={value}>
              {text}
            </Amount>
          ),
        })}
      </View>
    </View>
  );
};

const Settled = ({
  done,
  confirmed,
  isLatest,
}: Readonly<{ done: string; confirmed: boolean; isLatest: boolean }>): JSX.Element => {
  const { successForeground, textSecondary } = usePalette();
  const outcome = confirmed ? done : noChange;

  return (
    <AnnouncedLatest
      isLatest={isLatest}
      message={outcome}
      accessible
      style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}
    >
      {confirmed ? <TickIcon size={smallIcon} color={successForeground} /> : null}
      <Text
        variant="label"
        tone="primary"
        style={{ flexShrink: 1, color: confirmed ? successForeground : textSecondary }}
      >
        {outcome}
      </Text>
    </AnnouncedLatest>
  );
};

type AnswerProps = Readonly<{ onAnswer: (accepted: boolean) => void }>;

const Choices = ({
  accept,
  destructive,
  busy,
  onAnswer,
}: AnswerProps &
  Readonly<{ accept: string; destructive: boolean; busy: boolean }>): JSX.Element => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
    <View style={{ flexGrow: 1 }}>
      <Button
        testID="decline-change"
        kind="outline"
        label="Descartar"
        disabled={busy}
        onPress={() => onAnswer(false)}
      />
    </View>
    <View style={{ flexGrow: 1 }}>
      <Button
        testID="accept-change"
        kind={destructive ? "destructive" : "primary"}
        label={accept}
        disabled={busy}
        aria-busy={busy}
        onPress={() => onAnswer(true)}
      />
    </View>
  </View>
);

export const ReviewCardView = ({
  review: { rows, accept, destructive, done },
  change,
  isLatest,
  onAnswer,
}: AnswerProps &
  Readonly<{
    isLatest: boolean;
    review: Option.Option.Value<TurnView["review"]>;
    change: TurnView["change"];
  }>): JSX.Element => {
  const divider = useDivider(rows.length === 0);

  if (rows.length === 0 && Option.isNone(change)) return <></>;

  return (
    <Card>
      {rows.map((row, index) => (
        <ReviewLine key={row.label} row={row} isFirst={index === 0} />
      ))}
      {Option.match(change, {
        onNone: () => null,
        onSome: (state) => (
          <View style={{ ...divider, paddingVertical: rowPadding }}>
            {state === "Pending" || state === "Confirming" ? (
              <Choices
                {...{ accept, destructive }}
                busy={state === "Confirming"}
                onAnswer={onAnswer}
              />
            ) : (
              <Settled {...{ done, isLatest }} confirmed={state === "Confirmed"} />
            )}
          </View>
        ),
      })}
    </Card>
  );
};
