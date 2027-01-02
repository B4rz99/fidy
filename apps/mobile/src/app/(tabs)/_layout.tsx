import { Option } from "effect";
import { useIsFocused, usePathname } from "expo-router";
import { NativeTabs, type NativeTabsProps } from "expo-router/native-tabs";
import { type JSX, useState } from "react";
import { Platform } from "react-native";
import { WithdrawalToastFeature } from "@/features/account/feature";
import { AssistantToastFeature } from "@/features/assistant/feature";
import { BudgetToastFeature } from "@/features/budgets/feature";
import { ReviewToastFeature, WaitingCount } from "@/features/needs-review/feature";
import { UnseenNotices } from "@/features/notices/feature";
import { RecordingToastFeature } from "@/features/quick-record/feature";
import { RecurringToastFeature } from "@/features/recurring/feature";
import { CorrectionToastFeature } from "@/features/transactions/feature";
import { UploadToastFeature, UploadWindowFeature } from "@/features/upload/feature";
import { observeRoute } from "@/native/app-runtime";
import { Recurrentes, type Tab, routeAt, routeHref, tabs } from "@/navigation/routes";
import { usePalette } from "@/ui/theme";
import { ToastHost } from "@/ui/toast-host";
import { fontFamily, iosTabBadge } from "@/ui/tokens";

const segmentOf = (pathname: string): string => (pathname === "/" ? "index" : pathname.slice(1));

const pathnameOf = (segment: string): string => (segment === "index" ? "/" : `/${segment}`);

const nestedTab = "presupuestos";

const recurringPath = routeHref(Recurrentes.make({}));

const Toasts = (): JSX.Element => (
  <>
    <RecordingToastFeature />
    <CorrectionToastFeature />
    <BudgetToastFeature />
    <RecurringToastFeature />
    <UploadToastFeature />
    <AssistantToastFeature />
    <WithdrawalToastFeature />
    {useIsFocused() ? <ReviewToastFeature /> : null}
  </>
);

const badgeOf = (
  tab: Tab["name"],
  counts: Readonly<Partial<Record<Tab["name"], number>>>
): Option.Option<JSX.Element> =>
  Option.fromUndefinedOr(counts[tab]).pipe(
    Option.filter((count) => count > 0),
    Option.map((count) => (
      <NativeTabs.Trigger.Badge key={tab}>{String(count)}</NativeTabs.Trigger.Badge>
    ))
  );

export default function TabsLayout(): JSX.Element {
  const palette = usePalette();
  const [focused, setFocused] = useState("index");
  const screen = usePathname() === recurringPath ? "recurrentes" : focused;

  const observeFocus: NonNullable<NativeTabsProps["screenListeners"]> = ({ route }) => ({
    focus: (): void => {
      setFocused(route.name);

      if (route.name !== nestedTab) {
        Option.map(routeAt(pathnameOf(route.name)), observeRoute);
      }
    },
  });

  return (
    <ToastHost screen={screen} toasts={<Toasts />}>
      <WaitingCount>
        {(waiting) => (
          <UnseenNotices>
            {(unseen) => (
              <NativeTabs
                tintColor={palette.text}
                labelStyle={{
                  fontFamily: fontFamily.regular,
                  ...Platform.select({ android: { fontSize: 10 } }),
                }}
                backgroundColor={palette.canvas}
                badgeBackgroundColor={Platform.select({
                  ios: iosTabBadge,
                  default: palette.primary,
                })}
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
                    {Option.getOrNull(
                      badgeOf(tab.name, { movimientos: waiting, asistente: unseen })
                    )}
                  </NativeTabs.Trigger>
                ))}
              </NativeTabs>
            )}
          </UnseenNotices>
        )}
      </WaitingCount>
      <UploadWindowFeature />
    </ToastHost>
  );
}
