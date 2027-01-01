import {
  HostedAgentSessionId,
  type HostedConversation,
  type HostedTurnApiGroups,
  type HostedTurnProposal,
  type TranscriptText,
  type TranscriptTurnId,
  pendingExecutionRecoveryMs,
} from "@fidy/server/client";
import { Clock, Effect, FiberSet, Option, Ref, Schedule, Schema, type Semaphore } from "effect";
import type { HttpApiClient } from "effect/http-api";
import type { AtomRegistry } from "effect/reactivity";
import { todayAtom } from "@/features/quick-record/model";
import { ifStillCurrent, newUuid } from "@/session/ledger-client";
import type { SessionFailure } from "@/session/contract";
import type { WebSessionOwner } from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { type BearerMissing, RequestDeadline } from "@/transport/http";
import type { ChatTurn } from "./contract";
import { type OpenChat, type UpdateChat, chatAtom, withLimit, withUnsentLast } from "./state";
import { type Confirmation, type ServerTurn, readTurn, sentSince } from "./turns";

type Registry = AtomRegistry.AtomRegistry;

export type HostedClient = HttpApiClient.Client<HostedTurnApiGroups, BearerMissing>["hostedTurn"];

export type Talking = Readonly<{
  owner: WebSessionOwner["Service"];
  client: HostedClient;
  sending: FiberSet.FiberSet;
  oneAtATime: Semaphore.Semaphore;
  speaker: Ref.Ref<Option.Option<Registry>>;
  afterAnswer: (registry: Registry) => Effect.Effect<void>;
}>;

export type Message = Readonly<{
  conversation: HostedAgentSessionId;
  key: string;
  body: TranscriptText;
  text: Option.Option<string>;
}>;

type Followed = Pick<Message, "conversation" | "key"> & Readonly<{ id: TranscriptTurnId }>;

type Proposal = typeof HostedTurnProposal.Type;

export const newConversation = Effect.map(newUuid, (id) => HostedAgentSessionId.make(id));

const heldReadDeadline = "40 seconds";

const minimumReadSpacingMs = 5000;

const acknowledgmentRetries = 3;

const hasStatus = (
  ...statuses: readonly [string, ...ReadonlyArray<string>]
): ((failure: unknown) => boolean) =>
  Schema.is(Schema.Struct({ status: Schema.Literals(statuses) }));

const isSignedOut = hasStatus("unauthenticated");

const isRefused = hasStatus("unauthenticated", "user_action_required", "validation_failed");

const isSpent = hasStatus("capacity_exceeded", "provider_quota_exceeded");

const isEnded = hasStatus("conversation_ended");

type Session = Readonly<{ owner: WebSessionOwner["Service"]; registry: Registry }>;

export const endingSession =
  ({ owner, registry }: Session) =>
  <Value, Failure, Services>(
    request: Effect.Effect<Value, Failure, Services>
  ): Effect.Effect<Value | void, Failure | SessionFailure, Services> =>
    Effect.catchIf(request, isSignedOut, () => Effect.asVoid(owner.endIfCurrent(registry)));

export const writeChat = ({
  owner,
  registry,
  update,
}: Session & Readonly<{ update: UpdateChat }>): Effect.Effect<void> =>
  owner.writeIfCurrent(registry, chatAtom, update);

export const changeChat = ({
  owner,
  registry,
  conversation,
  change,
}: Session &
  Readonly<{
    conversation: HostedAgentSessionId;
    change: (chat: OpenChat) => OpenChat;
  }>): Effect.Effect<void> =>
  writeChat({
    owner,
    registry,
    update: ({ open, aside }) => {
      const changed = (chat: OpenChat): OpenChat =>
        chat.id === conversation ? change(chat) : chat;

      return { open: Option.map(open, changed), aside: aside.map(changed) };
    },
  });

const changeTurn = (
  talking: Talking,
  registry: Registry,
  {
    conversation,
    key,
    change,
  }: Pick<Message, "conversation" | "key"> & Readonly<{ change: Partial<ChatTurn> }>
): Effect.Effect<void> =>
  changeChat({
    owner: talking.owner,
    registry,
    conversation,
    change: (chat) => ({
      ...chat,
      turns: chat.turns.map((turn) => (turn.key === key ? { ...turn, ...change } : turn)),
    }),
  });

const readLatest = (
  { owner, client }: Talking,
  registry: Registry,
  id: HostedAgentSessionId
): Effect.Effect<
  typeof HostedConversation.Type,
  Effect.Error<ReturnType<HostedClient["conversation"]>> | BearerMissing
