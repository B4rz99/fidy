import type { ComponentProps, JSX } from "react";
import { Control } from "./control";
import type { ArrowLeftIcon } from "./icon";
import { usePalette } from "./theme";
import { control, rounded } from "./tokens";

const iconSize = 24;

const unavailableOpacity = 0.45;

export const IconButton = ({
  label,
  icon: Icon,
  disabled,
  ...props
}: Readonly<
  Pick<ComponentProps<typeof Control>, "testID" | "onPress" | "disabled"> & {
    label: string;
    icon: typeof ArrowLeftIcon;
  }
>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      {...props}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      style={({ pressed }) => ({
        width: control.minimumHeight,
        height: control.minimumHeight,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: rounded.full,
        opacity: disabled === true ? unavailableOpacity : 1,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <Icon size={iconSize} color={palette.text} />
    </Control>
  );
};
