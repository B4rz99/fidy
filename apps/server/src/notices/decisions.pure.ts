import { Match, Option } from "effect";
import { dayMs, hourMs } from "~/kernel/time.pure";
import { TranscriptText } from "~/agent/model.pure";
import {
  type CapFacts,
  Notice,
  type NoticeAdmission,
  NoticeDecision,
  type NoticeFacts,
  NoticeMessage,
  type NoticeOutcome,
  type NoticeSchedule,
  type TemplateNoticeKind,
  readableNoticeKinds,
} from "./model.pure";

const daysPerWeek = 7;

const weekMs = daysPerWeek * dayMs;

const linkingLeadDays = 3;

const linkingLeadMs = linkingLeadDays * dayMs;

const oauthConnectionExpiryLeadMs = 3 * dayMs;

const trialPeriodEndingLeadMs = dayMs;

const firstRetryMs = 1000;

const longestRetryMs = 3_600_000;

const unsupportedSenderCap = 3;

const gmailVerificationCap = 5;

const photoOutcomeCap = 64;

const hourlyPhotosCap = 1;

const welcomeText = TranscriptText.make(
  "¡Listo! Ya tienes tu cuenta en Fidy. Cuéntame tus gastos como se los contarías a un amigo y yo los registro.\n\nPrueba: *almuerzo 25 mil*"
);

const connectedText = TranscriptText.make(
  "¡Listo! Este WhatsApp ya está conectado a tu cuenta de Fidy. Escríbeme tus gastos cuando quieras, por ejemplo: *almuerzo 25 mil*"
);

const supportedSendersChangedText = TranscriptText.make(
  "Cambiaron los remitentes compatibles con el reenvío automático. Para seguir registrando tus gastos por correo, actualiza el filtro de Gmail con los remitentes actuales."
);

type Timing = Omit<NoticeSchedule, "naturalKey">;

type Cap = Readonly<{ count: number; withinMs: number }>;

type Policy = Readonly<{
  message: NoticeMessage;
  naturalKey: string;
  timing: (stagedAt: number) => Timing;
  daytime: boolean;
  cap: Option.Option<Cap>;
  askedAt: Option.Option<number>;
}>;

type StagedNotice = Readonly<{ notice: Notice; stagedAt: number }>;

type Attempt = Readonly<{ now: number; attempts: number }>;

const retained =
  (expiresMs: number, retainMs: number) =>
  (stagedAt: number): Timing => ({
    notBefore: stagedAt,
    expiresAt: stagedAt + expiresMs,
    retainUntil: stagedAt + retainMs,
  });

const announcement = (message: NoticeMessage, naturalKey: string): Policy => ({
  message,
  naturalKey,
  timing: retained(dayMs, weekMs),
  daytime: false,
  cap: Option.none(),
  askedAt: Option.none(),
});

const windowText = (text: TranscriptText, naturalKey: string): Policy =>
  announcement(NoticeMessage.Text({ text }), naturalKey);

const expiryWarning = ({
  template,
  naturalKey,
  leadMs,
  expiresAt,
}: Readonly<{
  template: TemplateNoticeKind;
  naturalKey: string;
  leadMs: number;
  expiresAt: number;
}>): Policy => ({
  ...announcement(NoticeMessage.Template({ template }), naturalKey),
  timing: () => ({ notBefore: expiresAt - leadMs, expiresAt, retainUntil: expiresAt }),
  daytime: true,
});

