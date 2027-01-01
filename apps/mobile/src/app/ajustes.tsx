import type { JSX } from "react";
import { SettingsFeature, WithdrawalToastFeature } from "@/features/account/feature";
import { ToastHost } from "@/ui/toast-host";

export default function AjustesRoute(): JSX.Element {
  return (
    <ToastHost screen="settings" toasts={<WithdrawalToastFeature />}>
      <SettingsFeature />
    </ToastHost>
  );
}
