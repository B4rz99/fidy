import { it } from "@effect/vitest";
import { Clock, Data, DateTime, Duration, Effect, Option, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { listLaunchCategories } from "~/categories/decisions.pure";
import { newId } from "~/secret-material/secret-material";
import { portfolio } from "./in-process-core.test-fixture";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";
import { type StatementCoordinatorActivity } from "./ingestion-contract";
import { StatementSubmissionId } from "./model.pure";

type Rows = ReturnType<InProcessUser["rows"]>;

const Activity = Data.taggedEnum<typeof StatementCoordinatorActivity.Type>();

const text = Schema.decodeUnknownSync(Schema.String);

const json = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const wait = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const receipt = {
  outcome: "single",
  amount: "45000",
  currency: null,
  direction: "outflow",
  counterparty: "Café Uno",
  date: null,
  time: null,
  category: "Restaurantes",
};

const shown = "media_photo_receipt";

const recorded = "Registré $ 45.000 en Café Uno (Restaurantes).";

const apology =
  "No pude leer tu foto por un problema de nuestro lado y no la conté entre tus fotos gratis. Envíamela otra vez en un rato.";

const categoryId = (label: string): string =>
  listLaunchCategories().find((category) => category.label === label)?.id ?? label;

const start = Effect.fnUntraced(function* (reading: unknown = receipt) {
  const journey = startJourney();
  const user = yield* journey.join({ phone: true });
  user.rows("UPDATE users SET whatsapp_endpoint=?", portfolio);
  journey.replies("receipt", [reading]);

  return { journey, user };
});

const photo = (user: InProcessUser, media: string): Effect.Effect<Effect.Effect<number>> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const sent = {
      id: "wamid." + newId(),
      timestamp: String(Math.floor(now / 1000)),
      type: "image",
      image: { id: media, caption: "almuerzo" },
    };

    return Effect.map(user.whatsApp(sent), ({ status }) => status);
  });

const send = (user: InProcessUser, media = shown): Effect.Effect<number> =>
  Effect.flatten(photo(user, media));

const submissions = (user: InProcessUser): Rows =>
  user.rows(
    "SELECT outcome,media_id AS media,caption,capacity_held AS held,work_published_at_ms IS NOT NULL AS unread FROM media_submissions ORDER BY rowid"
  );

const unread = {
  outcome: null,
  media: shown,
  caption: "almuerzo",
  held: 1,
  unread: 1,
};

const closed = (outcome: string): Rows[number] => ({
  outcome,
  media: null,
  caption: outcome === "needs-review" ? "almuerzo" : null,
  held: 0,
  unread: 0,
});

const movements = (user: InProcessUser): Rows =>
  user.rows(
    "SELECT amount,currency,direction,counterparty,category_id AS category FROM transactions ORDER BY rowid"
  );

const movement = {
  amount: "45000",
  currency: "COP",
  direction: "outflow",
  counterparty: "Café Uno",
  category: categoryId("Restaurantes"),
};

const reviews = (user: InProcessUser): Rows =>
  user.rows("SELECT reason,suggestions_json AS suggestions FROM ingestion_review_items");

const spent = (user: InProcessUser): Rows =>
  user.rows("SELECT allowance,units FROM commercial_allowance_consumptions ORDER BY rowid");

const freePhoto = { allowance: "media_submission", units: 1 };

const work = Effect.fnUntraced(function* (journey: Journey, user: InProcessUser) {
  const [submission] = user.rows("SELECT id FROM media_submissions");

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
    Activity.StatementWork({
      version: 1,
      userId: user.user,
      submissionId: StatementSubmissionId.make(text(submission?.id)),
    })
  );

  const url = "https://coordinator.internal/statement-work";

  const { status } = yield* wait(() =>
    journey.user(user.user).fetch(url, { method: "POST", body })
  );

  return status;
});

