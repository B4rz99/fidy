import { type JSX, useState } from "react";
import { TextInput, View } from "react-native";
import { focusInput } from "./focus-input";
import { usePalette } from "./theme";
import { largestFontScale, rounded, spacing, typography } from "./tokens";

const focusRing = 2;

const fieldPadding = 11;

export const TextField = ({
  label,
  initial,
  lines,
  maxLength,
  onChange,
}: Readonly<{
  label: string;
  initial: string;
  lines: number;
  maxLength: number;
  onChange: (text: string) => void;
}>): JSX.Element => {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);

  return (
    <View
      collapsable={false}
      style={{
        borderRadius: rounded.control,
        outlineColor: palette.focus,
        outlineStyle: "solid",
        outlineWidth: focused ? focusRing : 0,
        outlineOffset: focusRing,
      }}
    >
      <TextInput
        accessibilityLabel={label}
        ref={focusInput}
        multiline
        defaultValue={initial}
        maxLength={maxLength}
        maxFontSizeMultiplier={largestFontScale.body}
        submitBehavior={lines === 1 ? "blurAndSubmit" : "newline"}
        returnKeyType={lines === 1 ? "done" : "default"}
        selectionColor={palette.primaryPressed}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={{
          minHeight: lines * typography.body.lineHeight + 2 * (fieldPadding + 1),
          paddingVertical: fieldPadding,
          paddingHorizontal: spacing.md,
          borderRadius: rounded.control,
          borderWidth: 1,
          borderColor: palette.borderControl,
          backgroundColor: palette.canvas,
          color: palette.text,
          fontFamily: typography.body.fontFamily,
          fontSize: typography.body.fontSize,
          textAlignVertical: "top",
        }}
      />
    </View>
  );
};
