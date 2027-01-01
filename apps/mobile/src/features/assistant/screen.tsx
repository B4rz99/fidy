import type { HostedAgentSessionId } from "@fidy/server/client";
import { Option } from "effect";
import { type JSX, useRef } from "react";
import {
  type FlatListInstance,
  KeyboardAvoidingView,
  type LayoutChangeEvent,
  Platform,
  type TextInputInstance,
  View,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NoticesFeature } from "@/features/notices/feature";
import { FittedHeading } from "@/ui/brand-screen";
import { ArrowLeftIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { HeaderLine } from "@/ui/month-line";
import { takeReaderFocus } from "@/ui/reader-focus";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { ScreenHeader } from "@/ui/toast-host";
import { spacing } from "@/ui/tokens";
import { Chat } from "./chat";
import { Composer } from "./composer";
import type { AssistantState, AssistantView } from "./contract";
import { AllConversations, ForgetWindow, LoadingConversations, NotRead } from "./conversations";
import { Start } from "./start";
import type { TurnActions } from "./turn";

export type AssistantScreenProps = TurnActions &
  Readonly<{
    state: AssistantState;
    view: AssistantView;
    showsNotices: boolean;
    covered: boolean;
    refreshing: boolean;
    onRefresh: () => void;
    onLoadMore: () => void;
    onWrite: (text: string) => void;
    onSend: () => void;
    onAsk: (text: string) => void;
    onOpen: (id: HostedAgentSessionId) => void;
    onBack: () => void;
    onSeeAll: () => void;
    onAskToForget: (id: HostedAgentSessionId) => void;
    onAnswerForget: (accepted: boolean) => void;
  }>;

const Head = ({
  title,
  onBack,
}: Readonly<{ title: Option.Option<string>; onBack: () => void }>): JSX.Element => {
  const cameFromInside = useRef(false);

  const enter = (event: LayoutChangeEvent): void => {
    cameFromInside.current = true;
    takeReaderFocus(event);
  };

  const comeBack = (event: LayoutChangeEvent): void => {
    if (cameFromInside.current) takeReaderFocus(event);
    cameFromInside.current = false;
  };

  return (
    <ScreenHeader screen="asistente" above={0}>
      <View
        style={{
          paddingVertical: spacing.sm,
          paddingLeft: Option.isSome(title) ? spacing.sm : spacing.md,
          paddingRight: spacing.md,
        }}
      >
        <HeaderLine>
          {Option.match(title, {
            onNone: () => <FittedHeading title="Asistente" onLayout={comeBack} />,
            onSome: (text) => (
              <>
                <IconButton
                  testID="close-conversation"
                  label="Volver"
                  icon={ArrowLeftIcon}
                  onPress={onBack}
                />
                <Text
                  key={text}
                  variant="sectionTitle"
                  tone="primary"
                  accessibilityRole="header"
                  numberOfLines={1}
                  onLayout={enter}
                  style={{ flex: 1, paddingLeft: spacing.xs }}
                >
                  {text}
                </Text>
              </>
            ),
          })}
        </HeaderLine>
      </View>
    </ScreenHeader>
  );
};

const Talk = (props: AssistantScreenProps): JSX.Element => {
  const { state, view, onWrite, onSend } = props;
  const input = useRef<TextInputInstance>(null);
  const chat = useRef<FlatListInstance>(null);
  const still = useReducedMotion();

  const toLatest = (): void => chat.current?.scrollToOffset({ offset: 0, animated: !still });

  const fill = (text: string): void => {
    onWrite(text);
    input.current?.focus();
  };

  const send = (): void => {
    onSend();
    toLatest();
  };

  return (
    <>
      {Option.match(state.open, {
        onNone: () => (
          <Start
            {...props}
            loading={state.loading}
            refreshFailed={state.refreshFailed}
            limited={state.limited}
            onFill={fill}
          />
        ),
        onSome: (conversation) => (
          <Chat
            {...props}
            key={conversation.id}
            ref={chat}
            conversation={conversation}
            turns={view.turns}
            canRetry={view.canRetry}
            limited={state.limited}
            onToLatest={toLatest}
          />
        ),
      })}
      <Composer
        ref={input}
        draft={state.draft}
        canSend={view.canSend}
        onWrite={onWrite}
        onSend={send}
      />
    </>
  );
};

export const UnreadAssistant = ({
  refreshing,
  onRefresh,
}: Pick<AssistantScreenProps, "refreshing" | "onRefresh">): JSX.Element => (
  <View
    style={{
      flex: 1,
      paddingTop: useSafeAreaInsets().top,
      backgroundColor: usePalette().canvas,
    }}
  >
    <Head title={Option.none()} onBack={onRefresh} />
    <View style={{ padding: spacing.md }}>
      {refreshing ? <LoadingConversations /> : <NotRead onRetry={onRefresh} />}
    </View>
  </View>
);

type Place = "Notices" | "Conversations" | "Talk";

const placeOf = ({
  state: { open, listsAll },
  showsNotices,
}: Pick<AssistantScreenProps, "state" | "showsNotices">): Place => {
  if (Option.isSome(open)) return "Talk";

  if (showsNotices) return "Notices";

  return listsAll ? "Conversations" : "Talk";
};

const listTitles: Readonly<Record<Place, Option.Option<string>>> = {
  Notices: Option.some("Avisos"),
  Conversations: Option.some("Conversaciones"),
  Talk: Option.none(),
};

const Body = ({
  place,
  ...props
}: AssistantScreenProps & Readonly<{ place: Place }>): JSX.Element => {
  if (place === "Notices") {
    const { refreshing, onRefresh, onFollowLink } = props;

    return <NoticesFeature {...{ refreshing, onRefresh, onFollowLink }} />;
  }

  return place === "Conversations" ? (
    <AllConversations {...props} days={props.view.days} />
  ) : (
    <Talk {...props} />
  );
};

export const AssistantScreen = (props: AssistantScreenProps): JSX.Element => {
  const { state, covered, onBack, onAnswerForget } = props;
  const insets = useSafeAreaInsets();
  const place = placeOf(props);
  const bottom = Platform.OS === "ios" && place === "Talk" ? insets.bottom : 0;

  const title = state.open.pipe(
    Option.map((conversation) => conversation.title),
    Option.orElse(() => listTitles[place])
  );

  return (
    <View style={{ flex: 1, paddingBottom: bottom, backgroundColor: usePalette().canvas }}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <View style={{ paddingTop: insets.top }}>
          <Head title={title} onBack={onBack} />
        </View>
        <Body {...props} place={place} />
      </KeyboardAvoidingView>
      {Option.isSome(state.toForget) ? (
        <ForgetWindow covered={covered} onAnswer={onAnswerForget} />
      ) : null}
    </View>
  );
};
