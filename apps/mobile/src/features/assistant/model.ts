import {
  type HostedAgentSessionId,
  HostedTurnApi,
  TranscriptText,
  type TranscriptTurnId,
  pendingExecutionRecoveryMs,
} from "@fidy/server/client";
import {
  Array as Arr,
  Clock,
  Context,
  Effect,
  Fiber,
  FiberHandle,
  FiberSet,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Semaphore,
  identity,
} from "effect";
import { HttpApiClient } from "effect/http-api";
import type { AtomRegistry } from "effect/reactivity";
import { Clipboard, ExternalPage } from "@/features/authentication/contract";
import { NoticesModel } from "@/features/notices/model";
import { QuickRecordModel } from "@/features/quick-record/model";
import { TransactionsModel } from "@/features/transactions/model";
import type { AppRoute } from "@/navigation/routes";
import { ifStillCurrent, newUuid } from "@/session/ledger-client";
import { ApiOrigin, WebSessionOwner, isUserUnavailable, signedIn } from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { BearerTransport } from "@/transport/http";
import { isPage } from "@/ui/links";
import { cardOpener } from "./open-card";
import {
  type AssistantState,
  type CardLink,
  type ChatTurn,
  type ConversationSummary,
} from "./contract";
import {
  type Chat,
  type OpenChat,
  type UpdateChat,
  assistantAtom,
  bodyToRetry,
  canSend,
  chatAtom,
  endsUnsent,
  isUnsent,
  isUnsettled,
  latestTurn,
  withLimit,
  withUnsentLast,
} from "./state";
import {
  type HostedClient,
  type Message,
  type Talking,
  changeChat,
  chatWith,
  endingSession,
  followAgain,
  lookFor,
  newConversation,
  say,
  sayAgain,
  writeChat,
} from "./talking";
import { readTurn } from "./turns";

export { assistantAtom } from "./state";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Talking &
  Readonly<{
    listing: FiberHandle.FiberHandle;
    opening: FiberHandle.FiberHandle;
    watching: FiberHandle.FiberHandle;
    forgetting: FiberSet.FiberSet;
    clipboard: Clipboard["Service"];
    pages: ExternalPage["Service"];
    notices: NoticesModel["Service"];
    oneDeletionAtATime: Semaphore.Semaphore;
    loadCategories: Effect.Effect<void>;
  }>;

export const maximumMessageLength = 4000;

const loadingAfterFailure = (loading: Chat["loading"]): Partial<Chat> =>
  loading === "Ready" ? { refreshFailed: true } : { loading: "Failed" };

const lookForUnsent = (talking: Talking, registry: Registry): Effect.Effect<void> => {
  const { open, aside, conversations } = registry.get(chatAtom);
  const received = new Set(conversations.map(({ id }) => id));

  const unsent = [...Option.toArray(open), ...aside].flatMap((chat) =>
    received.has(chat.id) && endsUnsent(chat)
      ? Arr.last(chat.turns).pipe(
          Option.map(({ key, text }) => ({ conversation: chat.id, key, text })),
          Option.toArray
        )
      : []
  );

  return Effect.forEach(unsent, (message) => lookFor({ talking, registry, message }), {
    discard: true,
  });
};

const list = (
  talking: Talking,
  registry: Registry,
  before: Option.Option<TranscriptTurnId>
): Effect.Effect<void> => {
  const { owner, client } = talking;

  return ifStillCurrent({
    owner,
    registry,
    request: client.conversations({
      payload: Option.match(before, {
        onNone: () => ({}),
        onSome: (cursor) => ({ before: cursor }),
      }),
    }),
  }).pipe(
    Effect.flatMap(({ conversations, more }) =>
      writeChat({
        owner,
        registry,
        update: (chat) => {
          const known = Option.isSome(before) ? chat.conversations : [];
          const ids = new Set(known.map(({ id }) => id));
          const aside = Option.isSome(before) ? chat.aside : chat.aside.filter(isUnsettled);

          return {
            loading: "Ready",
            conversations: [...known, ...conversations.filter(({ id }) => !ids.has(id))],
            more,
            moreFailed: false,
            refreshFailed: false,
            aside,
            listsAll: chat.listsAll && known.length + conversations.length + aside.length > 0,
          };
        },
      })
    ),
    Effect.andThen(Effect.suspend(() => lookForUnsent(talking, registry))),
    endingSession({ owner, registry }),
    Effect.catch((failure) =>
      Effect.logWarning("The conversations were not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(
          writeChat({
            owner,
            registry,
            update: ({ loading }) =>
              Option.isSome(before) ? { moreFailed: true } : loadingAfterFailure(loading),
          })
        )
      )
    ),
    Effect.withSpan("AssistantModel.list")
  );
};