const intercept = (journey: Journey, part: string, before: () => Option.Option<Response>): void => {
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const answer = request.url.includes(part) ? before() : Option.none();

    return Option.match(answer, {
      onNone: () => journey.outbound(request),
      onSome: (response) => Promise.resolve(response),
    });
  });
};

const erase = (user: InProcessUser): void => {
  user.rows(
    "INSERT OR IGNORE INTO erasure_requests(id,user_id,state) VALUES('erasure',?,'Draining')",
    user.user
  );
};

const monthStart = (offset: number): Effect.Effect<number> =>
  Effect.map(DateTime.now, (now) => {
    const utcOffset = Duration.toMillis("5 hours");
    const bogota = DateTime.subtract(now, { milliseconds: utcOffset });

    return (
      bogota.pipe(
        DateTime.startOf("month"),
        DateTime.add({ months: offset }),
        DateTime.toEpochMillis
      ) + utcOffset
    );
  });

afterEach(() => {
  vi.useRealTimers();
});

it.live("records a clear photo once however often it is delivered", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    const deliver = yield* photo(user, shown);

    expect([yield* deliver, yield* deliver]).toEqual([202, 202]);
    expect(submissions(user)).toEqual([unread]);
    yield* journey.settle;
    expect(yield* deliver).toBe(202);
    yield* journey.settle;

    expect(movements(user)).toEqual([movement]);
    expect(
      user.rows(
        "SELECT s.kind,s.source_format AS format,s.content_sha256 AS sha256,s.interpretation_json AS interpretation,m.message_id IS NOT NULL AS linked,t.occurred_at_ms=m.sent_at_ms AS dated FROM source_attestations s JOIN media_submissions m ON m.id=s.media_submission_id JOIN transactions t ON t.id=s.transaction_id"
      )
    ).toEqual([
      {
        kind: "receipt-photo",
        format: "image/jpeg",
        sha256: "a6b4b08836d0e4f5799492194ff9f0fcfd6b91acbf31714a65d3888a515da7d2",
        interpretation:
          '{"currencyBasis":"default","dateBasis":"submission-date-default","revision":"capture-v1"}',
        linked: 1,
        dated: 1,
      },
    ]);
    expect(journey.messages()).toEqual([recorded]);
    expect(submissions(user)).toEqual([closed("recorded")]);
    expect(user.rows("SELECT id FROM media_capacity_receipts")).toEqual([]);
    expect(
      journey.directoryRows("SELECT slot FROM media_capacity_slots WHERE receipt IS NOT NULL")
    ).toEqual([]);
    expect(spent(user)).toEqual([freePhoto]);
    expect(reviews(user)).toEqual([]);
    expect(journey.requests("receipt")).toHaveLength(1);

    const spend = "SELECT units>8000 AS enough FROM provider_spend_attempts WHERE phase='model'";
    expect([user.rows(spend), journey.directoryRows(spend)]).toEqual([
      [{ enough: 1 }],
      [{ enough: 1 }],
    ]);
  })
);

it.live("prefers the User's keyword rule to the Category the model read", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    const category = categoryId("Mercado");
    user.rows("INSERT INTO categories VALUES(?,'Mercado',99)", category);
    user.rows(
      "INSERT INTO keyword_rules VALUES(?,?,'cafe uno',?,'co-1',1,1)",
      newId(),
      user.user,
      category
    );
    expect(yield* send(user)).toBe(202);
    yield* journey.settle;

    expect(movements(user)).toEqual([{ ...movement, category }]);
    expect(journey.messages()).toEqual(["Registré $ 45.000 en Café Uno (Mercado)."]);
  })
);

