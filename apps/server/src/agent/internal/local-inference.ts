import { readLocalSubscriptionOffers } from "~/subscription/subscription";
import { reserveBatchForwarding } from "~/ingestion/ingestion";
import { getAtomicBatchInputSchema } from "~/operations/declarations";
import { asksToRecord, unrecordedReply } from "./capture-reply";
import {
  type HostedToolAction,
  connectionLink,
  failedQueryReply,
  forwardingReadReply,
  isChange,
  markNoticesSeenOperation,
} from "./tool-reply";
import { type SettledTool, committedAnswer, createdBudgets } from "./committed-answer";
import { documentReply } from "./local-document-reply";
import { takeChallenge, visibleChallenge } from "./local-challenge";
import { guardModelConfirmationReply, isHostedConfirmationAttempt } from "./hosted-confirmation";
import { type LocalInferenceServices, compact, continuity } from "./local-compaction";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Cause, Clock, Data, DateTime, Effect, Option, Predicate, Result, Schema } from "effect";
import {
  ProactiveInsightTranscriptEntry,
  TranscriptText,
  maximumHostedTurnIterations,
  maximumToolCallsPerTurn,
} from "~/agent/model.pure";
import { MemoryText } from "~/memory/model.pure";
import { MarkNoticesSeenInput } from "~/notices/declarations";
import { addressNoticesToldIn } from "~/notices/notices";
import {
  HostedInferenceError,
  type HostedInferenceFailureReason,
  type HostedInferenceService,
  type HostedTextResult,
  type HostedTextToolCall,
  HostedToolCallMaximum,
  type PreparedHostedText,
} from "~/hosted-inference/declarations";
import type { OpenAiEnvironment } from "~/ai/ai-contract";
import { LocalHostedInference } from "~/ai/ai-runtime";
import {
  chargeLocalProvider,
  reserveSharedProviderSpend,
} from "~/resource-admission/resource-admission";
import { preserveStoreAlarm, withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { AgentUnavailable, turnReplyReserveMs } from "~/agent/agent-contract";
import { assembleWorkingContext } from "./working-context";
import {
  type HostedCatalog,
  type LocalTurn,
  type ToolRound,
  hostedCatalog,
  turnChannel,
} from "./local-turn";
import {
  type LocalReply,
  channelReply,
  channelStatus,
  isResponse,
  keepToldNotices,
  liveTurn,
  propose,
  unavailable,
} from "./local-turn-store";
import { applyTool, changeContext, reviewedChange } from "./local-tool";
import { createdBudgetCards, currentCards, latestCards, turnCards } from "./turn-cards";
import type { HostedCard, ReviewCard } from "~/agent/cards.pure";
import { needsHostedConfirmation } from "~/canonical-policy/operations";

const FailureReason = Data.taggedEnum<HostedInferenceFailureReason>();

type Environment = OpenAiEnvironment & {
  DIRECTORY: Pick<DurableObjectNamespace, "getByName">;
  PRICING: Pick<DurableObjectNamespace, "getByName">;
  BROWSER_ORIGIN: string;
};

const contextFor = Effect.fn(function* (turn: LocalTurn, state: "queued" | "running") {
  const sql = yield* SqliteClient;
  const user = yield* liveTurn(turn, yield* Clock.currentTimeMillis, state);

  const memories = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ text: MemoryText }))
  )(yield* sql`SELECT text FROM memories WHERE user_id=${turn.user_id} ORDER BY created_at_ms,id`);

  const { summary, rows } = yield* continuity(turn);

  const [reply] =
    yield* sql`SELECT p.entry_json FROM hosted_whatsapp_inbound i JOIN whatsapp_deliveries w ON w.user_id=i.user_id AND w.portfolio=i.portfolio AND w.bsuid=i.bsuid AND w.endpoint=i.endpoint AND w.provider_message_id=i.reply_to AND w.state='delivered' AND w.family='proactivity' JOIN proactive_transcript p ON p.user_id=w.user_id AND p.id=w.operation_id WHERE i.turn_id=${turn.id} AND i.user_id=${turn.user_id} AND p.occurred_ms<=i.occurred_ms+999`;

  const referred = Option.flatMap(
    Option.fromUndefinedOr(reply?.entry_json),
    Schema.decodeUnknownOption(
      Schema.fromJsonString(Schema.toCodecJson(ProactiveInsightTranscriptEntry))
    )
  );

  const session = { sessionId: turn.session_id, userId: turn.user_id };

  return assembleWorkingContext({
    ...session,
    activeTurnId: turn.id,
    user,
    channel: turnChannel(turn),
    startedAt: DateTime.makeUnsafe(turn.start_ms),
    memories,
    compactedConversation: Option.map(Option.fromNullishOr(summary.text), (text) => ({
      ...session,
      text,
    })),
    transcript: rows.map((row) => ({
      ...session,
      sequence: BigInt(row.sequence),
      entry: row.entry_json,
    })),
    proactiveReply: Option.map(referred, (entry) => ({ userId: turn.user_id, entry })),
    activeRequest: turn.request_text,
  });
});

