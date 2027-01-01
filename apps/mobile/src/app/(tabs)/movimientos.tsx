import type { JSX } from "react";
import { HistoryWithReviewsFeature } from "@/features/needs-review/feature";
import { UploadCardsFeature } from "@/features/upload/feature";
import { addedAtom } from "@/features/upload/model";

export default function MovimientosRoute(): JSX.Element {
  return <HistoryWithReviewsFeature notice={<UploadCardsFeature />} noticesAddedAtom={addedAtom} />;
}