it.live("leaves a photo without an amount for review with the facts it did show", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start({ ...receipt, amount: null, currency: "USD" });
    expect(yield* send(user)).toBe(202);
    yield* journey.settle;

    const [review, ...others] = reviews(user);
    expect(others).toEqual([]);
    expect(review?.reason).toBe("missing-required-fact");
    expect(yield* json(text(review?.suggestions))).toMatchObject({
      amount: "",
      currency: "USD",
      direction: "outflow",
      counterparty: "Café Uno",
      categoryId: categoryId("Restaurantes"),
    });
    expect(
      user.rows(
        "SELECT source_kind AS source,evidence_expires_at_ms-i.created_at_ms AS kept,m.outcome FROM ingestion_review_items i JOIN media_submissions m ON m.id=i.media_submission_id"
      )
    ).toEqual([
      {
        source: "media",
        kept: Duration.toMillis("30 days"),
        outcome: "needs-review",
      },
    ]);
    expect(submissions(user)).toEqual([closed("needs-review")]);
    expect(spent(user)).toEqual([freePhoto]);
    expect(movements(user)).toEqual([]);
    expect(journey.messages()).toEqual([
      "Leí tu foto, pero no estoy seguro de todos los datos, así que la dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y la completamos aquí.",
    ]);
  })
);

it.live.each([
  {
    name: "that shows several movements",
    reading: { ...receipt, outcome: "multiple" },
    outcome: "several",
    answer:
      "Tu foto muestra varios movimientos y no registré ninguno. Envíame una foto de cada uno. Esta no la conté entre tus fotos gratis.",
  },
  {
    name: "that is unreadable",
    reading: { ...receipt, outcome: "unreadable" },
    outcome: "unreadable",
    answer:
      "No pude leer un recibo en tu foto y no la conté entre tus fotos gratis. Envíame otra con buena luz y el total visible.",
  },
  {
    name: "that could not be fetched after every retry",
    media: "media_photo_missing",
    outcome: "failed",
    answer: apology,
  },
])("answers a photo $name without recording or charging it", (scenario) =>
  Effect.gen(function* () {
    const { journey, user } = yield* start(scenario.reading);
    expect(yield* send(user, scenario.media)).toBe(202);
    yield* journey.settle;

    expect(submissions(user)).toEqual([closed(scenario.outcome)]);
    expect([movements(user), reviews(user), spent(user)]).toEqual([[], [], []]);
    expect(journey.messages()).toEqual([scenario.answer]);
  })
);

it.live("records a photo whose download only fails at first", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    const failures = [503, 503];
    intercept(journey, "media_download", () =>
      Option.map(Option.fromUndefinedOr(failures.pop()), (status) => new Response(null, { status }))
    );
    expect(yield* send(user)).toBe(202);
    yield* journey.settle;

    expect(failures).toEqual([]);
    expect(movements(user)).toEqual([movement]);
    expect(journey.messages()).toEqual([recorded]);
  })
);

it.live.each([
  { moment: "just before", endsAfter: 1, units: 0 },
  { moment: "when", endsAfter: 0, units: 1 },
])("charges by the trial in force for a photo sent $moment it ended", ({ endsAfter, units }) =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    expect(yield* send(user)).toBe(202);
    const week = Duration.toMillis("7 days");
    user.rows(
      "UPDATE users SET trial_started_at_ms=sent+?1-?2,trial_ends_at_ms=sent+?1 FROM (SELECT sent_at_ms AS sent FROM media_submissions)",
      endsAfter,
      week
    );
    yield* journey.settle;

    expect(
      user.rows("SELECT trial_ends_at_ms<settled_at_ms AS late FROM users,media_submissions")
    ).toEqual([{ late: 1 }]);
    expect(movements(user)).toEqual([movement]);
    expect(spent(user)).toEqual([{ ...freePhoto, units }]);
  })
);

it.live.each([
  { month: "last month", before: 1, status: 202 },
  { month: "this month", before: 0, status: 200 },
])("answers $status beside two unread photos of $month", ({ before, status }) =>
  Effect.gen(function* () {
    const { user } = yield* start();
    expect([yield* send(user), yield* send(user)]).toEqual([202, 202]);
    user.rows("UPDATE media_submissions SET sent_at_ms=?", (yield* monthStart(0)) - before);

    expect(yield* send(user)).toBe(status);
    expect(submissions(user)).toHaveLength(status === 202 ? 3 : 2);
  })
);

