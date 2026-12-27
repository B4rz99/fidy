import { Option } from "effect";
import { type JSX, type ReactNode, useRef } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  View,
} from "react-native";
import Animated, { Easing, FadeIn, Keyframe, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useEntering } from "./entering";
import { screenPadding } from "./brand-screen";
import { Button, Link } from "./button";
import { Cover } from "./cover";
import { type NoticeCopy, NoticeView } from "./notice";
import { Text } from "./text";
import { usePalette } from "./theme";
import { rounded, spacing } from "./tokens";

const fadeDuration = 150;

const popDuration = 200;

const popStartScale = 0.96;

const popCurveStart = 0.23;

const popCurveEnd = 0.32;

const fadeIn = FadeIn.duration(fadeDuration);

const popIn = new Keyframe({
  0: { opacity: 0, transform: [{ scale: popStartScale }] },
  100: {
    opacity: 1,
    transform: [{ scale: 1 }],
    easing: Easing.bezier(popCurveStart, 1, popCurveEnd, 1),
  },
})
  .duration(popDuration)
  .reduceMotion(ReduceMotion.System);

const scrim = "rgba(0, 0, 0, 0.45)";

type PopupProps = Readonly<{
  title: string;
  covered: boolean;
  onClose: () => void;
  children: ReactNode;
}>;

type DialogProps = Omit<PopupProps, "covered"> & Readonly<{ action: ReactNode }>;

const Dialog = ({ title, action, onClose, children }: DialogProps): JSX.Element => {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const scroll = useRef<ScrollViewInstance>(null);

  return (
    <Animated.View
      entering={useEntering(popIn)}
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      style={{
        flexShrink: 1,
        gap: spacing.md,
        marginTop: insets.top + spacing.md,
        marginBottom: insets.bottom + spacing.md,
        padding: screenPadding,
        borderRadius: rounded.card,
        backgroundColor: palette.surface,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
        <Text variant="sectionTitle" tone="primary" accessibilityRole="header" style={{ flex: 1 }}>
          {title}
        </Text>
        {action}
      </View>
      <ScrollView
        ref={scroll}
        onContentSizeChange={() => scroll.current?.flashScrollIndicators()}
        style={{ flexGrow: 0, margin: -spacing.xs }}
        contentContainerStyle={{ padding: spacing.xs }}
        keyboardShouldPersistTaps="handled"
        alwaysBounceVertical={false}
      >
        {children}
      </ScrollView>
    </Animated.View>
  );
};

const DialogWindow = ({
  covered,
  ...dialog
}: PopupProps & Pick<DialogProps, "action">): JSX.Element => (
  <Modal transparent statusBarTranslucent navigationBarTranslucent onRequestClose={dialog.onClose}>
    <Animated.View
      entering={useEntering(fadeIn)}
      style={[StyleSheet.absoluteFill, { backgroundColor: scrim }]}
    />
    <KeyboardAvoidingView
      behavior="padding"
      style={{ flex: 1, justifyContent: "center", paddingHorizontal: screenPadding }}
    >
      <Pressable accessible={false} onPress={dialog.onClose} style={StyleSheet.absoluteFill} />
      <Dialog {...dialog} />
    </KeyboardAvoidingView>
    {Platform.OS === "ios" ? <Cover visible={covered} /> : null}
  </Modal>
);

export const Popup = ({
  onDone,
  ...props
}: PopupProps & Readonly<{ onDone: () => void }>): JSX.Element => (
  <DialogWindow
    {...props}
    action={
      <Link accessibilityRole="button" onPress={onDone}>
        Listo
      </Link>
    }
  />
);

export type ConfirmationFailure = Pick<NoticeCopy, "title" | "body">;

export type ConfirmationProps = Readonly<{
  title: string;
  body: Option.Option<string>;
  accept: string;
  busy: boolean;
  failure: Option.Option<ConfirmationFailure>;
  covered: boolean;
  onAnswer: (accepted: boolean) => void;
}>;

const Answer = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ flexGrow: 1 }}>{children}</View>
);

export const Confirmation = ({
  title,
  body,
  accept,
  busy,
  failure,
  covered,
  onAnswer,
}: ConfirmationProps): JSX.Element => (
  <DialogWindow title={title} covered={covered} action={null} onClose={() => onAnswer(false)}>
    <View style={{ gap: spacing.md }}>
      {Option.match(body, {
        onNone: () => null,
        onSome: (text) => (
          <Text variant="body" tone="primary">
            {text}
          </Text>
        ),
      })}
      {Option.match(failure, {
        onNone: () => null,
        onSome: (failed) => <NoticeView tone="error" {...failed} />,
      })}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
        <Answer>
          <Button kind="outline" label="Cancelar" disabled={busy} onPress={() => onAnswer(false)} />
        </Answer>
        <Answer>
          <Button
            testID="confirm"
            kind="destructive"
            label={accept}
            disabled={busy}
            onPress={() => onAnswer(true)}
          />
        </Answer>
      </View>
    </View>
  </DialogWindow>
);
