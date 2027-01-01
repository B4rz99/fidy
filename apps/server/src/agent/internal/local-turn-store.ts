import { type HostedCard, StoredCards } from "~/agent/cards.pure";
import { currentWhatsAppInbound } from "./whatsapp-decision";
import { HostedPauseNotice } from "~/insights/insights-contract";
import { NoticeId } from "~/notices/model.pure";
import { markLocalNoticesSeen } from "~/whatsapp/notice-reading";
import { amendOnboardingAnswer } from "~/onboarding/onboarding";
import { type LocalTurn, turnChannel } from "./local-turn";
import { visibleChallenge } from "./local-challenge";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Data, DateTime, Effect, Option, Schema } from "effect";
import { Hex } from "effect/encoding";
import {
  AgentIteration,
  type FailedTurnTranscriptEntry,
  HostedAgentSessionId,
  TranscriptEntry,
  TranscriptEntryId,
  TranscriptText,
  TranscriptTurnId,
} from "~/agent/model.pure";
import { dailyTurnLimits, hostedSessionIdleMilliseconds, limitDay } from "~/agent/decisions.pure";
import { UserContext, UserId } from "~/identity/model.pure";
import {
  type ConsentSubject,
  DisclosureSnapshot,
  OnboardingConsentBasis,
} from "~/consent/declarations";
import { protectConsentStatement } from "~/consent/operations";
import { AccessTier } from "~/access-tier/model.pure";
import { activeProUserCondition } from "~/access-tier/operations";
import {
  boundSecuritySessionLookup,
  readBoundWebSessionProof,
  resolveBoundCanonicalWebSession,
} from "~/web-session/web-session";
import { preserveStoreAlarm } from "~/runtime/sqlite/sqlite";
import { digestBytes, newId } from "~/secret-material/secret-material";
import { deliveryAcknowledgmentWindowMs, pendingExecutionRecoveryMs } from "~/agent/agent-contract";

export const channelStatus = {
  accepted: 202,
  ok: 200,
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  conflict: 409,
  quota: 429,
  unavailable: 503,
} as const;

const receiptBytes = 32;

const Entry = Data.taggedEnum<TranscriptEntry>();

const Subject = Data.taggedEnum<ConsentSubject>();

export const channelReply =
  (status: number) =>
  (body: unknown): Response =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } });

export const isResponse = Schema.is(Schema.instanceOf(Response));

export const unavailable = (): Response =>
  channelReply(channelStatus.unavailable)({ status: "unavailable" });

export const turnProof = Effect.fn(function* (request: Request, owns: (id: string) => boolean) {
  const proof = yield* Effect.tryPromise(() => readBoundWebSessionProof(request));

  return Effect.fn(function* (now: number) {
    if (Option.isNone(proof)) return Option.none();
    const lookup = boundSecuritySessionLookup({ ...proof.value, current: now });
    const sql = yield* SqliteClient;

    const [row] = yield* sql.unsafe(
      lookup.statement.sql +
        " AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=web_sessions.user_id)",
      lookup.statement.params
    );

    return Option.filter(resolveBoundCanonicalWebSession({ lookup, row }), (held) =>
      owns(held.userId)
    );
  });
});

export const appendEntry = Effect.fn(function* (session: string, entry: TranscriptEntry) {
  const sql = yield* SqliteClient;

  const body = yield* Schema.encodeEffect(
    TranscriptEntry.pipe(Schema.toCodecJson, Schema.fromJsonString)
  )(entry);

  yield* sql`INSERT INTO hosted_transcript(session_id,turn_id,entry_json) VALUES(${session},${entry.turnId},${body})`;
});

export const entryIdentity =
  (turnId: TranscriptTurnId) =>
  (now: number): Pick<TranscriptEntry, "id" | "turnId" | "occurredAt"> => ({
    id: TranscriptEntryId.make(newId()),
    turnId,
    occurredAt: DateTime.makeUnsafe(now),
  });