const watchSpacingMs = 5000;

const watchPending = (deps: Deps, registry: Registry): Effect.Effect<void> => {
  const isAwaited = Effect.map(deps.owner.registry, (current) => {
    const { conversations, listsAll } = registry.get(chatAtom);

    return (
      current === registry &&
      !listsAll &&
      conversations.some(
        ({ id, status }) =>
          status === "pending" && !chatWith({ registry, id }).some((chat) => isUnsettled(chat))
      )
    );
  });

  return Effect.sleep(watchSpacingMs).pipe(
    Effect.andThen(Effect.suspend(() => list(deps, registry, Option.none()))),
    Effect.when(isAwaited),
    Effect.repeat({
      while: Option.isSome,
      times: Math.ceil(pendingExecutionRecoveryMs / watchSpacingMs),
    }),
    Effect.asVoid
  );
};

const startListing = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  if (Option.isNone(signedIn(registry))) {
    return yield* writeChat({
      owner: deps.owner,
      registry,
      update: () => ({
        loading: isUserUnavailable(registry) ? "Failed" : "Idle",
      }),
    });
  }

  yield* writeChat({
    owner: deps.owner,
    registry,
    update: ({ loading }) => ({
      loading: loading === "Ready" ? loading : "Loading",
    }),
  });

  const listing = yield* FiberHandle.run(deps.listing, list(deps, registry, Option.none()));

  yield* Effect.andThen(deps.loadCategories, Fiber.await(listing));
  yield* FiberHandle.run(deps.watching, watchPending(deps, registry));
});

const ensureLoadedWith = Effect.fn("AssistantModel.ensureLoaded")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const { loading } = registry.get(chatAtom);

  if (loading === "Idle" || loading === "Failed") return yield* startListing(deps, registry);

  const reading = yield* FiberHandle.get(deps.listing);

  if (Option.isSome(reading)) yield* Fiber.await(reading.value);
});

const refreshWith = Effect.fn("AssistantModel.refresh")(function* (deps: Deps) {
  if (isUserUnavailable(yield* deps.owner.registry)) yield* deps.owner.state;

  const registry = yield* deps.owner.registry;
  const { open } = registry.get(chatAtom);

  const isUnread = Option.exists(open, ({ loading }) => loading === "Failed");

  yield* Effect.all(
    [isUnread ? readOpen(deps, registry) : Effect.void, startListing(deps, registry)],
    { concurrency: 2, discard: true }
  );
});

const firstRead = ({ turns }: OpenChat): Option.Option<TranscriptTurnId> =>
  Option.flatMap(Arr.head(turns), ({ id }) => id);

const followPending = (
  deps: Deps,
  registry: Registry,
  conversation: HostedAgentSessionId
): Effect.Effect<void> =>
  Effect.suspend(() =>
    registry.get(chatAtom).open.pipe(
      Option.filter(({ id }) => id === conversation),
      Option.flatMap(({ turns }) => Arr.last(turns)),
      Option.filter(({ status }) => status === "Waiting"),
      Option.flatMap(({ key, id }) => Option.map(id, (turn) => ({ conversation, key, id: turn }))),
      Option.match({
        onNone: () => Effect.void,
        onSome: (followed) => followAgain({ talking: deps, registry, followed }),
      })
    )
  );

