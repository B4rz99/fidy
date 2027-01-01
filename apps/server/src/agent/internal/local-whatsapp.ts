import type { OpenAiEnvironment } from "~/ai/ai-contract";
import { preflightRefusal, validateAdmission } from "./local-inference";
import { observedReminderChoice, proactivityOfferOpen } from "~/insights/insights-runtime";
import {
  armWithdrawalErasure,
  findWithdrawalErasure,
  withdrawThroughWhatsApp,
} from "~/consent/consent-runtime";
import { withdrawsConsent } from "~/consent/decisions.pure";
import { OutboundHttpLive } from "~/outbound-http/outbound-http-runtime";
import { whatsAppDirectSender } from "~/whatsapp/runtime";
import type { NativeReminderEnvironment } from "~/insights/insights-contract";
import { CanonicalAdmissionUnavailable } from "~/canonical-admission/canonical-admission-contract";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Context, Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";
import { TranscriptText } from "~/agent/model.pure";
import type { NativeStatementDocument } from "~/ingestion/ingestion-contract";
import type { StatementCapacityRefusal } from "~/ingestion/ingestion";
import { WhatsAppTurnAdmission } from "~/whatsapp/whatsapp-contract";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { channelReply, channelStatus, isResponse, unavailable } from "./local-turn-store";
import { type Inbound, dayMs, receiveInbound } from "./local-waiting";
import { documentRequest, refuseDocument, retainOrigin } from "./local-document-reply";
import { challengeOpen } from "./local-challenge";

const futureToleranceMs = 300000,
  timestampResolutionMs = 1000;

const accept = Effect.fn(function* (
  event: Inbound & Readonly<{ receivedAt: number }>,
  storage: DurableObjectStorage
) {
  const sql = yield* SqliteClient,
    now = yield* Clock.currentTimeMillis;

  const [live] =
    yield* sql`SELECT 1 FROM users WHERE id=${event.userId} AND whatsapp_portfolio_id=${event.portfolio} AND whatsapp_bsuid=${event.bsuid} AND whatsapp_verified_at_ms<=${event.occurredAt + timestampResolutionMs - 1} AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=${event.userId})`;

  if (
    live === undefined ||
    event.occurredAt + dayMs <= now ||
    event.occurredAt > Math.min(now, event.receivedAt) + futureToleranceMs
  ) {
    return channelReply(channelStatus.forbidden)({ status: "user_action_required" });
  }

  const [prior] = yield* sql`SELECT max(exact) AS exact FROM (
      SELECT (i.bsuid=${event.bsuid} AND i.endpoint=${event.endpoint} AND i.occurred_ms=${event.occurredAt} AND i.media_id IS ${Option.getOrNull(event.media)} AND i.sandbox_phone IS ${Option.getOrNull(event.phone)} AND i.reply_to IS ${Option.getOrNull(event.reply)} AND t.request_text=${event.text}) AS exact FROM hosted_whatsapp_inbound i JOIN hosted_turns t ON t.id=i.turn_id AND t.user_id=i.user_id WHERE i.user_id=${event.userId} AND i.portfolio=${event.portfolio} AND i.message=${event.message}
      UNION ALL SELECT (w.bsuid=${event.bsuid} AND w.endpoint=${event.endpoint} AND w.occurred_ms=${event.occurredAt} AND w.media_id IS ${Option.getOrNull(event.media)} AND w.sandbox_phone IS ${Option.getOrNull(event.phone)} AND w.reply_to IS ${Option.getOrNull(event.reply)} AND w.text=${event.text}) FROM hosted_whatsapp_waiting w WHERE w.user_id=${event.userId} AND w.portfolio=${event.portfolio} AND w.message=${event.message})`;

  if (Predicate.isNumber(prior?.exact)) {
    return channelReply(prior.exact === 1 ? channelStatus.accepted : channelStatus.conflict)({
      status: "retained",
    });
  }

  return yield* receiveInbound(event, storage);
});

export const hostedDocument = Effect.fn(
  function* ({
    doc,
    refusal,
    storage,
  }: Readonly<{
    doc: typeof NativeStatementDocument.Type;
    refusal: Option.Option<StatementCapacityRefusal>;
    storage: DurableObjectStorage;
  }>) {
    const turn = yield* accept(
      {
        ...doc,
        text: documentRequest,
        media: Option.some(doc.mediaId),
        reply: Option.none(),
        phone: Option.none(),
      },
      storage
    );

    if (isResponse(turn)) return Option.some(turn);

    if (Option.isSome(refusal)) {
      yield* refuseDocument(turn, refusal.value, storage);

      return Option.some(channelReply(channelStatus.accepted)({ status: "refused" }));
    }

    yield* retainOrigin(turn, doc);

    return Option.none<Response>();
  },
  Effect.mapError((cause) => new CanonicalAdmissionUnavailable({ cause }))
);

