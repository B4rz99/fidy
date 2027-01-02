import type { JSX } from "react";
import { EraseFeature, WithdrawalToastFeature } from "@/features/account/feature";
import { ToastHost } from "@/ui/toast-host";

export default function EliminarCuentaRoute(): JSX.Element {
  return (
    <ToastHost screen="eliminar-cuenta" toasts={<WithdrawalToastFeature />}>
      <EraseFeature />
    </ToastHost>
  );
}
