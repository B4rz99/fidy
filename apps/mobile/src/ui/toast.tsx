import { useAtomValue } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import type { JSX, ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  Easing,
  Keyframe,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useEntering } from "./entering";
import { scheduleOnRN } from "react-native-worklets";
import { AnnouncedOnIos } from "./announced-on-ios";
import { Link } from "./button";
import { TickIcon } from "./icon";
import { type NoticeTone, noticeColors } from "./notice-colors";
import { Text } from "./text";
import { usePalette } from "./theme";
import { fontFamily, rounded, spacing } from "./tokens";

const confirmationElapsedAtom = Atom.family((_confirmation: string) =>
  Atom.make(Effect.sleep("1 second")).pipe(Atom.keepAlive)
);

const toastHeight = 64;

const largestToastScale = 1.5;

const enterDuration = 200;

const exitDuration = 150;

const travel = -16;

const hidden = { opacity: 0, transform: [{ translateY: travel }] };

const shown = { opacity: 1, transform: [{ translateY: 0 }] };

const slideIn = new Keyframe({ 0: hidden, 100: { ...shown, easing: Easing.out(Easing.cubic) } })
  .duration(enterDuration)
  .reduceMotion(ReduceMotion.System);

const slideOut = new Keyframe({ 0: shown, 100: { ...hidden, easing: Easing.in(Easing.cubic) } })
  .duration(exitDuration)
  .reduceMotion(ReduceMotion.System);

const Card = ({ fill, children }: Readonly<{ fill: string; children: ReactNode }>): JSX.Element => (
  <View
    style={{
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      minHeight: toastHeight,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: rounded.card,
      backgroundColor: fill,
      boxShadow: "0 6px 20px rgba(0, 0, 0, 0.16)",
    }}
  >
    {children}
  </View>
);

const Slide = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <Animated.View entering={useEntering(slideIn)} exiting={slideOut}>
    {children}
  </Animated.View>
);

const swipeStart = 8;

const hidingDistance = 24;

const hidingVelocity = 500;

const SwipedUp = ({
  onHide,
  children,
}: Readonly<{ onHide: () => void; children: ReactNode }>): JSX.Element => {
  const offset = useSharedValue(0);

  const swipe = usePanGesture({
    activeOffsetY: -swipeStart,
    onUpdate: ({ translationY }) => {
      offset.set(Math.min(0, translationY));
    },
    onDeactivate: ({ canceled, translationY, velocityY }) => {
      if (!canceled && (translationY < -hidingDistance || velocityY < -hidingVelocity)) {
        scheduleOnRN(onHide);
      } else {
        offset.set(withTiming(0, { duration: enterDuration }));
      }
    },
  });

  const moved = useAnimatedStyle(() => ({ transform: [{ translateY: offset.get() }] }));

  return (
    <GestureDetector gesture={swipe}>
      <Animated.View style={moved}>{children}</Animated.View>
    </GestureDetector>
  );
};

const Message = ({
  title,
  body,
  color,
  bodyColor,
  ...actions
}: Readonly<{ title: string; body: Option.Option<string>; color: string; bodyColor: string }> &
  Pick<ViewProps, "accessibilityActions" | "onAccessibilityAction">): JSX.Element => (
  <AnnouncedOnIos
    {...actions}
    message={[title, ...Option.toArray(body)].join(". ")}
    testID="notice"
    accessible
    accessibilityRole="alert"
    accessibilityLiveRegion="polite"
    style={{ flex: 1 }}
  >
    <Text
      variant="label"
      tone="primary"
      maxFontSizeMultiplier={largestToastScale}
      style={{ color }}
    >
      {title}
    </Text>
    {Option.match(body, {
      onNone: () => null,
      onSome: (text) => (
        <Text
          variant="label"
          tone="primary"
          numberOfLines={1}
          maxFontSizeMultiplier={largestToastScale}
          style={{ color: bodyColor, fontFamily: fontFamily.regular }}
        >
          {text}
        </Text>
      ),
    })}
  </AnnouncedOnIos>
);

const tickSize = 24;

const Confirmed = ({
  title,
  body,
  ...actions
}: Readonly<{ title: string; body: Option.Option<string> }> &
  Pick<ViewProps, "accessibilityActions" | "onAccessibilityAction">): JSX.Element => {
  const color = usePalette().successForeground;

  return (
    <>
      <TickIcon size={tickSize} color={color} />
      <Message {...actions} title={title} body={body} color={color} bodyColor={color} />
    </>
  );
};

export type ToastFailure = Readonly<{
  id: string;
  tone: Exclude<NoticeTone, "information">;
  title: string;
  body: Option.Option<string>;
  retry: Option.Option<Readonly<{ testID: string; onPress: () => void }>>;
  onHide: () => void;
}>;

const Failed = ({ tone, title, body, retry, onHide }: ToastFailure): JSX.Element => {
  const palette = usePalette();

  return (
    <>
      <Message
        title={title}
        body={body}
        color={noticeColors({ palette, tone }).title}
        bodyColor={palette.text}
        accessibilityActions={[{ name: "hide", label: "Ocultar" }]}
        onAccessibilityAction={onHide}
      />
      {Option.match(retry, {
        onNone: () => null,
        onSome: (action) => (
          <Link {...action} accessibilityRole="button" maxFontSizeMultiplier={largestToastScale}>
            Reintentar
          </Link>
        ),
      })}
    </>
  );
};

export type ToastUndo = Readonly<{
  id: string;
  title: string;
  testID: string;
  onPress: () => void;
}>;

const Undoable = ({ title, testID, onPress }: ToastUndo): JSX.Element => (
  <>
    <Confirmed
      title={title}
      body={Option.none()}
      accessibilityActions={[{ name: "undo", label: "Deshacer" }]}
      onAccessibilityAction={onPress}
    />
    <Link
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      maxFontSizeMultiplier={largestToastScale}
    >
      Deshacer
    </Link>
  </>
);

type ToastProps = Readonly<{
  undo: Option.Option<ToastUndo>;
  confirmation: Readonly<{
    kind: string;
    count: number;
    title: string;
    body: Option.Option<string>;
  }>;
  failure: Option.Option<ToastFailure>;
  hiddenFailures: number;
}>;

export const Toast = ({ confirmation, undo, failure, hiddenFailures }: ToastProps): JSX.Element => {
  const { kind, count, title, body } = confirmation;
  const palette = usePalette();
  const elapsed = AsyncResult.isSuccess(useAtomValue(confirmationElapsedAtom(`${kind} ${count}`)));
  const confirming = count > 0 && !elapsed;

  if (!confirming && Option.isSome(undo)) {
    return (
      <Slide key={undo.value.id}>
        <Card fill={palette.successSubtle}>
          <Undoable {...undo.value} />
        </Card>
      </Slide>
    );
  }

  if (!confirming && Option.isNone(failure)) return <></>;

  return (
    <Slide key={hiddenFailures}>
      {confirming || Option.isNone(failure) ? (
        <Card fill={palette.successSubtle}>
          <Confirmed title={title} body={body} />
        </Card>
      ) : (
        <SwipedUp key={failure.value.id} onHide={failure.value.onHide}>
          <Card fill={noticeColors({ palette, tone: failure.value.tone }).background}>
            <Failed {...failure.value} />
          </Card>
        </SwipedUp>
      )}
    </Slide>
  );
};