const readPage = (
  deps: Deps,
  registry: Registry,
  {
    conversation,
    before,
  }: Readonly<{
    conversation: HostedAgentSessionId;
    before: Option.Option<TranscriptTurnId>;
  }>
): Effect.Effect<void> => {
  const change = (update: (chat: OpenChat) => OpenChat): Effect.Effect<void> =>
    changeChat({ owner: deps.owner, registry, conversation, change: update });

  return ifStillCurrent({
    owner: deps.owner,
    registry,
    request: deps.client.conversation({
      payload: Option.match(before, {
        onNone: () => ({ id: conversation }),
        onSome: (cursor) => ({ id: conversation, before: cursor }),
      }),
    }),
  }).pipe(
    Effect.flatMap(({ turns, earlier }) =>
      change((chat) => ({
        ...chat,
        loading: "Ready",
        turns: turns.map(readTurn).concat(Option.isSome(before) ? chat.turns : []),
        earlier,
        earlierFailed: false,
      }))
    ),
    Effect.andThen(
      Option.isNone(before) ? followPending(deps, registry, conversation) : Effect.void
    ),
    endingSession({ owner: deps.owner, registry }),
    Effect.catch((failure) =>
      Effect.logWarning("The conversation was not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(
          change((chat) =>
            Option.isSome(before)
              ? { ...chat, earlierFailed: true }
              : { ...chat, loading: "Failed" }
          )
        )
      )
    ),
    Effect.withSpan("AssistantModel.readConversation")
  );
};

const readOpen = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const { open } = registry.get(chatAtom);

  if (Option.isNone(open)) return;

  const { id: conversation } = open.value;

  yield* changeChat({
    owner: deps.owner,
    registry,
    conversation,
    change: (chat) => ({ ...chat, loading: "Loading" }),
  });
  yield* FiberHandle.run(
    deps.opening,
    readPage(deps, registry, { conversation, before: Option.none() })
  ).pipe(Effect.flatMap(Fiber.await));
});

const withNewer = (chat: OpenChat, read: ReadonlyArray<ChatTurn>): OpenChat => {
  const known = new Set(chat.turns.flatMap(({ id }) => Option.toArray(id)));

  const newer = read.filter(({ id }) => !Option.exists(id, (each) => known.has(each)));

  return { ...chat, turns: [...chat.turns, ...newer] };
};

const catchUp = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const { open } = registry.get(chatAtom);

  if (Option.isNone(open) || open.value.loading !== "Ready" || isUnsettled(open.value)) return;
  const { id: conversation } = open.value;

  const read = ifStillCurrent({
    owner: deps.owner,
    registry,
    request: deps.client.conversation({ payload: { id: conversation } }),
  }).pipe(
    Effect.flatMap(({ turns }) =>
      changeChat({
        owner: deps.owner,
        registry,
        conversation,
        change: (chat) => (isUnsettled(chat) ? chat : withNewer(chat, turns.map(readTurn))),
      })
    ),
    Effect.andThen(followPending(deps, registry, conversation)),
    endingSession({ owner: deps.owner, registry }),
    Effect.catch((failure) =>
      Effect.logInfo("The open conversation was not read again", failureDiagnostic(failure))
    ),
    Effect.withSpan("AssistantModel.catchUp")
  );

  yield* FiberHandle.run(deps.opening, read, { onlyIfMissing: true });
});

const followRouteWith = Effect.fn("AssistantModel.followRoute")(function* (
  deps: Deps,
  route: AppRoute
) {
  const registry = yield* deps.owner.registry;

  if (Predicate.isTagged(route, "asistente")) {
    yield* catchUp(deps, registry);

    return yield* startListing(deps, registry);
  }

  yield* FiberHandle.clear(deps.watching);
  yield* writeChat({
    owner: deps.owner,
    registry,
    update: () => ({ toForget: Option.none() }),
  });
});

const makeTurn = ({ text }: Pick<ChatTurn, "text">): Effect.Effect<ChatTurn> =>
  Effect.all([newUuid, Clock.currentTimeMillis]).pipe(
    Effect.map(([key, at]) => ({
      key,
      id: Option.none(),
      text,
      answer: Option.none(),
      cards: [],
      status: "Waiting",
      at,
    }))
  );