export const validateAdmission = Effect.fn(function* (
  environment: OpenAiEnvironment,
  turn: LocalTurn | Response
) {
  if (isResponse(turn)) return turn;

  if (!isHostedConfirmationAttempt(turn.request_text)) {
    const inference = yield* LocalHostedInference.make({
      environment,
      admit: () => Effect.succeed(false),
    });

    yield* inference.validateText({
      context: yield* contextFor(turn, "queued"),
      toolChoice: "auto",
      maximumToolCalls: HostedToolCallMaximum.make(maximumToolCallsPerTurn),
      availableOperations: hostedCatalog(turn).map((operation) => operation.id),
    });
  }

  return channelReply(channelStatus.accepted)({ status: "processing", turnId: turn.id });
});

export const preflightRefusal = (error: HostedInferenceError): Response =>
  ["CapacityExceeded", "ActiveRequestCapacityExceeded", "ResourceLimit"].includes(error.reason._tag)
    ? channelReply(channelStatus.quota)({ status: "capacity_exceeded" })
    : unavailable();

const modelFor = Effect.fn(function* (env: Environment, turn: LocalTurn) {
  const claim = Effect.fn(
    function* (units: number) {
      const work = { phase: "model" as const, units };
      yield* liveTurn(turn, yield* Clock.currentTimeMillis);

      if (!(yield* reserveSharedProviderSpend(env.DIRECTORY, work))) return false;

      return yield* Effect.gen(function* () {
        const current = yield* Clock.currentTimeMillis;
        yield* liveTurn(turn, current);

        return yield* chargeLocalProvider(work, "user", current);
      }).pipe(withStoreCapacity("required"));
    },
    Effect.tapError(Effect.logDebug),
    Effect.mapError(
      () =>
        new HostedInferenceError({
          reason: FailureReason.AdmissionUnavailable(),
          retryable: false,
          retryAfter: Option.none(),
        })
    )
  );

  return yield* LocalHostedInference.make({ environment: env, admit: claim });
});

const present = Effect.fn(function* (
  turn: LocalTurn,
  reply: LocalReply,
  storage: DurableObjectStorage
) {
  const until = yield* propose(turn, reply);
  yield* preserveStoreAlarm(storage, until);
});

const isMemoryFull = Schema.is(
  Schema.Struct({
    failure: Schema.Struct({
      error: Schema.Struct({ code: Schema.Literal("quota_exhausted") }),
    }),
  })
);

