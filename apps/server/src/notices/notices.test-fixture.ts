import { BigDecimal, DateTime, Duration, Effect, Option, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { TranscriptText } from "~/agent/model.pure";
import { categoryIds } from "~/categories/model.pure";
import { Sha256Digest } from "~/consent/model.pure";
import { native } from "~/test-support/user-store.test-fixture";
import { scheduleNotice } from "./decisions.pure";
import { ManualForwardResult, Notice } from "./model.pure";

export const fixtureNotices = ["full", "worst-case"] as const;

export type FixtureNotices = (typeof fixtureNotices)[number];

type Announced = Readonly<{ notice: Notice; ago: Duration.Input }>;

const repeatedNotices = 48;

const firstRepeatedHours = 2;

const uuidSuffixLength = 12;

const origin = "25670000-0000-4000-8000-000000000000";

const digestLength = 64;

const digest = Sha256Digest.make("a".repeat(digestLength));

const sentText = TranscriptText.make("Texto para WhatsApp");

const outcome = (result: ManualForwardResult): Notice =>
  Notice.cases.ManualForwardOutcome.make({ receipt: origin, text: sentText, outcome: result });

const pesos = (amount: string): typeof ManualForwardResult.cases.Duplicate.Type.money => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency: "COP",
});

const needsReview = outcome(ManualForwardResult.cases.NeedsReview.make({}));

const noticeSets: Readonly<Record<FixtureNotices, ReadonlyArray<Announced>>> = {
  full: [
    {
      ago: "5 minutes",
      notice: outcome(
        ManualForwardResult.cases.Captured.make({
          money: pesos("45900"),
          counterparty: Option.some("Éxito"),
          categoryId: categoryIds.mercado,
        })
      ),
    },
    { ago: "10 minutes", notice: needsReview },
    { ago: "20 hours", notice: Notice.cases.UnsupportedSender.make({ digest, text: sentText }) },
    { ago: "25 hours", notice: Notice.cases.GmailForwardingVerified.make({ digest }) },
    {
      ago: "49 hours",
      notice: outcome(
        ManualForwardResult.cases.Duplicate.make({
          money: pesos("28700"),
          counterparty: Option.some("Cabify"),
        })
      ),
    },
    {
      ago: "73 hours",
      notice: Notice.cases.ForwardingAddress.make({
        enablement: origin,
        address: TranscriptText.make("1106cbb7124a031cae4d502b847e514325f48f66@fidymail.com"),
      }),
    },
    { ago: "74 hours", notice: Notice.cases.Welcome.make({}) },
  ],
  "worst-case": [
    {
      ago: "1 minute",
      notice: outcome(
        ManualForwardResult.cases.Captured.make({
          money: pesos("999999999999.99"),
          counterparty: Option.some(
            "Cooperativa Multiactiva de Transportadores y Comerciantes del Suroccidente Colombiano, sede Buenaventura"
          ),
          categoryId: categoryIds.entretenimiento,
        })
      ),
    },
    {
      ago: "2 minutes",
      notice: outcome(
        ManualForwardResult.cases.Duplicate.make({
          money: pesos("1"),
          counterparty: Option.none(),
        })
      ),
    },
    ...Array.from({ length: repeatedNotices }, (_, index) => ({
      ago: Duration.hours(firstRepeatedHours + index),
      notice: needsReview,
    })),
  ],
};

const encodeNotice = Schema.encodeEffect(Schema.fromJsonString(Notice));

export const seedFixtureNotices = Effect.fn(function* (
  runtime: Miniflare,
  userId: string,
  notices: FixtureNotices
) {
  const now = yield* DateTime.now;

  const store = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: userId })
  );

  const insert = Effect.fnUntraced(function* ({ notice, ago }: Announced, index: number) {
    const id = `25670000-0000-4000-8000-${String(index + 1).padStart(uuidSuffixLength, "0")}`;
    const announced = now.pipe(DateTime.subtractDuration(ago), DateTime.toEpochMillis);
    const { retainUntil } = scheduleNotice({ notice, stagedAt: announced });
    const encoded = yield* encodeNotice(notice);

    yield* native(() =>
      store.exec(
        "INSERT INTO whatsapp_notices(id,user_id,kind,natural_key,notice_json,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,'unreachable')",
        id,
        userId,
        notice._tag,
        id,
        encoded,
        id,
        announced,
        announced,
        announced,
        retainUntil
      )
    );
  });

  yield* Effect.forEach(noticeSets[notices], insert, { discard: true });
});