export const finishTurn = Effect.fn(function* (
  { turnId, user }: { turnId: TranscriptTurnId; user: string },
  ending: "interrupted" | FailedTurnTranscriptEntry["reason"],
  now: number
) {
  const sql = yield* SqliteClient;

  const marked =
    yield* sql`UPDATE hosted_turns SET state=${ending === "interrupted" ? ending : "failed"},terminal_ms=${now},receipt_digest=NULL,receipt_value=NULL,answer=NULL,cards_json='[]' WHERE id=${turnId} AND user_id=${user} AND state IN ('queued','running','proposed') RETURNING session_id`;

  if (marked.length === 0) return;
  const session = yield* Schema.decodeUnknownEffect(HostedAgentSessionId)(marked[0]?.session_id);
  const identity = entryIdentity(turnId)(now);
  yield* appendEntry(
    session,
    ending === "interrupted"
      ? Entry.InterruptedTurnTranscriptEntry(identity)
      : Entry.FailedTurnTranscriptEntry({ ...identity, reason: ending })
  );
  yield* sql`UPDATE hosted_agent_sessions SET active_ms=${now} WHERE id=${session}`;
});

export const forgetTurnContent = Effect.fn(function* (id: string) {
  const sql = yield* SqliteClient;
  yield* sql`DELETE FROM hosted_transcript WHERE turn_id=${id}`;
  yield* sql`DELETE FROM hosted_whatsapp_inbound WHERE turn_id=${id}`;
  yield* sql`DELETE FROM hosted_whatsapp_waiting WHERE turn_id=${id}`;
  yield* sql`DELETE FROM hosted_confirmations WHERE issued_turn=${id}`;
  yield* sql`UPDATE hosted_turns SET request_text='',answer=NULL,cards_json='[]',receipt_digest=NULL,receipt_value=NULL,proposal_iteration=NULL WHERE id=${id}`;
});

export const basisFor = Effect.fn(function* (user: UserId) {
  const guard = protectConsentStatement({
    statement: {
      sql: "SELECT id,disclosure_json FROM consent_history WHERE user_id=? AND record_type='processing_grant'",
      params: [user],
    },
    subject: Subject.User({ userId: user }),
    requirement: "active",
  });

  const sql = yield* SqliteClient;
  const [row] = yield* sql.unsafe(guard.sql, guard.params);

  if (row === undefined) return Option.none();

  const record = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ id: Schema.String, disclosure_json: Schema.fromJsonString(DisclosureSnapshot) })
  )(row);

  const doc = record.disclosure_json;

  const basis = yield* Schema.decodeEffect(OnboardingConsentBasis)({
    grantId: record.id,
    disclosureRevision: doc.revision,
    disclosureSha256: doc.contentSha256,
    policyRevision: doc.policy.revision,
    policySha256: doc.policy.contentSha256,
  });

  return Option.some(
    yield* Schema.encodeEffect(Schema.fromJsonString(OnboardingConsentBasis))(basis)
  );
});

export const turnBudget = Effect.fn(function* (user: UserId, now: number) {
  const sql = yield* SqliteClient;
  const pro = activeProUserCondition({ userId: user, nowEpochMs: now });

  const { startsAt, resetsAt } = limitDay(now);

  const [row] = yield* sql.unsafe(
    `SELECT CASE WHEN ${pro.sql} THEN 'pro' ELSE 'free' END AS tier,(SELECT count(*) FROM hosted_turns WHERE user_id=? AND start_ms>=? AND start_ms<?) AS used`,
    [...pro.params, user, startsAt, resetsAt]
  );

  const { tier, used } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ tier: AccessTier, used: Schema.Int })
  )(row);

  return { tier, spent: used >= dailyTurnLimits[tier], resetsAt };
});

type Actor = Readonly<{
  userId: string;
  id: Option.Option<string>;
  conversation: Option.Option<HostedAgentSessionId>;
}>;