const confirm = Effect.fn(function* (
  turn: LocalTurn,
  storage: DurableObjectStorage,
  catalog: HostedCatalog
) {
  const held = yield* takeChallenge(turn);

  let cards: ReadonlyArray<HostedCard> = [];

  let text = TranscriptText.make(
    "La confirmación ya no está disponible. Vuelve a solicitar la operación para revisar sus detalles."
  );

  if (Option.isSome(held)) {
    const action = held.value;

    const result = yield* applyTool(
      { id: "confirm:" + turn.id, operation: action.operation, params: action.input_json },
      { turn, iteration: 1, storage, catalog, confirmed: action }
    );

    if (Predicate.isTagged(result.outcome, "Succeeded")) {
      text = TranscriptText.make("Se confirmó y completó la operación.");
      cards = [{ kind: "confirmed" }];
    } else if (isMemoryFull(result.outcome)) {
      text = TranscriptText.make(
        "No guardé el cambio porque la memoria está llena. Pídeme olvidar algo o usa un texto más corto."
      );
    }
  }

  yield* present(turn, { text, iteration: 1, cards }, storage);
});

const presentForwardingRead = Effect.fn(function* (
  actions: ReadonlyArray<HostedToolAction>,
  { turn, iteration, storage }: Pick<ToolRound, "turn" | "iteration" | "storage">
) {
  const read = actions.find(
    (action) =>
      action.event.operation === "ingestion.getEmailForwarding" &&
      Predicate.isTagged(action.event.outcome, "Succeeded")
  );

  if (read === undefined || !Predicate.isTagged(read.event.outcome, "Succeeded")) return false;

  const reply = forwardingReadReply(read.event.outcome.output);

  if (Option.isNone(reply)) return false;

  yield* present(turn, { text: reply.value, iteration, cards: [] }, storage).pipe(
    withStoreCapacity("required")
  );

  return true;
});

type Progress = {
  settled: ReadonlyArray<SettledTool>;
  cards: ReadonlyArray<HostedCard>;
  dropped: number;
  asksSeveral: boolean;
};

const hasCommitted = ({ settled }: Progress): boolean =>
  settled.some(
    ({ action: { event } }) =>
      Predicate.isTagged(event.outcome, "Succeeded") && isChange(event.operation)
  );

const committedReply = Effect.fn(function* (
  { settled, cards, dropped, asksSeveral }: Progress,
  round: ToolRound
) {
  const now = yield* Clock.currentTimeMillis;
  const { timeZone, locale } = yield* liveTurn(round.turn, now);
  const channel = turnChannel(round.turn);
  const asked = { settled, startedAt: round.turn.start_ms };

  const text = committedAnswer({
    ...asked,
    dropped,
    asksSeveral,
    timeZone,
    locale,
    channel,
    now,
  });

  if (channel === "whatsapp") return { text, cards: [] };
  const context = yield* changeContext(round, now);

  const read = yield* currentCards({
    context,
    calls: settled.flatMap(({ action, call }) =>
      !isChange(call.operation) && Predicate.isTagged(action.event.outcome, "Succeeded")
        ? [call]
        : []
    ),
  });

  const created = yield* createdBudgetCards({ context, created: createdBudgets(asked) });

  return {
    text,
    cards: [
      ...cards.filter(({ kind }) => kind === "transaction"),
      ...latestCards({ earlier: read, later: created }),
    ],
  };
});

const keepToldAddress = Effect.fn(function* (turn: LocalTurn, text: TranscriptText) {
  yield* keepToldNotices(turn, yield* addressNoticesToldIn(text, turn.user_id));
});

const presentCommitted = Effect.fn(function* (progress: Progress, round: ToolRound) {
  yield* Effect.gen(function* () {
    const reply = yield* committedReply(progress, round);
    yield* keepToldAddress(round.turn, reply.text);
    yield* present(round.turn, { ...reply, iteration: round.iteration }, round.storage);
  }).pipe(withStoreCapacity("required"));
});

const presentReview = Effect.fn(function* (
  { effect, review }: Readonly<{ effect: TranscriptText; review: ReviewCard }>,
  progress: Progress,
  round: ToolRound
) {
  const { turn, iteration, storage } = round;

  if (!progress.settled.some(({ call }) => isChange(call.operation))) {
    return yield* present(turn, { text: effect, iteration, cards: [review] }, storage);
  }

  const { text, cards } = yield* committedReply(progress, round);
  yield* keepToldAddress(turn, text);

  const both = Schema.decodeOption(TranscriptText)(`${text}\n\n${effect}`);

  yield* present(
    turn,
    {
      text: Option.getOrElse(both, () => effect),
      iteration,
      cards: [{ kind: "earlier", text }, ...cards, review],
    },
    storage
  );
});