const makeChat = (title: string): Effect.Effect<OpenChat> =>
  Effect.map(newConversation, (id) => ({
    id,
    title,
    loading: "Ready",
    turns: [],
    earlier: false,
    earlierFailed: false,
  }));

const keepReturned = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const { limited, draft, open } = registry.get(chatAtom);
  const text = draft.trim();

  if (Option.isNone(limited) || limited.value.kind !== "Message" || text === "") return;
  const turn = yield* makeTurn({ text: Option.some(text) });
  const chat = Option.isSome(open) ? open.value : yield* makeChat(text);

  yield* writeChat({
    owner: deps.owner,
    registry,
    update: ({ limitedIn }) => ({
      open: Option.some({ ...chat, turns: [...chat.turns, { ...turn, status: "Failed" }] }),
      limitedIn: withLimit({ limitedIn, conversation: chat.id, ...limited.value }),
    }),
  });
});

type Reopened = Pick<Chat, "open" | "draft" | "limited" | "limitedIn">;

const reopened = (
  { limitedIn }: Pick<Chat, "limitedIn">,
  id: Option.Option<HostedAgentSessionId>,
  open: Option.Option<OpenChat>
): Reopened => {
  const limited = Arr.findFirst(limitedIn, ({ conversation }) =>
    Option.contains(id, conversation)
  ).pipe(Option.map(({ kind, day }) => ({ kind, day })));

  const returned = Option.exists(limited, ({ kind }) => kind === "Message")
    ? open.pipe(
        Option.filter(endsUnsent),
        Option.flatMap(({ turns }) => Arr.last(turns)),
        Option.flatMap(({ text }) => text)
      )
    : Option.none();

  if (Option.isNone(returned)) return { open, draft: "", limited, limitedIn };

  return {
    draft: returned.value,
    limited,
    limitedIn: limitedIn.filter(({ conversation }) => !Option.contains(id, conversation)),
    open: open.pipe(
      Option.map((chat) => ({ ...chat, turns: chat.turns.slice(0, -1) })),
      Option.filter(({ turns }) => turns.length > 0)
    ),
  };
};

const openWith = Effect.fn("AssistantModel.openConversation")(function* (
  deps: Deps,
  id: Option.Option<HostedAgentSessionId>
) {
  const registry = yield* deps.owner.registry;
  const { conversations, open: current, aside: left } = registry.get(chatAtom);

  const isKnown = [...conversations, ...Option.toArray(current), ...left].some((chat) =>
    Option.contains(id, chat.id)
  );

  if (Option.isSome(id) && !isKnown) return yield* Effect.logWarning("No such conversation");

  if (Option.isSome(id)) yield* deps.notices.open(false);

  const opened = Option.flatMap(id, (wanted) =>
    Arr.findFirst(conversations, (each) => each.id === wanted)
  );

  yield* FiberHandle.clear(deps.opening);

  if (Option.isSome(id) || Option.isSome(current)) yield* keepReturned(deps, registry);
  yield* writeChat({
    owner: deps.owner,
    registry,
    update: ({ open, aside, limitedIn }) => {
      const kept = [...Option.toArray(open).filter(isUnsettled), ...aside];
      const isWanted = (chat: OpenChat): boolean => Option.contains(id, chat.id);

      const wanted = Option.orElse(Arr.findFirst(kept, isWanted), () =>
        Option.map(opened, (conversation) => ({
          id: conversation.id,
          title: conversation.title,
          loading: "Loading" as const,
          turns: [],
          earlier: false,
          earlierFailed: false,
        }))
      );

      return {
        ...reopened({ limitedIn }, id, wanted),
        aside: kept.filter((chat) => !isWanted(chat)),
      };
    },
  });

  const { open } = registry.get(chatAtom);

  if (Option.isNone(open)) return yield* startListing(deps, registry);

  if (open.value.loading === "Loading") yield* readOpen(deps, registry);
});