const openSession = Effect.fn(function* (
  user: UserId,
  { id: browser, conversation }: Pick<Actor, "id" | "conversation">,
  { basis, current }: Readonly<{ basis: string; current: number }>
) {
  const sql = yield* SqliteClient;

  const usable = sql`NOT EXISTS(SELECT 1 FROM consent_history c WHERE c.user_id=hosted_agent_sessions.user_id AND c.record_type='processing_withdrawal' AND c.occurred_at_ms>=hosted_agent_sessions.start_ms) AND EXISTS(SELECT 1 FROM hosted_turns t WHERE t.session_id=hosted_agent_sessions.id AND t.request_text<>'') AND NOT EXISTS(SELECT 1 FROM hosted_turns t WHERE t.session_id=hosted_agent_sessions.id AND (t.browser_id IS NULL)<>${Option.isNone(browser) ? 1 : 0})`;

  const [previous] = yield* Option.match(conversation, {
    onNone: () =>
      sql`SELECT id,1 AS usable FROM hosted_agent_sessions WHERE user_id=${user} AND active_ms>${current - hostedSessionIdleMilliseconds} AND ${usable} ORDER BY active_ms DESC,rowid DESC LIMIT 1`,
    onSome: (id) =>
      sql`SELECT id,${usable} AS usable FROM hosted_agent_sessions WHERE user_id=${user} AND id=${id}`,
  });

  if (previous === undefined) {
    const session = Option.getOrElse(conversation, () => HostedAgentSessionId.make(newId()));
    yield* sql`INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) VALUES(${session},${user},${basis},${current},${current})`;

    return Option.some({ session, isNew: true });
  }

  if (previous.usable !== 1) return Option.none();

  return Option.some({
    session: yield* Schema.decodeUnknownEffect(HostedAgentSessionId)(previous.id),
    isNew: false,
  });
});

const maximumRefusedConversations = 32;

export const refuseConversation = Effect.fn(function* (userId: string, id: HostedAgentSessionId) {
  const user = yield* Schema.decodeEffect(UserId)(userId);
  const basis = yield* basisFor(user);

  if (Option.isNone(basis)) return;
  const sql = yield* SqliteClient;
  const now = yield* Clock.currentTimeMillis;

  const empty = sql`user_id=${user} AND NOT EXISTS(SELECT 1 FROM hosted_turns t WHERE t.session_id=hosted_agent_sessions.id)`;

  yield* sql`INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) VALUES(${id},${user},${basis.value},${now},${now}) ON CONFLICT DO NOTHING`;
  yield* sql`DELETE FROM hosted_agent_sessions WHERE ${empty} AND rowid NOT IN(SELECT rowid FROM hosted_agent_sessions WHERE ${empty} ORDER BY active_ms DESC,rowid DESC LIMIT ${maximumRefusedConversations})`;
});

export const beginTurn = Effect.fn(function* (
  actor: Actor,
  text: TranscriptText,
  storage: DurableObjectStorage
) {
  const current = yield* Clock.currentTimeMillis;
  const user = yield* Schema.decodeEffect(UserId)(actor.userId);
  const basis = yield* basisFor(user);

  if (Option.isNone(basis)) {
    return channelReply(channelStatus.forbidden)({ status: "user_action_required" });
  }

  const sql = yield* SqliteClient;

  const [pending] =
    yield* sql`SELECT id FROM hosted_turns WHERE user_id=${user} AND state IN ('queued','running','proposed')`;

  if (pending !== undefined) {
    return channelReply(channelStatus.conflict)({ status: "awaiting_delivery" });
  }

  if ((yield* turnBudget(user, current)).spent) {
    return channelReply(channelStatus.quota)({ status: "capacity_exceeded" });
  }

  const opened = yield* openSession(user, actor, { basis: basis.value, current });

  if (Option.isNone(opened)) {
    return channelReply(channelStatus.conflict)({ status: "conversation_ended" });
  }

  const { session, isNew } = opened.value;
  const id = TranscriptTurnId.make(newId());
  yield* sql`INSERT INTO hosted_turns(id,user_id,session_id,browser_id,start_ms,deadline_ms,request_text,state) VALUES(${id},${user},${session},${Option.getOrNull(actor.id)},${current},${current + pendingExecutionRecoveryMs},${text},'queued')`;
  yield* sql`UPDATE hosted_agent_sessions SET active_ms=${current} WHERE id=${session}`;
  yield* (yield* HostedPauseNotice).bind({ id, user, session }, isNew);
  yield* appendEntry(session, Entry.UserTranscriptEntry({ ...entryIdentity(id)(current), text }));
  yield* preserveStoreAlarm(storage, current);

  return {
    id,
    user_id: user,
    session_id: session,
    browser_id: actor.id,
    start_ms: current,
    deadline_ms: current + pendingExecutionRecoveryMs,
    request_text: text,
  } satisfies LocalTurn;
});

