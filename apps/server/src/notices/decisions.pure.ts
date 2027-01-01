import { Data, Match, Option } from "effect";
import { dayMs, hourMs } from "~/kernel/time.pure";
import { TranscriptText } from "~/agent/model.pure";
import {
  type CapFacts,
  Notice,
  type NoticeAdmission,
  NoticeDecision,
  type NoticeFacts,
  NoticeMessage,
  type NoticeSchedule,
} from "./model.pure";
import type { OAuthConnectionId } from "~/oauth-agents/model.pure";

const daysPerWeek = 7;

const weekMs = daysPerWeek * dayMs;

const linkingLeadDays = 3;

const linkingLeadMs = linkingLeadDays * dayMs;

export const oauthConnectionExpiryLeadMs = 3 * dayMs;

export const trialPeriodEndingLeadMs = dayMs;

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

export type NoticeFreshnessDependency = Data.TaggedEnum<{
  Independent: {};
  ProviderLink: { readonly trialEndsAt: number };
  TrialPeriod: { readonly trialEndsAt: number };
  OAuthConnection: {
    readonly connectionId: OAuthConnectionId;
    readonly expiresAt: number;
  };
}>;

export const NoticeFreshnessDependency = Data.taggedEnum<NoticeFreshnessDependency>();

const independent = NoticeFreshnessDependency.Independent();

