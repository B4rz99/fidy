import type { HostedAgentSessionId } from "@fidy/server/client";
import { Option } from "effect";
import { type JSX, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, SectionList, View } from "react-native";
import Swipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { Confirmation } from "@/ui/popup";
import { Control } from "@/ui/control";
import { NotRefreshed } from "@/ui/not-refreshed";
import { Retry } from "@/ui/retry";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { focusRing, fontFamily, spacing } from "@/ui/tokens";
import type { AssistantState, AssistantView, ConversationRow } from "./contract";

const deleteWidth = 96;

const rowHeight = 64;

const rowPadding = 12;

const ringInside = { outlineOffset: -focusRing } as const;

export type ConversationActions = Readonly<{
  onOpen: (id: HostedAgentSessionId) => void;
  onAskToForget: (id: HostedAgentSessionId) => void;
}>;

const DeleteButton = ({
  title,
  isRevealed,
  onPress,
}: Readonly<{ title: string; isRevealed: boolean; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      testID="delete-conversation"
      accessible={isRevealed}
      accessibilityElementsHidden={!isRevealed}
      importantForAccessibility={isRevealed ? "auto" : "no-hide-descendants"}
      focusable={isRevealed}
      accessibilityRole="button"
      accessibilityLabel={`Eliminar ${title}`}
      onPress={onPress}
      style={({ pressed }) => ({
        ...ringInside,
        minWidth: deleteWidth,
        paddingHorizontal: spacing.md,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? palette.secondaryPressed : palette.errorSubtle,
      })}
    >
      <Text variant="label" tone="primary" style={{ color: palette.errorForeground }}>
        Eliminar
      </Text>
    </Control>
  );
};

const Detail = ({
  text,
  tone,
}: Pick<ConversationRow, "tone"> & Readonly<{ text: string }>): JSX.Element => {
  const { errorForeground, warningForeground } = usePalette();

  return (
    <Text
      variant="caption"
      tone="secondary"
      numberOfLines={tone === "Quiet" ? 1 : 2}
      style={
        tone === "Quiet"
          ? null
          : {
              fontFamily: fontFamily.semibold,
              color: tone === "Error" ? errorForeground : warningForeground,
            }
      }
    >
      {text}
    </Text>
  );
};

export const SwipedConversation = ({
  conversation: { id, title, detail, tone },
  onOpen,
  onAskToForget,
}: ConversationActions & Readonly<{ conversation: ConversationRow }>): JSX.Element => {
  const palette = usePalette();
  const swiped = useRef<SwipeableMethods>(null);
  const [isRevealed, setIsRevealed] = useState(false);

  const ask = (): void => {
    swiped.current?.close();
    onAskToForget(id);
  };

  return (
    <Swipeable
      ref={swiped}
      containerStyle={{ marginHorizontal: -spacing.sm }}
      friction={1}
      overshootRight={false}
      onSwipeableWillOpen={() => setIsRevealed(true)}
      onSwipeableClose={() => setIsRevealed(false)}
      renderRightActions={() => <DeleteButton {...{ title, isRevealed }} onPress={ask} />}
    >
      <Control
        testID="conversation"
        accessibilityRole="button"
        accessibilityActions={[{ name: "delete", label: "Eliminar" }]}
        onAccessibilityAction={ask}
        onPress={() => onOpen(id)}
        style={({ pressed }) => ({
          ...ringInside,
          paddingHorizontal: spacing.sm,
          backgroundColor: pressed ? palette.secondaryPressed : palette.canvas,
        })}
      >
        <View
          style={{
            minHeight: rowHeight,
            justifyContent: "center",
            gap: 2,
            paddingVertical: rowPadding,
          }}
        >
          <Text variant="label" tone="primary" numberOfLines={1}>
            {title}
          </Text>
          {Option.match(detail, {
            onNone: () => null,
            onSome: (text) => <Detail {...{ text, tone }} />,
          })}
        </View>
      </Control>
      <View style={{ paddingHorizontal: spacing.sm, backgroundColor: palette.canvas }}>
        <View style={{ height: 1, backgroundColor: palette.border }} />
      </View>
    </Swipeable>
  );
};

export const LoadingConversations = (): JSX.Element => (
  <ActivityIndicator accessibilityLabel="Cargando conversaciones" color={usePalette().text} />
);

type Retrying = Readonly<{ onRetry: () => void }>;

export const NotRead = ({ onRetry }: Retrying): JSX.Element => (
  <Retry title="No pudimos cargar tus conversaciones." onRetry={onRetry} />
);

export const NotRefreshedConversations = (
  props: Retrying & Readonly<{ refreshing: boolean }>
): JSX.Element => (
  <NotRefreshed
    {...props}
    loading="Cargando conversaciones"
    title="No pudimos actualizar tus conversaciones."
  />
);

export const GroupTitle = ({ children }: Readonly<{ children: string }>): JSX.Element => (
  <Text
    variant="label"
    tone="secondary"
    accessibilityRole="header"
    style={{ paddingTop: spacing.md }}
  >
    {children}
  </Text>
);

export const AllConversations = ({
  days,
  state: { more, moreFailed, refreshFailed },
  refreshing,
  onRefresh,
  onLoadMore,
  ...actions
}: ConversationActions &
  Pick<AssistantView, "days"> &
  Readonly<{
    state: Pick<AssistantState, "more" | "moreFailed" | "refreshFailed">;
    refreshing: boolean;
    onRefresh: () => void;
    onLoadMore: () => void;
  }>): JSX.Element => {
  const waiting = more ? <LoadingConversations /> : null;

  return (
    <SectionList
      testID="conversations"
      sections={days.map(({ label, conversations }) => ({ label, data: conversations }))}
      keyExtractor={({ id }) => id}
      stickySectionHeadersEnabled={false}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
      refreshControl={
        <RefreshControl refreshing={refreshing && !refreshFailed} onRefresh={onRefresh} />
      }
      onEndReached={onLoadMore}
      renderSectionHeader={({ section }) => <GroupTitle>{section.label}</GroupTitle>}
      renderItem={({ item }) => <SwipedConversation conversation={item} {...actions} />}
      ListHeaderComponent={
        refreshFailed ? (
          <NotRefreshedConversations {...{ refreshing }} onRetry={onRefresh} />
        ) : undefined
      }
      ListFooterComponent={
        <View style={{ paddingTop: spacing.md }}>
          {moreFailed ? (
            <Retry title="No pudimos cargar más conversaciones." onRetry={onLoadMore} />
          ) : (
            waiting
          )}
        </View>
      }
    />
  );
};

export const ForgetWindow = ({
  covered,
  onAnswer,
}: Readonly<{ covered: boolean; onAnswer: (accepted: boolean) => void }>): JSX.Element => (
  <Confirmation
    title="¿Eliminar esta conversación?"
    body={Option.some(
      "No se puede recuperar. Los movimientos que registraste en ella se conservan."
    )}
    accept="Eliminar"
    kind="destructive"
    busy={false}
    failure={Option.none()}
    covered={covered}
    onAnswer={onAnswer}
  />
);