it.live.each([
  { counterparty: "*Café*\nUno https://evil.example", answer: recorded },
  { counterparty: "https://evil.example", answer: "Registré $ 45.000 (Restaurantes)." },
])("repeats only plain words of $counterparty", ({ counterparty, answer }) =>
  Effect.gen(function* () {
    const { journey, user } = yield* start({ ...receipt, counterparty });
    expect(yield* send(user)).toBe(202);
    yield* journey.settle;

    expect(movements(user)).toEqual([{ ...movement, counterparty }]);
    expect(journey.messages()).toEqual([answer]);
  })
);

it.live("keeps a photo unread after a malformed answer and records the next one", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start({ outcome: "single", amount: "cuarenta" });
    expect(yield* send(user)).toBe(202);

    expect(yield* work(journey, user)).toBe(503);
    expect(journey.requests("receipt").length).toBeGreaterThan(0);
    expect(submissions(user)).toEqual([unread]);
    expect([movements(user), spent(user)]).toEqual([[], []]);
    journey.replies("receipt", [receipt]);
    expect(yield* work(journey, user)).toBe(200);
    expect(submissions(user)).toEqual([closed("recorded")]);
    expect(movements(user)).toEqual([movement]);
    expect(spent(user)).toEqual([freePhoto]);
  })
);

it.live("never reads a photo past its 23-hour deadline, even when closing it fails", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    const now = yield* Clock.currentTimeMillis;

    const publish = (age: Duration.Input): Rows =>
      user.rows(
        "UPDATE media_submissions SET work_published_at_ms=?",
        now - Duration.toMillis(age)
      );

    expect(yield* send(user)).toBe(202);
    publish("23 hours");
    user.rows(
      "CREATE TRIGGER stuck BEFORE UPDATE OF outcome ON media_submissions BEGIN SELECT RAISE(ABORT,'stuck'); END"
    );
    yield* Effect.exit(wait(() => journey.user(user.user).runAlarm()));
    yield* work(journey, user);
    expect(submissions(user)).toEqual([unread]);
    expect(journey.requests("receipt")).toEqual([]);
    expect([movements(user), spent(user)]).toEqual([[], []]);

    user.rows("DROP TRIGGER stuck");
    publish("1379 minutes");
    expect(yield* work(journey, user)).toBe(200);
    expect(journey.requests("receipt")).toHaveLength(1);
    expect(movements(user)).toEqual([movement]);
  })
);

it.live.each([
  { moment: "before it is read", part: "", sent: 0 },
  { moment: "while it downloads", part: "media_download", sent: 0 },
  { moment: "while the model reads it", part: "completions", sent: 1 },
])("records nothing of a photo when erasure is asked $moment", ({ part, sent }) =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    expect(yield* send(user)).toBe(202);

    if (part === "") erase(user);
    else {
      intercept(journey, part, () => {
        erase(user);

        return Option.none();
      });
    }

    yield* work(journey, user);

    expect(user.rows("SELECT id FROM erasure_requests")).toEqual([{ id: "erasure" }]);
    expect(journey.requests("receipt")).toHaveLength(sent);
    expect([movements(user), reviews(user), spent(user)]).toEqual([[], [], []]);
    expect(journey.messages()).toEqual([]);
  })
);

it.live.each([
  { name: "500 attempts", attempts: 500, units: 0, read: 0 },
  { name: "every unit", attempts: 1, units: 32_000_000, read: 0 },
  { name: "499 attempts", attempts: 499, units: 0, read: 1 },
])("spends the shared model budget $read times for a User who used $name", (scenario) =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    const { attempts, units, read } = scenario;
    user.rows(
      "INSERT INTO provider_spend_attempts WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<?1) SELECT 'model',?2,?3 FROM n",
      attempts,
      yield* Clock.currentTimeMillis,
      units
    );
    expect(yield* send(user)).toBe(202);
    yield* journey.settle;

    expect(
      journey.directoryRows("SELECT phase FROM provider_spend_attempts WHERE phase='model'")
    ).toHaveLength(read);
    expect(journey.requests("receipt")).toHaveLength(read);
    expect(movements(user)).toHaveLength(read);
  })
);