export type NoticePolicy = Readonly<{
  message: NoticeMessage;
  naturalKey: string;
  timing: (stagedAt: number) => Timing;
  daytime: boolean;
  cap: Option.Option<Cap>;
  askedAt: Option.Option<number>;
  agentVisible: boolean;
  wantedWhile: NoticeFreshnessDependency;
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

const windowText = (text: TranscriptText, naturalKey: string): NoticePolicy => ({
  message: NoticeMessage.Text({ text }),
  naturalKey,
  timing: retained(dayMs, weekMs),
  daytime: false,
  cap: Option.none(),
  askedAt: Option.none(),
  agentVisible: true,
  wantedWhile: independent,
});

const expiryWarning = (notice: {
  readonly naturalKey: string;
  readonly template: "OAuthConnectionExpiring" | "TrialPeriodEnding";
  readonly notBefore: number;
  readonly expiresAt: number;
  readonly wantedWhile: NoticeFreshnessDependency;
}): NoticePolicy => ({
  message: NoticeMessage.Template({ template: notice.template }),
  naturalKey: notice.naturalKey,
  timing: () => ({
    notBefore: notice.notBefore,
    expiresAt: notice.expiresAt,
    retainUntil: notice.expiresAt,
  }),
  daytime: true,
  cap: Option.none(),
  askedAt: Option.none(),
  agentVisible: true,
  wantedWhile: notice.wantedWhile,
});

const unsupportedSender = (text: TranscriptText, digest: string): NoticePolicy => ({
  ...windowText(text, digest),
  timing: retained(dayMs, dayMs),
  cap: Option.some({ count: unsupportedSenderCap, withinMs: dayMs }),
});

const gmailVerification = (digest: string): NoticePolicy => ({
  message: NoticeMessage.Template({ template: "GmailForwardingVerified" }),
  naturalKey: digest,
  timing: retained(weekMs, weekMs),
  daytime: false,
  cap: Option.some({ count: gmailVerificationCap, withinMs: dayMs }),
  askedAt: Option.none(),
  agentVisible: true,
  wantedWhile: independent,
});

const linkReminder = (trialEndsAt: number): NoticePolicy => ({
  message: NoticeMessage.Template({ template: "ProviderLinkReminder" }),
  naturalKey: String(trialEndsAt),
  timing: () => ({
    notBefore: trialEndsAt - linkingLeadMs,
    expiresAt: trialEndsAt,
    retainUntil: trialEndsAt,
  }),
  daytime: true,
  cap: Option.none(),
  askedAt: Option.none(),
  agentVisible: true,
  wantedWhile: NoticeFreshnessDependency.ProviderLink({ trialEndsAt }),
});

const sendersChanged = (revision: string): NoticePolicy => ({
  message: NoticeMessage.Text({ text: supportedSendersChangedText }),
  naturalKey: revision,
  timing: retained(weekMs, weekMs),
  daytime: false,
  cap: Option.none(),
  askedAt: Option.none(),
  agentVisible: true,
  wantedWhile: independent,
});

const captureReview = (item: string): NoticePolicy => ({
  message: NoticeMessage.Template({ template: "CaptureNeedsReview" }),
  naturalKey: item,
  timing: retained(dayMs, weekMs),
  daytime: false,
  cap: Option.none(),
  askedAt: Option.none(),
  agentVisible: true,
  wantedWhile: independent,
});

export const noticePolicy = (notice: Notice): NoticePolicy =>
  Notice.match(notice, {
    Welcome: () => windowText(welcomeText, ""),
    WhatsAppConnected: () => ({ ...windowText(connectedText, ""), agentVisible: false }),
    ForwardingAddress: ({ address, enablement }) => windowText(address, enablement),
    ManualForwardOutcome: ({ text, receipt }) => windowText(text, receipt),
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
    UnsupportedSender: ({ text, digest }) => unsupportedSender(text, digest),
    GmailForwardingVerified: ({ digest }) => gmailVerification(digest),
    ProviderLinkReminder: ({ trialEndsAt }) => linkReminder(trialEndsAt),
    SupportedSendersChanged: ({ revision }) => sendersChanged(revision),
    OAuthConnectionExpiring: ({ connectionId, expiresAt }) =>
      expiryWarning({
        naturalKey: connectionId,
        template: "OAuthConnectionExpiring",
        notBefore: expiresAt - oauthConnectionExpiryLeadMs,
        expiresAt,
        wantedWhile: NoticeFreshnessDependency.OAuthConnection({ connectionId, expiresAt }),
      }),
    TrialPeriodEnding: ({ trialEndsAt }) =>
      expiryWarning({
        naturalKey: String(trialEndsAt),
        template: "TrialPeriodEnding",
        notBefore: trialEndsAt - trialPeriodEndingLeadMs,
        expiresAt: trialEndsAt,
        wantedWhile: NoticeFreshnessDependency.TrialPeriod({ trialEndsAt }),
      }),
    CaptureNeedsReview: ({ item }) => captureReview(item),
  });

export const composeNoticeMessage = (notice: Notice): NoticeMessage => noticePolicy(notice).message;

export const scheduleNotice = ({ notice, stagedAt }: StagedNotice): NoticeSchedule => {
  const policy = noticePolicy(notice);

  return { naturalKey: policy.naturalKey, ...policy.timing(stagedAt) };
};

export const decideNoticeAdmission = (facts: CapFacts): NoticeAdmission => {
  if (facts.repeated) return "repeated";

  return Option.match(noticePolicy(facts.notice).cap, {
    onNone: (): NoticeAdmission => "staged",
    onSome: ({ count, withinMs }): NoticeAdmission =>
      facts.staged.filter((stagedAt) => stagedAt > facts.now - withinMs).length < count
        ? "staged"
        : "limited",
  });
};

export const retryNoticeAt = ({ now, attempts }: Attempt): number =>
  now + Math.min(firstRetryMs * 2 ** attempts, longestRetryMs);

const sendText = (facts: NoticeFacts, { message, askedAt }: NoticePolicy): NoticeDecision => {
  const windowOpen = [facts.lastInboundAt, askedAt].some(
    Option.exists((inboundAt) => facts.now < inboundAt + dayMs)
  );

  return windowOpen
    ? NoticeDecision.Send({ message })
    : NoticeDecision.Drop({ outcome: "window_closed" });
};

const sendInHours = (facts: NoticeFacts, policy: NoticePolicy): NoticeDecision => {
  const send = NoticeDecision.Send({ message: policy.message });

  if (!policy.daytime) return send;

  return Match.value(facts.window).pipe(
    Match.when({ status: "deferred" }, ({ until }) => NoticeDecision.Defer({ until })),
    Match.when({ status: "expired" }, () => NoticeDecision.Drop({ outcome: "expired" })),
    Match.orElse(() => send)
  );
};

export const decideNotice = (facts: NoticeFacts): NoticeDecision => {
  const policy = noticePolicy(facts.notice);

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