const policyOf = (notice: Notice): Policy =>
  Notice.match(notice, {
    Welcome: () => windowText(welcomeText, ""),
    WhatsAppConnected: () => windowText(connectedText, ""),
    ForwardingAddress: ({ address, enablement }) => windowText(address, enablement),
    ManualForwardOutcome: ({
      text,
      receipt,
    }: Readonly<{ text: TranscriptText; receipt: string }>) => windowText(text, receipt),
    PhotoOutcome: ({ text, message, askedAt }) => ({
      ...windowText(text, message),
      cap: Option.some({ count: photoOutcomeCap, withinMs: dayMs }),
      askedAt: Option.some(askedAt),
    }),
    HourlyPhotosSpent: ({ text, message, askedAt }) => ({
      ...windowText(text, message),
      cap: Option.some({ count: hourlyPhotosCap, withinMs: hourMs }),
      askedAt: Option.some(askedAt),
    }),
    DailyTurnsSpent: ({ text, resetsAt, limit, askedAt }) => ({
      ...windowText(text, `${resetsAt}/${limit}`),
      askedAt: Option.some(askedAt),
    }),
    UnsupportedSender: ({ text, digest }) => ({
      ...windowText(text, digest),
      cap: Option.some({ count: unsupportedSenderCap, withinMs: dayMs }),
    }),
    GmailForwardingVerified: ({ digest }) => ({
      ...announcement(NoticeMessage.Template({ template: "GmailForwardingVerified" }), digest),
      timing: retained(weekMs, weekMs),
      cap: Option.some({ count: gmailVerificationCap, withinMs: dayMs }),
    }),
    ProviderLinkReminder: ({ trialEndsAt }) =>
      expiryWarning({
        template: "ProviderLinkReminder",
        naturalKey: String(trialEndsAt),
        leadMs: linkingLeadMs,
        expiresAt: trialEndsAt,
      }),
    SupportedSendersChanged: ({ revision }) => ({
      ...windowText(supportedSendersChangedText, revision),
      timing: retained(weekMs, weekMs),
    }),
    OAuthConnectionExpiring: ({ connectionId, expiresAt }) =>
      expiryWarning({
        template: "OAuthConnectionExpiring",
        naturalKey: connectionId,
        leadMs: oauthConnectionExpiryLeadMs,
        expiresAt,
      }),
    TrialPeriodEnding: ({ trialEndsAt }) =>
      expiryWarning({
        template: "TrialPeriodEnding",
        naturalKey: String(trialEndsAt),
        leadMs: trialPeriodEndingLeadMs,
        expiresAt: trialEndsAt,
      }),
    CaptureNeedsReview: ({ item }) =>
      announcement(NoticeMessage.Template({ template: "CaptureNeedsReview" }), item),
  });

export const composeNoticeMessage = (notice: Notice): NoticeMessage => policyOf(notice).message;

export const scheduleNotice = ({ notice, stagedAt }: StagedNotice): NoticeSchedule => {
  const policy = policyOf(notice);

  return { naturalKey: policy.naturalKey, ...policy.timing(stagedAt) };
};

export const decideNoticeAdmission = (facts: CapFacts): NoticeAdmission => {
  if (facts.repeated) return "repeated";

  return Option.match(policyOf(facts.notice).cap, {
    onNone: (): NoticeAdmission => "staged",
    onSome: ({ count, withinMs }): NoticeAdmission =>
      facts.staged.filter((stagedAt) => stagedAt > facts.now - withinMs).length < count
        ? "staged"
        : "limited",
  });
};

export const retryNoticeAt = ({ now, attempts }: Attempt): number =>
  now + Math.min(firstRetryMs * 2 ** attempts, longestRetryMs);

const sendText = (facts: NoticeFacts, { message, askedAt }: Policy): NoticeDecision => {
  const windowOpen = [facts.lastInboundAt, askedAt].some(
    Option.exists((inboundAt) => facts.now < inboundAt + dayMs)
  );

  return windowOpen
    ? NoticeDecision.Send({ message })
    : NoticeDecision.Drop({ outcome: "window_closed" });
};

const sendInHours = (facts: NoticeFacts, policy: Policy): NoticeDecision => {
  const send = NoticeDecision.Send({ message: policy.message });

  if (!policy.daytime) return send;

  return Match.value(facts.window).pipe(
    Match.when({ status: "deferred" }, ({ until }) => NoticeDecision.Defer({ until })),
    Match.when({ status: "expired" }, () => NoticeDecision.Drop({ outcome: "expired" })),
    Match.orElse(() => send)
  );
};

export const decideNotice = (facts: NoticeFacts): NoticeDecision => {
  const policy = policyOf(facts.notice);

  if (facts.now >= facts.expiresAt) {
    return NoticeDecision.Drop({ outcome: facts.reachable ? "expired" : "unreachable" });
  }

  if (facts.now < facts.notBefore) return NoticeDecision.Defer({ until: facts.notBefore });

  if (!facts.reachable) return NoticeDecision.Defer({ until: retryNoticeAt(facts) });

  return NoticeMessage.$match(policy.message, {
    Text: () => sendText(facts, policy),
    Template: () => sendInHours(facts, policy),
  });
};

export const keepsContent = (notice: Notice): boolean =>
  readableNoticeKinds.some((kind) => kind === notice._tag);

export const outcomeOnceSeen = ({
  outcome,
  started,
}: Readonly<{
  outcome: Option.Option<NoticeOutcome>;
  started: boolean;
}>): Option.Option<NoticeOutcome> =>
  started ? outcome : Option.orElseSome(outcome, () => "withdrawn");
