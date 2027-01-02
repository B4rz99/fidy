import type { JSX } from "react";
import { PrivacyFeature, WithdrawalToastFeature } from "@/features/account/feature";
import { ToastHost } from "@/ui/toast-host";

export default function PrivacidadRoute(): JSX.Element {
  return (
    <ToastHost screen="privacidad" toasts={<WithdrawalToastFeature />}>
      <PrivacyFeature />
    </ToastHost>
  );
}
