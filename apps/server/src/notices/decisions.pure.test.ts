import { expect, it } from "@effect/vitest";
import { Option, Schema, Struct } from "effect";
import { TranscriptText } from "~/agent/model.pure";
import { Sha256Digest } from "~/consent/model.pure";
import { NeedsReviewItemId } from "~/ingestion/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import { OAuthConnectionId } from "~/oauth-agents/model.pure";
import {
  composeNoticeMessage,
  decideNotice,
  decideNoticeAdmission,
  keepsContent,
  outcomeOnceSeen,
  scheduleNotice,
} from "./decisions.pure";
import {
  ManualForwardResult,
  Notice,
  NoticeDecision,
  type NoticeFacts,
  NoticeMessage,
  NoticeOutcome,
  ReadableNotice,
} from "./model.pure";

const hour = 3_600_000;

const day = 86_400_000;

const now = 1_800_000_000_000;

const id = "10000000-0000-4000-8000-000000000001";

const digest = Sha256Digest.make("a".repeat(64));

const text = TranscriptText.make("Texto del aviso");

const notices = Notice.cases;

const forwarding = notices.ForwardingAddress.make({ enablement: id, address: text });

const forwardOutcome = notices.ManualForwardOutcome.make({
  receipt: id,
  text,
  outcome: ManualForwardResult.cases.NeedsReview.make({}),
});

const gmail = notices.GmailForwardingVerified.make({ digest });

const reminder = notices.ProviderLinkReminder.make({ trialEndsAt: now });

const unsupported = notices.UnsupportedSender.make({ digest, text });

const photo = (askedAt: number): Notice =>
  notices.PhotoOutcome.make({ message: "wamid.1", askedAt, text });

const hourlyPhotos = (askedAt: number): Notice =>
  notices.HourlyPhotosSpent.make({ message: "wamid.1", askedAt, text });

const turnsSpent = (askedAt: number): Notice =>
  notices.DailyTurnsSpent.make({ resetsAt: now + hour, limit: 10, askedAt, text });

const welcome = notices.Welcome.make({});

const connected = notices.WhatsAppConnected.make({});

const facts = (overrides: Partial<NoticeFacts>): NoticeFacts => ({
  notice: forwarding,
  now,
  notBefore: now,
  expiresAt: now + 1,
  attempts: 0,
  reachable: true,
  lastInboundAt: Option.some(now),
  timeZone: IanaTimeZone.make("America/Bogota"),
  window: { status: "ready" },
  ...overrides,
});

const { Send, Defer, Drop } = NoticeDecision;

const sendText = Send({ message: NoticeMessage.Text({ text }) });

const sendGmail = Send({
  message: NoticeMessage.Template({ template: "GmailForwardingVerified" }),
});

const sendReminder = Send({
  message: NoticeMessage.Template({ template: "ProviderLinkReminder" }),
});

const lastInboundAt = Option.some(now - 30 * hour);

it.each<readonly [string, Partial<NoticeFacts>, NoticeDecision]>([
  ["sends text just inside 24 hours", { lastInboundAt: Option.some(now - day + 1) }, sendText],
  [
    "drops text at 24 hours",
    { lastInboundAt: Option.some(now - day) },
    Drop({ outcome: "window_closed" }),
  ],
  [
    "drops text without a User message",
    { lastInboundAt: Option.none() },
    Drop({ outcome: "window_closed" }),
  ],
  [
    "answers a message whose Turn was refused, though no other is recent",
    { notice: turnsSpent(now - day + 1), lastInboundAt },
    sendText,
  ],
  [
    "drops that answer at 24 hours",
    { notice: turnsSpent(now - day), lastInboundAt },
    Drop({ outcome: "window_closed" }),
  ],
  [
    "answers a photo, though no other message is recent",
    { notice: photo(now - day + 1), lastInboundAt },
    sendText,
  ],
  [
    "drops the answer to a photo at 24 hours",
    { notice: photo(now - day), lastInboundAt },
    Drop({ outcome: "window_closed" }),
  ],
  [
    "answers a photo over the hour's limit, though no other message is recent",
    { notice: hourlyPhotos(now - day + 1), lastInboundAt },
    sendText,
  ],
  [
    "sends the Gmail template in an expired delivery window",
    { notice: gmail, lastInboundAt, window: { status: "expired" } },
    sendGmail,
  ],
  [
    "sends the Gmail template in a deferred delivery window",
    { notice: gmail, lastInboundAt, window: { status: "deferred", until: now + hour } },
    sendGmail,
  ],
  [
    "waits for the earliest instant",
    { notBefore: now + 1, expiresAt: now + day },
    Defer({ until: now + 1 }),
  ],
  ["expires at the expiry", { expiresAt: now }, Drop({ outcome: "expired" })],
  ["sends the reminder in a ready window", { notice: reminder, lastInboundAt }, sendReminder],
  [
    "defers the reminder with its window",
    { notice: reminder, window: { status: "deferred", until: now + hour } },
    Defer({ until: now + hour }),
  ],
  [
    "drops the reminder with its window",
    { notice: reminder, window: { status: "expired" } },
    Drop({ outcome: "expired" }),
  ],
  [
    "retries an unreachable User after a second",
    { reachable: false },
    Defer({ until: now + 1000 }),
  ],
  [
    "backs off to 8 seconds on the fourth attempt",
    { reachable: false, attempts: 3 },
    Defer({ until: now + 8000 }),
  ],
  [
    "never backs off beyond an hour",
    { reachable: false, attempts: 12 },
    Defer({ until: now + hour }),
  ],
  [
    "gives up on an unreachable User at the expiry",
    { reachable: false, expiresAt: now },
    Drop({ outcome: "unreachable" }),
  ],
])("%s", (_behavior, overrides, decision) => {
  expect(decideNotice(facts(overrides))).toStrictEqual(decision);
});

