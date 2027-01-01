import { Option } from "effect";
import { type ComponentProps, type JSX, type ReactNode, useRef } from "react";
import {
  FlatList,
  type FlatListProps,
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
import { AnnouncedOnIos } from "./announced-on-ios";
import { useEntering } from "./entering";
import { screenPadding } from "./brand-screen";
import { Button, Link } from "./button";
import { Cover } from "./cover";
import { type NoticeCopy, NoticeView } from "./notice";
import { Text } from "./text";
import { usePalette } from "./theme";
import { fontFamily, rounded, spacing } from "./tokens";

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

type DialogProps = Omit<PopupProps, "covered"> &
  Readonly<{ warning: Option.Option<string>; action: ReactNode; footer: ReactNode }>;

const bodyStyle = { flexGrow: 0, margin: -spacing.xs };

const bodyContentStyle = { padding: spacing.xs };

export const PopupBody = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => {
  const scroll = useRef<ScrollViewInstance>(null);

  return (
    <ScrollView
      ref={scroll}
      onContentSizeChange={() => scroll.current?.flashScrollIndicators()}
      style={bodyStyle}
      contentContainerStyle={bodyContentStyle}
      keyboardShouldPersistTaps="handled"
      alwaysBounceVertical={false}
    >
      {children}
    </ScrollView>
  );
};

export const PopupList = <Item,>(
  props: Readonly<
    Pick<
      FlatListProps<Item>,
      "data" | "keyExtractor" | "renderItem" | "onEndReached" | "ListFooterComponent"
    >
  >
): JSX.Element => (
  <FlatList
    {...props}
    style={bodyStyle}
    contentContainerStyle={bodyContentStyle}
    alwaysBounceVertical={false}
  />
);

const Dialog = ({
  title,
  warning,
  action,
  footer,
  onClose,
  children,
}: DialogProps): JSX.Element => {
  const palette = usePalette();
  const insets = useSafeAreaInsets();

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
        <View style={{ flex: 1 }}>
          <Text variant="sectionTitle" tone="primary" accessibilityRole="header">
            {title}
          </Text>
          {Option.match(warning, {
            onNone: () => null,
            onSome: (text) => (
              <AnnouncedOnIos message={text}>
                <Text
                  variant="label"
                  tone="primary"
                  accessibilityLiveRegion="polite"
                  style={{ color: palette.errorForeground, fontFamily: fontFamily.regular }}
                >
                  {text}
                </Text>
              </AnnouncedOnIos>
            ),
          })}
        </View>
        {action}
      </View>
      {children}
      {footer}
    </Animated.View>
  );
};

type Leaving = Readonly<{ onGone: Option.Option<() => void> }>;

const DialogWindow = ({
  covered,
  onGone,
  ...dialog
}: PopupProps & Pick<DialogProps, "warning" | "action" | "footer"> & Leaving): JSX.Element => (
  <Modal
    transparent
    statusBarTranslucent
    navigationBarTranslucent
    visible={Option.isNone(onGone)}
    onDismiss={Option.getOrUndefined(onGone)}
    onRequestClose={dialog.onClose}
  >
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

type DoneProps = PopupProps & Readonly<{ onDone: () => void }>;

export const ActionPopup = ({
  done,
  onDone,
  ...props
}: DoneProps &
  Pick<DialogProps, "warning" | "footer"> &
  Leaving &
  Readonly<{ done: "Listo" | "Cancelar" | "Cerrar" }>): JSX.Element => (
  <DialogWindow
    {...props}
    action={
      <Link accessibilityRole="button" onPress={onDone}>
        {done}
      </Link>
    }
  />
);

export const Popup = ({ children, ...props }: DoneProps): JSX.Element => (
  <ActionPopup {...props} warning={Option.none()} done="Listo" footer={null} onGone={Option.none()}>
    <PopupBody>{children}</PopupBody>
  </ActionPopup>
);

export const Window = ({
  children,
  ...props
}: PopupProps &
  Pick<ComponentProps<typeof ActionPopup>, "done"> &
  Pick<DialogProps, "warning">): JSX.Element => (
  <ActionPopup {...props} onDone={props.onClose} footer={null} onGone={Option.none()}>
    <PopupBody>
      <View style={{ gap: spacing.md }}>{children}</View>
    </PopupBody>
  </ActionPopup>
);

export type ConfirmationFailure = Pick<NoticeCopy, "title" | "body">;

export type ConfirmationProps = Readonly<{
  title: string;
  body: Option.Option<string>;
  accept: string;
  kind: "primary" | "destructive";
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
  kind,
  busy,
  failure,
  covered,
  onAnswer,
}: ConfirmationProps): JSX.Element => (
  <DialogWindow
    title={title}
    warning={Option.none()}
    covered={covered}
    action={null}
    footer={null}
    onGone={Option.none()}
    onClose={() => onAnswer(false)}
  >
    <PopupBody>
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
            <Button
              kind="outline"
              label="Cancelar"
              disabled={busy}
              onPress={() => onAnswer(false)}
            />
          </Answer>
          <Answer>
            <Button
              testID="confirm"
              kind={kind}
              label={accept}
              disabled={busy}
              aria-busy={busy}
              onPress={() => onAnswer(true)}
            />
          </Answer>
        </View>
      </View>
    </PopupBody>
  </DialogWindow>
);
