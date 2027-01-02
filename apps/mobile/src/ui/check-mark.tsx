import type { JSX } from "react";
import { View } from "react-native";
import { TickIcon } from "./icon";
import { usePalette } from "./theme";

const tickSize = 20;

const size = 24;

const borderWidth = 1.5;

export const checkMarkRadius = 6;

const borderOf = (
  palette: ReturnType<typeof usePalette>,
  { checked, disabled }: Readonly<{ checked: boolean; disabled: boolean }>
): string => {
  if (disabled) return palette.disabledBorder;

  return checked ? palette.primaryBorder : palette.borderControl;
};

const fillOf = (
  palette: ReturnType<typeof usePalette>,
  {
    checked,
    pressed,
    disabled,
  }: Readonly<{ checked: boolean; pressed: boolean; disabled: boolean }>
): string => {
  if (disabled) return palette.disabledFill;

  if (checked) return pressed ? palette.primaryPressed : palette.primary;

  return pressed ? palette.secondaryPressed : palette.surface;
};

export const CheckMark = (
  state: Readonly<{ checked: boolean; pressed: boolean; disabled: boolean }>
): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: checkMarkRadius,
        borderWidth,
        alignItems: "center",
        justifyContent: "center",
        borderColor: borderOf(palette, state),
        backgroundColor: fillOf(palette, state),
      }}
    >
      {state.checked ? (
        <TickIcon
          size={tickSize}
          color={state.disabled ? palette.disabledForeground : palette.onPrimary}
        />
      ) : null}
    </View>
  );
};