const finishEarly = Effect.fn(function* (
  actions: ReadonlyArray<HostedToolAction>,
  progress: Progress,
  round: ToolRound
) {
  const { turn, iteration, storage } = round;

  if (actions.some((action) => Option.isSome(connectionLink(action)))) {
    yield* presentCommitted(progress, round);

    return true;
  }

  if (turnChannel(turn) !== "whatsapp" || hasCommitted(progress)) return false;

  if (yield* presentForwardingRead(actions, round)) return true;
  const refused = failedQueryReply(actions);

  if (Option.isNone(refused)) return false;

  yield* present(turn, { text: refused.value, iteration, cards: [] }, storage).pipe(
    withStoreCapacity("required")
  );

  return true;
});

const needsConfirmation = (operation: string, catalog: HostedCatalog): boolean =>
  catalog.some(({ id, policy }) => id === operation && needsHostedConfirmation(policy));

const repeatsIds = (calls: ReadonlyArray<HostedTextToolCall>): boolean =>
  new Set(calls.map((tool) => tool.id)).size !== calls.length;

const asksSeveralConfirmations = (
  calls: ReadonlyArray<HostedTextToolCall>,
  catalog: HostedCatalog
): boolean => calls.filter((tool) => needsConfirmation(tool.operation, catalog)).length > 1;

const needingConfirmationLast = (
  calls: ReadonlyArray<HostedTextToolCall>,
  catalog: HostedCatalog
): ReadonlyArray<HostedTextToolCall> => [
  ...calls.filter((tool) => !needsConfirmation(tool.operation, catalog)),
  ...calls.filter((tool) => needsConfirmation(tool.operation, catalog)),
];

const reserveToolRoutes = Effect.fn(function* (
  tool: HostedTextToolCall,
  { turn, catalog }: ToolRound,
  directory: Environment["DIRECTORY"]
) {
  const enable = "ingestion.enableEmailForwarding";

  if (!catalog.some((op) => op.id === enable)) return;

  const batch =
    tool.operation === "operations.executeAtomicBatch"
      ? Schema.decodeUnknownOption(Schema.Struct({ payload: getAtomicBatchInputSchema() }), {
          onExcessProperty: "error",
        })(tool.params)
      : Option.none();

  if (
    tool.operation === "ingestion.getEmailForwarding" ||
    tool.operation === enable ||
    Option.exists(batch, ({ payload }) => payload.calls.some((child) => child.operation === enable))
  ) {
    yield* liveTurn(turn, yield* Clock.currentTimeMillis).pipe(withStoreCapacity("required"));
    yield* reserveBatchForwarding(turn.user_id, directory);
  }
});

const ToolFailureCode = Schema.Struct({
  failure: Schema.Struct({ error: Schema.Struct({ code: Schema.String }) }),
});

