import { it } from "@effect/vitest";
import { Clock, Data, DateTime, Effect, Exit, Option, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import {
  type EmailCapacityCommand,
  emailCapacityUrl,
  mediaCapacityUrl,
} from "~/directory/directory-contract";
import { newId } from "~/secret-material/secret-material";
import { portfolio } from "./in-process-core.test-fixture";
import * as fc from "fast-check";
import emailWorker from "~/workers/email-worker";
import { manualForward } from "~/test-support/forwarding-journey.test-fixture";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";
import { workUrl } from "~/ingestion/internal/email-capture/hops";

const minuteMs = 60_000;

const dayMs = 86_400_000;

const retentionMs = 90 * dayMs;

const supported = "DAVIbankInforma@davibank.com";

const restaurants = "10000000-0000-4000-8000-000000000001";

const health = "10000000-0000-4000-8000-000000000007";

const card = "4111111111111111";

const account = "12345678901";

const confidentCategory = { confidence: "confident", category: "Restaurantes" };

const movement = {
  confidence: "confident",
  amount: "45000.50",
  currency: "USD",
  direction: "inflow",
  occurredAt: "2026-01-15T10:15:00-05:00",
  counterparty: "Café Uno",
};

const notice = `<p>Recibiste <b>USD 45,000.50</b> de Café Uno el 15 de enero de 2026.</p><div>Tarjeta ${card}, cuenta ${account}</div>`;

const purchase = ({
  counterparty = "COMERCIO FICTICIO",
  amount = "12,500",
  date = "2026/01/15",
  time = "10:15:30",
}: Partial<Record<"counterparty" | "amount" | "date" | "time", string>> = {}): string =>
  `<p><strong>DAVIbank</strong> te notifica que realizaste con tu tarjeta <span>Visa Oro</span> una compra:</p><table>${[
    ["Comercio", counterparty],
    ["Monto", amount],
    ["Fecha", date],
    ["Hora", time],
  ]
    .map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`)
    .join("")}</table>`;

const promised = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const Disclosed = Schema.Struct({
  data: Schema.Struct({ address: Schema.Struct({ address: Schema.String }) }),
});

type Mailbox = InProcessUser &
  Readonly<{
    address: string;
    forward: (html: string) => string;
    receive: (html: string) => Effect.Effect<number>;
  }>;

const openMailbox = Effect.fn(function* (journey: Journey, phone: boolean = false) {
  const user = yield* journey.join({ phone });
  const response = yield* user.app("/ingestion/email-forwarding");
  const body = yield* promised(() => response.json());
  const { address } = (yield* Schema.decodeUnknownEffect(Disclosed)(body)).data.address;

  const forward = (html: string): string =>
    manualForward({ to: address, quotedSender: supported, html });

  const mailbox: Mailbox = {
    ...user,
    address,
    forward,
    receive: (html) => user.sendEmail(address, forward(html)),
  };

  return mailbox;
});

const start = Effect.fn(function* (overrides?: Readonly<Record<string, string>>) {
  const journey = startJourney(overrides);

  return { journey, mailbox: yield* openMailbox(journey) };
});

const failed = (work: Effect.Effect<unknown>): Effect.Effect<boolean> =>
  work.pipe(Effect.exit, Effect.map(Exit.isFailure));

const receiptsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT * FROM forwarded_email_receipts ORDER BY received_at_ms,rowid");

const reviewsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT source_kind,email_receipt_id,reason,evidence_expires_at_ms FROM ingestion_review_items"
  );

const transactionsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT amount,currency,direction,counterparty,category_id,category_revision,occurred_at_ms FROM transactions"
  );

const count = (user: InProcessUser, table: string): number =>
  user.rows(`SELECT 1 FROM ${table}`).length;

const keyOf = (user: InProcessUser): string =>
  Schema.decodeUnknownSync(Schema.String)(receiptsOf(user)[0]?.["object_key"]);

const chargesOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT identity,units FROM commercial_allowance_consumptions WHERE allowance='forwarded_email' AND identity NOT LIKE 'seed-%'"
  );

const slotsOf = (journey: Journey): ReturnType<Journey["directoryRows"]> =>
  journey.directoryRows(
    "SELECT slot,generation,receipt,state FROM email_capacity_slots ORDER BY slot"
  );

const withdrawConsent = (user: InProcessUser, now: number): void => {
  user.rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES(?,?,'processing_withdrawal',?)",
    newId(),
    user.user,
    now
  );
};

const at = (now: number): void => {
  vi.useFakeTimers({ toFake: ["Date"], now });
};

afterEach(() => {
  vi.useRealTimers();
});

it("exposes only the email handler from the Email Worker", () => {
  expect(Object.keys(emailWorker)).toEqual(["email"]);
});

it.live("queues an email only once its allowance is charged", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    mailbox.rows(
      "CREATE TRIGGER uncharged BEFORE INSERT ON commercial_allowance_consumptions BEGIN SELECT RAISE(IGNORE); END"
    );

    expect(yield* failed(mailbox.receive(purchase()))).toBe(true);
    yield* journey.settle;
    expect(receiptsOf(mailbox)).toMatchObject([{ state: "storing", outcome: null }]);
    expect([chargesOf(mailbox), transactionsOf(mailbox)]).toEqual([[], []]);

    mailbox.rows("DROP TRIGGER uncharged");
    journey.replies("category", [confidentCategory]);
    expect(yield* mailbox.receive(purchase())).toBe(204);
    yield* journey.settle;

    const [receipt] = receiptsOf(mailbox);
    expect(receipt).toMatchObject({ state: "queued", outcome: "accepted" });
    expect(chargesOf(mailbox)).toEqual([{ identity: receipt?.["id"], units: 1 }]);
  })
);

it.live("cancels an original that is still being written when its receipt expires", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    const { email } = journey.buckets;
    const landing: Array<Parameters<Parameters<typeof email.onPut>[0]>[0]> = [];
    email.onPut((write) => {
      landing.push(write);

      return Promise.reject(new Error("The write has no known outcome"));
    });
    expect(yield* failed(mailbox.receive(purchase()))).toBe(true);
    const [stored] = receiptsOf(mailbox);
    expect(landing).toHaveLength(1);
    expect(count(mailbox, "original_writers")).toBe(1);

    at(Number(stored?.["expires_at_ms"]));
    yield* promised(() => journey.user(mailbox.user).runAlarm());
    expect(receiptsOf(mailbox)).toMatchObject([{ state: "expired", object_key: null }]);
    expect(count(mailbox, "original_writers")).toBe(0);
    expect(slotsOf(journey)).toMatchObject([{ receipt: null, state: null }]);

    const late = yield* promised(() => Promise.allSettled(landing.map((land) => land())));
    expect(late.map(({ status }) => status)).toEqual(["rejected"]);
    expect(email.objects.size).toBe(0);
  })
);

it.live("stores nothing of an email whose upload was not recorded", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    mailbox.rows(
      "CREATE TRIGGER unrecorded BEFORE UPDATE OF upload_id ON original_writers BEGIN SELECT RAISE(IGNORE); END"
    );
    expect(yield* failed(mailbox.receive(purchase()))).toBe(true);
    expect(journey.buckets.email.objects.size).toBe(0);
    expect(count(mailbox, "original_writers")).toBe(0);

    mailbox.rows("DROP TRIGGER unrecorded");
    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(journey.buckets.email.objects.size).toBe(1);
  })
);

it.live("accepts an email again a minute after its upload stalled", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const { journey, mailbox } = yield* start();
    const { email } = journey.buckets;
    const stalled: Array<Parameters<Parameters<typeof email.onPut>[0]>[0]> = [];
    email.onPut((write) => {
      stalled.push(write);

      return Promise.reject(new Error("The write has no known outcome"));
    });
    expect(yield* failed(mailbox.receive(purchase()))).toBe(true);
    email.onPut((write) => write());

    at(now + minuteMs - 1);
    expect(yield* failed(mailbox.receive(purchase()))).toBe(true);
    at(now + minuteMs);
    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(count(mailbox, "original_writers")).toBe(0);

    const late = yield* promised(() => Promise.allSettled(stalled.map((land) => land())));
    expect(late.map(({ status }) => status)).toEqual(["rejected"]);
    expect(email.text(keyOf(mailbox))).toEqual(Option.some(mailbox.forward(purchase())));
  })
);

it.live("resumes an email whose original was stored without a reply", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    const { email } = journey.buckets;
    email.onPut((write) =>
      write().then(() => Promise.reject(new Error("The reply of the write was lost")))
    );

    const pending = yield* Effect.forEach(["reservation", "original"], () =>
      Effect.map(mailbox.receive(purchase()).pipe(failed), (lost) => ({
        lost,
        writers: count(mailbox, "original_writers"),
        state: receiptsOf(mailbox)[0]?.["state"],
      }))
    );

    const unconfirmed = { lost: true, writers: 1, state: "storing" };
    expect(pending).toEqual([unconfirmed, unconfirmed]);

    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(count(mailbox, "original_writers")).toBe(0);
    expect(receiptsOf(mailbox)).toMatchObject([{ state: "queued" }]);
    expect(email.objects.size).toBe(1);
    expect(email.text(keyOf(mailbox))).toEqual(Option.some(mailbox.forward(purchase())));
  })
);

it.live("keeps nothing of an email it refuses", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    const { address, forward } = mailbox;
    const elsewhere = address.replace("@fidymail.com", "@fidyapp.com");
    expect(elsewhere).not.toBe(address);

    const direct = [
      `From: DAVIbank <${supported}>`,
      "To: " + address,
      "Subject: Compra",
      "Content-Type: text/html; charset=utf-8",
      "",
      purchase(),
    ].join("\r\n");

    const refusals = yield* Effect.forEach(
      [
        [address, forward(purchase()).replaceAll(supported, "avisos@desconocido.com")],
        [address, direct],
        [elsewhere, forward(purchase())],
      ] as const,
      ([to, original]) => mailbox.sendEmail(to, original)
    );

    expect(refusals).toEqual([422, 422, 422]);
    expect(journey.buckets.email.objects.size).toBe(0);
    expect([receiptsOf(mailbox), slotsOf(journey)]).toEqual([[], []]);

    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(journey.buckets.email.objects.size).toBe(1);
    expect([receiptsOf(mailbox).length, slotsOf(journey).length]).toEqual([1, 1]);
  })
);

it.live("keeps an email in an unknown format for 90 days as one NeedsReviewItem", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const { journey, mailbox } = yield* start();
    const html = "<table><tr><td>Movimiento por <b>$8.000</b></td></tr></table>";

    const statuses = yield* Effect.forEach([1, 2, 3], () =>
      Effect.tap(mailbox.receive(html), () => journey.settle)
    );

    expect(statuses).toEqual([204, 204, 204]);
    const [receipt] = receiptsOf(mailbox);
    expect(receiptsOf(mailbox)).toMatchObject([
      { admission: "manual", outcome: "needs-review", expires_at_ms: now + retentionMs },
    ]);
    const key = keyOf(mailbox);
    expect(Array.from(journey.buckets.email.objects.keys())).toEqual([key]);
    expect(journey.buckets.email.text(key)).toEqual(Option.some(mailbox.forward(html)));
    expect(reviewsOf(mailbox)).toEqual([
      {
        source_kind: "email",
        email_receipt_id: receipt?.["id"],
        reason: "model-uncertain",
        evidence_expires_at_ms: now + retentionMs,
      },
    ]);
    expect(transactionsOf(mailbox)).toEqual([]);
  })
);

it.live("processes work until the 90-day deadline and never after it", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const { journey, mailbox: late } = yield* start();
    const timely = yield* openMailbox(journey);
    journey.replies("category", [confidentCategory]);
    expect([yield* timely.receive(purchase()), yield* late.receive(purchase())]).toEqual([
      204, 204,
    ]);

    const deliver = (user: InProcessUser): Effect.Effect<number> =>
      promised(() =>
        journey
          .user(user.user)
          .fetch(workUrl, {
            method: "POST",
            body: JSON.stringify({ receiptId: receiptsOf(user)[0]?.["id"], userId: user.user }),
          })
          .then(({ status }) => status)
      );

    at(now + retentionMs - 1);
    expect(yield* deliver(timely)).toBe(204);
    expect(transactionsOf(timely)).toHaveLength(1);

    at(now + retentionMs);
    expect(yield* deliver(late)).toBe(204);
    expect([transactionsOf(late), reviewsOf(late)]).toEqual([[], []]);
    expect(receiptsOf(late)).toMatchObject([{ outcome: null, expires_at_ms: now + retentionMs }]);
    expect(yield* late.receive(purchase())).toBe(422);

    yield* promised(() => journey.user(late.user).runAlarm());
    expect(yield* deliver(late)).toBe(204);
    expect(yield* late.receive(purchase())).toBe(422);
    expect(reviewsOf(late)).toMatchObject([
      { reason: "processing-interrupted", evidence_expires_at_ms: now + retentionMs },
    ]);
    expect(receiptsOf(late)).toMatchObject([
      { state: "expired", expires_at_ms: now + retentionMs },
    ]);
    expect(transactionsOf(late)).toEqual([]);
  })
);

type Slot = Readonly<{ slot: number; generation: number; receipt: string; expires: number }>;

type Command = typeof EmailCapacityCommand.Type;

const command = Data.taggedEnum<Command>();

const emailPool = { url: emailCapacityUrl, table: "email_capacity_slots", retained: 10_000 };

const pools = [emailPool, { url: mediaCapacityUrl, table: "media_capacity_slots", retained: 2500 }];

const commanding =
  (journey: Journey, url: string) =>
  (body: Command): Effect.Effect<Response> =>
    promised(() => journey.directory.fetch(url, { method: "POST", body: JSON.stringify(body) }));

const openPool = Effect.fn(function* ({ url, table }: typeof emailPool) {
  const { journey } = yield* start();
  const request = commanding(journey, url);

  const offer = Effect.flatMap(request(command.Offer()), (response) =>
    response.ok ? promised(() => response.json()) : Effect.succeed(response.status)
  );

  return {
    offer,
    send: (tag: "Claim" | "Settle" | "Release", slot: Slot): Effect.Effect<number> =>
      Effect.map(request(command[tag](slot)), ({ status }) => status),
    slots: (): ReturnType<Journey["directoryRows"]> =>
      journey.directoryRows(`SELECT * FROM ${table} ORDER BY slot LIMIT 2`),
    fill: (from: number, to: number, expires: number): void => {
      journey.directoryRows(
        `WITH RECURSIVE n(slot) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT slot+1 FROM n WHERE slot<?) INSERT INTO ${table} SELECT slot,1,'held-'||slot,?,'outstanding' FROM n`,
        from,
        to,
        expires
      );
    },
    journey,
  };
});

it.live.each(pools)("fences each generation of a shared slot in $table", (pool) =>
  Effect.gen(function* () {
    const { offer, send, slots } = yield* openPool(pool);
    const expires = (yield* Clock.currentTimeMillis) + dayMs;
    const first = { slot: 1, generation: 0, receipt: newId(), expires };
    const free = { slot: 1, receipt: null, expires_at_ms: null, state: null };

    expect(yield* offer).toEqual({ slot: 1, generation: 0 });
    expect(slots()).toEqual([]);
    expect(yield* send("Release", first)).toBe(204);
    expect(yield* send("Claim", first)).toBe(409);
    expect(slots()).toEqual([{ ...free, generation: 1 }]);
    expect(yield* offer).toEqual({ slot: 1, generation: 1 });

    const second = { ...first, generation: 1 };
    const rival = { ...second, receipt: newId() };

    const held = {
      slot: 1,
      generation: 2,
      receipt: second.receipt,
      expires_at_ms: expires,
      state: "outstanding",
    };

    expect(yield* send("Claim", second)).toBe(204);
    expect(yield* send("Claim", second)).toBe(204);
    expect(yield* send("Claim", rival)).toBe(409);
    expect(yield* offer).toEqual({ slot: 2, generation: 0 });
    yield* Effect.forEach([rival, first], (late) =>
      Effect.andThen(send("Settle", late), send("Release", late))
    );
    expect(slots()).toEqual([held]);

    expect(yield* send("Settle", second)).toBe(204);
    expect(slots()).toEqual([{ ...held, state: "retained" }]);
    expect(yield* send("Release", second)).toBe(204);
    expect(yield* send("Release", second)).toBe(204);
    expect(yield* send("Claim", second)).toBe(409);
    expect(slots()).toEqual([{ ...free, generation: 2 }]);

    const next = { ...rival, generation: 2 };
    expect(yield* send("Claim", next)).toBe(204);
    expect(yield* send("Claim", second)).toBe(409);
    expect(yield* send("Settle", second)).toBe(204);
    expect(yield* send("Release", second)).toBe(204);
    expect(slots()).toEqual([{ ...held, generation: 3, receipt: next.receipt }]);
  })
);

it.live.each(pools)("offers no slot of $table beyond $retained", (pool) =>
  Effect.gen(function* () {
    const { offer, fill } = yield* openPool(pool);
    const now = yield* Clock.currentTimeMillis;
    fill(1, pool.retained - 1, now + dayMs);
    expect(yield* offer).toEqual({ slot: pool.retained, generation: 0 });
    fill(pool.retained, pool.retained, now + dayMs);
    expect(yield* offer).toBe(429);
  })
);

it.live("reuses an expired slot only below the outstanding limit", () =>
  Effect.gen(function* () {
    const { journey, offer, send, slots, fill } = yield* openPool(emailPool);
    const now = yield* Clock.currentTimeMillis;
    fill(1, 1, now - 1);
    fill(2, 1001, now + dayMs);
    const reused = { slot: 1, generation: 1, receipt: newId(), expires: now + dayMs };
    expect(yield* offer).toEqual({ slot: 1, generation: 1 });
    expect(yield* send("Claim", reused)).toBe(429);

    const mailbox = yield* openMailbox(journey);
    expect(yield* mailbox.receive(purchase())).toBe(422);
    yield* journey.settle;
    expect(receiptsOf(mailbox)).toEqual([]);
    expect(journey.buckets.email.objects.size).toBe(0);
    expect(slots()).toMatchObject([{ slot: 1, generation: 2, receipt: null }, { slot: 2 }]);

    journey.directoryRows("UPDATE email_capacity_slots SET state='retained' WHERE slot=2");
    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(slots()).toMatchObject([
      { slot: 1, generation: 3, receipt: receiptsOf(mailbox)[0]?.["id"], state: "outstanding" },
      { slot: 2, state: "retained" },
    ]);
  })
);

it.live("resumes a claim whose acknowledgement was lost on the same slot", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    mailbox.rows(
      "CREATE TRIGGER unacknowledged BEFORE UPDATE OF capacity_claimed ON forwarded_email_receipts BEGIN SELECT RAISE(ABORT,'lost'); END"
    );
    expect(yield* failed(mailbox.receive(purchase()))).toBe(true);
    const held = slotsOf(journey);
    expect(held).toEqual([
      { slot: 1, generation: 1, receipt: receiptsOf(mailbox)[0]?.["id"], state: "outstanding" },
    ]);
    expect(receiptsOf(mailbox)).toMatchObject([{ capacity_slot: 1, capacity_claimed: 0 }]);

    mailbox.rows("DROP TRIGGER unacknowledged");
    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(slotsOf(journey)).toEqual(held);
    yield* journey.settle;
    expect(slotsOf(journey)).toMatchObject([{ slot: 1, generation: 1, state: "retained" }]);
    expect(receiptsOf(mailbox)).toMatchObject([
      { capacity_slot: 1, capacity_generation: 0, capacity_claimed: 1, capacity_settled: 1 },
    ]);
  })
);

it.live("defers an email over the Free cap until allowance exists", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const { journey, mailbox } = yield* start();
    journey.replies("category", [confidentCategory]);

    const month = DateTime.makeZonedUnsafe(now, { timeZone: "America/Bogota" }).pipe(
      DateTime.startOf("month"),
      DateTime.toEpochMillis
    );

    mailbox.rows(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<29) INSERT INTO commercial_allowance_consumptions SELECT id,'forwarded_email','seed-'||i,?,?,1 FROM n,users",
      month,
      month
    );
    expect(yield* mailbox.receive(purchase())).toBe(204);
    yield* journey.settle;
    expect(transactionsOf(mailbox)).toHaveLength(1);

    const unknown = "<p>Aviso sin formato</p>";
    expect(yield* mailbox.receive(unknown)).toBe(204);
    yield* journey.settle;
    const [charged, deferred] = receiptsOf(mailbox);
    expect(deferred).toMatchObject({ state: "queued", outcome: null, deferred_checked_at_ms: now });
    expect(chargesOf(mailbox)).toEqual([{ identity: charged?.["id"], units: 1 }]);

    withdrawConsent(mailbox, now + 5 * dayMs);
    expect(yield* mailbox.receive("<p>Otro aviso</p>")).toBe(422);
    expect(receiptsOf(mailbox)).toHaveLength(2);

    at(now + 32 * dayMs);
    yield* journey.settle;
    expect(receiptsOf(mailbox)[1]).toMatchObject({
      id: deferred?.["id"],
      outcome: "needs-review",
      deferred_checked_at_ms: null,
      expires_at_ms: now + retentionMs,
    });
    expect(reviewsOf(mailbox)).toMatchObject([
      { email_receipt_id: deferred?.["id"], evidence_expires_at_ms: now + retentionMs },
    ]);
    expect(chargesOf(mailbox)).toEqual([
      { identity: charged?.["id"], units: 1 },
      { identity: deferred?.["id"], units: 1 },
    ]);
  })
);

it.live("activates a stored email on the work check only under current Consent", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const { journey, mailbox: consenting } = yield* start();
    const withdrawn = yield* openMailbox(journey);
    journey.replies("category", [confidentCategory]);
    const both = [consenting, withdrawn];

    const everywhere = (sql: string): void => both.forEach((mailbox) => mailbox.rows(sql));
    everywhere(
      "CREATE TRIGGER inactive BEFORE INSERT ON commercial_allowance_consumptions BEGIN SELECT RAISE(ABORT,'interrupted'); END"
    );

    const interrupted = yield* Effect.forEach(both, (mailbox) =>
      failed(mailbox.receive(purchase()))
    );

    everywhere("DROP TRIGGER inactive");
    expect(interrupted).toEqual([true, true]);
    expect(both.map((mailbox) => receiptsOf(mailbox)[0]?.["state"])).toEqual([
      "storing",
      "storing",
    ]);
    expect(journey.buckets.email.objects.size).toBe(2);
    withdrawConsent(withdrawn, now);

    at(now + minuteMs);
    yield* journey.settle;
    expect(receiptsOf(consenting)).toMatchObject([
      { state: "queued", outcome: "accepted", expires_at_ms: now + retentionMs },
    ]);
    expect(transactionsOf(consenting)).toHaveLength(1);
    yield* consenting.receive(purchase());
    yield* withdrawn.receive(purchase());
    yield* journey.settle;
    expect(transactionsOf(consenting)).toHaveLength(1);
    expect(Array.from(journey.buckets.email.objects.keys())).toEqual([keyOf(consenting)]);
    expect([receiptsOf(withdrawn), reviewsOf(withdrawn), transactionsOf(withdrawn)]).toEqual([
      [],
      [],
      [],
    ]);
    expect(slotsOf(journey)).toMatchObject([
      { receipt: receiptsOf(consenting)[0]?.["id"], state: "retained" },
      { receipt: null },
    ]);
  })
);

const attestationsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT kind,service_market,locale,time_zone,interpretation_revision,received_email_id,source_format,interpretation_json,json_extract(interpretation_json,'$.formatId') AS interpretation_format FROM source_attestations"
  );

const candidatesOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT * FROM ingest_sample_candidates");

const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      reasoning_effort: Schema.String,
      messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
    })
  )
);

const asked = (
  journey: Journey,
  purpose: "email" | "category"
): ReadonlyArray<Readonly<{ effort: string; text: string }>> =>
  journey.requests(purpose).map((body) => {
    const { reasoning_effort: effort, messages } = decodeRequest(body);

    return { effort, text: messages.findLast(({ role }) => role === "user")?.content ?? "" };
  });

it.live(
  "reads a known bank format without the model and forgets its original at the deadline",
  () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      at(now);
      const { journey, mailbox } = yield* start();
      const { objects } = journey.buckets.email;
      mailbox.rows("UPDATE users SET time_zone='America/Mexico_City'");
      journey.replies("email", [movement]);
      journey.replies("category", [confidentCategory]);
      expect(yield* mailbox.receive(purchase())).toBe(204);
      mailbox.rows("UPDATE users SET time_zone='Europe/Madrid'");
      yield* journey.settle;

      const recorded = [
        {
          amount: "12500",
          currency: "COP",
          direction: "outflow",
          counterparty: "COMERCIO FICTICIO",
          category_id: restaurants,
          category_revision: "co-1",
          occurred_at_ms: Date.UTC(2026, 0, 15, 16, 15, 30),
        },
      ];

      const [receipt] = receiptsOf(mailbox);
      expect(transactionsOf(mailbox)).toEqual(recorded);
      expect(attestationsOf(mailbox)).toMatchObject([
        {
          kind: "notification-email",
          service_market: "CO",
          locale: "es-CO",
          time_zone: "America/Mexico_City",
          interpretation_revision: "davibank-card-v2",
          received_email_id: receipt?.["id"],
          source_format: "notification-email",
          interpretation_format: "davibank-card",
        },
      ]);
      expect(asked(journey, "email")).toEqual([]);
      expect(asked(journey, "category")[0]?.text).toContain(
        "Counterparty: COMERCIO FICTICIO\nAmount: 12500 COP\n"
      );
      expect(candidatesOf(mailbox)).toMatchObject([
        {
          user_id: mailbox.user,
          receipt_id: receipt?.["id"],
          revision: 1,
          service_market: "CO",
          source_format: "notification-email",
          source_provider: "cloudflare-email",
          parser_revision: "cloudflare-mime-v1",
          anonymization_revision: "structural-tags-v1",
          structure: '{"table":1,"tr":4,"td":8,"p":1,"span":1,"div":2}',
          expires_at_ms: now + retentionMs,
        },
      ]);

      at(now + retentionMs - 1);
      yield* promised(() => journey.user(mailbox.user).runAlarm());
      expect([objects.size, candidatesOf(mailbox).length]).toEqual([1, 1]);
      at(now + retentionMs);
      yield* promised(() => journey.user(mailbox.user).runAlarm());
      expect([objects.size, candidatesOf(mailbox).length]).toEqual([0, 0]);
      expect(transactionsOf(mailbox)).toEqual(recorded);
    })
);

it.live("reads an email without a format through the model without exposing its numbers", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    journey.replies("email", [movement]);
    journey.replies("category", [confidentCategory]);
    expect(yield* mailbox.receive(notice)).toBe(204);
    yield* journey.settle;

    expect(transactionsOf(mailbox)).toEqual([
      {
        amount: "45000.5",
        currency: "USD",
        direction: "inflow",
        counterparty: "Café Uno",
        category_id: restaurants,
        category_revision: "co-1",
        occurred_at_ms: Date.UTC(2026, 0, 15, 15, 15),
      },
    ]);
    expect(attestationsOf(mailbox)).toMatchObject([
      {
        kind: "notification-email",
        interpretation_revision: "hosted-model-email-v1",
        interpretation_json:
          '{"extractor":"hosted-model","model":"gpt-6-luna","revision":"hosted-model-email-v1"}',
      },
    ]);

    const extraction = asked(journey, "email");
    const categorization = asked(journey, "category");
    expect([extraction, categorization].map((asks) => asks.map(({ effort }) => effort))).toEqual([
      ["none"],
      ["none"],
    ]);
    expect(extraction[0]?.text).toContain("Recibiste USD 45,000.50 de Café Uno");
    expect(extraction[0]?.text).toContain("in time zone America/Bogota.");
    expect(categorization[0]?.text.split("\n").slice(0, 3)).toEqual([
      "Categories: Restaurantes | Domicilios | Mercado | Transporte | Vivienda | Servicios | Salud | Educación | Compras | Entretenimiento | Viajes | Impuestos | Transferencias | Retiros de efectivo | Ingresos | Otros",
      "Counterparty: Café Uno",
      "Amount: 45000.5 USD",
    ]);

    const sent = [...journey.requests("email"), ...journey.requests("category")];
    expect(sent.filter((body) => body.includes("Tarjeta"))).toHaveLength(2);
    expect(
      [card, account, mailbox.user].filter((secret) => sent.some((body) => body.includes(secret)))
    ).toEqual([]);
  })
);

it.live("lets a matching keyword rule decide the Category without the model", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    journey.replies("category", [confidentCategory]);
    mailbox.rows("INSERT INTO categories VALUES(?,'Salud',2)", health);
    mailbox.rows(
      "INSERT INTO keyword_rules SELECT ?,id,'ficticio',?,'co-1',1,1 FROM users",
      newId(),
      health
    );
    expect(yield* mailbox.receive(purchase())).toBe(204);
    expect(yield* mailbox.receive(purchase({ counterparty: "OTRA TIENDA" }))).toBe(204);
    yield* journey.settle;
    expect(transactionsOf(mailbox).map((row) => [row["counterparty"], row["category_id"]])).toEqual(
      [
        ["COMERCIO FICTICIO", health],
        ["OTRA TIENDA", restaurants],
      ]
    );
    expect(asked(journey, "category")).toHaveLength(1);
    expect(asked(journey, "category")[0]?.text).toContain("Counterparty: OTRA TIENDA\n");
  })
);

it.live.each<readonly [string, ReadonlyArray<unknown>]>([
  ["outside the active revision", [{ confidence: "confident", category: "Mascotas" }]],
  ["the model doubts", [{ confidence: "uncertain", category: "Restaurantes" }]],
  ["the model fails to choose", []],
])("sends a capture to review with its facts when its Category is one %s", ([, replies]) =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    journey.replies("email", [movement]);
    journey.replies("category", replies);
    expect(yield* mailbox.receive(notice)).toBe(204);
    yield* journey.settle;

    expect(transactionsOf(mailbox)).toEqual([]);
    expect(reviewsOf(mailbox)).toMatchObject([{ reason: "category-uncertain" }]);
    expect(mailbox.rows("SELECT suggestions_json AS json FROM ingestion_review_items")).toEqual([
      {
        json: '{"amount":"45000.5","currency":"USD","direction":"inflow","counterparty":"Café Uno","occurredAt":"2026-01-15T15:15:00.000Z","userProvidedFields":[]}',
      },
    ]);
    expect(asked(journey, "category")).toHaveLength(1);
  })
);

const nothingRead = {
  confidence: "uncertain",
  amount: null,
  currency: null,
  direction: null,
  occurredAt: null,
  counterparty: null,
};

it.live.each([
  ["uncertain", { ...movement, confidence: "uncertain" }],
  ["empty", nothingRead],
  ["negative", { ...movement, amount: "-45000.50" }],
])("keeps an %s extraction for review with its IngestSample candidate", ([, reply]) =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    journey.replies("email", [reply]);
    journey.replies("category", [confidentCategory]);
    expect(yield* mailbox.receive(notice)).toBe(204);
    yield* journey.settle;
    expect(transactionsOf(mailbox)).toEqual([]);
    expect(reviewsOf(mailbox)).toMatchObject([{ reason: "model-uncertain" }]);
    expect(candidatesOf(mailbox)).toMatchObject([{ receipt_id: receiptsOf(mailbox)[0]?.["id"] }]);
    expect([asked(journey, "email").length, asked(journey, "category").length]).toEqual([1, 0]);
  })
);

it.live.each(["format", "model"])("reviews a future-dated extraction from the %s", (reader) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000) * 1000;
    at(now);
    const { journey, mailbox } = yield* start();
    journey.replies("category", [confidentCategory]);

    const receiveAt = (instant: number): Effect.Effect<number> => {
      const local = DateTime.formatIsoOffset(
        DateTime.makeZonedUnsafe(instant, { timeZone: "America/Bogota" })
      );

      journey.replies("email", [{ ...movement, occurredAt: local }]);

      return Effect.tap(
        mailbox.receive(
          reader === "model"
            ? `${notice}<p>${local.replaceAll(/\d/gu, "x")}${instant - now}</p>`
            : purchase({ date: local.slice(0, 10).replaceAll("-", "/"), time: local.slice(11, 19) })
        ),
        () => journey.settle
      );
    };

    expect(yield* receiveAt(now)).toBe(204);
    expect(transactionsOf(mailbox)).toMatchObject([{ occurred_at_ms: now }]);
    expect(reviewsOf(mailbox)).toEqual([]);

    expect(yield* receiveAt(now + 1000)).toBe(204);
    expect(transactionsOf(mailbox)).toHaveLength(1);
    expect(reviewsOf(mailbox)).toMatchObject([
      { email_receipt_id: receiptsOf(mailbox)[1]?.["id"], reason: "canonical-validation-failed" },
    ]);
    expect(receiptsOf(mailbox).map((receipt) => receipt["outcome"])).toEqual([
      "accepted",
      "needs-review",
    ]);
  })
);

const Material = Schema.Struct({
  data: Schema.Struct({
    available: Schema.Boolean,
    text: Schema.String,
    truncated: Schema.Boolean,
  }),
});

it.live("reads the only part of a text-only or an HTML-only email", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    journey.replies("email", [nothingRead]);

    const forwardOnly = (type: string, breaks: string, sender: string): string =>
      [
        "From: Persona <persona@example.com>",
        "To: " + mailbox.address,
        "Subject: Fwd: Aviso",
        `Content-Type: text/${type}; charset=utf-8`,
        "",
        ["---------- Forwarded message ---------", `From: Banco ${sender}`, "Pagaste"].join(breaks),
      ].join("\r\n");

    const statuses = yield* Effect.forEach(
      [
        forwardOnly("plain", "\r\n", `<${supported}>`),
        forwardOnly("html", "<br>", `&lt;${supported}&gt;`) + " <b>$8.000</b> en <i>Tienda</i>",
      ],
      (original) => Effect.tap(mailbox.sendEmail(mailbox.address, original), () => journey.settle)
    );

    expect(statuses).toEqual([204, 204]);
    expect(candidatesOf(mailbox)[0]?.["structure"]).toBe(
      '{"table":0,"tr":0,"td":0,"p":0,"span":0,"div":0}'
    );

    const [item] = mailbox.rows(
      "SELECT '/ingestion/review-workspace/'||id||'/material' AS path FROM ingestion_review_items WHERE email_receipt_id=?",
      receiptsOf(mailbox)[1]?.["id"] ?? ""
    );

    const response = yield* mailbox.app(
      yield* Schema.decodeUnknownEffect(Schema.String)(item?.["path"])
    );

    expect(response.status).toBe(200);
    const body = yield* promised(() => response.json());
    const { data } = yield* Schema.decodeUnknownEffect(Material)(body);
    expect(data).toMatchObject({ available: true, truncated: false });
    expect(data.text).toMatch(/Pagaste \$8\.000 en Tienda$/u);
    expect(data.text).not.toMatch(/<[a-z]/u);
  })
);

const bbvaPurchase = `<html><head><style>.valor{color:#072146}</style></head><body>
<table class="valor"><tr><td><a href="https://track.bbva.example/c?valor=1,000.00"><img src="https://track.bbva.example/p.gif" alt=""></a></td></tr></table>
<div style="display:none">Valor: $99,999.00</div>
<div>A continuaci&oacute;n encuentras el comprobante de la transacci&oacute;n que realizaste.</div>
<div><b>Detalles de la operaci&oacute;n:</b></div>
<ul style="margin:0"><li><b>Tarjeta terminada en:</b> *0056</li><li><b>Fecha de la operaci&oacute;n:</b> 2026-01-19</li>
<li><b>Establecimiento:</b> Comercio ficticio*dl</li><li><b>Valor:</b> $36,900.00</li><li><b>Hora:</b> 18:45</li></ul>
<p>L&iacute;nea BBVA: 601 401 0000 - 01 8000 912227. <a href="https://track.bbva.example/baja">Cancelar</a></p></body></html>`;

it.live("records the visible facts of a complete BBVA card purchase and which card paid", () =>
  Effect.gen(function* () {
    const { journey, mailbox } = yield* start();
    journey.replies("email", [movement]);
    journey.replies("category", [confidentCategory]);
    expect(yield* mailbox.receive(bbvaPurchase)).toBe(204);
    yield* journey.settle;
    expect(transactionsOf(mailbox)).toMatchObject([
      {
        amount: "36900",
        currency: "COP",
        direction: "outflow",
        counterparty: "Comercio ficticio*dl",
        occurred_at_ms: Date.UTC(2026, 0, 19, 23, 45),
      },
    ]);
    expect(attestationsOf(mailbox)).toMatchObject([
      {
        interpretation_revision: "bbva-card-purchase-v3",
        interpretation_json:
          '{"formatId":"bbva-card-purchase","currencyBasis":"format-cop-default-v1","accountHints":{"cardLastFour":"0056"},"revision":"bbva-card-purchase-v3"}',
      },
    ]);
    expect(asked(journey, "email")).toEqual([]);
  })
);

const Finish = Data.taggedEnum<
  Data.TaggedEnum<{
    Create: Readonly<{ id: unknown; revision: number; categoryId: string; extraction: unknown }>;
  }>
>();

it.live("keeps which card paid when the User finishes the email in Por revisar", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const { journey, mailbox } = yield* start();
    journey.replies("category", [{ confidence: "uncertain", category: "Restaurantes" }]);
    expect(yield* mailbox.receive(bbvaPurchase)).toBe(204);
    yield* journey.settle;

    const interpretation =
      '{"formatId":"bbva-card-purchase","currencyBasis":"format-cop-default-v1","accountHints":{"cardLastFour":"0056"},"revision":"bbva-card-purchase-v3"}';

    const reviewed = (): ReturnType<InProcessUser["rows"]> =>
      mailbox.rows("SELECT id,interpretation_json FROM ingestion_review_items");

    const [item] = reviewed();
    expect(item).toMatchObject({ interpretation_json: interpretation });

    const response = yield* mailbox.app("/ingestion/review-workspace/edits", {
      body: Finish.Create({
        id: item?.["id"],
        revision: 0,
        categoryId: restaurants,
        extraction: {
          money: { amount: "36900", currency: "COP" },
          direction: "outflow",
          counterparty: "Comercio ficticio*dl",
          occurredAt: "2026-01-19T23:45:00.000Z",
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(attestationsOf(mailbox)).toMatchObject([
      { kind: "manual", interpretation_json: interpretation },
    ]);

    at(now + retentionMs);
    yield* promised(() => journey.user(mailbox.user).runAlarm());
    expect(reviewed()).toMatchObject([{ interpretation_json: null }]);
    expect(attestationsOf(mailbox)).toMatchObject([{ interpretation_json: interpretation }]);
  })
);

it.live("preserves independent purchases across delivery replay and explicit linking", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const owner = yield* openMailbox(journey, true);
    const other = yield* openMailbox(journey);
    owner.rows("UPDATE users SET whatsapp_endpoint=?", portfolio);
    const merchant = "COMERCIO FICTICIO";
    const email = purchase({ amount: "45,000" });
    journey.replies("category", [confidentCategory, confidentCategory]);
    journey.replies("receipt", [
      {
        outcome: "single",
        amount: "45000",
        currency: null,
        direction: "outflow",
        counterparty: merchant,
        date: null,
        time: null,
        category: "Restaurantes",
      },
    ]);

    const photo = owner.whatsApp({
      id: "wamid." + newId(),
      timestamp: String(Math.floor((yield* Clock.currentTimeMillis) / 1000)),
      type: "image",
      image: { id: "media_photo_receipt", caption: "almuerzo" },
    });

    const deliveries = [
      owner.receive(email),
      Effect.map(photo, (response) => response.status),
    ] as const;

    expect(yield* deliveries[0]).toBe(204);
    expect(yield* deliveries[1]).toBe(202);
    yield* journey.settle;

    const manual = owner.app("/transactions", {
      method: "POST",
      body: {
        money: { amount: "45000", currency: "COP" },
        direction: "outflow",
        categoryId: restaurants,
        occurredAt: "2026-01-15T10:15:30-05:00",
        counterparty: merchant,
      },
    });

    expect((yield* manual).status).toBe(201);
    expect((yield* manual).status).toBe(201);
    expect(yield* other.receive(email)).toBe(204);

    const retries = yield* promised(() => fc.sample(fc.boolean(), { seed: 2835, numRuns: 8 }));

    const statuses = yield* Effect.forEach(retries, (isEmail) =>
      isEmail ? deliveries[0] : deliveries[1]
    );

    expect(statuses).toEqual(retries.map((isEmail) => (isEmail ? 204 : 202)));

    yield* journey.settle;

    const sources = (): ReturnType<InProcessUser["rows"]> =>
      owner.rows(
        "SELECT transaction_id,kind,received_email_id,media_submission_id FROM source_attestations ORDER BY rowid"
      );

    const before = sources();
    expect(before).toHaveLength(4);
    expect(chargesOf(owner)).toHaveLength(1);
    expect(count(owner, "commercial_allowance_consumptions")).toBe(2);
    expect(chargesOf(other)).toHaveLength(1);
    expect(transactionsOf(other)).toHaveLength(1);
    const id = Schema.decodeUnknownEffect(Schema.String);

    const firstTransactionId = yield* id(
      before.find((row) => row["received_email_id"] !== null)?.["transaction_id"]
    );

    const secondTransactionId = yield* id(
      before.find((row) => row["media_submission_id"] !== null)?.["transaction_id"]
    );

    const history = Effect.gen(function* () {
      const response = yield* owner.app("/transactions");

      return (yield* Schema.decodeUnknownEffect(
        Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })
      )(yield* promised(() => response.json()))).data
        .map((row) => row.id)
        .toSorted();
    });

    const all = yield* history;
    expect(all).toHaveLength(4);
    expect(
      (yield* owner.app("/transactions/link", {
        method: "POST",
        body: { firstTransactionId, secondTransactionId },
      })).status
    ).toBe(200);

    const [hidden] = owner.rows(
      "SELECT id FROM transactions WHERE id IN (?,?) ORDER BY created_at_ms DESC,id DESC LIMIT 1",
      firstTransactionId,
      secondTransactionId
    );

    expect(yield* history).toEqual(all.filter((value) => value !== hidden?.["id"]));
    journey.user(owner.user).evict();
    expect(yield* deliveries[0]).toBe(204);
    expect(yield* deliveries[1]).toBe(202);
    yield* journey.settle;
    expect(yield* history).toEqual(all.filter((value) => value !== hidden?.["id"]));
    expect(count(owner, "commercial_allowance_consumptions")).toBe(2);
    expect(sources()).toEqual(before);
    expect(transactionsOf(owner)).toHaveLength(4);
    expect(transactionsOf(other)).toHaveLength(1);
    expect(count(other, "source_attestations")).toBe(1);
  })
);
