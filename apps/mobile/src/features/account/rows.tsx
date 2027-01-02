import type { JSX, ReactNode } from "react";
import { View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { screenPadding } from "@/ui/brand-screen";
import { CheckMark } from "@/ui/check-mark";
import { Control } from "@/ui/control";
import { ArrowLeftIcon, ArrowRightIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { takeReaderFocus } from "@/ui/reader-focus";
import { RevealingScroll } from "@/ui/revealing-scroll";
import { Text, type TextVariant } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { ScreenHeader } from "@/ui/toast-host";
import { control, rounded, spacing } from "@/ui/tokens";

const iconSize = 24;

const arrowSize = 20;

const rowGap = spacing.sm + spacing.xs;

const rowFixedWidth = 2 * (screenPadding + spacing.md + rowGap) + iconSize;

const wordAndStatusWidth = 180;

export const Page = ({
  id,
  title,
  variant,
  onBack,
  children,
}: Readonly<{
  id: string;
  title: string;
  variant: Extract<TextVariant, "screenTitle" | "sectionTitle">;
  onBack: () => void;
  children: ReactNode;
}>): JSX.Element => {
  const insets = useSafeAreaInsets();

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: usePalette().canvas }}>
      <ScreenHeader screen={id} above={0}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: spacing.sm,
            paddingVertical: spacing.sm,
            paddingLeft: spacing.sm,
            paddingRight: screenPadding,
          }}
        >
          <IconButton testID="back" label="Volver" icon={ArrowLeftIcon} onPress={onBack} />
          <Text
            variant={variant}
            tone="primary"
            accessibilityRole="header"
            onLayout={takeReaderFocus}
            style={{ flex: 1 }}
          >
            {title}
          </Text>
        </View>
      </ScreenHeader>
      <RevealingScroll
        testID={id}
        contentContainerStyle={{
          flexGrow: 1,
          gap: spacing.lg,
          paddingTop: spacing.sm,
          paddingHorizontal: screenPadding,
          paddingBottom: insets.bottom + spacing.lg,
        }}
      >
        {children}
      </RevealingScroll>
    </View>
  );
};

export const Box = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View
    style={{
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: rounded.card,
      backgroundColor: usePalette().surface,
    }}
  >
    {children}
  </View>
);

export const Separator = (): JSX.Element => (
  <View style={{ height: 1, backgroundColor: usePalette().border }} />
);

type RowText = Readonly<{
  icon: typeof ArrowLeftIcon;
  title: string;
  detail: string;
  end: ReactNode;
}>;

const rowLayout = {
  flexDirection: "row",
  alignItems: "center",
  gap: rowGap,
  minHeight: control.recordRowHeight,
  paddingVertical: spacing.sm,
} as const;

const RowContent = ({
  icon: Icon,
  title,
  detail,
  end,
  stacked,
}: RowText & Readonly<{ stacked: boolean }>): JSX.Element => (
  <>
    <Icon size={iconSize} color={usePalette().text} />
    <View style={{ flex: 1 }}>
      <Text variant="label" tone="primary">
        {title}
      </Text>
      {detail === "" ? null : (
        <Text variant="caption" tone="secondary">
          {detail}
        </Text>
      )}
      {stacked ? (
        <View style={{ alignSelf: "flex-start", marginTop: spacing.xs }}>{end}</View>
      ) : null}
    </View>
    {stacked ? null : end}
  </>
);

export const Row = (props: RowText): JSX.Element => {
  const { width, fontScale } = useWindowDimensions();

  return (
    <View accessible style={rowLayout}>
      <RowContent {...props} stacked={width < rowFixedWidth + wordAndStatusWidth * fontScale} />
    </View>
  );
};

export const ActionRow = ({
  testID,
  role,
  busy,
  onPress,
  ...row
}: RowText &
  Readonly<{
    testID: string;
    role: "button" | "link";
    busy: boolean;
    onPress: () => void;
  }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      testID={testID}
      accessibilityRole={role}
      accessibilityState={{ busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => ({
        ...rowLayout,
        marginHorizontal: -spacing.sm,
        paddingHorizontal: spacing.sm,
        borderRadius: rounded.control,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <RowContent {...row} stacked={false} />
    </Control>
  );
};

export const Arrow = (): JSX.Element => (
  <ArrowRightIcon size={arrowSize} color={usePalette().text} />
);

export const Fact = ({ name, value }: Readonly<{ name: string; value: string }>): JSX.Element => (
  <View
    accessible
    style={{
      minHeight: control.recordRowHeight,
      justifyContent: "center",
      paddingVertical: spacing.sm,
    }}
  >
    <Text variant="caption" tone="secondary">
      {name}
    </Text>
    <Text variant="label" tone="primary">
      {value}
    </Text>
  </View>
);

export const Tick = ({
  label,
  checked,
  disabled,
  onChange,
}: Readonly<{
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}>): JSX.Element => (
  <Control
    testID="tick"
    accessibilityRole="checkbox"
    accessibilityState={{ checked, disabled }}
    disabled={disabled}
    onPress={() => onChange(!checked)}
    style={() => ({
      flexDirection: "row",
      alignItems: "center",
      gap: rowGap,
      minHeight: control.minimumHeight,
      borderRadius: rounded.label,
    })}
  >
    {({ pressed }) => (
      <>
        <CheckMark {...{ checked, pressed, disabled }} />
        <Text variant="body" tone={disabled ? "secondary" : "primary"} style={{ flex: 1 }}>
          {label}
        </Text>
      </>
    )}
  </Control>
);
