import type { JSX } from "react";
import { QuickRecordFeature } from "@/features/quick-record/feature";
import { UploadButtonFeature } from "@/features/upload/feature";

export default function RegistrarRoute(): JSX.Element {
  return <QuickRecordFeature action={<UploadButtonFeature />} />;
}
