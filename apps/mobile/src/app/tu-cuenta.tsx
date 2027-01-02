import type { JSX } from "react";
import { AccountFeature, WithdrawalToastFeature } from "@/features/account/feature";
import { ToastHost } from "@/ui/toast-host";

export default function TuCuentaRoute(): JSX.Element {
  return (
    <ToastHost screen="tu-cuenta" toasts={<WithdrawalToastFeature />}>
      <AccountFeature />
    </ToastHost>
  );
}
