import { type HostedAgentSessionId, TranscriptText } from "@fidy/server/client";
import { Array as Arr, Option } from "effect";
import { Atom } from "effect/reactivity";
import { todayAtom } from "@/features/quick-record/model";
import type { AssistantState, ChatTurn, OpenedConversation } from "./contract";
import { type Confirmation, shownTurns } from "./turns";

export type OpenChat = Omit<OpenedConversation, "turns"> &
  Readonly<{ turns: ReadonlyArray<ChatTurn> }>;

type Limit = Readonly<{ kind: Option.Option.Value<AssistantState["limited"]>; day: string }>;

export type Chat = Omit<AssistantState, "open" | "limited"> &
  Readonly<{
    open: Option.Option<OpenChat>;
    aside: ReadonlyArray<OpenChat>;
    confirmations: ReadonlyArray<Confirmation>;
    forgotten: ReadonlyArray<HostedAgentSessionId>;
    limited: Option.Option<Limit>;
    limitedIn: ReadonlyArray<Limit & Readonly<{ conversation: HostedAgentSessionId }>>;
  }>;

export type UpdateChat = (chat: Chat) => Partial<Chat>;

const startingChat: Chat = {
  loading: "Idle",
  conversations: [],
  refreshFailed: false,
  more: false,
  moreFailed: false,
  listsAll: false,
  open: Option.none(),
  aside: [],
  draft: "",
  limited: Option.none(),
  confirmations: [],
  toForget: Option.none(),
  forgotten: [],
  limitedIn: [],
  notForgotten: [],
  addressCopies: 0,
  addressNotCopied: false,
};

export const chatAtom: Atom.Writable<Chat, UpdateChat> = Atom.writable(
  () => startingChat,
  (context, update: UpdateChat) => {
    const chat = context.get(chatAtom);

    context.setSelf({ ...chat, ...update(chat) });
  }
).pipe(Atom.keepAlive);

export const latestTurn = ({ open }: Pick<Chat, "open">): Option.Option<ChatTurn> =>
  Option.flatMap(open, ({ turns }) => Arr.last(turns));

export const isUnsent = ({ status, id }: ChatTurn): boolean =>
  status === "Failed" && Option.isNone(id);

export const endsUnsent = ({ turns }: OpenChat): boolean =>
  Option.exists(Arr.last(turns), isUnsent);

export const withUnsentLast = (chat: OpenChat): OpenChat => ({
  ...chat,
  turns: [...chat.turns.filter((turn) => !isUnsent(turn)), ...chat.turns.filter(isUnsent)],
});

export const withLimit = ({
  limitedIn,
  ...limit
}: Pick<Chat, "limitedIn"> & Chat["limitedIn"][number]): Chat["limitedIn"] => [
  ...limitedIn.filter(({ conversation }) => conversation !== limit.conversation),
  limit,
];

export const isUnsettled = (chat: OpenChat): boolean =>
  Option.exists(Arr.last(chat.turns), ({ status }) => status === "Waiting") || endsUnsent(chat);

export const bodyToRetry = (
  chat: Pick<Chat, "open" | "confirmations">
): Option.Option<TranscriptText> => {
  const command = Arr.findLast(chat.confirmations, ({ turn }) =>
    Option.exists(chat.open, ({ turns }) => turns.some(({ id }) => Option.contains(id, turn)))
  ).pipe(Option.map((held) => held.command));

  return latestTurn(chat).pipe(
    Option.filter(({ status }) => status === "Failed"),
    Option.flatMap(({ text }) => Option.orElse(text, () => command)),
    Option.flatMap((words) => TranscriptText.makeOption(words))
  );
};

export const canRetry = (chat: Chat): boolean =>
  Option.exists(latestTurn(chat), ({ status }) => status === "Overdue") ||
  Option.isSome(bodyToRetry(chat));

export const canSend = (chat: Chat): boolean =>
  chat.draft.trim() !== "" &&
  !Option.exists(latestTurn(chat), ({ status }) => status === "Waiting") &&
  !Option.exists(chat.open, ({ loading }) => loading !== "Ready");

export const assistantAtom = Atom.make((get): AssistantState => {
  const {
    open,
    aside: _aside,
    limited,
    limitedIn: _limitedIn,
    confirmations,
    forgotten,
    conversations,
    ...shown
  } = get(chatAtom);

  return {
    ...shown,
    limited: limited.pipe(
      Option.filter(({ day }) => day === get(todayAtom)),
      Option.map(({ kind }) => kind)
    ),
    conversations: conversations.filter(({ id }) => !forgotten.includes(id)),
    open: Option.map(open, (chat) => ({
      ...chat,
      turns: shownTurns({ turns: chat.turns, confirmations }),
    })),
  };
});