type HostedTextEnvironment = NativeReminderEnvironment &
  OpenAiEnvironment &
  Readonly<{ BROWSER_ORIGIN: string; KAPSO_API_KEY: string }> &
  Partial<Readonly<{ WHATSAPP_SANDBOX_PHONE_NUMBER_ID: string }>>;

const erasureDay = new Intl.DateTimeFormat("es-CO", {
  day: "numeric",
  month: "long",
  timeZone: "America/Bogota",
});

const confirmWithdrawal = Effect.fn(
  function* (event: WhatsAppTurnAdmission, env: HostedTextEnvironment) {
    const erasure = yield* findWithdrawalErasure;

    if (Option.isNone(erasure)) return;
    const clients = yield* Layer.build(OutboundHttpLive);

    const send = whatsAppDirectSender({
      apiKey: Redacted.make(env.KAPSO_API_KEY),
      httpClient: Context.get(clients, HttpClient.HttpClient),
      sandboxPhoneNumberId: Option.fromUndefinedOr(env.WHATSAPP_SANDBOX_PHONE_NUMBER_ID),
    });

    yield* send({
      contact: {
        businessPhoneNumberId: event.businessPhoneNumberId,
        recipient: event.bsuid,
        sandboxPhone: event.sandboxPhone,
      },
      text: TranscriptText.make(
        `Retiraste tu autorización. No trataré datos nuevos ni responderé por este chat. Si no vuelves a autorizar antes del ${erasureDay.format(erasure.value.erasesAtMs)}, eliminamos tu cuenta. Para autorizarme de nuevo o eliminarla ya, entra a ${new URL(env.BROWSER_ORIGIN).host}/settings/privacy`
      ),
      confirmation: Option.none(),
    });
  },
  Effect.scoped,
  Effect.catchCause(() =>
    Effect.logWarning({
      component: "agent",
      operation: "confirmWithdrawal",
      outcome: "unavailable",
    })
  )
);

const otherDecisionOpen = Effect.gen(function* () {
  return (yield* challengeOpen) || (yield* proactivityOfferOpen);
});

const observedWithdrawal = Effect.fn(function* (
  event: WhatsAppTurnAdmission,
  env: HostedTextEnvironment,
  storage: DurableObjectStorage
) {
  if (!withdrawsConsent(event.text)) return Option.none<Response>();

  const withdrawal = yield* otherDecisionOpen.pipe(
    Effect.flatMap((open) => withdrawThroughWhatsApp(event, open)),
    Effect.tap(() => armWithdrawalErasure(storage)),
    withStoreCapacity("required")
  );

  if (withdrawal === "none") return Option.none<Response>();

  if (withdrawal === "recorded") yield* confirmWithdrawal(event, env);

  return Option.some(channelReply(channelStatus.accepted)({ status: "consent_withdrawn" }));
});

export const hostedText = Effect.fn(
  function* (
    request: Request,
    owns: (id: string) => boolean,
    {
      storage,
      env,
    }: {
      storage: DurableObjectStorage;
      env: HostedTextEnvironment;
    }
  ) {
    const event = yield* Schema.decodeUnknownEffect(WhatsAppTurnAdmission)(
      yield* Effect.tryPromise(() => request.json())
    );

    if (!owns(event.userId)) {
      return channelReply(channelStatus.forbidden)({ status: "unauthenticated" });
    }

    const withdrawal = yield* observedWithdrawal(event, env, storage);

    if (Option.isSome(withdrawal)) return withdrawal.value;

    const choice = yield* observedReminderChoice(event, env, storage);

    if (Option.isSome(choice)) return choice.value;

    return yield* accept(
      {
        userId: event.userId,
        portfolio: event.portfolioId,
        bsuid: event.bsuid,
        message: event.messageId,
        endpoint: event.businessPhoneNumberId,
        occurredAt: event.occurredAtMs,
        receivedAt: event.receivedAtMs,
        text: event.text,
        media: Option.none(),
        phone: event.sandboxPhone,
        reply: event.replyToMessageId,
      },
      storage
    ).pipe(
      Effect.flatMap((turn) => validateAdmission(env, turn)),
      withStoreCapacity("growth")
    );
  },
  Effect.catchTag("HostedInferenceError", (err) => err.pipe(preflightRefusal, Effect.succeed)),
  Effect.tapCause(() =>
    Effect.logWarning({ component: "agent", operation: "hostedText", outcome: "unavailable" })
  ),
  Effect.catchCause(() => Effect.succeed(unavailable()))
);