> => ifStillCurrent({ owner, registry, request: client.conversation({ payload: { id } }) });

const settle = Effect.fnUntraced(function* (
  talking: Talking,
  registry: Registry,
  {
    turn,
    conversation,
    key,
  }: Pick<Message, "conversation" | "key"> & Readonly<{ turn: ServerTurn }>
) {
  yield* changeTurn(talking, registry, { conversation, key, change: { ...readTurn(turn), key } });
  yield* changeChat({ owner: talking.owner, registry, conversation, change: withUnsentLast });
  yield* talking.afterAnswer(registry);
});

const deliver = Effect.fnUntraced(function* (
  talking: Talking,
  registry: Registry,
  {
    proposal: { turnId, receipt, text, cards, confirmation },
    conversation,
    key,
  }: Pick<Message, "conversation" | "key"> & Readonly<{ proposal: Proposal }>
) {
  const { owner, client } = talking;

  const isKept = yield* ifStillCurrent({
    owner,
    registry,
    request: client.acknowledge({ payload: { turnId, receipt } }),
  }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("1 second"),
      times: acknowledgmentRetries,
      while: (failure) => !isRefused(failure),
    }),
    Effect.tapError((failure) =>
      Effect.logWarning("An answer was not acknowledged", failureDiagnostic(failure))
    ),
    Effect.isSuccess
  );

  yield* writeChat({
    owner: talking.owner,
    registry,
    update: ({ confirmations }) => ({
      confirmations:
        isKept && confirmation !== undefined
          ? [...confirmations, { turn: turnId, command: confirmation.command }]
          : confirmations,
    }),
  });
  yield* changeTurn(talking, registry, {
    conversation,
    key,
    change: { id: Option.some(turnId), status: "Answered", answer: Option.some(text), cards },
  });

  if (confirmation === undefined) {
    yield* changeChat({ owner, registry, conversation, change: withUnsentLast });
  }

  yield* talking.afterAnswer(registry);
});

const settledByRead = (
  talking: Talking,
  registry: Registry,
  { id, conversation, key }: Followed
): Effect.Effect<boolean> =>
  readLatest(talking, registry, conversation).pipe(
    Effect.flatMap(({ turns }) =>
      Option.match(
        Option.fromUndefinedOr(turns.find((turn) => turn.id === id && turn.status !== "pending")),
        {
          onNone: () => Effect.succeed(false),
          onSome: (turn) => Effect.as(settle(talking, registry, { turn, conversation, key }), true),
        }
      )
    ),
    Effect.catchIf(isSignedOut, () => Effect.as(talking.owner.endIfCurrent(registry), true)),
    Effect.catch((failure) =>
      Effect.logInfo("A Turn could not be read", failureDiagnostic(failure)).pipe(Effect.as(false))
    )
  );

const observeOnce = (
  talking: Talking,
  registry: Registry,
  followed: Followed
): Effect.Effect<boolean> =>
  ifStillCurrent({
    owner: talking.owner,
    registry,
    request: talking.client.progress({ payload: { turnId: followed.id } }),
  }).pipe(
    Effect.provideService(RequestDeadline, heldReadDeadline),
    Effect.flatMap((reply) =>
      "status" in reply
        ? Effect.succeed(false)
        : Effect.as(deliver(talking, registry, { ...followed, proposal: reply }), true)
    ),
    Effect.tapError((failure) =>
      Effect.logInfo("The progress of a Turn was not read", failureDiagnostic(failure))
    ),
    Effect.catch(() => settledByRead(talking, registry, followed))
  );

const follow = Effect.fnUntraced(function* (
  talking: Talking,
  registry: Registry,
  followed: Followed
) {
  const { conversation, key, id } = followed;
  const observedUntil = (yield* Clock.currentTimeMillis) + pendingExecutionRecoveryMs;

  yield* changeTurn(talking, registry, {
    conversation,
    key,
    change: { id: Option.some(id), status: "Waiting" },
  });

  const observe = Effect.gen(function* () {
    if ((yield* talking.owner.registry) !== registry) return true;

    const startedAt = yield* Clock.currentTimeMillis;

    if (yield* observeOnce(talking, registry, followed)) return true;

    const finishedAt = yield* Clock.currentTimeMillis;

    if (finishedAt >= observedUntil) {
      yield* changeTurn(talking, registry, { conversation, key, change: { status: "Overdue" } });

      return true;
    }

    yield* Effect.sleep(Math.max(0, startedAt + minimumReadSpacingMs - finishedAt));

    return false;
  });

  yield* Effect.repeat(observe, { until: (isSettled) => isSettled });
});

