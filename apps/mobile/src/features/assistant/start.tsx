import { Option } from "effect";
import type { JSX } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { NoticesRowFeature } from "@/features/notices/feature";
import { Control } from "@/ui/control";
import { decorative } from "@/ui/decorative";
import { OpenRow } from "@/ui/open-row";
import { useStacked } from "@/ui/stacked";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { rounded, spacing } from "@/ui/tokens";
import type { AssistantState, AssistantView } from "./contract";
import {
  type ConversationActions,
  GroupTitle,
  LoadingConversations,
  NotRead,
  NotRefreshedConversations,
  SwipedConversation,
} from "./conversations";
import { ChatNotice } from "./turn";

type Idea = Readonly<{ mark: string; title: string; text: string; sends: boolean }>;

const ideasFor = (nextMonth: string): ReadonlyArray<Idea> => [
  { mark: "💰", title: "Pregunta", text: "Revisar mis gastos", sends: true },
  { mark: "✍️", title: "Registra", text: "Gasté 45.000 en almuerzo", sends: false },
  { mark: "🗓️", title: "Planea", text: `¿Qué pagos tengo en ${nextMonth}?`, sends: true },
  { mark: "🧹", title: "Corrige", text: "Elimina el gasto de Cabify", sends: false },
];

const ideaHeight = 124;

const markSize = { fontSize: 24, lineHeight: 32 } as const;

type IdeaActions = Readonly<{
  onAsk: (text: string) => void;
  onFill: (text: string) => void;
}>;

const IdeaCard = ({
  idea: { mark, title, text, sends },
  onAsk,
  onFill,
}: IdeaActions & Readonly<{ idea: Idea }>): JSX.Element => {
  const palette = usePalette();
  const width = useStacked() ? "100%" : "40%";

  return (
    <Control
      testID={`idea-${title}`}
      accessibilityRole="button"
      accessibilityLabel={`${title}: ${text}`}
      onPress={() => (sends ? onAsk(text) : onFill(text))}
      style={({ pressed }) => ({
        flexGrow: 1,
        flexBasis: width,
        minHeight: ideaHeight,
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: rounded.card,
        backgroundColor: pressed ? palette.secondaryPressed : palette.surface,
      })}
    >
      <Text
        {...decorative}
        variant="body"
        tone="primary"
        maxFontSizeMultiplier={1}
        style={markSize}
      >
        {mark}
      </Text>
      <View>
        <Text variant="label" tone="primary">
          {title}
        </Text>
        <Text variant="caption" tone="secondary">
          {`«${text}»`}
        </Text>
      </View>
    </Control>
  );
};

const Ideas = ({
  nextMonth,
  ...actions
}: IdeaActions & Pick<AssistantView, "nextMonth">): JSX.Element => (
  <View style={{ gap: spacing.md }}>
    <Text
      variant="sectionTitle"
      tone="primary"
      accessibilityRole="header"
      style={{ textAlign: "center" }}
    >
      ¿En qué te ayudo?
    </Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
      {ideasFor(nextMonth).map((idea) => (
        <IdeaCard key={idea.title} idea={idea} {...actions} />
      ))}
    </View>
  </View>
);

const Recent = ({
  loading,
  refreshFailed,
  refreshing,
  view: { recent, hasMoreThanRecent },
  onRefresh,
  onSeeAll,
  ...actions
}: ConversationActions &
  Pick<AssistantState, "loading" | "refreshFailed"> &
  Readonly<{
    view: AssistantView;
    refreshing: boolean;
    onRefresh: () => void;
    onSeeAll: () => void;
  }>): JSX.Element => (
  <>
    {loading === "Failed" ? <NotRead onRetry={onRefresh} /> : null}
    {loading === "Loading" ? <LoadingConversations /> : null}
    {refreshFailed ? <NotRefreshedConversations {...{ refreshing }} onRetry={onRefresh} /> : null}
    {recent.length === 0 ? null : (
      <View>
        <GroupTitle>Conversaciones recientes</GroupTitle>
        {recent.map((conversation) => (
          <SwipedConversation key={conversation.id} conversation={conversation} {...actions} />
        ))}
        {hasMoreThanRecent ? (
          <OpenRow testID="all-conversations" label="Ver todas" onPress={onSeeAll} />
        ) : null}
      </View>
    )}
  </>
);

const limitAdvice = {
  Message: "Tu mensaje sigue aquí. Inténtalo mañana.",
  Change: "Vuelve a pedir este cambio mañana.",
} as const;

export const LimitNotice = ({
  limited,
}: Readonly<{ limited: keyof typeof limitAdvice }>): JSX.Element => (
  <ChatNotice
    tone="error"
    title="Fidy llegó a su límite de hoy."
    body={limitAdvice[limited]}
    isLatest
    action={Option.none()}
  />
);

export const Start = ({
  limited,
  refreshing,
  onAsk,
  onFill,
  ...recent
}: IdeaActions & Parameters<typeof Recent>[0] & Pick<AssistantState, "limited">): JSX.Element => (
  <ScrollView
    testID="assistant-start"
    contentInsetAdjustmentBehavior="never"
    keyboardDismissMode="on-drag"
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={{
      flexGrow: 1,
      gap: spacing.lg,
      padding: spacing.md,
      paddingTop: spacing.sm,
    }}
    refreshControl={<RefreshControl refreshing={refreshing} onRefresh={recent.onRefresh} />}
  >
    <NoticesRowFeature />
    <Ideas {...{ onAsk, onFill }} nextMonth={recent.view.nextMonth} />
    {Option.match(limited, {
      onNone: () => null,
      onSome: (kind) => <LimitNotice limited={kind} />,
    })}
    <Recent {...recent} refreshing={refreshing} />
  </ScrollView>
);
