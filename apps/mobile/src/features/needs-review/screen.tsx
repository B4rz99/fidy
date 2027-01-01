import type { Category } from "@fidy/server/client";
import { DateTime, Option } from "effect";
import { type JSX, useRef, useState } from "react";
import {
  ActivityIndicator,
  ScrollView,
  type ScrollViewInstance,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { type Day, dayBefore, dayLabel } from "@/features/quick-record/contract";
import { DetailRow } from "@/features/quick-record/feature";
import { categoryText, optionalText } from "@/features/quick-record/model";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { screenPadding } from "@/ui/brand-screen";
import { Button } from "@/ui/button";
import { Control } from "@/ui/control";
import { decorative } from "@/ui/decorative";
import { ArrowLeftIcon, TickIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { takeReaderFocus } from "@/ui/reader-focus";
import { Retry } from "@/ui/retry";
import { useStacked } from "@/ui/stacked";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { ScreenHeader } from "@/ui/toast-host";
import { control, largestFontScale, rounded, spacing } from "@/ui/tokens";
import type { FactChanges, NeedsReviewState, RequiredFact, ReviewFact } from "./contract";
import { FactPopup } from "./fact-popup";
import {
  type Step,
  deadlineLabel,
  directionLabels,
  factLabels,
  nothingMissing,
  originalText,
  questions,
  shownAmount,
  sourceLabels,
  stepOf,
} from "./presentation";

export type ReviewScreenProps = Readonly<{
  state: NeedsReviewState;
  categories: ReadonlyArray<Category>;
  categoriesFailed: boolean;
  today: Day;
  covered: boolean;
  onBack: () => void;
  onOpenMovements: () => void;
  onRetry: () => void;
  onEdit: (changes: FactChanges) => void;
  onOpenFact: (fact: Option.Option<ReviewFact>) => void;
  onSearchCurrency: (text: string) => void;
  onConfirm: () => void;
  onSkip: () => void;
}>;

type OpenReview = Option.Option.Value<NeedsReviewState["open"]>;

type Answering = Pick<ReviewScreenProps, "onEdit" | "onOpenFact"> &
  Readonly<{ review: OpenReview; today: Day }>;

const barHeight = 4;

const mostSteps = 12;

const Progress = ({ step, total }: Step): JSX.Element => {
  const palette = usePalette();

  const segments =
    total > mostSteps ? [step, total - step] : Array.from({ length: total }, () => 1);

  const filled = total > mostSteps ? 1 : step;

  return (
    <View {...decorative} style={{ flex: 1, flexDirection: "row", gap: spacing.xs }}>
      {segments.map((share, index) => (
        <View
          key={`${total}-${index + 1}`}
          style={{
            flex: share,
            height: barHeight,
            borderRadius: barHeight,
            backgroundColor: index < filled ? palette.primaryPressed : palette.secondaryPressed,
          }}
        />
      ))}
    </View>
  );
};

const Head = ({ state, onBack }: Pick<ReviewScreenProps, "state" | "onBack">): JSX.Element => {
  const { step, total } = stepOf(state);

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        paddingVertical: spacing.sm,
        paddingLeft: spacing.sm,
        paddingRight: screenPadding,
      }}
    >
      <IconButton testID="back" label="Volver" icon={ArrowLeftIcon} onPress={onBack} />
      {state.pendingCount === 0 ? null : (
        <>
          <Progress step={step} total={total} />
          <Text variant="body" tone="primary" style={{ fontSize: 14, lineHeight: 20 }}>
            {`${step} de ${total}`}
          </Text>
        </>
      )}
    </View>
  );
};

const largestOriginal = 180;

const largestOriginalShare = 0.35;

const Original = ({ review }: Readonly<{ review: OpenReview }>): JSX.Element => {
  const { fontScale, height } = useWindowDimensions();
  const scroll = useRef<ScrollViewInstance>(null);

  return (
    <View style={{ gap: spacing.sm }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "space-between",
          columnGap: spacing.sm,
        }}
      >
        <Text variant="caption" tone="secondary" onLayout={takeReaderFocus}>
          {`Lo que recibió Fidy · ${sourceLabels[review.source]}`}
        </Text>
        <Text variant="caption" tone="secondary">
          {deadlineLabel({ expiresAt: review.expiresAt, now: DateTime.nowUnsafe() })}
        </Text>
      </View>
      <ScrollView
        ref={scroll}
        nestedScrollEnabled
        onContentSizeChange={() => scroll.current?.flashScrollIndicators()}
        style={{
          flexGrow: 0,
          maxHeight: Math.min(
            largestOriginal * Math.min(fontScale, largestFontScale.body),
            height * largestOriginalShare
          ),
          borderRadius: rounded.card,
          backgroundColor: usePalette().surface,
        }}
        contentContainerStyle={{ padding: spacing.md }}
      >
        <Text variant="body" tone="primary" style={{ fontSize: 14, lineHeight: 22 }}>
          {originalText(review)}
        </Text>
      </ScrollView>
    </View>
  );
};