const loadMoreWith = Effect.fn("AssistantModel.loadMore")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const { open, more, conversations } = registry.get(chatAtom);

  if (Option.isSome(open)) {
    const before = firstRead(open.value);

    if (!open.value.earlier || Option.isNone(before)) return;

    const { id: conversation } = open.value;

    const page = changeChat({
      owner: deps.owner,
      registry,
      conversation,
      change: (chat) => ({ ...chat, earlierFailed: false }),
    }).pipe(Effect.andThen(readPage(deps, registry, { conversation, before })));

    return yield* FiberHandle.run(deps.opening, page, { onlyIfMissing: true }).pipe(
      Effect.flatMap(Fiber.await),
      Effect.asVoid
    );
  }

  const cursor = Option.map(Arr.last(conversations), (oldest) => oldest.cursor);

  if (!more || Option.isNone(cursor)) return;

  const page = writeChat({
    owner: deps.owner,
    registry,
    update: () => ({ moreFailed: false }),
  }).pipe(Effect.andThen(list(deps, registry, cursor)));

  yield* FiberHandle.run(deps.listing, page, { onlyIfMissing: true }).pipe(
    Effect.flatMap(Fiber.await)
  );
});

const addMessage = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { body, text }: Pick<Message, "body" | "text">
) {
  const { open } = registry.get(chatAtom);
  const chat = Option.isSome(open) ? open.value : yield* makeChat(body);
  const turn = yield* makeTurn({ text });

  yield* writeChat({
    owner: deps.owner,
    registry,
    update: ({ limitedIn }) => ({
      limited: Option.none(),
      limitedIn: limitedIn.filter(({ conversation }) => conversation !== chat.id),
      open: Option.some({ ...chat, turns: [...chat.turns, turn] }),
    }),
  });
  yield* say({
    talking: deps,
    registry,
    message: { conversation: chat.id, key: turn.key, body, text },
  });
});

const sendWith = Effect.fn("AssistantModel.send")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const chat = registry.get(chatAtom);
  const body = TranscriptText.makeOption(chat.draft.trim());

  if (Option.isNone(body) || !canSend(chat) || Option.isNone(signedIn(registry))) return;

  const unsent = Arr.findFirst(
    chat.open.pipe(Option.match({ onNone: () => chat.aside, onSome: (open) => [open] })),
    ({ turns }) =>
      Option.exists(
        Arr.last(turns),
        (turn) => isUnsent(turn) && Option.contains(turn.text, body.value)
      )
  );

  if (Option.isSome(unsent)) {
    const { id } = unsent.value;

    yield* writeChat({
      owner: deps.owner,
      registry,
      update: ({ limitedIn }) => ({
        draft: "",
        limited: Option.none(),
        limitedIn: limitedIn.filter(({ conversation }) => conversation !== id),
      }),
    });

    if (Option.isNone(chat.open)) yield* openWith(deps, Option.some(id));

    return yield* retryWith(deps);
  }

  yield* deps.notices.open(false);
  yield* writeChat({ owner: deps.owner, registry, update: () => ({ draft: "" }) });
  yield* addMessage(deps, registry, { body: body.value, text: Option.some(body.value) });
});

const answerWith = Effect.fn("AssistantModel.answerChange")(function* (
  deps: Deps,
  accepted: boolean
) {
  const registry = yield* deps.owner.registry;
  const chat = registry.get(chatAtom);

  const asked = Option.flatMap(latestTurn(chat), ({ id }) =>
    Arr.findFirst(chat.confirmations, ({ turn }) => Option.contains(id, turn))
  );

  if (Option.isNone(asked)) return;
  const { turn, command } = asked.value;

  yield* accepted
    ? addMessage(deps, registry, { body: TranscriptText.make(command), text: Option.none() })
    : writeChat({
        owner: deps.owner,
        registry,
        update: ({ confirmations, open }) => ({
          confirmations: confirmations.filter((each) => each.turn !== turn),
          open: Option.map(open, withUnsentLast),
        }),
      });
});