const applyToolCall = Effect.fn(function* (
  tool: HostedTextToolCall,
  { round, progress, env }: Readonly<{ round: ToolRound; progress: Progress; env: Environment }>
) {
  const { turn, iteration, storage, catalog } = round;

  yield* reserveToolRoutes(tool, round, env.DIRECTORY);

  const offers =
    tool.operation === "subscription.listSubscriptionOffers"
      ? yield* readLocalSubscriptionOffers(env.PRICING).pipe(Effect.option)
      : Option.none();

  const applied = yield* Effect.gen(function* () {
    const action = {
      turn,
      iteration,
      storage,
      catalog,
      commercial: { origin: env.BROWSER_ORIGIN, offers },
    };

    const event = yield* applyTool(tool, action);

    const challenge = yield* visibleChallenge(turn.id, yield* Clock.currentTimeMillis);

    if (Option.isSome(challenge)) {
      const review = yield* reviewedChange(tool, action);
      yield* presentReview({ effect: challenge.value.effect, review }, progress, round);
    }

    return { event, presented: Option.isSome(challenge) };
  }).pipe(withStoreCapacity("growth"));

  yield* Effect.logInfo({
    component: "agent",
    operation: "hostedTool",
    tool: tool.operation,
    outcome: applied.event.outcome._tag,
    code: Option.match(Schema.decodeUnknownOption(ToolFailureCode)(applied.event.outcome), {
      onNone: () => "none",
      onSome: ({ failure }) => failure.error.code,
    }),
    iteration,
  });

  if (applied.presented) return false;

  const cards = turnCards({ call: tool, outcome: applied.event.outcome });

  progress.settled = [
    ...progress.settled,
    { action: { event: applied.event }, call: tool, iteration },
  ];
  progress.cards = latestCards({ earlier: progress.cards, later: cards });

  return true;
});

const runTools = Effect.fn(function* (
  calls: ReadonlyArray<HostedTextToolCall>,
  { round, progress, env }: Readonly<{ round: ToolRound; progress: Progress; env: Environment }>
) {
  const goesOn = yield* Effect.reduce(
    needingConfirmationLast(calls, round.catalog),
    () => true,
    (unanswered, tool) =>
      unanswered ? applyToolCall(tool, { round, progress, env }) : Effect.succeed(false)
  );

  if (!goesOn) return Option.none();

  const actions = calls.flatMap(({ id }) =>
    progress.settled.flatMap(({ action, iteration }) =>
      iteration === round.iteration && action.event.toolCallId === id ? [action] : []
    )
  );

  if (yield* finishEarly(actions, progress, round)) return Option.none();

  return Option.some(actions.map(({ event }) => event));
});

type RoundProgress = { repairUsed: boolean; mutationAttempted: boolean };

type RoundStep = Data.TaggedEnum<{
  Result: { readonly output: HostedTextResult<LocalInferenceServices> };
  Retry: { readonly prepared: PreparedHostedText<LocalInferenceServices> };
}>;

const RoundStep = Data.taggedEnum<RoundStep>();

const canRepair = (reason: string, round: ToolRound, previous: RoundProgress): boolean =>
  !previous.repairUsed &&
  reason === "InvalidOutput" &&
  (turnChannel(round.turn) === "whatsapp" || round.iteration === 1);

const providerRound = Effect.fn(function* (
  prepared: PreparedHostedText<LocalInferenceServices>,
  round: ToolRound,
  previous: RoundProgress
) {
  const { iteration } = round;
  const result = yield* Effect.result(prepared.execute);

  if (Result.isSuccess(result)) return RoundStep.Result({ output: result.success });
  const reason = result.failure.reason._tag;

  yield* Effect.logWarning({
    component: "agent",
    operation: "hostedRound",
    outcome: reason,
    description: Predicate.hasProperty(result.failure.reason, "description")
      ? result.failure.reason.description
      : "none",
    iteration,
    repairUsed: previous.repairUsed,
    mutationAttempted: previous.mutationAttempted,
  });

  if (previous.mutationAttempted) return yield* result.failure;

  if (canRepair(reason, round, previous)) {
    previous.repairUsed = true;
    const repair = yield* Effect.result(prepared.repairInvalidOutput);

    if (Result.isSuccess(repair)) return RoundStep.Retry({ prepared: repair.success });
  }

  return yield* result.failure;
});

const MarkingCall = Schema.Struct({ payload: MarkNoticesSeenInput });

const noticesToMark = Effect.fnUntraced(function* ({ settled }: Progress) {
  const marking = settled.flatMap(({ action: { event }, call }) =>
    event.operation === markNoticesSeenOperation && Predicate.isTagged(event.outcome, "Succeeded")
      ? [call.params]
      : []
  );

  const calls = yield* Schema.decodeUnknownEffect(Schema.Array(MarkingCall))(marking);

  return calls.flatMap(({ payload }) => payload.ids);
});

