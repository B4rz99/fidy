import { Option } from "effect";
import { useIsFocused } from "expo-router";
import { NativeTabs, type NativeTabsProps } from "expo-router/native-tabs";
import { type JSX, useState } from "react";
import { Platform } from "react-native";
import { BudgetToastFeature } from "@/features/budgets/feature";
import { ReviewToastFeature, WaitingCount } from "@/features/needs-review/feature";
import { RecordingToastFeature } from "@/features/quick-record/feature";
import { CorrectionToastFeature } from "@/features/transactions/feature";
import { UploadToastFeature, UploadWindowFeature } from "@/features/upload/feature";
import { observeRoute } from "@/native/app-runtime";
import { routeAt, tabs } from "@/navigation/routes";
import { usePalette } from "@/ui/theme";
import { ToastHost } from "@/ui/toast-host";
import { fontFamily } from "@/ui/tokens";

const segmentOf = (pathname: string): string => (pathname === "/" ? "index" : pathname.slice(1));

const pathnameOf = (segment: string): string => (segment === "index" ? "/" : `/${segment}`);

const Toasts = (): JSX.Element => (
  <>
    <RecordingToastFeature />
    <CorrectionToastFeature />
    <BudgetToastFeature />
    <UploadToastFeature />
    {useIsFocused() ? <ReviewToastFeature /> : null}
  </>
);

export default function TabsLayout(): JSX.Element {
  const palette = usePalette();
  const [screen, setScreen] = useState("index");

  const observeFocus: NonNullable<NativeTabsProps["screenListeners"]> = ({ route }) => ({
    focus: (): void => {
      setScreen(route.name);
      Option.map(routeAt(pathnameOf(route.name)), observeRoute);
    },
  });

  return (
    <ToastHost screen={screen} toasts={<Toasts />}>
      <WaitingCount>
        {(waiting) => (
          <NativeTabs
            tintColor={palette.text}
            labelStyle={{
              fontFamily: fontFamily.regular,
              ...Platform.select({ android: { fontSize: 10 } }),
            }}
            backgroundColor={palette.canvas}
            badgeBackgroundColor={palette.primary}
            badgeTextColor={palette.onPrimary}
            indicatorColor={palette.secondaryPressed}
            labelVisibilityMode="labeled"
            screenListeners={observeFocus}
          >
            {tabs.map((tab) => (
              <NativeTabs.Trigger key={tab.name} name={segmentOf(tab.pathname)}>
                <NativeTabs.Trigger.Label hidden={tab.hiddenLabel}>
                  {tab.label}
                </NativeTabs.Trigger.Label>
                <NativeTabs.Trigger.Icon sf={tab.symbol} md={tab.material} />
                {tab.name === "movimientos" && waiting > 0 ? (
                  <NativeTabs.Trigger.Badge>{String(waiting)}</NativeTabs.Trigger.Badge>
                ) : null}
              </NativeTabs.Trigger>
            ))}
          </NativeTabs>
        )}
      </WaitingCount>
      <UploadWindowFeature />
    </ToastHost>
  );
}
