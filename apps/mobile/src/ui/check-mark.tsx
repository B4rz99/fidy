import type { JSX } from "react";
import { View } from "react-native";
import { TickIcon } from "./icon";
import { usePalette } from "./theme";

const tickSize = 20;

const size = 24;

const borderWidth = 1.5;

export const checkMarkRadius = 6;

const fillOf = (
  palette: ReturnType<typeof usePalette>,
  { checked, pressed }: Readonly<{ checked: boolean; pressed: boolean }>
): string => {
  if (checked) return pressed ? palette.primaryPressed : palette.primary;

  return pressed ? palette.secondaryPressed : palette.surface;
};

export const CheckMark = (state: Readonly<{ checked: boolean; pressed: boolean }>): JSX.Element => {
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
        borderColor: state.checked ? palette.primaryBorder : palette.borderControl,
        backgroundColor: fillOf(palette, state),
      }}
    >
      {state.checked ? <TickIcon size={tickSize} color={palette.onPrimary} /> : null}
    </View>
  );
};
