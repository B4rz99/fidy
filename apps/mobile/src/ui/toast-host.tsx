import { type JSX, type ReactNode, createContext, useCallback, useContext, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { spacing } from "./tokens";

type Heights = Readonly<Record<string, number>>;

const ToastsHeight = createContext(0);

export const RoomForToast = (): JSX.Element => (
  <View style={{ height: useContext(ToastsHeight) }} />
);

const MeasuredHeader = createContext<(screen: string, height: number) => void>(() => {});

export const ScreenHeader = ({
  screen,
  above,
  children,
}: Readonly<{ screen: string; above: number; children: ReactNode }>): JSX.Element => {
  const measured = useContext(MeasuredHeader);

  return (
    <View onLayout={({ nativeEvent }) => measured(screen, above + nativeEvent.layout.height)}>
      {children}
    </View>
  );
};

export const ToastHost = ({
  screen,
  toasts,
  children,
}: Readonly<{ screen: string; toasts: ReactNode; children: ReactNode }>): JSX.Element => {
  const insets = useSafeAreaInsets();
  const [heights, setHeights] = useState<Heights>({});
  const [toastsHeight, setToastsHeight] = useState(0);

  const measured = useCallback(
    (name: string, height: number) => setHeights((known) => ({ ...known, [name]: height })),
    []
  );

  return (
    <View style={{ flex: 1 }}>
      <ToastsHeight value={toastsHeight}>
        <MeasuredHeader value={measured}>{children}</MeasuredHeader>
      </ToastsHeight>
      <View
        onLayout={({ nativeEvent }) => setToastsHeight(nativeEvent.layout.height)}
        style={{
          position: "absolute",
          top: insets.top + (heights[screen] ?? 0) + spacing.xs,
          left: spacing.sm + spacing.xs,
          right: spacing.sm + spacing.xs,
          gap: spacing.sm,
          pointerEvents: "box-none",
        }}
      >
        {toasts}
      </View>
    </View>
  );
};