export const chatWith = ({
  registry,
  id,
}: Readonly<{ registry: Registry; id: HostedAgentSessionId }>): ReadonlyArray<OpenChat> => {
  const { open, aside } = registry.get(chatAtom);

  return [...Option.toArray(open), ...aside].filter((chat) => chat.id === id);
};

const findSent = (
  talking: Talking,
  registry: Registry,
  { conversation, text }: Pick<Message, "conversation" | "text">
): Effect.Effect<Option.Option<ServerTurn>, Effect.Error<ReturnType<typeof readLatest>>> => {
  const known = chatWith({ registry, id: conversation }).flatMap(({ turns }) => turns);

  return readLatest(talking, registry, conversation).pipe(
    Effect.map(({ turns }) => sentSince({ read: turns, known, text }))
  );
};

const dropChange = (
  { owner }: Talking,
  registry: Registry,
  { conversation, key }: Message
): Effect.Effect<void> => {
  const held = chatWith({ registry, id: conversation });
  const limit = { kind: "Change", day: registry.get(todayAtom) } as const;

  const isAsked = ({ turn }: Confirmation): boolean =>
    held.some(({ turns }) => turns.some(({ id }) => Option.contains(id, turn)));

  return changeChat({
    owner,
    registry,
    conversation,
    change: (chat) => ({ ...chat, turns: chat.turns.filter((turn) => turn.key !== key) }),
  }).pipe(
    Effect.andThen(
      writeChat({
        owner,
        registry,
        update: ({ open, confirmations, limited, limitedIn }) => ({
          confirmations: confirmations.filter((each) => !isAsked(each)),
          limitedIn: withLimit({ limitedIn, conversation, ...limit }),
          limited: Option.exists(open, ({ id }) => id === conversation)
            ? Option.some(limit)
            : limited,
        }),
      })
    )
  );
};

const giveBack = (talking: Talking, registry: Registry, message: Message): Effect.Effect<void> => {
  const { conversation, key, text } = message;
  const limit = { kind: "Message", day: registry.get(todayAtom) } as const;

  if (Option.isNone(text)) return dropChange(talking, registry, message);

  if (!Option.exists(registry.get(chatAtom).open, ({ id }) => id === conversation)) {
    return changeTurn(talking, registry, {
      conversation,
      key,
      change: { status: "Failed" },
    }).pipe(
      Effect.andThen(
        writeChat({
          owner: talking.owner,
          registry,
          update: ({ limitedIn }) => ({
            limitedIn: withLimit({ limitedIn, conversation, ...limit }),
          }),
        })
      )
    );
  }

  return changeChat({
    owner: talking.owner,
    registry,
    conversation,
    change: (chat) => ({ ...chat, turns: chat.turns.filter((turn) => turn.key !== key) }),
  }).pipe(
    Effect.andThen(
      writeChat({
        owner: talking.owner,
        registry,
        update: ({ open, draft }) => ({
          limited: Option.some(limit),
          open: Option.filter(open, ({ turns }) => turns.length > 0),
          draft: [text.value, draft].filter((words) => words !== "").join("\n"),
        }),
      })
    )
  );
};

const moveToNew = Effect.fnUntraced(function* (
  talking: Talking,
  registry: Registry,
  message: Message
) {
  const moved: Message = { ...message, conversation: yield* newConversation };

  yield* changeChat({
    owner: talking.owner,
    registry,
    conversation: message.conversation,
    change: (chat) => ({
      ...chat,
      id: moved.conversation,
      title: Option.getOrElse(message.text, () => chat.title),
      earlier: false,
      turns: chat.turns.filter(({ key }) => key === message.key),
    }),
  });

  return moved;
});

const fail = (
  talking: Talking,
  registry: Registry,
  { message: { conversation, key }, failure }: Readonly<{ message: Message; failure: unknown }>
): Effect.Effect<void> =>
  Effect.logWarning("A message was not sent", failureDiagnostic(failure)).pipe(
    Effect.andThen(
      changeTurn(talking, registry, { conversation, key, change: { status: "Failed" } })
    )
  );

type Sought = Omit<Message, "body">;

const adopt = (
  talking: Talking,
  registry: Registry,
  { message: { conversation, key }, turn }: Readonly<{ message: Sought; turn: ServerTurn }>
): Effect.Effect<void> =>
  turn.status === "pending"
    ? follow(talking, registry, { conversation, key, id: turn.id })
    : settle(talking, registry, { conversation, key, turn });

