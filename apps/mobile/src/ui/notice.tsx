import type { JSX } from "react";
import { AnnouncedOnIos } from "./announced-on-ios";
import { Text } from "./text";
import { type NoticeTone, noticeColors } from "./notice-colors";
import { usePalette } from "./theme";
import { rounded, spacing } from "./tokens";

export type NoticeCopy = Readonly<{ tone: NoticeTone; title: string; body: string }>;

export const NoticeView = ({ tone, title, body }: NoticeCopy): JSX.Element => {
  const colors = noticeColors({ palette: usePalette(), tone });

  return (
    <AnnouncedOnIos
      message={`${title}. ${body}`}
      testID="notice"
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={{
        gap: spacing.xs,
        padding: spacing.md,
        borderRadius: rounded.control,
        backgroundColor: colors.background,
      }}
    >
      <Text variant="label" tone="primary" style={{ color: colors.title }}>
        {title}
      </Text>
      <Text variant="body" tone="primary">
        {body}
      </Text>
    </AnnouncedOnIos>
  );
};