it.live("answers a photo sent days after any other message", () =>
  Effect.gen(function* () {
    const connectedAt = Date.parse("2026-12-07T15:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now: connectedAt });
    const { journey, user } = yield* start();

    yield* Effect.forEach(
      [2, 4, 6],
      Effect.fnUntraced(function* (days) {
        vi.setSystemTime(connectedAt + days * Duration.toMillis("1 day"));
        yield* send(user);
        yield* journey.settle;
      })
    );

    expect(journey.messages()).toEqual([
      recorded,
      recorded,
      "Ya usaste tus 2 fotos gratis de este mes. Puedes enviarme más desde el 1 de enero o pasar a Pro.",
    ]);
  })
);

it.live("explains the spent Free allowance once per photo and never admits that photo", () =>
  Effect.gen(function* () {
    const { journey, user } = yield* start();
    expect([yield* send(user), yield* send(user)]).toEqual([202, 202]);
    yield* journey.settle;
    expect(spent(user)).toEqual([freePhoto, freePhoto]);
    expect(journey.messages()).toEqual([recorded, recorded]);

    const third = yield* photo(user, shown);
    expect([yield* third, yield* third]).toEqual([200, 200]);
    yield* journey.settle;
    expect(yield* third).toBe(200);
    expect(yield* send(user)).toBe(200);
    yield* journey.settle;

    const month = new Intl.DateTimeFormat("es-CO", { month: "long", timeZone: "UTC" }).format(
      yield* monthStart(1)
    );

    const exhausted = `Ya usaste tus 2 fotos gratis de este mes. Puedes enviarme más desde el 1 de ${month} o pasar a Pro.`;
    expect(journey.messages()).toEqual([recorded, recorded, exhausted, exhausted]);

    user.rows("DELETE FROM commercial_allowance_consumptions");
    expect(yield* third).toBe(200);
    expect(submissions(user)).toHaveLength(2);
    expect(yield* send(user)).toBe(202);
    yield* journey.settle;
    expect(movements(user)).toHaveLength(3);
    expect(journey.messages()).toHaveLength(5);
  })
);

it.live(
  "retries a lost capacity release without capturing a queued photo twice after withdrawal",
  () =>
    Effect.gen(function* () {
      const { journey, user } = yield* start();
      const stranger = yield* journey.join({ phone: true });
      const deliver = yield* photo(user, shown);
      expect(yield* deliver).toBe(202);
      user.rows(
        "CREATE TRIGGER lost_release BEFORE DELETE ON media_capacity_receipts BEGIN SELECT RAISE(ABORT,'lost'); END"
      );
      user.rows(
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('withdrawn',?,'processing_withdrawal',?)",
        user.user,
        yield* Clock.currentTimeMillis
      );
      expect((yield* Effect.exit(journey.settle))._tag).toBe("Failure");
      expect(user.rows("SELECT id FROM media_capacity_receipts")).toHaveLength(1);
      expect(
        journey.directoryRows("SELECT slot FROM media_capacity_slots WHERE receipt IS NOT NULL")
      ).toEqual([]);
      user.rows("DROP TRIGGER lost_release");
      journey.user(user.user).evict();
      user.rows("UPDATE media_capacity_receipts SET due_ms=1");
      yield* wait(() => journey.user(user.user).runAlarm());
      yield* wait(() => journey.user(user.user).runAlarm());
      yield* journey.settle;
      expect(yield* deliver).toBe(403);
      expect(yield* send(user)).toBe(403);
      expect(movements(user)).toEqual([movement]);
      expect(movements(stranger)).toEqual([]);
      expect(spent(user)).toEqual([freePhoto]);
      expect(user.rows("SELECT id FROM media_capacity_receipts")).toEqual([]);
    })
);