const answerHeight = 52;

const AnswerButton = ({
  label,
  onPress,
}: Readonly<{ label: string; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        flexGrow: 1,
        flexBasis: 0,
        minWidth: "30%",
        minHeight: answerHeight,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: spacing.sm,
        borderRadius: rounded.control,
        borderWidth: 1,
        borderColor: palette.borderControl,
        backgroundColor: pressed ? palette.secondaryPressed : palette.surface,
      })}
    >
      <Text variant="label" tone="primary" style={{ textAlign: "center" }}>
        {label}
      </Text>
    </Control>
  );
};

type Choice = Readonly<{ label: string; onPress: () => void }>;

const choicesFor = (
  fact: RequiredFact,
  { today, onEdit, onOpenFact }: Omit<Answering, "review">
): ReadonlyArray<Choice> => {
  const open = (label: string): Choice => ({ label, onPress: () => onOpenFact(Option.some(fact)) });

  const choices: Readonly<Record<RequiredFact, ReadonlyArray<Choice>>> = {
    amount: [open("Escribir el monto")],
    currency: [
      ...(["COP", "USD"] as const).map((code) => ({
        label: code,
        onPress: () => onEdit({ currency: Option.some(code) }),
      })),
      open("Otra"),
    ],
    direction: (["outflow", "inflow"] as const).map((direction) => ({
      label: directionLabels[direction],
      onPress: () => onEdit({ direction: Option.some(direction) }),
    })),
    day: [
      { label: "Hoy", onPress: () => onEdit({ day: Option.some(today) }) },
      { label: "Ayer", onPress: () => onEdit({ day: Option.some(dayBefore(today)) }) },
      open("Otra fecha"),
    ],
  };

  return choices[fact];
};

const Question = ({
  review,
  announced,
  ...answering
}: Answering & Readonly<{ announced: boolean }>): JSX.Element => {
  const [fact] = review.missing;
  const question = fact === undefined ? nothingMissing : questions[fact];
  const Announcement = announced ? AnnouncedOnIos : View;

  return (
    <View style={{ gap: spacing.sm + spacing.xs }}>
      <Announcement message={question} accessible accessibilityRole="header">
        <Text variant="sectionTitle" tone="primary" accessibilityLiveRegion="polite">
          {question}
        </Text>
      </Announcement>
      {fact === undefined ? null : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
          {choicesFor(fact, answering).map((choice) => (
            <AnswerButton key={choice.label} {...choice} />
          ))}
        </View>
      )}
    </View>
  );
};

const FactRows = ({
  review: { facts, missing },
  categories,
  today,
  onOpenFact,
}: Omit<Answering, "onEdit"> & Pick<ReviewScreenProps, "categories">): JSX.Element => {
  const rows: ReadonlyArray<readonly [ReviewFact, string]> = [
    ["amount", shownAmount(facts)],
    ["currency", Option.getOrElse(facts.currency, () => "")],
    [
      "direction",
      Option.match(facts.direction, {
        onNone: () => "",
        onSome: (direction) => directionLabels[direction],
      }),
    ],
    ["day", dayLabel({ chosen: facts.day, today })],
    ["category", categoryText({ chosen: facts.category, categories })],
    ["counterparty", optionalText(facts.counterparty)],
  ];

  return (
    <View style={{ borderBottomWidth: 1, borderColor: usePalette().border }}>
      {rows.map(([fact, value]) => (
        <DetailRow
          key={fact}
          label={factLabels[fact]}
          value={value}
          kind={missing.some((each) => each === fact) ? "missing" : "field"}
          onPress={() => onOpenFact(Option.some(fact))}
        />
      ))}
    </View>
  );
};

const doubleTap = 400;

