import { Option } from "effect";
import type { JSX } from "react";
import { Text as NativeText, View } from "react-native";
import Animated, { type CSSAnimationKeyframes, useReducedMotion } from "react-native-reanimated";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { Button } from "@/ui/button";
import { decorative } from "@/ui/decorative";
import { Text } from "@/ui/text";
import type { NoticeCopy } from "@/ui/notice";
import { noticeColors } from "@/ui/notice-colors";
import { usePalette } from "@/ui/theme";
import { fontFamily, rounded, spacing } from "@/ui/tokens";
import { AnnouncedLatest } from "./announced-latest";
import { FactsCardView, ReviewCardView } from "./cards";
import { type CardLink, type TurnView, isPage } from "./contract";
import { answerPieces, isLink, thinking } from "./presentation";

const dotSize = 7;

const bubblePadding = 10;

const bubbleCorner = 6;

const beat: CSSAnimationKeyframes = {
  "0%": { opacity: 0.3 },
  "30%": { opacity: 1 },
  "60%": { opacity: 0.3 },
  "100%": { opacity: 0.3 },
};

const dotDelays = ["0s", "0.2s", "0.4s"] as const;

const Waiting = (): JSX.Element => {
  const { primaryPressed } = usePalette();
  const still = useReducedMotion();

  return (
    <AnnouncedOnIos
      message={thinking}
      testID="fidy-thinking"
      accessible
      accessibilityLiveRegion="polite"
      style={{ flexDirection: "row", alignItems: "center", gap: bubblePadding }}
    >
      <View {...decorative} style={{ flexDirection: "row", gap: spacing.xs }}>
        {dotDelays.map((animationDelay) => (
          <Animated.View
            key={animationDelay}
            style={[
              {
                width: dotSize,
                height: dotSize,
                borderRadius: dotSize,
                backgroundColor: primaryPressed,
              },
              still
                ? null
                : {
                    animationName: beat,
                    animationDuration: "1.2s",
                    animationIterationCount: "infinite",
                    animationDelay,
                  },
            ]}
          />
        ))}
      </View>
      <Text variant="body" tone="secondary" style={{ flexShrink: 1 }}>
        {thinking}
      </Text>
    </AnnouncedOnIos>
  );
};

type TroubleCopy = NoticeCopy & Readonly<{ action: Option.Option<string> }>;

const unsure = { tone: "warning", title: "No sabemos si el cambio se hizo." } as const;

const troubles: Readonly<Record<"Failed" | "Unsure" | "Overdue", TroubleCopy>> = {
  Failed: {
    tone: "error",
    title: "Fidy no pudo responder.",
    body: "Revisa tu conexión e inténtalo de nuevo.",
    action: Option.some("Reintentar"),
  },
  Unsure: {
    ...unsure,
    body: "Revisa si quedó guardado antes de volver a pedirlo.",
    action: Option.none(),
  },
  Overdue: {
    ...unsure,
    body: "Consulta de nuevo antes de volver a pedirlo.",
    action: Option.some("Consultar"),
  },
};

export const ChatNotice = ({
  tone,
  title,
  body,
  action,
  isLatest,
}: NoticeCopy &
  Readonly<{
    isLatest: boolean;
    action: Option.Option<Readonly<{ label: string; onPress: () => void }>>;
  }>): JSX.Element => {
  const colors = noticeColors({ palette: usePalette(), tone });

  return (
    <AnnouncedLatest
      isLatest={isLatest}
      message={`${title} ${body}`}
      accessibilityRole="alert"
      style={{
        alignItems: "flex-start",
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: rounded.control,
        backgroundColor: colors.background,
      }}
    >
      <Text variant="label" tone="primary" style={{ color: colors.title }}>
        {title}
      </Text>
      <Text variant="body" tone="primary">
        {body}
      </Text>
      {Option.match(action, {
        onNone: () => null,
        onSome: ({ label, onPress }) => (
          <Button testID="retry-message" kind="outline" label={label} onPress={onPress} />
        ),
      })}
    </AnnouncedLatest>
  );
};

