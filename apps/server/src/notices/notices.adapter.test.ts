import { it } from "@effect/vitest";
import { BigDecimal, Clock, DateTime, Effect, Option, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { TranscriptText } from "~/agent/model.pure";
import { categoryIds } from "~/categories/model.pure";
import { manualForward } from "~/test-support/forwarding-journey.test-fixture";
import { kapsoWebhookSecret, portfolio } from "~/ingestion/in-process-core.test-fixture";
import {
  type InProcessUser,
  type Journey,
  openWindow,
  startJourney,
} from "~/ingestion/in-process-user.test-fixture";
import { newId } from "~/secret-material/secret-material";
import { ListedNotice, maximumListedNotices } from "./declarations";
import { ManualForwardResult, Notice, NoticeId, ReadableNotice } from "./model.pure";

const hourMs = 3_600_000;

const dayMs = 86_400_000;

const supported = "DAVIbankInforma@davibank.com";

const purchase = `<p>DAVIbank te notifica una compra con tu tarjeta Visa Oro</p><table>${[
  ["Comercio", "COMERCIO FICTICIO"],
  ["Monto", "1,012,500"],
  ["Fecha", "2026/01/15"],
  ["Hora", "10:15:30"],
]
  .map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`)
  .join("")}</table>`;

const Disclosed = Schema.Struct({
  data: Schema.Struct({ address: Schema.Struct({ address: Schema.String }) }),
});

const Listed = Schema.Struct({ data: ListedNotice.pipe(Schema.toCodecJson, Schema.Array) });

const noticeId = "20000000-0000-4000-8000-000000000001";

const bodyOf = (response: Response): Effect.Effect<unknown> =>
  Effect.orDie(Effect.tryPromise(() => response.json()));

const listed = Effect.fn(function* (user: InProcessUser) {
  const response = yield* user.app("/notices");
  expect(response.status).toBe(200);

  return (yield* Schema.decodeUnknownEffect(Listed)(yield* bodyOf(response))).data;
});

const isSeen = ({ seenAt }: ListedNotice): boolean => Option.isSome(seenAt);

const marked = Effect.fn(function* (user: InProcessUser, ids: ReadonlyArray<string>) {
  const response = yield* user.app("/notices/seen", { body: { ids } });
  expect(response.status).toBe(200);

  return yield* bodyOf(response);
});

const start = Effect.fn(function* () {
  const journey = startJourney();
  const user = yield* journey.join({ phone: true });
  journey.replies("category", [{ confidence: "confident", category: "Restaurantes" }]);
  const disclosed = yield* bodyOf(yield* user.app("/ingestion/email-forwarding"));
  const { address } = (yield* Schema.decodeUnknownEffect(Disclosed)(disclosed)).data.address;

  return {
    journey,
    user,
    address,
    forward: (html: string, quotedSender: string = supported): Effect.Effect<number> =>
      Effect.tap(
        user.sendEmail(address, manualForward({ to: address, quotedSender, html })),
        () => journey.settle
      ),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.live("lists what became of a Manual forward until and after the User sees it", () =>
  Effect.gen(function* () {
    const { user, forward } = yield* start();
    expect(yield* listed(user)).toEqual([]);

    yield* forward(purchase);

    const [notice, ...rest] = yield* listed(user);
    expect(rest).toEqual([]);
    expect(notice?.seenAt).toEqual(Option.none());
    expect(notice?.notice).toEqual(
      ReadableNotice.cases.ManualForwardOutcome.make({
        outcome: ManualForwardResult.cases.Captured.make({
          money: { amount: BigDecimal.make(1_012_500n, 0), currency: "COP" },
          counterparty: Option.some("COMERCIO FICTICIO"),
          categoryId: categoryIds.restaurantes,
        }),
      })
    );

    const ids = [String(notice?.id)];
    expect(yield* marked(user, ids)).toEqual({ data: { marked: 1 }, next: [] });
    expect(yield* marked(user, ids)).toEqual({ data: { marked: 0 }, next: [] });

    const seen = yield* listed(user);
    expect(seen).toEqual([{ ...notice, seenAt: seen[0]?.seenAt }]);
    expect(seen.map(isSeen)).toEqual([true]);
  })
);

const Sent = Schema.Struct({
  correlation: Schema.String,
  message: Schema.OptionFromNullOr(Schema.String),
});

const whatsAppReports = Effect.fn(function* (user: InProcessUser, status: "delivered" | "failed") {
  const [sent] = yield* Schema.decodeUnknownEffect(Schema.Array(Sent))(
    user.rows("SELECT correlation,provider_message_id AS message FROM whatsapp_deliveries")
  );

  const id = Option.fromUndefinedOr(sent).pipe(
    Option.flatMap(({ message }) => message),
    Option.getOrElse(() => "wamid.notice")
  );

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    phone_number_id: portfolio,
    message: {
      id,
      kapso: {
        statuses: [
          {
            id,
            status,
            timestamp: String(Math.floor((yield* Clock.currentTimeMillis) / 1000)),
            biz_opaque_callback_data: sent?.correlation,
            recipient_user_id: user.recipient,
            errors: status === "failed" ? [{ code: 131_026 }] : [],
          },
        ],
      },
    },
  });

  yield* user.app("/providers/kapso/callback", {
    body,
    headers: {
      "x-webhook-event": `whatsapp.message.${status}`,
      "x-webhook-signature": new Bun.CryptoHasher("sha256", kapsoWebhookSecret)
        .update(body)
        .digest("hex"),
      "x-idempotency-key": status,
    },
  });
});

it.live("stays new in the app until WhatsApp confirms it arrived", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start();
    openWindow({ user, instant: yield* Clock.currentTimeMillis });
    yield* forward(purchase);
    expect(journey.messages()).toHaveLength(1);
    expect((yield* listed(user)).map(isSeen)).toEqual([false]);

    yield* whatsAppReports(user, "failed");
    yield* journey.settle;
    expect(user.rows("SELECT state FROM whatsapp_deliveries")).toEqual([{ state: "rejected" }]);
    expect((yield* listed(user)).map(isSeen)).toEqual([false]);

    yield* whatsAppReports(user, "delivered");
    yield* journey.settle;
    expect((yield* listed(user)).map(isSeen)).toEqual([true]);
  })
);

it.live.each([
  { title: "sends a waiting Notice by WhatsApp once its window opens", seen: false, messages: 1 },
  {
    title: "does not send by WhatsApp a Notice already seen in the app",
    seen: true,
    messages: 0,
  },
])("$title", (expected) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { journey, user, forward } = yield* start();
    yield* forward(purchase);
    expect(journey.messages()).toEqual([]);
    const [waiting] = yield* listed(user);

    if (expected.seen) yield* marked(user, [String(waiting?.id)]);

    openWindow({ user, instant: now });
    vi.setSystemTime(now + hourMs);
    yield* journey.settle;
    expect(journey.messages()).toHaveLength(expected.messages);
    expect((yield* listed(user)).map(isSeen)).toEqual([expected.seen]);
  })
);

it.live.each([
  { title: "keeps a Notice WhatsApp could not deliver for a week, still new", seen: false },
  { title: "deletes a Notice seen in the app a week after it was told", seen: true },
])("$title", ({ seen }) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { journey, user, forward } = yield* start();
    yield* forward(purchase);
    const [told] = yield* listed(user);

    if (seen) yield* marked(user, [String(told?.id)]);

    vi.setSystemTime(now + 2 * dayMs);
    yield* journey.settle;
    expect(journey.messages()).toEqual([]);
    expect((yield* listed(user)).map(isSeen)).toEqual([seen]);

    vi.setSystemTime(now + 7 * dayMs);
    expect(yield* listed(user)).toEqual([]);
    yield* journey.settle;
    expect(user.rows("SELECT id FROM notices")).toEqual([]);
  })
);

const waitingToSend = Effect.fn(function* () {
  const now = yield* Clock.currentTimeMillis;
  vi.useFakeTimers({ toFake: ["Date"], now });
  const started = yield* start();
  yield* started.forward(purchase);
  const [notice] = yield* listed(started.user);
  openWindow({ user: started.user, instant: now });
  vi.setSystemTime(now + hourMs);

  return { ...started, see: marked(started.user, [String(notice?.id)]) };
});

const whenSending = (
  journey: Journey,
  answer: (delivered: Effect.Effect<Response>) => Effect.Effect<Response>
): void => {
  vi.stubGlobal("fetch", (...sent: Parameters<typeof globalThis.fetch>) => {
    const url = new Request(...sent).url;
    const delivered = Effect.orDie(Effect.tryPromise(() => journey.outbound(...sent)));
    const isMessage = url.includes("kapso") && url.endsWith("/messages");

    return Effect.runPromise(isMessage ? answer(delivered) : delivered);
  });
};

const oncePreparing = (
  { directory }: Journey,
  user: InProcessUser,
  see: Effect.Effect<unknown>
): void => {
  const reserve = directory.fetch.bind(directory);

  const seeing = vi.spyOn(directory, "fetch").mockImplementation((...asked) => {
    if (user.rows("SELECT id FROM notices WHERE attempts>0").length === 0) {
      return reserve(...asked);
    }

    seeing.mockImplementation(reserve);

    return Effect.runPromise(see).then(() => reserve(...asked));
  });
};

const outcomes = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows("SELECT outcome,seen_ms IS NOT NULL AS seen FROM notices");

it.live("does not send a Notice seen while WhatsApp prepares its send", () =>
  Effect.gen(function* () {
    const { journey, user, see } = yield* waitingToSend();
    oncePreparing(journey, user, see);
    yield* journey.settle;
    expect(journey.messages()).toEqual([]);
    expect(outcomes(user)).toEqual([{ outcome: "withdrawn", seen: 1 }]);
    expect(user.rows("SELECT state,started_ms FROM whatsapp_deliveries")).toEqual([
      { state: "staged", started_ms: null },
    ]);
  })
);

it.live.each([
  { answer: "accepts", outcome: "accepted", status: 200 },
  { answer: "refuses", outcome: "rejected", status: 400 },
])("sends once a Notice seen while WhatsApp $answer it", ({ outcome, status }) =>
  Effect.gen(function* () {
    const { journey, user, see } = yield* waitingToSend();
    const sends: number[] = [];

    whenSending(journey, (delivered) => {
      sends.push(status);

      return Effect.andThen(
        see,
        status === 200 ? delivered : Effect.succeed(Response.json({ error: "refused" }, { status }))
      );
    });

    yield* journey.settle;
    expect(sends).toEqual([status]);
    expect(outcomes(user)).toEqual([{ outcome, seen: 1 }]);
  })
);

it.live("stops being new when WhatsApp confirms a delivery whose answer was lost", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* waitingToSend();

    whenSending(journey, (delivered) =>
      Effect.andThen(delivered, Effect.die(new TypeError("connection lost")))
    );

    yield* journey.settle;
    expect(journey.messages()).toHaveLength(1);
    expect(outcomes(user)).toEqual([{ outcome: "ambiguous", seen: 0 }]);

    yield* whatsAppReports(user, "delivered");
    yield* journey.settle;
    expect((yield* listed(user)).map(isSeen)).toEqual([true]);
  })
);

it.live("never repeats a send that started, even when its Notice is then seen", () =>
  Effect.gen(function* () {
    const { journey, user, see } = yield* waitingToSend();
    user.rows("UPDATE notices SET started_ms=staged_ms");
    yield* see;
    yield* journey.settle;
    expect(journey.messages()).toEqual([]);
    expect(outcomes(user)).toEqual([{ outcome: "ambiguous", seen: 1 }]);
  })
);

it.live("lists an older unseen Notice before the seen ones that no longer fit", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { user } = yield* start();
    const older = NoticeId.make(noticeId);

    const notice = yield* Schema.encodeEffect(Schema.fromJsonString(Notice))(
      Notice.cases.Welcome.make({})
    );

    yield* Effect.forEach(Array.from({ length: maximumListedNotices + 1 }).keys(), (index) =>
      Effect.sync(() =>
        user.rows(
          "INSERT INTO notices(id,user_id,kind,natural_key,notice_json,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,outcome,seen_ms) VALUES(?,?,'Welcome',?,?,?,?,?,?,?,'accepted',?)",
          index === 0 ? older : newId(),
          user.user,
          String(index),
          notice,
          String(index),
          now - dayMs + index,
          now - dayMs + index,
          now + dayMs,
          now + dayMs,
          index === 0 ? null : now
        )
      )
    );

    const notices = yield* listed(user);
    expect(notices).toHaveLength(maximumListedNotices);
    expect(notices.at(-1)?.id).toBe(older);
    expect(notices.map(isSeen).indexOf(false)).toBe(maximumListedNotices - 1);
  })
);

it.live("neither lists nor marks another User's Notices", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start();
    yield* forward(purchase);
    const [notice] = yield* listed(user);
    const other = yield* journey.join();

    expect(yield* listed(other)).toEqual([]);
    expect(yield* marked(other, [String(notice?.id)])).toMatchObject({ data: { marked: 0 } });
    expect((yield* listed(user)).map(isSeen)).toEqual([false]);
  })
);

it.live("lets a read-only agent read Notices and not mark them", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start();
    yield* forward(purchase);
    const now = yield* Clock.currentTimeMillis;
    const [shortId, patId] = ["readonly", newId()];
    const token = `fin_${shortId}_${"p".repeat(43)}`;
    const expires = now + 7 * dayMs;
    user.rows(
      "INSERT INTO pats(id,user_id,short_id,bearer_digest,recipient_label,scopes_json,lifetime_days,created_at_ms,issued_at_ms,expires_at_ms,request_id) VALUES(?,?,?,?,'agent','[\"read\"]',7,?,?,?,?)",
      patId,
      user.user,
      shortId,
      new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()).buffer,
      now,
      now,
      expires,
      patId
    );
    journey.directoryRows(
      "INSERT INTO pat_routes VALUES (?,?,?,?,?)",
      shortId,
      user.user,
      patId,
      "route",
      expires
    );
    const headers = { authorization: `Bearer ${token}` };
    const read = yield* user.app("/notices", { headers });
    const { data } = yield* Schema.decodeUnknownEffect(Listed)(yield* bodyOf(read));
    const ids = data.map(({ id }) => id);
    expect(ids).toHaveLength(1);

    expect((yield* user.app("/notices/seen", { headers, body: { ids } })).status).toBe(403);
    expect((yield* listed(user)).map(isSeen)).toEqual([false]);
  })
);

it.live("lists the newest first and leaves out what only answers a WhatsApp message", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { journey, user, address, forward } = yield* start();
    yield* user.whatsApp({ type: "image", image: { id: "media_photo_receipt" } });
    yield* journey.settle;
    expect(user.rows("SELECT kind FROM notices")).toEqual([{ kind: "PhotoOutcome" }]);

    vi.setSystemTime(now + hourMs);
    yield* user.app("/ingestion/email-forwarding", { method: "POST" });
    vi.setSystemTime(now + 2 * hourMs);
    yield* forward("<p>Aviso</p>", "avisos@desconocido.com");

    expect((yield* listed(user)).map(({ notice }) => notice)).toEqual([
      ReadableNotice.cases.UnsupportedSender.make({}),
      ReadableNotice.cases.ForwardingAddress.make({ address: TranscriptText.make(address) }),
    ]);
  })
);

it.live("shows the linking reminder from its due day until the User links a provider", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { user } = yield* start();
    const [due, trialEndsAt] = [now + dayMs, now + 4 * dayMs];
    user.rows(
      "UPDATE users SET trial_started_at_ms=?,trial_ends_at_ms=?",
      trialEndsAt - 7 * dayMs,
      trialEndsAt
    );
    user.rows(
      "INSERT INTO notices(id,user_id,kind,natural_key,notice_json,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,due_ms) VALUES(?,?,'ProviderLinkReminder','trial',?,'reminder',?,?,?,?,?)",
      noticeId,
      user.user,
      yield* Schema.encodeEffect(Schema.fromJsonString(Notice))(
        Notice.cases.ProviderLinkReminder.make({ trialEndsAt })
      ),
      now,
      due,
      trialEndsAt,
      trialEndsAt,
      due
    );
    expect(yield* listed(user)).toEqual([]);

    vi.setSystemTime(due);
    expect(yield* listed(user)).toEqual([
      ListedNotice.make({
        id: NoticeId.make(noticeId),
        notice: ReadableNotice.cases.ProviderLinkReminder.make({}),
        announcedAt: DateTime.makeUnsafe(due),
        seenAt: Option.none(),
      }),
    ]);

    user.rows(
      "INSERT INTO provider_credentials(issuer,subject,user_id,established_at_ms) VALUES('https://accounts.google.com','linked',?,?)",
      user.user,
      due
    );
    expect(yield* listed(user)).toEqual([]);
  })
);

it.live("repeats the result of a batch that marks Notices, without recording twice", () =>
  Effect.gen(function* () {
    const user = yield* startJourney().join();

    const batch = {
      headers: { "Fidy-Retry-Key": "one-batch" },
      body: {
        calls: [
          {
            callId: "30000000-0000-4000-8000-000000000001",
            operation: "transactions.createTransaction",
            input: {
              payload: {
                money: { amount: "25000", currency: "COP" },
                direction: "outflow",
                occurredAt: "2026-09-06T00:00:00Z",
                counterparty: "Cafe Central",
              },
            },
          },
          {
            callId: "30000000-0000-4000-8000-000000000002",
            operation: "notices.markNoticesSeen",
            input: { payload: { ids: [noticeId] } },
          },
        ],
      },
    };

    const first = yield* user.app("/operations/atomic-batch", batch);
    const again = yield* user.app("/operations/atomic-batch", batch);

    expect([first.status, again.status]).toEqual([200, 200]);
    expect(yield* bodyOf(again)).toEqual(yield* bodyOf(first));
    expect(user.rows("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 1 }]);
  })
);

it.live("marks Notices for a caller that sends a retry key", () =>
  Effect.gen(function* () {
    const { user, forward } = yield* start();
    yield* forward(purchase);
    const ids = (yield* listed(user)).map(({ id }) => id);

    const response = yield* user.app("/notices/seen", {
      headers: { "Fidy-Retry-Key": "one-mark" },
      body: { ids },
    });

    expect(response.status).toBe(200);
    expect(yield* bodyOf(response)).toEqual({ data: { marked: 1 }, next: [] });
    expect((yield* listed(user)).map(isSeen)).toEqual([true]);
  })
);
