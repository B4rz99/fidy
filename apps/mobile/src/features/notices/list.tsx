import { Option } from "effect";
import type { JSX } from "react";
import { RefreshControl, SectionList, View } from "react-native";
import { OpenRow } from "@/ui/open-row";
import { NotRefreshed } from "@/ui/not-refreshed";
import { LinkedText } from "@/ui/linked-text";
import { linkActions } from "@/ui/links";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { fontFamily, rounded, spacing } from "@/ui/tokens";
import type { NoticeAction, NoticeCard, NoticesView } from "./contract";

const actionLabels: Readonly<Record<NoticeAction, string>> = {
  Review: "Abrir Por revisar",
  GmailGuide: "Ver la guía de Gmail",
  SupportedBanks: "Ver los bancos compatibles",
};

const cardPadding = 12;

const NewLabel = (): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      style={{
        alignSelf: "flex-start",
        marginBottom: spacing.xs,
        paddingHorizontal: spacing.sm,
        borderRadius: rounded.label,
        backgroundColor: palette.successSubtle,
      }}
    >
      <Text
        variant="caption"
        tone="primary"
        style={{ fontFamily: fontFamily.semibold, color: palette.successForeground }}
      >
        Nuevo
      </Text>
    </View>
  );
};

type FollowActions = Readonly<{
  onFollow: (action: NoticeAction) => void;
  onFollowLink: (link: string) => void;
}>;

const Card = ({
  card: { text, time, isNew, action },
  onFollow,
  onFollowLink,
}: Readonly<{ card: NoticeCard }> & FollowActions): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      style={{
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.xs,
        borderRadius: rounded.card,
        backgroundColor: palette.surface,
      }}
    >
      <View
        accessible
        {...linkActions({ text, onFollowLink })}
        style={{ gap: spacing.xs, paddingVertical: cardPadding }}
      >
        {isNew ? <NewLabel /> : null}
        <LinkedText {...{ text, onFollowLink }} />
        <Text variant="caption" tone="secondary">
          {time}
        </Text>
      </View>
      {Option.match(action, {
        onNone: () => null,
        onSome: (chosen) => (
          <View style={{ borderTopWidth: 1, borderColor: palette.border }}>
            <OpenRow
              testID={`follow-${chosen}`}
              label={actionLabels[chosen]}
              onPress={() => onFollow(chosen)}
            />
          </View>
        ),
      })}
    </View>
  );
};

export const NoticeList = ({
  days,
  refreshing,
  refreshFailed,
  onRefresh,
  onFollow,
  onFollowLink,
}: Pick<NoticesView, "days"> &
  FollowActions &
  Readonly<{
    refreshing: boolean;
    refreshFailed: boolean;
    onRefresh: () => void;
  }>): JSX.Element => (
  <SectionList
    testID="notices"
    sections={days.map(({ label, cards }) => ({ label, data: cards }))}
    keyExtractor={({ id }) => id}
    stickySectionHeadersEnabled={false}
    contentInsetAdjustmentBehavior="automatic"
    contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
    refreshControl={
      <RefreshControl refreshing={refreshing && !refreshFailed} onRefresh={onRefresh} />
    }
    ListHeaderComponent={
      refreshFailed ? (
        <View style={{ paddingTop: spacing.md }}>
          <NotRefreshed
            {...{ refreshing }}
            loading="Cargando avisos"
            title="No pudimos actualizar tus avisos."
            onRetry={onRefresh}
          />
        </View>
      ) : undefined
    }
    renderSectionHeader={({ section }) => (
      <Text
        variant="label"
        tone="secondary"
        accessibilityRole="header"
        style={{ paddingTop: spacing.md, paddingBottom: spacing.sm }}
      >
        {section.label}
      </Text>
    )}
    renderItem={({ item }) => <Card card={item} {...{ onFollow, onFollowLink }} />}
    ItemSeparatorComponent={() => <View style={{ height: spacing.sm }} />}
  />
);
