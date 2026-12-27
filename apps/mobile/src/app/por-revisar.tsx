import type { JSX } from "react";
import { NeedsReviewFeature, ReviewToastFeature } from "@/features/needs-review/feature";
import { ToastHost } from "@/ui/toast-host";

export default function PorRevisarRoute(): JSX.Element {
  return (
    <ToastHost screen="por-revisar" toasts={<ReviewToastFeature />}>
      <NeedsReviewFeature />
    </ToastHost>
  );
}