export const liveTurn = Effect.fn(function* (
  turn: LocalTurn,
  now: number,
  state: "queued" | "running" = "running"
) {
  const sql = yield* SqliteClient;

  const [row] =
    yield* sql`SELECT u.service_market AS serviceMarket,u.locale,u.time_zone AS timeZone FROM hosted_turns t
    JOIN users u ON u.id=t.user_id JOIN hosted_agent_sessions s ON s.user_id=u.id AND s.id=t.session_id
    LEFT JOIN web_sessions w ON w.user_id=u.id AND w.id=t.browser_id
    WHERE t.id=${turn.id} AND t.user_id=${turn.user_id} AND s.id=${turn.session_id} AND t.state=${state} AND t.deadline_ms>${now}
    AND ((w.id IS NOT NULL AND w.revoked_at_ms IS NULL AND w.hard_expires_at_ms>${now} AND w.idle_expires_at_ms>${now}) OR
      (t.browser_id IS NULL AND EXISTS(${sql.literal(currentWhatsAppInbound)})))
    AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=u.id)`;

  return yield* Schema.decodeUnknownEffect(UserContext)(row);
});

const receiptHash = Effect.fnUntraced(function* (value: string) {
  return Hex.encode(yield* digestBytes(new TextEncoder().encode(value)));
});

const completedReceipt = Effect.fn(function* (
  input: { turnId: TranscriptTurnId } | { turnId: TranscriptTurnId; receipt: string },
  digest: unknown
) {
  return "receipt" in input && digest === (yield* receiptHash(input.receipt))
    ? channelReply(channelStatus.ok)({ status: "completed" })
    : channelReply(channelStatus.unauthenticated)({ status: "unauthenticated" });
});

const expiredReply = (
  input: { turnId: TranscriptTurnId } | { turnId: TranscriptTurnId; receipt: string }
): Response =>
  "receipt" in input
    ? channelReply(channelStatus.unauthenticated)({ status: "unauthenticated" })
    : channelReply(channelStatus.unavailable)({ status: "interrupted" });

const ToldNotices = NoticeId.pipe(Schema.Array, Schema.fromJsonString);

export const keepToldNotices = Effect.fn(function* (
  { id }: LocalTurn,
  notices: ReadonlyArray<NoticeId>
) {
  const sql = yield* SqliteClient;

  yield* sql`UPDATE hosted_turns SET told_notices_json=${yield* Schema.encodeEffect(ToldNotices)(notices)} WHERE id=${id} AND state='running'`;
});

const ToldTurn = Schema.Struct({ told: ToldNotices });

export const markToldNotices = Effect.fn(function* (
  { userId, turnId }: Readonly<{ userId: string; turnId: string }>,
  now: number
) {
  const sql = yield* SqliteClient;

  const turns = yield* Schema.decodeUnknownEffect(Schema.Array(ToldTurn))(
    yield* sql`SELECT told_notices_json AS told FROM hosted_turns WHERE id=${turnId} AND user_id=${userId}`
  );

  yield* markLocalNoticesSeen({
    ids: turns.flatMap(({ told }) => told),
    user: yield* Schema.decodeEffect(UserId)(userId),
    current: now,
  });
});

const acknowledgeAnswer = Effect.fnUntraced(function* (
  turn: Parameters<typeof markToldNotices>[0],
  now: number
) {
  yield* (yield* HostedPauseNotice).acknowledge(turn.turnId);
  yield* markToldNotices(turn, now);
});

