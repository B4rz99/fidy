import { Array as Arr, Option } from "effect";
import { type JSX, type Ref, useState } from "react";
import { ActivityIndicator, FlatList, type FlatListInstance, View } from "react-native";
import { Control } from "@/ui/control";
import { ArrowDownIcon } from "@/ui/icon";
import { Retry } from "@/ui/retry";
import { usePalette } from "@/ui/theme";
import { control, rounded, spacing } from "@/ui/tokens";
import type { AssistantState, AssistantView, OpenedConversation, TurnView } from "./contract";
import { LimitNotice } from "./start";
import { Turn, type TurnActions } from "./turn";

const nearLatest = 24;

const iconSize = 24;

const ToLatest = ({ onPress }: Readonly<{ onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      testID="latest-message"
      accessibilityRole="button"
      accessibilityLabel="Ir al último mensaje"
      onPress={onPress}
      style={({ pressed }) => ({
        position: "absolute",
        right: spacing.md,
        bottom: spacing.sm,
        width: control.minimumHeight,
        height: control.minimumHeight,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: rounded.full,
        backgroundColor: pressed ? palette.secondaryPressed : palette.raised,
        boxShadow: "0 4px 16px rgba(0, 0, 0, 0.2)",
      })}
    >
      <ArrowDownIcon size={iconSize} color={palette.text} />
    </Control>
  );
};

const Earlier = ({
  earlier,
  earlierFailed,
  onLoadMore,
}: Pick<OpenedConversation, "earlier" | "earlierFailed"> &
  Readonly<{ onLoadMore: () => void }>): JSX.Element => {
  const { text } = usePalette();

  if (earlierFailed) {
    return <Retry title="No pudimos cargar los mensajes anteriores." onRetry={onLoadMore} />;
  }

  return earlier ? (
    <ActivityIndicator accessibilityLabel="Cargando mensajes anteriores" color={text} />
  ) : (
    <></>
  );
};

const contentStyle = {
  flexGrow: 1,
  justifyContent: "flex-end",
  gap: spacing.md,
  paddingHorizontal: spacing.md,
  paddingVertical: spacing.sm,
} as const;

type MessagesProps = TurnActions &
  Pick<AssistantView, "turns" | "canRetry"> &
  Readonly<{
    ref: Ref<FlatListInstance>;
    conversation: OpenedConversation;
    limited: AssistantState["limited"];
    onToLatest: () => void;
    onLoadMore: () => void;
  }>;

const Messages = ({
  ref,
  conversation: { earlier, earlierFailed },
  turns,
  canRetry,
  limited,
  onToLatest,
  onLoadMore,
  ...actions
}: MessagesProps): JSX.Element => {
  const [away, setAway] = useState(false);
  const latest = Option.map(Arr.last(turns), ({ key }) => key);

  return (
    <View style={{ flex: 1 }}>
      <FlatList<TurnView>
        ref={ref}
        testID="chat"
        inverted
        data={Arr.reverse(turns)}
        keyExtractor={({ key }) => key}
        renderItem={({ item }) => (
          <Turn
            turn={item}
            isLatest={Option.contains(latest, item.key)}
            canRetry={canRetry}
            {...actions}
          />
        )}
        ListHeaderComponent={Option.match(limited, {
          onNone: () => undefined,
          onSome: (kind) => <LimitNotice limited={kind} />,
        })}
        ListFooterComponent={<Earlier {...{ earlier, earlierFailed, onLoadMore }} />}
        onEndReached={onLoadMore}
        onScroll={({ nativeEvent }) => setAway(nativeEvent.contentOffset.y > nearLatest)}
        maintainVisibleContentPosition={{
          minIndexForVisible: 0,
          autoscrollToTopThreshold: nearLatest,
        }}
        contentInsetAdjustmentBehavior="never"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={contentStyle}
      />
      {away ? <ToLatest onPress={onToLatest} /> : null}
    </View>
  );
};

export const Chat = ({
  onRefresh,
  ...messages
}: MessagesProps & Readonly<{ onRefresh: () => void }>): JSX.Element => {
  const { text } = usePalette();
  const { loading } = messages.conversation;

  if (loading === "Ready") return <Messages {...messages} />;

  return (
    <View style={{ flex: 1, padding: spacing.md }}>
      {loading === "Failed" ? (
        <Retry title="No pudimos cargar esta conversación." onRetry={onRefresh} />
      ) : (
        <ActivityIndicator accessibilityLabel="Cargando conversación" color={text} />
      )}
    </View>
  );
};