const finishReply = Effect.fn(function* (
  result: HostedTextResult<LocalInferenceServices>,
  round: ToolRound,
  progress: Progress
) {
  const { turn, storage, iteration } = round;

  if (result.finishReason !== "stop") return yield* new AgentUnavailable();
  const answer = yield* Schema.decodeUnknownEffect(TranscriptText)(result.text);

  const tried = progress.settled.filter(({ call }) => isChange(call.operation));

  const triedOnlyToRecord =
    tried.length > 0 &&
    tried.every(({ call }) => call.operation === "transactions.createTransaction");

  if (triedOnlyToRecord && asksToRecord(turn.request_text)) {
    return yield* presentCommitted(progress, round);
  }

  const unsaved =
    tried.length > 0 ? Option.none() : unrecordedReply({ request: turn.request_text, answer });

  const text = Option.getOrElse(unsaved, () => guardModelConfirmationReply(answer));

  const told = text === answer ? yield* noticesToMark(progress) : [];
  const cards = Option.isSome(unsaved) ? [] : progress.cards;

  return yield* keepToldNotices(turn, told).pipe(
    Effect.andThen(present(turn, { text, iteration, cards }, storage)),
    withStoreCapacity("required")
  );
});

const validToolRound = (result: HostedTextResult<LocalInferenceServices>, total: number): boolean =>
  result.finishReason === "tool-calls" && total <= maximumToolCallsPerTurn;

type RoundState = {
  prepared: PreparedHostedText<LocalInferenceServices>;
  iteration: number;
  total: number;
  finished: boolean;
  progress: Progress;
  previous: RoundProgress;
};

type RoundScope = Omit<ToolRound, "iteration"> & Readonly<{ env: Environment }>;

const settleCommitted = Effect.fn(function* (rounds: RoundState, round: ToolRound) {
  if (!hasCommitted(rounds.progress)) return yield* new AgentUnavailable();

  yield* presentCommitted(rounds.progress, round);
  rounds.finished = true;
});

const settleDirectChanges = Effect.fn(function* (
  changes: ReadonlyArray<HostedTextToolCall>,
  { rounds, round, env }: Readonly<{ rounds: RoundState; round: ToolRound; env: Environment }>
) {
  const { progress } = rounds;
  const direct = changes.filter((tool) => !needsConfirmation(tool.operation, round.catalog));

  progress.asksSeveral = true;

  const events = yield* runTools(direct, { round, progress, env });

  if (Option.isSome(events)) yield* presentCommitted(progress, round);
  rounds.finished = true;
});

const continueWith = Effect.fn(function* (
  next: Result.Result<PreparedHostedText<LocalInferenceServices>, HostedInferenceError>,
  rounds: RoundState,
  round: ToolRound
) {
  if (Result.isSuccess(next)) {
    rounds.prepared = next.success;

    return;
  }

  yield* Effect.logWarning({
    component: "agent",
    operation: "prepareRound",
    outcome: next.failure.reason._tag,
  });

  yield* hasCommitted(rounds.progress) ? settleCommitted(rounds, round) : next.failure;
});

const completeRound = Effect.fn(function* (
  result: HostedTextResult<LocalInferenceServices>,
  rounds: RoundState,
  { turn, storage, env, catalog }: RoundScope
) {
  const { iteration, progress } = rounds;
  const round = { turn, storage, iteration, catalog };
  const committed = hasCommitted(progress);

  if (result.toolCalls.length === 0) {
    yield* committed ? presentCommitted(progress, round) : finishReply(result, round, progress);
    rounds.finished = true;

    return;
  }

  rounds.total += result.toolCalls.length;
  const changes = result.toolCalls.filter(({ operation }) => isChange(operation));

  if (!validToolRound(result, rounds.total) || repeatsIds(result.toolCalls)) {
    progress.dropped = changes.length;

    return yield* settleCommitted(rounds, round);
  }

  if (asksSeveralConfirmations(result.toolCalls, catalog)) {
    return yield* settleDirectChanges(changes, { rounds, round, env });
  }

  rounds.previous.mutationAttempted ||= changes.length > 0;
  const events = yield* runTools(result.toolCalls, { round, progress, env });

  if (Option.isNone(events)) {
    rounds.finished = true;

    return;
  }

  const next = yield* Effect.result(result.continuation.prepare(events.value));

  yield* continueWith(next, rounds, round);
});

