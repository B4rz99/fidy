import { type JSX, type Ref, useState } from "react";
import { TextInput, type TextInputInstance, View, useWindowDimensions } from "react-native";
import { Control } from "@/ui/control";
import { ArrowUpIcon } from "@/ui/icon";
import { usePalette } from "@/ui/theme";
import { control, focusRing, largestFontScale, rounded, spacing, typography } from "@/ui/tokens";
import { maximumMessageLength } from "./model";

const barHeight = 52;

const barRadius = 26;

const inputPadding = 9;

const tallestInput = 114;

const sendIcon = 24;

const barPadding = 3;

const barStyle = {
  flexDirection: "row",
  alignItems: "flex-end",
  gap: spacing.sm,
  minHeight: barHeight,
  padding: barPadding,
  paddingLeft: spacing.md,
  borderWidth: 1,
  borderRadius: barRadius,
  outlineStyle: "solid",
  outlineOffset: 1,
} as const;

const inputStyle = {
  flex: 1,
  minHeight: control.minimumHeight,
  paddingVertical: inputPadding,
  paddingHorizontal: 0,
  fontFamily: typography.body.fontFamily,
  fontSize: typography.body.fontSize,
  textAlignVertical: "center",
} as const;

const SendButton = ({
  enabled,
  onPress,
}: Readonly<{ enabled: boolean; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();
  const fill = enabled ? palette.primary : palette.secondaryPressed;

  return (
    <Control
      testID="send-message"
      accessibilityRole="button"
      accessibilityLabel="Enviar"
      accessibilityState={{ disabled: !enabled }}
      disabled={!enabled}
      onPress={onPress}
      style={({ pressed }) => ({
        width: control.minimumHeight,
        height: control.minimumHeight,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: rounded.full,
        borderWidth: 1,
        borderColor: enabled ? palette.primaryBorder : "transparent",
        backgroundColor: pressed ? palette.primaryPressed : fill,
      })}
    >
      <ArrowUpIcon size={sendIcon} color={enabled ? palette.onPrimary : palette.textSecondary} />
    </Control>
  );
};

export const Composer = ({
  ref,
  draft,
  canSend,
  onWrite,
  onSend,
}: Readonly<{
  ref: Ref<TextInputInstance>;
  draft: string;
  canSend: boolean;
  onWrite: (text: string) => void;
  onSend: () => void;
}>): JSX.Element => {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);
  const { fontScale } = useWindowDimensions();

  const oneLine =
    typography.body.lineHeight * Math.min(fontScale, largestFontScale.body) + 2 * inputPadding;

  return (
    <View style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.sm }}>
      <View
        style={{
          ...barStyle,
          borderColor: palette.borderControl,
          backgroundColor: palette.surface,
          outlineColor: palette.focus,
          outlineWidth: focused ? focusRing : 0,
        }}
      >
        <TextInput
          ref={ref}
          testID="message"
          accessibilityLabel="Mensaje para Fidy"
          placeholder="Escríbele a Fidy"
          placeholderTextColor={palette.textSecondary}
          selectionColor={palette.primaryPressed}
          multiline
          maxLength={maximumMessageLength}
          maxFontSizeMultiplier={largestFontScale.body}
          value={draft}
          onChangeText={onWrite}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={[
            inputStyle,
            { color: palette.text, maxHeight: draft === "" ? oneLine : tallestInput },
          ]}
        />
        <SendButton enabled={canSend} onPress={onSend} />
      </View>
    </View>
  );
};
