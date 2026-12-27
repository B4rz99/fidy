import { type JSX, type ReactNode, useState } from "react";
import { TextInput, type TextInputProps, View } from "react-native";
import { focusInput } from "./focus-input";
import { CancelIcon, SearchIcon } from "./icon";
import { IconButton } from "./icon-button";
import { usePalette } from "./theme";
import { control, largestFontScale, rounded, spacing, typography } from "./tokens";

const iconSize = 20;

const focusRing = 2;

const frame = {
  flex: 1,
  flexDirection: "row",
  alignItems: "center",
  gap: spacing.sm,
  minHeight: control.minimumHeight + 2,
  paddingLeft: spacing.sm + spacing.xs,
  borderRadius: rounded.control,
  borderWidth: 1,
  outlineStyle: "solid",
  outlineOffset: focusRing,
} as const;

const textStyle = {
  flex: 1,
  paddingVertical: spacing.sm,
  fontFamily: typography.body.fontFamily,
  fontSize: typography.body.fontSize,
} as const;

export const SearchField = ({
  label,
  text,
  wantsFocus,
  mark,
  onSearch,
  onClear,
  onFocusChange,
  ...input
}: Pick<TextInputProps, "testID" | "placeholder" | "maxLength"> &
  Readonly<{
    label: string;
    text: string;
    wantsFocus: boolean;
    mark: ReactNode;
    onSearch: (text: string) => void;
    onClear: () => void;
    onFocusChange: (focused: boolean) => void;
  }>): JSX.Element => {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);

  const changeFocus = (next: boolean) => (): void => {
    setFocused(next);
    onFocusChange(next);
  };

  return (
    <View
      style={{
        borderColor: palette.borderControl,
        outlineColor: palette.focus,
        outlineWidth: focused ? focusRing : 0,
        backgroundColor: palette.surface,
        ...frame,
        paddingRight: text === "" ? frame.paddingLeft : 0,
      }}
    >
      <View style={{ width: iconSize, height: iconSize }}>
        {mark ?? <SearchIcon size={iconSize} color={palette.text} />}
      </View>
      <TextInput
        {...input}
        accessibilityLabel={label}
        ref={wantsFocus ? focusInput : null}
        autoCorrect={false}
        placeholderTextColor={palette.textSecondary}
        returnKeyType="search"
        selectionColor={palette.primaryPressed}
        value={text}
        onChangeText={onSearch}
        maxFontSizeMultiplier={largestFontScale.body}
        onFocus={changeFocus(true)}
        onBlur={changeFocus(false)}
        style={[textStyle, { color: palette.text }]}
      />
      {text === "" ? null : (
        <IconButton label="Borrar búsqueda" icon={CancelIcon} onPress={onClear} />
      )}
    </View>
  );
};