const recover = (
  talking: Talking,
  registry: Registry,
  { message, failure }: Readonly<{ message: Message; failure: unknown }>
): Effect.Effect<void> =>
  findSent(talking, registry, message).pipe(
    Effect.tapError((unread) =>
      Effect.logWarning("A message could not be looked for", failureDiagnostic(unread))
    ),
    Effect.orElseSucceed(() => Option.none<ServerTurn>()),
    Effect.flatMap(
      Option.match({
        onNone: () => fail(talking, registry, { message, failure }),
        onSome: (turn) => adopt(talking, registry, { message, turn }),
      })
    )
  );

const ifStillHeld = (
  registry: Registry,
  { conversation }: Pick<Message, "conversation">,
  talk: Effect.Effect<void>
): Effect.Effect<void> =>
  Effect.suspend(() => (chatWith({ registry, id: conversation }).length > 0 ? talk : Effect.void));

const propose = (
  talking: Talking,
  registry: Registry,
  { message, moved }: Readonly<{ message: Message; moved: boolean }>
): Effect.Effect<void> => {
  const { conversation, key, body } = message;

  return ifStillCurrent({
    owner: talking.owner,
    registry,
    request: talking.client.propose({ payload: { text: body, conversation } }),
  }).pipe(
    Effect.flatMap((reply) =>
      "status" in reply
        ? follow(talking, registry, { conversation, key, id: reply.turnId })
        : deliver(talking, registry, { conversation, key, proposal: reply })
    ),
    endingSession({ owner: talking.owner, registry }),
    Effect.catchIf(isSpent, () => giveBack(talking, registry, message)),
    Effect.catchIf(
      (failure) => !moved && isEnded(failure),
      () =>
        ifStillHeld(
          registry,
          message,
          Effect.flatMap(moveToNew(talking, registry, message), (sent) =>
            propose(talking, registry, { message: sent, moved: true })
          )
        )
    ),
    Effect.catch((failure) => recover(talking, registry, { message, failure }))
  );
};

const inBackground = Effect.fnUntraced(function* (
  { sending, oneAtATime, speaker }: Talking,
  registry: Registry,
  effect: Effect.Effect<void>
) {
  const earlier = yield* Ref.getAndSet(speaker, Option.some(registry));

  if (!Option.contains(earlier, registry)) yield* FiberSet.clear(sending);

  yield* effect.pipe(
    oneAtATime.withPermit,
    Effect.withSpan("AssistantModel.talk"),
    FiberSet.run(sending)
  );
});

type Speaking = Readonly<{ talking: Talking; registry: Registry; message: Message }>;

export const say = ({ talking, registry, message }: Speaking): Effect.Effect<void> =>
  inBackground(
    talking,
    registry,
    ifStillHeld(registry, message, propose(talking, registry, { message, moved: false }))
  );

const seek = (
  { talking, registry, message }: Omit<Speaking, "message"> & Readonly<{ message: Sought }>,
  {
    whenMissing,
    whenUnread,
  }: Readonly<{
    whenMissing: Effect.Effect<void>;
    whenUnread: (failure: unknown) => Effect.Effect<void>;
  }>
): Effect.Effect<void> =>
  inBackground(
    talking,
    registry,
    ifStillHeld(
      registry,
      message,
      findSent(talking, registry, message).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => ifStillHeld(registry, message, whenMissing),
            onSome: (turn) => adopt(talking, registry, { message, turn }),
          })
        ),
        endingSession({ owner: talking.owner, registry }),
        Effect.catch(whenUnread)
      )
    )
  );

export const sayAgain = ({ talking, registry, message }: Speaking): Effect.Effect<void> =>
  seek(
    { talking, registry, message },
    {
      whenMissing: propose(talking, registry, { message, moved: false }),
      whenUnread: (failure) => fail(talking, registry, { message, failure }),
    }
  );

export const lookFor = (
  sought: Omit<Speaking, "message"> & Readonly<{ message: Sought }>
): Effect.Effect<void> =>
  seek(sought, {
    whenMissing: Effect.void,
    whenUnread: (failure) =>
      Effect.logInfo("A message could not be looked for", failureDiagnostic(failure)),
  });

export const followAgain = ({
  talking,
  registry,
  followed,
}: Omit<Speaking, "message"> & Readonly<{ followed: Followed }>): Effect.Effect<void> =>
  inBackground(talking, registry, follow(talking, registry, followed));
