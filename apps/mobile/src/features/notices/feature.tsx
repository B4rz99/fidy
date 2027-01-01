import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { Atom } from "effect/reactivity";
import { useIsFocused } from "expo-router";
import type { JSX } from "react";
import { run } from "@/native/app-runtime";
import { sessionAtom } from "@/session/owner";
import type { NoticeAction } from "./contract";
import { NoticeList } from "./list";
import { NoticesModel, noticesAtom } from "./model";
import { noticesViewAtom } from "./presentation";
import { NoticesRow } from "./row";

const withModel = (
  use: (model: NoticesModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, NoticesModel> =>
  NoticesModel.pipe(Effect.service, Effect.flatMap(use));

const open = (): void => run(withModel((model) => model.open(true)));

const follow = (action: NoticeAction): void => run(withModel((model) => model.follow(action)));

const sessionLoadAtom = Atom.make((get): void => {
  get(sessionAtom);
  run(withModel((model) => model.ensureLoaded));
});

export const NoticesRowFeature = (): JSX.Element =>
  useAtomValue(noticesViewAtom).pipe(
    Option.flatMap(({ latest, unseen }) =>
      Option.map(latest, (text) => ({ latest: text, unseen }))
    ),
    Option.match({
      onNone: () => <></>,
      onSome: (row) => <NoticesRow {...row} onOpen={open} />,
    })
  );

export const NoticesFeature = (
  props: Readonly<{
    refreshing: boolean;
    onRefresh: () => void;
    onFollowLink: (link: string) => void;
  }>
): JSX.Element => {
  const state = useAtomValue(noticesAtom);
  const refreshFailed = useIsFocused() && state.refreshFailed;

  return Option.match(useAtomValue(noticesViewAtom), {
    onNone: () => <></>,
    onSome: ({ days }) => <NoticeList {...props} {...{ days, refreshFailed }} onFollow={follow} />,
  });
};

export const UnseenNotices = ({
  children,
}: Readonly<{ children: (count: number) => JSX.Element }>): JSX.Element => {
  useAtomMount(sessionLoadAtom);

  return children(
    Option.match(useAtomValue(noticesViewAtom), { onNone: () => 0, onSome: ({ unseen }) => unseen })
  );
};
