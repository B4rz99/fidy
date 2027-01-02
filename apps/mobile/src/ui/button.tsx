import type { ComponentProps, JSX } from "react";
import type { TextProps } from "react-native";
import { Control } from "./control";
import { Text } from "./text";
import { usePalette } from "./theme";
import { control, largestFontScale, rounded, spacing } from "./tokens";

export const pressedOpacity = 0.6;

const destructivePressedOpacity = 0.8;

const linkHitSlop = {
  top: spacing.sm + spacing.xs,
  bottom: spacing.sm + spacing.xs,
  left: spacing.sm,
  right: spacing.sm,
} as const;

type ButtonKind = "primary" | "outline" | "destructive" | "destructiveOutline";

const buttonFill = (
  palette: ReturnType<typeof usePalette>,
  kind: ButtonKind,
  pressed: boolean
): string => {
  if (kind === "primary") return pressed ? palette.primaryPressed : palette.primary;

  if (kind === "destructive") return palette.error;

  return pressed ? palette.secondaryPressed : "transparent";
};

const buttonBorder = (
  palette: ReturnType<typeof usePalette>,
  kind: ButtonKind,
  pressed: boolean
): string => {
  if (kind === "outline") return palette.borderControl;

  if (kind === "destructiveOutline") return palette.errorForeground;

  if (kind === "destructive") return palette.error;

  return pressed ? palette.primaryPressedBorder : palette.primaryBorder;
};

const labelColor = (palette: ReturnType<typeof usePalette>, kind: ButtonKind): string =>
  ({
    primary: palette.onPrimary,
    outline: palette.text,
    destructive: palette.onPastel,
    destructiveOutline: palette.errorForeground,
  })[kind];

export const Button = ({
  label,
  kind,
  disabled,
  ...props
}: Readonly<
  { label: string; kind: ButtonKind } & Pick<
    ComponentProps<typeof Control>,
    "testID" | "onPress" | "onLayout" | "disabled" | "aria-busy"
  >
>): JSX.Element => {
  const palette = usePalette();
  const isDisabled = disabled === true;

  return (
    <Control
      {...props}
      accessibilityRole="button"
      accessibilityState={{ disabled: isDisabled }}
      disabled={disabled}
      style={({ pressed }) => ({
        minHeight: control.minimumHeight + spacing.xs,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.sm,
        borderRadius: rounded.control,
        borderWidth: 1,
        borderColor: isDisabled ? palette.disabledBorder : buttonBorder(palette, kind, pressed),
        backgroundColor: isDisabled ? palette.disabledFill : buttonFill(palette, kind, pressed),
        opacity: pressed && kind === "destructive" ? destructivePressedOpacity : 1,
      })}
    >
      <Text
        variant="label"
        tone="primary"
        style={{
          textAlign: "center",
          color: isDisabled ? palette.disabledForeground : labelColor(palette, kind),
        }}
      >
        {label}
      </Text>
    </Control>
  );
};

export const Link = ({
  children,
  maxFontSizeMultiplier = largestFontScale.label,
  ...props
}: Readonly<
  Omit<ComponentProps<typeof Control>, "style" | "hitSlop" | "accessibilityRole"> &
    Pick<TextProps, "maxFontSizeMultiplier"> & {
      children: string;
      accessibilityRole: "link" | "button";
    }
>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      {...props}
      accessibilityState={{ disabled: props.disabled === true }}
      hitSlop={linkHitSlop}
      style={({ pressed }) => ({ justifyContent: "center", opacity: pressed ? pressedOpacity : 1 })}
    >
      <Text
        variant="label"
        tone="primary"
        maxFontSizeMultiplier={maxFontSizeMultiplier}
        style={[
          { textAlign: "center", textDecorationLine: "underline" },
          props.disabled === true ? { color: palette.disabledForeground } : null,
        ]}
      >
        {children}
      </Text>
    </Control>
  );
};

export const QuietDanger = ({
  label,
  ...props
}: Readonly<
  Pick<ComponentProps<typeof Control>, "testID" | "onPress"> & { label: string }
>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      {...props}
      accessibilityRole="button"
      style={({ pressed }) => ({
        minHeight: control.minimumHeight,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <Text variant="label" tone="primary" style={{ color: palette.errorForeground }}>
        {label}
      </Text>
    </Control>
  );
};