const Mine = ({ text }: Readonly<{ text: string }>): JSX.Element => {
  const { bubble, onPastel } = usePalette();

  return (
    <View
      style={{
        alignSelf: "flex-end",
        maxWidth: "82%",
        paddingVertical: bubblePadding,
        paddingHorizontal: spacing.md,
        borderRadius: rounded.card,
        borderBottomRightRadius: bubbleCorner,
        backgroundColor: bubble,
      }}
    >
      <Text
        variant="body"
        tone="primary"
        selectable
        accessibilityLabel={`Tú: ${text}`}
        style={{ color: onPastel }}
      >
        {text}
      </Text>
    </View>
  );
};

const Answer = ({
  text,
  isLatest,
  onFollowLink,
}: Readonly<{ text: string; isLatest: boolean }> &
  Pick<TurnActions, "onFollowLink">): JSX.Element => {
  const pieces = answerPieces(text);
  const links = pieces.filter(isLink);

  return (
    <AnnouncedLatest isLatest={isLatest} message={`Fidy: ${text}`}>
      <Text
        variant="body"
        tone="primary"
        selectable={links.length === 0}
        accessibilityLabel={`Fidy: ${text}`}
        accessibilityActions={links.map((link) => ({
          name: link,
          label: isPage(link) ? "Abrir el enlace" : "Copiar la dirección",
        }))}
        onAccessibilityAction={({ nativeEvent }) => onFollowLink(nativeEvent.actionName)}
      >
        {pieces.map((piece, index) =>
          isLink(piece) ? (
            <NativeText
              key={index}
              accessibilityRole="link"
              onPress={() => onFollowLink(piece)}
              style={{ fontFamily: fontFamily.semibold, textDecorationLine: "underline" }}
            >
              {piece}
            </NativeText>
          ) : (
            piece
          )
        )}
      </Text>
    </AnnouncedLatest>
  );
};

export type TurnActions = Readonly<{
  onRetry: () => void;
  onAnswer: (accepted: boolean) => void;
  onOpenCard: (link: CardLink) => void;
  onFollowLink: (link: string) => void;
}>;

type TurnProps = TurnActions & Readonly<{ turn: TurnView; isLatest: boolean; canRetry: boolean }>;

const Reply = ({
  turn: { status, earlier, answer, cards, review, change },
  isLatest,
  canRetry,
  onRetry,
  onAnswer,
  onOpenCard,
  onFollowLink,
}: TurnProps): JSX.Element => {
  if (status === "Waiting") return <Waiting />;

  if (status !== "Answered") {
    const { action, ...copy } = troubles[status];

    return (
      <ChatNotice
        {...copy}
        isLatest={isLatest}
        action={action.pipe(
          Option.filter(() => isLatest && canRetry),
          Option.map((label) => ({ label, onPress: onRetry }))
        )}
      />
    );
  }

  const said = Option.match(answer, {
    onNone: () => null,
    onSome: (text) => <Answer {...{ text, isLatest, onFollowLink }} />,
  });

  return (
    <>
      {Option.match(earlier, {
        onNone: () => said,
        onSome: (text) => <Answer {...{ text, isLatest, onFollowLink }} />,
      })}
      {cards.map((card, index) => (
        <FactsCardView key={index} card={card} onOpen={onOpenCard} />
      ))}
      {Option.isSome(earlier) && said}
      {Option.match(review, {
        onNone: () => null,
        onSome: (shown) => <ReviewCardView review={shown} {...{ change, isLatest, onAnswer }} />,
      })}
    </>
  );
};

const replyGap = 12;

export const Turn = ({ turn, ...props }: TurnProps): JSX.Element => (
  <View style={{ gap: spacing.md }}>
    {Option.match(turn.text, { onNone: () => null, onSome: (text) => <Mine text={text} /> })}
    <View style={{ gap: replyGap }}>
      <Reply turn={turn} {...props} />
    </View>
  </View>
);