it("schedules each Notice from its staging instant or its trial end", () => {
  const stagedAt = now - 10 * day;

  expect(scheduleNotice({ notice: reminder, stagedAt })).toEqual({
    naturalKey: "1800000000000",
    notBefore: now - 3 * day,
    expiresAt: now,
    retainUntil: now,
  });
  expect(scheduleNotice({ notice: forwardOutcome, stagedAt })).toEqual({
    naturalKey: id,
    notBefore: stagedAt,
    expiresAt: stagedAt + day,
    retainUntil: stagedAt + 7 * day,
  });
  expect(scheduleNotice({ notice: unsupported, stagedAt })).toEqual({
    naturalKey: digest,
    notBefore: stagedAt,
    expiresAt: stagedAt + day,
    retainUntil: stagedAt + 7 * day,
  });
  expect(scheduleNotice({ notice: gmail, stagedAt })).toEqual({
    naturalKey: digest,
    notBefore: stagedAt,
    expiresAt: stagedAt + 7 * day,
    retainUntil: stagedAt + 7 * day,
  });
  expect(scheduleNotice({ notice: welcome, stagedAt }).naturalKey).toBe("");
});

it.each([
  { kind: "unsupported senders", notice: unsupported, cap: 3, within: day },
  { kind: "Gmail verifications", notice: gmail, cap: 5, within: day },
  { kind: "photo outcomes", notice: photo(now), cap: 64, within: day },
  {
    kind: "answers to photos over the hour's limit",
    notice: hourlyPhotos(now),
    cap: 1,
    within: hour,
  },
])("limits $kind to $cap in any $within ms", ({ notice, cap, within }) => {
  const earlier = Array.from({ length: cap - 1 }, () => now);

  const admit = (oldest: number, repeated: boolean): string =>
    decideNoticeAdmission({ notice, now, repeated, staged: [oldest, ...earlier] });

  expect(admit(now - within, false)).toBe("staged");
  expect(admit(now - within + 1, false)).toBe("limited");
  expect(admit(now - within + 1, true)).toBe("repeated");
});

it("does not limit other Notices", () => {
  const staged = Array.from({ length: 100 }, () => now);

  for (const notice of [welcome, connected, forwarding, forwardOutcome, reminder]) {
    expect(decideNoticeAdmission({ notice, now, repeated: false, staged })).toBe("staged");
  }
});

it("sends a forwarding address alone and fixed copy for the welcome and the connection", () => {
  const copies = [
    "Texto del aviso",
    "¡Listo! Ya tienes tu cuenta en Fidy. Cuéntame tus gastos como se los contarías a un amigo y yo los registro.\n\nPrueba: *almuerzo 25 mil*",
    "¡Listo! Este WhatsApp ya está conectado a tu cuenta de Fidy. Escríbeme tus gastos cuando quieras, por ejemplo: *almuerzo 25 mil*",
  ];

  expect([forwarding, welcome, connected].map(composeNoticeMessage)).toStrictEqual(
    copies.map((copy) => NoticeMessage.Text({ text: TranscriptText.make(copy) }))
  );
});

it("settles a Notice with one of seven outcomes", () => {
  const outcomes = [
    "accepted",
    "rejected",
    "ambiguous",
    "window_closed",
    "withdrawn",
    "unreachable",
    "expired",
  ];

  expect([...outcomes, "delivered", ""].filter(Schema.is(NoticeOutcome))).toEqual(outcomes);
});

const connectionId = OAuthConnectionId.make("10000000-0000-4000-8000-000000000901");

