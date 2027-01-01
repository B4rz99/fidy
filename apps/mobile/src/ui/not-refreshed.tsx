import type { JSX } from "react";
import { ActivityIndicator } from "react-native";
import { AnnouncedOnIos } from "./announced-on-ios";
import { Retry } from "./retry";
import { usePalette } from "./theme";

export const NotRefreshed = ({
  refreshing,
  loading,
  ...failure
}: Readonly<{
  refreshing: boolean;
  loading: string;
  title: string;
  onRetry: () => void;
}>): JSX.Element => {
  const palette = usePalette();

  return refreshing ? (
    <AnnouncedOnIos
      message={loading}
      accessible
      accessibilityLabel={loading}
      accessibilityLiveRegion="polite"
    >
      <ActivityIndicator color={palette.text} />
    </AnnouncedOnIos>
  ) : (
    <Retry {...failure} />
  );
};