export const observeTurn = Effect.fn(function* (
  actor: { id: string; userId: string },
  input: { turnId: TranscriptTurnId } | { turnId: TranscriptTurnId; receipt: string },
  now: number
) {
  const sql = yield* SqliteClient;

  const [row] =
    yield* sql`SELECT state,answer,cards_json,receipt_digest,receipt_value,session_id,deadline_ms,proposal_iteration FROM hosted_turns WHERE id=${input.turnId} AND user_id=${actor.userId} AND browser_id=${actor.id}`;

  if (row === undefined) {
    return channelReply(channelStatus.unauthenticated)({ status: "unauthenticated" });
  }

  if (row.state === "completed") return yield* completedReceipt(input, row.receipt_digest);

  if (Number(row.deadline_ms) <= now) {
    yield* finishTurn({ turnId: input.turnId, user: actor.userId }, "interrupted", now);

    return expiredReply(input);
  }

  if (["queued", "running"].includes(String(row.state))) {
    return channelReply(channelStatus.accepted)({ status: "processing", turnId: input.turnId });
  }

  if (row.state !== "proposed") {
    return channelReply(channelStatus.unavailable)({ status: "interrupted" });
  }

  const answer = yield* Schema.decodeUnknownEffect(TranscriptText)(row.answer);

  if ("receipt" in input) {
    const digest = yield* receiptHash(input.receipt);

    const [held] =
      yield* sql`UPDATE hosted_turns SET state='completed',terminal_ms=${now},receipt_value=NULL WHERE id=${input.turnId} AND receipt_digest=${digest} AND state='proposed' RETURNING session_id`;

    if (held === undefined) {
      return channelReply(channelStatus.unauthenticated)({ status: "unauthenticated" });
    }

    const session = yield* Schema.decodeUnknownEffect(HostedAgentSessionId)(held.session_id);
    yield* appendEntry(
      session,
      Entry.AssistantTranscriptEntry({
        ...entryIdentity(input.turnId)(now),
        text: answer,
        iteration: yield* Schema.decodeUnknownEffect(AgentIteration)(row.proposal_iteration),
      })
    );
    yield* sql`UPDATE hosted_agent_sessions SET active_ms=${now} WHERE id=${session}`;
    yield* acknowledgeAnswer({ userId: actor.userId, turnId: input.turnId }, now);

    return channelReply(channelStatus.ok)({ status: "completed" });
  }

  const receipt = Option.getOrElse(
    Schema.decodeUnknownOption(Schema.String)(row.receipt_value),
    () => Hex.encode(crypto.getRandomValues(new Uint8Array(receiptBytes)))
  );

  yield* sql`UPDATE hosted_turns SET receipt_digest=${yield* receiptHash(receipt)},receipt_value=${receipt} WHERE id=${input.turnId} AND state='proposed'`;
  const challenge = yield* visibleChallenge(input.turnId, now);

  return channelReply(channelStatus.accepted)({
    turnId: input.turnId,
    text: answer,
    cards: yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(row.cards_json),
    receipt,
    ...Option.match(challenge, {
      onNone: () => ({}),
      onSome: ({ command }) => ({ confirmation: { command } }),
    }),
  });
});

export const awaitsSettlement = Effect.fn(function* (turnId: TranscriptTurnId, user: string) {
  const sql = yield* SqliteClient;

  const unsettled =
    yield* sql`SELECT 1 FROM hosted_turns WHERE id=${turnId} AND user_id=${user} AND state IN ('queued','running')`;

  return unsettled.length > 0;
});

export type LocalReply = Readonly<{
  text: TranscriptText;
  iteration: number;
  cards: ReadonlyArray<HostedCard>;
}>;

export const propose = Effect.fn(function* (
  turn: LocalTurn,
  { text, iteration, cards }: LocalReply
) {
  const current = yield* Clock.currentTimeMillis;
  yield* liveTurn(turn, current);
  const sql = yield* SqliteClient;

  const whatsapp = turnChannel(turn) === "whatsapp";
  const isReview = !whatsapp && cards.some(({ kind }) => kind === "review");
  const noticed = isReview ? text : yield* (yield* HostedPauseNotice).include(turn.id, text);
  const offers = whatsapp && Option.isNone(yield* visibleChallenge(turn.id, current));

  const answer = offers
    ? yield* amendOnboardingAnswer({ user: turn.user_id, turn: turn.id, answer: noticed })
    : noticed;

  const until = current + deliveryAcknowledgmentWindowMs;

  if (whatsapp) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(answer);
    yield* sql`UPDATE hosted_whatsapp_inbound SET offer_ms=${current},answer_digest=${yield* receiptHash(encoded)} WHERE user_id=${turn.user_id} AND turn_id=${turn.id}`;
  }

  yield* sql`UPDATE hosted_turns SET state='proposed',answer=${answer},cards_json=${yield* Schema.encodeEffect(StoredCards)(whatsapp ? [] : cards)},deadline_ms=${until},proposal_iteration=${iteration} WHERE id=${turn.id} AND state='running'`;

  return whatsapp ? current : until;
});
