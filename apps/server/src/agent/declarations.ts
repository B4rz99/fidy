import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { HostedCard, ReviewOutcome } from "./cards.pure";
import { HostedAgentSessionId, TranscriptText, TranscriptTurnId } from "./model.pure";

export const pendingExecutionRecoveryMs = 135_000;

export const HostedTurnRequest = Schema.Struct({
  text: TranscriptText,
  conversation: Schema.optionalKey(HostedAgentSessionId),
});

export const HostedConversationsRequest = Schema.Struct({
  before: Schema.optionalKey(TranscriptTurnId),
});

const HostedTurnOutcome = Schema.Literals(["pending", "completed", "failed", "unsure"]).annotate({
  description: "Failed changed nothing. Unsure ended after a change may have been made.",
});

export const HostedConversations = Schema.Struct({
  conversations: Schema.Array(
    Schema.Struct({
      id: HostedAgentSessionId,
      cursor: TranscriptTurnId,
      title: Schema.String,
      answer: Schema.OptionFromOptionalKey(Schema.String),
      review: Schema.OptionFromOptionalKey(ReviewOutcome),
      status: HostedTurnOutcome,
      at: Schema.Int,
    })
  ),
  more: Schema.Boolean,
});

export const HostedConversationRequest = Schema.Struct({
  id: HostedAgentSessionId,
  before: Schema.optionalKey(TranscriptTurnId),
});

export const HostedConversationForgetRequest = Schema.Struct({ id: HostedAgentSessionId });

export const HostedConversationForgotten = Schema.Struct({ status: Schema.Literal("forgotten") });

export const HostedConversation = Schema.Struct({
  turns: Schema.Array(
    Schema.Struct({
      id: TranscriptTurnId,
      text: Schema.OptionFromOptionalKey(TranscriptText),
      answer: Schema.OptionFromOptionalKey(TranscriptText),
      cards: Schema.Array(HostedCard),
      status: HostedTurnOutcome,
      at: Schema.Int,
    })
  ),
  earlier: Schema.Boolean,
});

export const HostedTurnReceipt = Schema.Struct({
  turnId: TranscriptTurnId,
  receipt: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

export const HostedTurnProcessing = Schema.Struct({
  status: Schema.Literal("processing"),
  turnId: TranscriptTurnId,
}).annotate({ httpApiStatus: 202 });

export const HostedTurnProgressRequest = Schema.Struct({ turnId: TranscriptTurnId });

export const HostedTurnConfirmation = Schema.Struct({
  command: Schema.String.check(Schema.isPattern(/^CONFIRMAR [a-f0-9]{64}$/u)),
});

export const HostedTurnProposal = Schema.Struct({
  text: TranscriptText,
  turnId: TranscriptTurnId,
  receipt: HostedTurnReceipt.fields.receipt,
  cards: Schema.Array(HostedCard),
  confirmation: Schema.optionalKey(HostedTurnConfirmation),
});

const HostedTurnReply = Schema.Union([HostedTurnProposal, HostedTurnProcessing]).annotate({
  httpApiStatus: 202,
});

export const HostedTurnCompleted = Schema.Struct({ status: Schema.Literal("completed") });

const Unauthenticated = Schema.Struct({ status: Schema.Literal("unauthenticated") }).annotate({
  httpApiStatus: 401,
});

const ConsentRequired = Schema.Struct({ status: Schema.Literal("user_action_required") }).annotate({
  httpApiStatus: 403,
});

const Invalid = Schema.Struct({ status: Schema.Literal("validation_failed") }).annotate({
  httpApiStatus: 400,
});

const Unavailable = Schema.Struct({
  status: Schema.Literals(["unavailable", "interrupted"]),
}).annotate({ httpApiStatus: 503 });

const AwaitingDelivery = Schema.Struct({
  status: Schema.Literal("awaiting_delivery"),
}).annotate({ httpApiStatus: 409 });

const ConversationEnded = Schema.Struct({
  status: Schema.Literal("conversation_ended"),
}).annotate({ httpApiStatus: 409 });

const CapacityExceeded = Schema.Struct({ status: Schema.Literal("capacity_exceeded") }).annotate({
  httpApiStatus: 429,
});

export const HostedTurnQuotaExceeded = Schema.Struct({
  status: Schema.Literal("provider_quota_exceeded"),
}).annotate({ httpApiStatus: 429 });

const HostedTurnGroup = HttpApiGroup.make("hostedTurn")
  .add(
    HttpApiEndpoint.post("propose", "/web/hosted-turns", {
      payload: HostedTurnRequest,
      success: HostedTurnReply,
      error: [
        Unauthenticated,
        ConsentRequired,
        Invalid,
        Unavailable,
        AwaitingDelivery,
        ConversationEnded,
        CapacityExceeded,
        HostedTurnQuotaExceeded,
      ],
    })
  )
  .add(
    HttpApiEndpoint.post("progress", "/web/hosted-turns/progress", {
      payload: HostedTurnProgressRequest,
      success: HostedTurnReply,
      error: [Unauthenticated, Unavailable, Invalid, HostedTurnQuotaExceeded],
    })
  )
  .add(
    HttpApiEndpoint.post("acknowledge", "/web/hosted-turns/delivery", {
      payload: HostedTurnReceipt,
      success: HostedTurnCompleted,
      error: [Unauthenticated, ConsentRequired, Invalid, Unavailable],
    })
  )
  .add(
    HttpApiEndpoint.post("conversations", "/web/hosted-turns/conversations", {
      payload: HostedConversationsRequest,
      success: HostedConversations,
      error: [Unauthenticated, ConsentRequired, Invalid, Unavailable],
    })
  )
  .add(
    HttpApiEndpoint.post("conversation", "/web/hosted-turns/conversation", {
      payload: HostedConversationRequest,
      success: HostedConversation,
      error: [Unauthenticated, ConsentRequired, Invalid, Unavailable],
    })
  )
  .add(
    HttpApiEndpoint.post("forgetConversation", "/web/hosted-turns/conversation/forget", {
      payload: HostedConversationForgetRequest,
      success: HostedConversationForgotten,
      error: [Unauthenticated, Invalid, Unavailable, AwaitingDelivery],
    })
  );

export const HostedTurnApi = HttpApi.make("hostedTurnChannel").add(HostedTurnGroup);

export type HostedTurnApiGroups =
  typeof HostedTurnApi extends HttpApi.HttpApi<infer _Identifier, infer Groups> ? Groups : never;