const retryWith = Effect.fn("AssistantModel.retry")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const chat = registry.get(chatAtom);
  const { open } = chat;
  const latest = latestTurn(chat);

  if (Option.isNone(open) || Option.isNone(latest)) return;

  const { id: conversation } = open.value;
  const { key, id, status, text } = latest.value;

  if (status === "Overdue" && Option.isSome(id)) {
    return yield* followAgain({
      talking: deps,
      registry,
      followed: { conversation, key, id: id.value },
    });
  }

  const body = bodyToRetry(chat);

  if (Option.isNone(body)) return;

  yield* changeChat({
    owner: deps.owner,
    registry,
    conversation,
    change: (opened) => ({
      ...opened,
      turns: opened.turns.map((turn) => (turn.key === key ? { ...turn, status: "Waiting" } : turn)),
    }),
  });
  yield* sayAgain({
    talking: deps,
    registry,
    message: { conversation, key, body: body.value, text },
  });
});

const without = (
  ids: ReadonlyArray<HostedAgentSessionId>,
  id: HostedAgentSessionId
): ReadonlyArray<HostedAgentSessionId> => ids.filter((each) => each !== id);

const asUnsent = (chat: OpenChat): OpenChat => ({
  ...chat,
  turns: chat.turns.map((turn, index) =>
    index === chat.turns.length - 1 ? { ...turn, id: Option.none(), status: "Failed" } : turn
  ),
});

const forget = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  id: HostedAgentSessionId
) {
  const { owner, client } = deps;

  const unsettled = chatWith({ registry, id }).filter(isUnsettled);
  const isWaiting = unsettled.some((chat) => !endsUnsent(chat));

  yield* writeChat({
    owner: deps.owner,
    registry,
    update: ({ conversations, listsAll, notForgotten, open, aside, ...chat }) => {
      const forgotten = [...without(chat.forgotten, id), id];

      const left = [...conversations, ...aside].filter((each) => !forgotten.includes(each.id));

      return {
        open: Option.filter(open, (held) => held.id !== id),
        aside: aside.filter((held) => held.id !== id),
        toForget: Option.none(),
        notForgotten: without(notForgotten, id),
        forgotten,
        listsAll: listsAll && left.length > 0,
      };
    },
  });

  const request = ifStillCurrent({
    owner,
    registry,
    request: client.forgetConversation({ payload: { id } }),
  }).pipe(isWaiting ? deps.oneAtATime.withPermit : identity);

  yield* request.pipe(
    Effect.andThen(
      writeChat({
        owner: deps.owner,
        registry,
        update: ({ conversations }) => ({
          conversations: conversations.filter((each: ConversationSummary) => each.id !== id),
        }),
      })
    ),
    endingSession({ owner, registry }),
    Effect.catch((failure) =>
      Effect.logWarning("A conversation was not deleted", failureDiagnostic(failure)).pipe(
        Effect.andThen(
          writeChat({
            owner: deps.owner,
            registry,
            update: ({ forgotten, notForgotten, aside }) => ({
              aside: [...aside, ...unsettled.map(asUnsent)],
              forgotten: without(forgotten, id),
              notForgotten: [...without(notForgotten, id), id],
            }),
          })
        )
      )
    ),
    deps.oneDeletionAtATime.withPermit,
    Effect.withSpan("AssistantModel.forget"),
    FiberSet.run(deps.forgetting)
  );
});

const forgetWith = Effect.fnUntraced(function* (
  deps: Deps,
  chosen: (chat: Chat) => Option.Option<HostedAgentSessionId>
) {
  const registry = yield* deps.owner.registry;
  const id = chosen(registry.get(chatAtom));

  if (Option.isSome(id)) yield* forget(deps, registry, id.value);
});

const change = ({ owner }: Deps, update: UpdateChat): Effect.Effect<void> =>
  Effect.flatMap(owner.registry, (registry) => writeChat({ owner, registry, update }));

const followLinkWith = (deps: Deps, link: string): Effect.Effect<void> =>
  (isPage(link)
    ? deps.pages
        .open(link)
        .pipe(
          Effect.catch((failure) =>
            Effect.logWarning("The connection page was not opened", failureDiagnostic(failure))
          )
        )
    : deps.clipboard.copy(Redacted.make(link)).pipe(
        Effect.andThen(
          change(deps, ({ addressCopies }) => ({
            addressCopies: addressCopies + 1,
            addressNotCopied: false,
          }))
        ),
        Effect.catch((failure) =>
          Effect.logWarning("The address was not copied", failureDiagnostic(failure)).pipe(
            Effect.andThen(change(deps, () => ({ addressNotCopied: true })))
          )
        )
      )
  ).pipe(Effect.withSpan("AssistantModel.followLink"));

