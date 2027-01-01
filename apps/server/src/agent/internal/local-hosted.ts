import type { OpenAiEnvironment } from "~/ai/ai-contract";
import { preflightRefusal, validateAdmission } from "./local-inference";
import { Clock, Effect, Option, Schema } from "effect";
import {
  HostedConversationForgetRequest,
  HostedConversationRequest,
  HostedConversationsRequest,
  HostedTurnProgressRequest,
  HostedTurnReceipt,
  HostedTurnRequest,
} from "~/agent/declarations";
import { type TranscriptTurnId } from "~/agent/model.pure";
import { UserId } from "~/identity/model.pure";
import { RequestBodyPolicy } from "~/http/http-contract";
import { boundedJsonBody } from "~/http/http";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import {
  awaitsSettlement,
  basisFor,
  beginTurn,
  channelReply,
  channelStatus,
  observeTurn,
  turnProof,
  unavailable,
} from "./local-turn-store";
import { inspectTurns } from "./local-recovery";
import { forgetConversation, listConversations, readConversation } from "./local-conversations";
import { type TurnSettlement, settledRead } from "./turn-settlement";

const turnBody = Schema.decodeSync(RequestBodyPolicy)({
  maximumBytes: 16384,
  deadlineMilliseconds: 2000,
});

const progressBody = Schema.decodeSync(RequestBodyPolicy)({
  maximumBytes: 512,
  deadlineMilliseconds: 2000,
});

type ConversationCommand =
  | { list: typeof HostedConversationsRequest.Type }
  | { open: typeof HostedConversationRequest.Type }
  | { forget: typeof HostedConversationForgetRequest.Type };

type Command =
  | typeof HostedTurnRequest.Type
  | ConversationCommand
  | { turnId: TranscriptTurnId }
  | { turnId: TranscriptTurnId; receipt: string };

type ReadCommand = (request: Request) => Effect.Effect<Option.Option<Command>>;

const turnCommand: ReadCommand = (request) =>
  boundedJsonBody({ request, policy: turnBody, schema: HostedTurnRequest });

const commands = new Map<string, ReadCommand>([
  ["/web/hosted-turns", turnCommand],
  [
    "/web/hosted-turns/progress",
    (request): ReturnType<ReadCommand> =>
      boundedJsonBody({ request, policy: progressBody, schema: HostedTurnProgressRequest }),
  ],
  [
    "/web/hosted-turns/delivery",
    (request): ReturnType<ReadCommand> =>
      boundedJsonBody({ request, policy: progressBody, schema: HostedTurnReceipt }),
  ],
  [
    "/web/hosted-turns/conversations",
    (request): ReturnType<ReadCommand> =>
      boundedJsonBody({ request, policy: progressBody, schema: HostedConversationsRequest }).pipe(
        Effect.map(Option.map((list) => ({ list })))
      ),
  ],
  [
    "/web/hosted-turns/conversation",
    (request): ReturnType<ReadCommand> =>
      boundedJsonBody({ request, policy: progressBody, schema: HostedConversationRequest }).pipe(
        Effect.map(Option.map((open) => ({ open })))
      ),
  ],
  [
    "/web/hosted-turns/conversation/forget",
    (request): ReturnType<ReadCommand> =>
      boundedJsonBody({
        request,
        policy: progressBody,
        schema: HostedConversationForgetRequest,
      }).pipe(Effect.map(Option.map((forget) => ({ forget })))),
  ],
]);

export const browserHostedPaths = [...commands.keys()];

const manageConversations = Effect.fnUntraced(function* (
  user: string,
  command: ConversationCommand
) {
  if ("forget" in command) return yield* forgetConversation(user, command.forget.id);

  if (Option.isNone(yield* basisFor(UserId.make(user)))) {
    return channelReply(channelStatus.forbidden)({ status: "user_action_required" });
  }

  return "list" in command
    ? yield* listConversations(user, command.list)
    : yield* readConversation(user, command.open);
});

export const browserHosted = Effect.fn(
  function* (
    request: Request,
    owns: (id: string) => boolean,
    {
      storage,
      env,
      settlement,
    }: { storage: DurableObjectStorage; env: OpenAiEnvironment; settlement: TurnSettlement }
  ) {
    const resolve = yield* turnProof(request, owns);
    const command = yield* (commands.get(new URL(request.url).pathname) ?? turnCommand)(request);

    const read = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const actor = yield* resolve(now);

      if (Option.isNone(actor)) {
        return settledRead(
          channelReply(channelStatus.unauthenticated)({ status: "unauthenticated" })
        );
      }

      if (Option.isNone(command)) {
        return settledRead(channelReply(channelStatus.invalid)({ status: "validation_failed" }));
      }

      if ("list" in command.value || "open" in command.value || "forget" in command.value) {
        return settledRead(yield* manageConversations(actor.value.userId, command.value));
      }

      if ("text" in command.value) {
        return settledRead(
          yield* validateAdmission(
            env,
            yield* beginTurn(
              {
                userId: actor.value.userId,
                id: Option.some(actor.value.id),
                conversation: Option.fromUndefinedOr(command.value.conversation),
              },
              command.value.text,
              storage
            )
          )
        );
      }

      const reply = yield* observeTurn(actor.value, command.value, now);

      if ("receipt" in command.value) yield* inspectTurns(now, storage);

      return {
        reply,
        settled: !(yield* awaitsSettlement(command.value.turnId, actor.value.userId)),
      };
    }).pipe(
      withStoreCapacity(Option.isSome(command) && "text" in command.value ? "growth" : "required")
    );

    return yield* settlement.hold(read);
  },
  Effect.catchTag("HostedInferenceError", (err) => err.pipe(preflightRefusal, Effect.succeed)),
  Effect.tapCause(() =>
    Effect.logWarning({ component: "agent", operation: "browserHosted", outcome: "unavailable" })
  ),
  Effect.catchCause(() => Effect.succeed(unavailable()))
);