const item = NeedsReviewItemId.make("10000000-0000-4000-8000-000000000902");

const expiring = notices.OAuthConnectionExpiring.make({
  connectionId,
  expiresAt: now,
  reconnectPath: "https://api.fidyapp.com/mcp",
});

const trialEnding = notices.TrialPeriodEnding.make({ trialEndsAt: now });

const review = notices.CaptureNeedsReview.make({ item });

const sendersChanged = notices.SupportedSendersChanged.make({
  revision: "senders-1a2b3c4d",
  criteria: "from:(BBVA@bbvanet.com.co)",
});

it("schedules each warning before its expiry and each announcement from its staging instant", () => {
  const stagedAt = now - 10 * day;

  expect(scheduleNotice({ notice: expiring, stagedAt })).toEqual({
    naturalKey: connectionId,
    notBefore: now - 3 * day,
    expiresAt: now,
    retainUntil: now,
  });
  expect(scheduleNotice({ notice: trialEnding, stagedAt })).toEqual({
    naturalKey: "1800000000000",
    notBefore: now - day,
    expiresAt: now,
    retainUntil: now,
  });
  expect(scheduleNotice({ notice: review, stagedAt })).toEqual({
    naturalKey: item,
    notBefore: stagedAt,
    expiresAt: stagedAt + day,
    retainUntil: stagedAt + 7 * day,
  });
  expect(scheduleNotice({ notice: sendersChanged, stagedAt })).toEqual({
    naturalKey: "senders-1a2b3c4d",
    notBefore: stagedAt,
    expiresAt: stagedAt + 7 * day,
    retainUntil: stagedAt + 7 * day,
  });
});

it.each([
  { notice: expiring, template: "OAuthConnectionExpiring", waits: true },
  { notice: trialEnding, template: "TrialPeriodEnding", waits: true },
  { notice: review, template: "CaptureNeedsReview", waits: false },
] as const)("sends $template by template, waiting for daytime: $waits", (example) => {
  const send = Send({ message: NoticeMessage.Template({ template: example.template }) });
  const deferred = { status: "deferred", until: now + hour } as const;
  const { notice } = example;

  expect(decideNotice(facts({ notice, lastInboundAt: Option.none() }))).toStrictEqual(send);
  expect(decideNotice(facts({ notice, window: deferred }))).toStrictEqual(
    example.waits ? Defer({ until: now + hour }) : send
  );
});

it("tells the User to update the Gmail filter when the supported senders change", () => {
  expect(composeNoticeMessage(sendersChanged)).toStrictEqual(
    NoticeMessage.Text({
      text: TranscriptText.make(
        "Cambiaron los remitentes compatibles con el reenvío automático. Para seguir registrando tus gastos por correo, actualiza el filtro de Gmail con los remitentes actuales."
      ),
    })
  );
});

it.each<readonly [string, Notice, boolean]>([
  ["Welcome", welcome, true],
  ["ForwardingAddress", forwarding, true],
  ["ManualForwardOutcome", forwardOutcome, true],
  ["UnsupportedSender", unsupported, true],
  ["GmailForwardingVerified", gmail, true],
  ["ProviderLinkReminder", reminder, true],
  ["SupportedSendersChanged", sendersChanged, true],
  ["OAuthConnectionExpiring", expiring, true],
  ["TrialPeriodEnding", trialEnding, true],
  ["CaptureNeedsReview", review, true],
  ["WhatsAppConnected", connected, false],
  ["PhotoOutcome", photo(now), false],
  ["HourlyPhotosSpent", hourlyPhotos(now), false],
  ["DailyTurnsSpent", turnsSpent(now), false],
])("keeps the content of a settled %s only when it can be read: %#", (_kind, notice, keeps) => {
  expect(keepsContent(notice)).toBe(keeps);
});

it("withdraws a seen Notice only while nothing was sent or settled", () => {
  const settled = Option.some<NoticeOutcome>("unreachable");

  expect(outcomeOnceSeen({ outcome: Option.none(), started: false })).toEqual(
    Option.some("withdrawn")
  );
  expect(outcomeOnceSeen({ outcome: Option.none(), started: true })).toEqual(Option.none());
  expect(outcomeOnceSeen({ outcome: settled, started: false })).toEqual(settled);
  expect(outcomeOnceSeen({ outcome: settled, started: true })).toEqual(settled);
});

it("keeps in a readable Notice only the content that it shows", () => {
  const readable = Schema.decodeUnknownSync(ReadableNotice);

  expect([readable(forwarding), readable(forwardOutcome)]).toStrictEqual([
    Struct.omit(forwarding, ["enablement"]),
    Struct.omit(forwardOutcome, ["receipt", "text"]),
  ]);
});
