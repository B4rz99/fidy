import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { HostedAgentSessionId } from "@fidy/server/client";
import { Array as Arr, Effect, Option } from "effect";
import { Atom } from "effect/reactivity";
import { useIsFocused } from "expo-router";
import { type JSX, useState } from "react";
import { BackHandler, Keyboard } from "react-native";
import { appLockAtom } from "@/features/app-lock/model";
import { NoticesModel, noticesAtom } from "@/features/notices/model";
import { run } from "@/native/app-runtime";
import { sessionAtom } from "@/session/owner";
import { Toast } from "@/ui/toast";
import type { CardLink } from "./contract";
import { AssistantModel, assistantAtom } from "./model";
import { assistantViewAtom } from "./presentation";
import { AssistantScreen, UnreadAssistant } from "./screen";

const withModel = (
  use: (model: AssistantModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, AssistantModel> =>
  AssistantModel.pipe(Effect.service, Effect.flatMap(use));

const withNotices = (
  use: (model: NoticesModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, NoticesModel> =>
  NoticesModel.pipe(Effect.service, Effect.flatMap(use));

const loadMore = (): void => run(withModel((model) => model.loadMore));

const write = (text: string): void => run(withModel((model) => model.write(text)));

const send = (): void => run(withModel((model) => model.send));

const ask = (text: string): void =>
  run(withModel((model) => Effect.andThen(model.write(text), model.send)));

const retry = (): void => run(withModel((model) => model.retry));

const answerChange = (accepted: boolean): void =>
  run(withModel((model) => model.answerChange(accepted)));

const openCard = (link: CardLink): void => run(withModel((model) => model.openCard(link)));

const followLink = (link: string): void => run(withModel((model) => model.followLink(link)));

const openConversation = (id: HostedAgentSessionId): void =>
  run(withModel((model) => model.openConversation(Option.some(id))));

const seeAll = (): void => run(withModel((model) => model.listAll(true)));

const back = (): void => {
  Keyboard.dismiss();
  run(withNotices((model) => model.open(false)));
  run(
    withModel((model) =>
      Effect.flatMap(model.state, ({ open }) =>
        Option.isSome(open) ? model.openConversation(Option.none()) : model.listAll(false)
      )
    )
  );
};

const askToForget = (id: HostedAgentSessionId): void =>
  run(withModel((model) => model.askToForget(Option.some(id))));

const answerForget = (accepted: boolean): void =>
  run(withModel((model) => (accepted ? model.forget : model.askToForget(Option.none()))));

const retryForget = (): void => run(withModel((model) => model.retryForget));

const hideForgetFailure = (): void => run(withModel((model) => model.hideForgetFailure));

const hideCopyFailure = (): void => run(withModel((model) => model.hideCopyFailure));

const sessionLoadAtom = Atom.make((get): void => {
  get(sessionAtom);
  run(withModel((model) => model.ensureLoaded));
});

const systemBackAtom = Atom.make((get): void => {
  const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
    back();

    return true;
  });

  get.addFinalizer(() => subscription.remove());
});

const SystemBack = (): JSX.Element => {
  useAtomMount(systemBackAtom);

  return <></>;
};

export const AssistantFeature = (): JSX.Element => {
  const state = useAtomValue(assistantAtom);
  const view = useAtomValue(assistantViewAtom);
  const { open: showsNotices } = useAtomValue(noticesAtom);
  const { covered } = useAtomValue(appLockAtom);
  const [refreshing, setRefreshing] = useState(false);
  const canGoBack = useIsFocused() && (showsNotices || state.listsAll || Option.isSome(state.open));

  useAtomMount(sessionLoadAtom);

  const refresh = (): void => {
    setRefreshing(true);
    run(
      Effect.all([withModel((model) => model.refresh), withNotices((model) => model.refresh)], {
        concurrency: 2,
        discard: true,
      }).pipe(Effect.ensuring(Effect.sync(() => setRefreshing(false))))
    );
  };

  return (
    <>
      {canGoBack ? <SystemBack /> : null}
      {Option.match(view, {
        onNone: () =>
          state.loading === "Failed" ? (
            <UnreadAssistant {...{ refreshing }} onRefresh={refresh} />
          ) : null,
        onSome: (shown) => (
          <AssistantScreen
            {...{ state, covered, refreshing, showsNotices }}
            view={shown}
            onRefresh={refresh}
            onLoadMore={loadMore}
            onWrite={write}
            onSend={send}
            onAsk={ask}
            onRetry={retry}
            onAnswer={answerChange}
            onOpenCard={openCard}
            onFollowLink={followLink}
            onOpen={openConversation}
            onBack={back}
            onSeeAll={seeAll}
            onAskToForget={askToForget}
            onAnswerForget={answerForget}
          />
        ),
      })}
    </>
  );
};

export const AssistantToastFeature = (): JSX.Element => {
  const { notForgotten, addressCopies, addressNotCopied } = useAtomValue(assistantAtom);

  const notCopied = Option.liftPredicate(
    {
      id: "address-not-copied",
      title: "No pudimos copiar la dirección",
      body: Option.none(),
      retry: Option.none(),
      tone: "error" as const,
      onHide: hideCopyFailure,
    },
    () => addressNotCopied
  );

  return (
    <Toast
      confirmation={{
        kind: "address-copied",
        count: addressCopies,
        title: "Dirección copiada",
        body: Option.none(),
      }}
      undo={Option.none()}
      failure={Option.orElse(notCopied, () =>
        Option.map(Arr.last(notForgotten), (id) => ({
          id,
          title: "No pudimos eliminar la conversación",
          body: Option.none(),
          retry: Option.some({ testID: "retry-forget", onPress: retryForget }),
          tone: "error",
          onHide: hideForgetFailure,
        }))
      )}
      hiddenFailures={notForgotten.length}
    />
  );
};