const roundAfterChangeMs = 20_000;

const presentationMs = 2_000;

const boundedRound = Effect.fn(function* (rounds: RoundState, round: ToolRound) {
  const attempt = providerRound(rounds.prepared, round, rounds.previous);

  if (!hasCommitted(rounds.progress)) return yield* attempt.pipe(Effect.asSome);

  const left =
    round.turn.deadline_ms - turnReplyReserveMs - presentationMs - (yield* Clock.currentTimeMillis);

  return yield* attempt.pipe(
    Effect.timeout(Math.max(0, Math.min(roundAfterChangeMs, left))),
    Effect.tapError((failure) =>
      Cause.isTimeoutError(failure)
        ? Effect.logWarning({
            component: "agent",
            operation: "roundAfterChange",
            outcome: "deadline_exceeded",
          })
        : Effect.void
    ),
    Effect.option
  );
});

const advanceRound = Effect.fn(function* (rounds: RoundState, scope: RoundScope) {
  const round = {
    turn: scope.turn,
    storage: scope.storage,
    catalog: scope.catalog,
    iteration: rounds.iteration,
  };

  const step = yield* boundedRound(rounds, round);

  if (Option.isNone(step)) return yield* settleCommitted(rounds, round);

  return yield* RoundStep.$match(step.value, {
    Retry: ({ prepared }) =>
      Effect.sync(() => {
        rounds.prepared = prepared;
      }),
    Result: ({ output }) => completeRound(output, rounds, scope),
  });
});

const runRounds = Effect.fn(function* (
  inference: HostedInferenceService<LocalInferenceServices>,
  turn: LocalTurn,
  {
    storage,
    env,
    catalog,
  }: { storage: DurableObjectStorage; env: Environment; catalog: HostedCatalog }
) {
  const context = yield* contextFor(turn, "running").pipe(withStoreCapacity("required"));

  const prepared = yield* inference.prepareText({
    context,
    toolChoice: "auto",
    maximumToolCalls: HostedToolCallMaximum.make(maximumToolCallsPerTurn),
    availableOperations: catalog.map((op) => op.id),
  });

  const rounds: RoundState = {
    prepared,
    iteration: 1,
    total: 0,
    finished: false,
    progress: { settled: [], cards: [], dropped: 0, asksSeveral: false },
    previous: { repairUsed: false, mutationAttempted: false },
  };

  yield* Effect.whileLoop({
    while: () => !rounds.finished && rounds.iteration <= maximumHostedTurnIterations,
    body: () => advanceRound(rounds, { turn, storage, env, catalog }),
    step: () => {
      rounds.iteration++;
    },
  });

  if (rounds.finished) return;

  yield* settleCommitted(rounds, {
    turn,
    storage,
    catalog,
    iteration: maximumHostedTurnIterations,
  });
});

export const executeTurn = Effect.fn(function* (
  env: Environment,
  turn: LocalTurn,
  storage: DurableObjectStorage
) {
  const catalog = hostedCatalog(turn);

  if (
    turnChannel(turn) === "whatsapp" &&
    (yield* documentReply(turn, storage, catalog).pipe(withStoreCapacity("required")))
  ) {
    return;
  }

  if (isHostedConfirmationAttempt(turn.request_text)) {
    return yield* confirm(turn, storage, catalog).pipe(withStoreCapacity("growth"));
  }

  const inference = yield* modelFor(env, turn);
  yield* compact(turn, inference).pipe(Effect.ignore);
  yield* runRounds(inference, turn, { storage, env, catalog });
});