const Decision = ({
  review,
  onSkip,
  onConfirm,
}: Pick<ReviewScreenProps, "onSkip" | "onConfirm"> &
  Readonly<{ review: OpenReview }>): JSX.Element => {
  const stacked = useStacked();
  const insets = useSafeAreaInsets();
  const share = stacked ? null : { flex: 1 };
  const [shownAt] = useState(() => performance.now());

  const unlessDoubleTap = (answer: () => void) => (): void => {
    if (performance.now() - shownAt > doubleTap) answer();
  };

  return (
    <View
      style={{
        flexDirection: stacked ? "column" : "row",
        gap: spacing.sm,
        paddingTop: spacing.sm,
        paddingHorizontal: screenPadding,
        paddingBottom: insets.bottom + spacing.md,
      }}
    >
      <View style={share}>
        <Button testID="skip" kind="outline" label="Omitir" onPress={unlessDoubleTap(onSkip)} />
      </View>
      <View style={share}>
        <Button
          testID="confirm-review"
          kind="primary"
          label="Confirmar"
          disabled={review.missing.length > 0}
          onPress={unlessDoubleTap(onConfirm)}
        />
      </View>
    </View>
  );
};

const Reviewing = ({
  review,
  ...props
}: ReviewScreenProps & Readonly<{ review: OpenReview }>): JSX.Element => {
  const { state, categories, categoriesFailed, today, covered, onEdit, onOpenFact } = props;

  return (
    <>
      <ScrollView
        key={review.id}
        testID="review"
        alwaysBounceVertical={false}
        contentContainerStyle={{
          gap: spacing.md,
          paddingHorizontal: screenPadding,
          paddingBottom: spacing.md,
        }}
      >
        <Original review={review} />
        <Question
          {...{ review, today, onEdit, onOpenFact }}
          announced={Option.isNone(state.openedFact)}
        />
        <FactRows {...{ review, categories, today, onOpenFact }} />
      </ScrollView>
      <Decision
        key={`decision-${review.id}`}
        review={review}
        onSkip={props.onSkip}
        onConfirm={props.onConfirm}
      />
      {Option.match(state.openedFact, {
        onNone: () => null,
        onSome: (fact) => (
          <FactPopup
            {...{ fact, categories, categoriesFailed, today, covered, onEdit }}
            facts={review.facts}
            currencySearch={state.currencySearch}
            onSearchCurrency={props.onSearchCurrency}
            onClose={() => onOpenFact(Option.none())}
          />
        ),
      })}
    </>
  );
};

const tickSize = 40;

const CaughtUp = ({ onOpenMovements }: Pick<ReviewScreenProps, "onOpenMovements">): JSX.Element => (
  <View
    style={{
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.sm,
      paddingHorizontal: screenPadding,
    }}
  >
    <TickIcon size={tickSize} color={usePalette().successForeground} />
    <Text
      variant="sectionTitle"
      tone="primary"
      accessibilityRole="header"
      onLayout={takeReaderFocus}
    >
      Todo al día
    </Text>
    <Text variant="body" tone="secondary" style={{ textAlign: "center" }}>
      No tienes movimientos por revisar.
    </Text>
    <View style={{ marginTop: spacing.sm, minHeight: control.minimumHeight }}>
      <Button kind="primary" label="Ver mis movimientos" onPress={onOpenMovements} />
    </View>
  </View>
);

const Between = ({
  state: { loading, opening, pendingCount },
  onOpenMovements,
  onRetry,
}: Pick<ReviewScreenProps, "state" | "onOpenMovements" | "onRetry">): JSX.Element => {
  const { text } = usePalette();

  if (loading === "Failed" || opening === "Failed") {
    return (
      <View style={{ paddingHorizontal: screenPadding }}>
        <Retry title="No pudimos cargar tus movimientos por revisar." onRetry={onRetry} />
      </View>
    );
  }

  return loading === "Ready" && pendingCount === 0 ? (
    <CaughtUp onOpenMovements={onOpenMovements} />
  ) : (
    <ActivityIndicator accessibilityLabel="Cargando movimientos por revisar" color={text} />
  );
};

export const ReviewScreen = (props: ReviewScreenProps): JSX.Element => (
  <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
    <View style={{ paddingTop: useSafeAreaInsets().top }}>
      <ScreenHeader screen="por-revisar" above={0}>
        <Head state={props.state} onBack={props.onBack} />
      </ScreenHeader>
    </View>
    {Option.match(props.state.open, {
      onNone: () => <Between {...props} />,
      onSome: (review) => <Reviewing {...props} review={review} />,
    })}
  </View>
);
