import type { JSX } from "react";
import { View, type ViewProps } from "react-native";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";

export const AnnouncedLatest = ({
  isLatest,
  message,
  ...props
}: Readonly<Omit<ViewProps, "ref"> & { isLatest: boolean; message: string }>): JSX.Element =>
  isLatest ? (
    <AnnouncedOnIos {...props} message={message} accessibilityLiveRegion="polite" />
  ) : (
    <View {...props} />
  );