const makeDeps = Effect.gen(function* () {
  const owner = yield* WebSessionOwner;
  const transactions = yield* TransactionsModel;
  const notices = yield* NoticesModel;

  const client: HostedClient = yield* HttpApiClient.group(HostedTurnApi, {
    group: "hostedTurn",
    httpClient: (yield* BearerTransport).client,
    baseUrl: yield* ApiOrigin,
  });

  const talking: Talking = {
    owner,
    client,
    sending: yield* FiberSet.make(),
    oneAtATime: yield* Semaphore.make(1),
    speaker: yield* Ref.make(Option.none<Registry>()),
    afterAnswer: (registry): Effect.Effect<void> =>
      Effect.suspend(() => list(talking, registry, Option.none())).pipe(
        Effect.andThen(transactions.reloadRecords),
        Effect.andThen(notices.reread)
      ),
  };

  return {
    ...talking,
    notices,
    loadCategories: (yield* QuickRecordModel).loadCategories,
    listing: yield* FiberHandle.make(),
    opening: yield* FiberHandle.make(),
    watching: yield* FiberHandle.make(),
    forgetting: yield* FiberSet.make(),
    clipboard: yield* Clipboard,
    pages: yield* ExternalPage,
    oneDeletionAtATime: yield* Semaphore.make(1),
  } satisfies Deps;
});

export class AssistantModel extends Context.Service<
  AssistantModel,
  {
    readonly state: Effect.Effect<AssistantState>;
    readonly ensureLoaded: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
    readonly loadMore: Effect.Effect<void>;
    readonly listAll: (all: boolean) => Effect.Effect<void>;
    readonly openConversation: (id: Option.Option<HostedAgentSessionId>) => Effect.Effect<void>;
    readonly write: (text: string) => Effect.Effect<void>;
    readonly send: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
    readonly answerChange: (accepted: boolean) => Effect.Effect<void>;
    readonly askToForget: (id: Option.Option<HostedAgentSessionId>) => Effect.Effect<void>;
    readonly forget: Effect.Effect<void>;
    readonly retryForget: Effect.Effect<void>;
    readonly hideForgetFailure: Effect.Effect<void>;
    readonly openCard: (link: CardLink) => Effect.Effect<void>;
    readonly followLink: (link: string) => Effect.Effect<void>;
    readonly hideCopyFailure: Effect.Effect<void>;
    readonly followRoute: (route: AppRoute) => Effect.Effect<void>;
  }
>()("@fidy/mobile/features/assistant/model/AssistantModel") {
  static readonly make = Effect.gen(function* () {
    const deps = yield* makeDeps;

    return AssistantModel.of({
      state: deps.owner.registry.pipe(
        Effect.map((registry) => registry.get(assistantAtom)),
        Effect.withSpan("AssistantModel.state")
      ),
      ensureLoaded: ensureLoadedWith(deps),
      refresh: refreshWith(deps),
      loadMore: loadMoreWith(deps),
      listAll: (listsAll) => change(deps, () => ({ listsAll })),
      openConversation: (id) => openWith(deps, id),
      write: (text) => change(deps, () => ({ draft: text.slice(0, maximumMessageLength) })),
      send: sendWith(deps),
      retry: retryWith(deps),
      answerChange: (accepted) => answerWith(deps, accepted),
      askToForget: (toForget) => change(deps, () => ({ toForget })),
      forget: forgetWith(deps, ({ toForget }) => toForget),
      retryForget: forgetWith(deps, ({ notForgotten }) => Arr.last(notForgotten)),
      hideForgetFailure: change(deps, ({ notForgotten }) => ({
        notForgotten: notForgotten.slice(0, -1),
      })),
      openCard: yield* cardOpener,
      followLink: (link) => followLinkWith(deps, link),
      hideCopyFailure: change(deps, () => ({ addressNotCopied: false })),
      followRoute: (route) => followRouteWith(deps, route),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
