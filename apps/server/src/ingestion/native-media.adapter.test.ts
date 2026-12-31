import { it } from "@effect/vitest";
import { Clock, Duration, Effect, Schema } from "effect";
import { expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { portfolio } from "./in-process-core.test-fixture";
import { type InProcessUser, startJourney } from "./in-process-user.test-fixture";

type Rows = ReturnType<InProcessUser["rows"]>;

const hourMs = Duration.toMillis("1 hour");

const voiceCopy = "No pude procesar la nota de voz. Envíala de nuevo o escríbeme.";

const wait = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const text = Schema.decodeUnknownSync(Schema.String);

const json = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const secondsNow = Effect.map(Clock.currentTimeMillis, (now) => String(Math.floor(now / 1000)));

const photo = Effect.fnUntraced(function* (user: InProcessUser) {
  const sent = { id: "wamid." + newId(), timestamp: yield* secondsNow, type: "image" };

  return Effect.fnUntraced(function* (text: Readonly<Record<string, string>> = {}) {
    const response = yield* user.whatsApp({
      ...sent,
      image: { id: "media_photo_receipt", ...text },
    });

    const body = yield* wait(() => response.text());

    return { status: response.status, retryAfter: response.headers.get("retry-after"), body };
  });
});

const sendPhoto = (user: InProcessUser): Effect.Effect<number> =>
  photo(user).pipe(
    Effect.flatMap((deliver) => deliver()),
    Effect.map(({ status }) => status)
  );

const voice = (user: InProcessUser): Effect.Effect<Effect.Effect<number>> =>
  Effect.map(secondsNow, (timestamp) =>
    Effect.map(
      user.whatsApp({
        id: "wamid." + newId(),
        timestamp,
        type: "audio",
        audio: { id: "media_voice_note" },
      }),
      ({ status }) => status
    )
  );

const sendVoice = (user: InProcessUser): Effect.Effect<number> => Effect.flatten(voice(user));

const submissions = (user: InProcessUser): Rows =>
  user.rows("SELECT id,caption,media_id AS media,outcome FROM media_submissions ORDER BY rowid");

const audits = (user: InProcessUser): Rows =>
  user.rows(
    "SELECT id,record_type AS type,outcome FROM audit_entries WHERE record_type='media_admission' ORDER BY rowid"
  );

const leftovers = (user: InProcessUser): ReadonlyArray<Rows> => [
  submissions(user),
  audits(user),
  user.rows("SELECT id FROM ingestion_review_items"),
  user.rows("SELECT identity FROM commercial_allowance_consumptions"),
];

const nothing = [[], [], [], []];

const refusals = (user: InProcessUser): Rows =>
  user.rows("SELECT outcome FROM whatsapp_voice_refusals ORDER BY rowid");

const held = (user: InProcessUser): Rows =>
  user.rows("SELECT state,capacity_claimed AS claimed FROM media_capacity_receipts");

it.live("admits the photos of a consenting User once each up to the Free allowance", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const refused = yield* journey.join({ phone: true, consent: false });
    const other = yield* journey.join({ phone: true });
    const user = yield* journey.join({ phone: true });

    expect(yield* sendPhoto(refused)).toBe(403);
    expect(leftovers(refused)).toEqual(nothing);
    expect(held(refused)).toEqual([]);

    const deliver = yield* photo(user);
    const first = yield* deliver({ caption: "almuerzo" });
    const [submission] = submissions(user);
    expect(first.status).toBe(202);
    expect(yield* json(first.body)).toEqual({
      data: { submissionId: submission?.id, status: "queued" },
      next: [],
    });
    expect(yield* deliver({ caption: "almuerzo" })).toEqual(first);
    expect((yield* deliver({ caption: "cena" })).status).toBe(409);
    expect(yield* sendPhoto(user)).toBe(202);
    const admitted = submissions(user);
    const unread = { media: "media_photo_receipt", outcome: null };
    expect(admitted).toEqual([
      { ...unread, id: submission?.id, caption: "almuerzo" },
      { ...unread, id: admitted[1]?.id, caption: null },
    ]);

    expect(yield* sendPhoto(user)).toBe(200);
    expect(leftovers(user)).toEqual([
      admitted,
      admitted.map(({ id }) => ({ id, type: "media_admission", outcome: "accepted" })),
      [],
      [],
    ]);
    expect(leftovers(other)).toEqual(nothing);
  })
);

it.live("refuses a photo only while the shared media pool is full", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const now = yield* Clock.currentTimeMillis;
    journey.directoryRows("DELETE FROM media_capacity_slots");
    journey.directoryRows(
      "INSERT INTO media_capacity_slots WITH RECURSIVE n(slot) AS (SELECT 1 UNION ALL SELECT slot+1 FROM n WHERE slot<2500) SELECT slot,1,'held-'||slot,?,'retained' FROM n",
      now + hourMs
    );
    const deliver = yield* photo(user);

    expect(yield* deliver()).toMatchObject({ status: 429, retryAfter: "1" });
    expect(leftovers(user)).toEqual(nothing);
    user.rows("UPDATE media_capacity_receipts SET due_ms=1");
    yield* wait(() => journey.user(user.user).runAlarm());
    expect(held(user)).toEqual([]);
    journey.directoryRows(
      "UPDATE media_capacity_slots SET receipt=NULL,expires_at_ms=NULL,state=NULL WHERE slot=2500"
    );
    expect((yield* deliver()).status).toBe(202);
    expect(
      journey.directoryRows("SELECT receipt FROM media_capacity_slots WHERE slot=2500")
    ).toEqual([{ receipt: submissions(user)[0]?.id }]);
  })
);

it.live("reads at most 50 photos of one User an hour and says so once an hour", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const other = yield* journey.join({ phone: true });
    const now = yield* Clock.currentTimeMillis;
    user.rows("UPDATE users SET whatsapp_endpoint=?", portfolio);
    user.rows(
      `INSERT INTO media_capacity_receipts(id,user_id,portfolio,message,input_digest,accepted_at_ms,expires_at_ms,due_ms,state)
      WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<20)
      SELECT 'held-'||value,?,'p','held-'||value,'digest',1,?,?,'retained' FROM n`,
      user.user,
      now + hourMs,
      now + hourMs
    );
    user.rows(
      `INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,capacity_held)
      WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<54),
      seeded(value,accepted,held) AS (SELECT value,CASE WHEN value>20 AND value<=35 THEN ?1-1800000 ELSE ?1-3660000 END,value<=20 OR (value>35 AND value<=49) FROM n)
      SELECT 'held-'||value,?2,'p','b','held-'||value,'digest',accepted,accepted+2592000000,'CO','es-CO','America/Bogota',held FROM seeded`,
      now,
      user.user
    );

    expect(yield* sendPhoto(user)).toBe(202);
    expect(yield* Effect.replicateEffect(sendPhoto(user), 3)).toEqual([200, 200, 200]);
    expect(audits(user)).toHaveLength(1);
    expect(held(user)).toHaveLength(21);
    expect(yield* sendPhoto(other)).toBe(202);

    const refusal =
      "Puedo leer hasta 50 fotos por hora. No leí las últimas que enviaste. Envíamelas otra vez dentro de una hora.";

    const told = Effect.map(
      journey.settle,
      () => journey.messages().filter((message) => message === refusal).length
    );

    expect(yield* told).toBe(1);
    user.rows("UPDATE whatsapp_notices SET staged_ms=staged_ms-?", hourMs);
    expect(yield* Effect.replicateEffect(sendPhoto(user), 2)).toEqual([200, 200]);
    expect(yield* told).toBe(2);
  })
);

it.live("admits a photo only with its acceptance Audit", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const deliver = yield* photo(user);
    user.rows(
      "CREATE TRIGGER silent_loss BEFORE INSERT ON audit_entries WHEN NEW.record_type='media_admission' BEGIN SELECT RAISE(IGNORE); END"
    );

    expect((yield* deliver()).status).toBe(503);
    expect(leftovers(user)).toEqual(nothing);
    user.rows("DROP TRIGGER silent_loss");
    const admitted = yield* deliver();
    expect(admitted.status).toBe(202);
    expect(yield* deliver()).toEqual(admitted);
    const [submission, ...others] = submissions(user);
    expect(others).toEqual([]);
    expect(audits(user)).toEqual([
      { id: text(submission?.id), type: "media_admission", outcome: "accepted" },
    ]);
    expect(held(user)).toEqual([{ state: "retained", claimed: 1 }]);
  })
);

it.live("answers each voice message of a consenting User once, at most five an hour", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const refused = yield* journey.join({ phone: true, consent: false });
    const other = yield* journey.join({ phone: true });
    const user = yield* journey.join({ phone: true });

    expect(yield* sendVoice(refused)).toBe(429);
    expect(journey.messages()).toEqual([]);

    const deliver = yield* voice(user);
    expect([yield* deliver, yield* deliver]).toEqual([200, 200]);
    yield* journey.settle;
    expect(yield* deliver).toBe(200);
    expect(journey.messages()).toEqual([voiceCopy]);
    expect(refusals(user)).toEqual([{ outcome: "accepted" }]);
    expect(user.rows("SELECT id FROM hosted_turns")).toEqual([]);

    const more = Array.from({ length: 4 }, () => sendVoice(user));
    expect(yield* Effect.all(more)).toEqual([200, 200, 200, 200]);
    const sixth = yield* voice(user);
    expect(yield* sixth).toBe(429);
    expect(yield* deliver).toBe(200);
    expect(journey.messages()).toHaveLength(5);
    expect([refusals(refused), refusals(other)]).toEqual([[], []]);
    expect(yield* sendVoice(other)).toBe(200);

    const oldest = (age: number): Effect.Effect<Rows> =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        user.rows("UPDATE whatsapp_voice_refusals SET claimed_ms=? WHERE rowid=1", now - age)
      );

    yield* oldest(hourMs - Duration.toMillis("1 minute"));
    expect(yield* sixth).toBe(429);
    yield* oldest(hourMs);
    expect(yield* sixth).toBe(200);
    expect(journey.messages()).toEqual(Array.from({ length: 7 }, () => voiceCopy));
  })
);

it.live("answers what it cannot read, except a message that needs no answer", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const timestamp = yield* secondsNow;

    const deliver = (content: Parameters<InProcessUser["whatsApp"]>[0]): Effect.Effect<number> => {
      const sent = { id: "wamid." + newId(), timestamp, ...content };

      return Effect.replicateEffect(user.whatsApp(sent), 2).pipe(
        Effect.map((responses) => Math.max(...responses.map(({ status }) => status)))
      );
    };

    expect(yield* deliver({ type: "sticker" })).toBe(200);
    expect(journey.messages()).toEqual([]);

    expect(yield* deliver({ type: "unsupported", unsupported: { type: "edit" } })).toBe(200);
    expect(yield* deliver({ type: "video", video: { id: "media_video" } })).toBe(200);
    yield* journey.settle;
    expect(journey.messages()).toEqual([
      "No puedo ver los mensajes editados. Escríbeme el cambio en un mensaje nuevo.",
      "Por ahora solo leo texto, notas de voz, fotos de recibos y extractos en CSV o Excel.",
    ]);
    expect(user.rows("SELECT id FROM hosted_turns")).toEqual([]);

    expect(yield* Effect.replicateEffect(sendVoice(user), 4)).toEqual([200, 200, 200, 429]);
  })
);

it.live("never repeats a voice refusal whose outcome was not recorded", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const deliver = yield* voice(user);
    user.rows(
      "CREATE TRIGGER silent_loss BEFORE UPDATE ON whatsapp_voice_refusals BEGIN SELECT RAISE(IGNORE); END"
    );

    expect(yield* deliver).toBe(503);
    expect(journey.messages()).toEqual([voiceCopy]);
    user.rows("DROP TRIGGER silent_loss");
    expect(yield* deliver).toBe(503);
    expect(refusals(user)).toEqual([{ outcome: "started" }]);
    expect(journey.messages()).toEqual([voiceCopy]);
  })
);

it.live("keeps a voice refusal that the provider rejected as failed", () =>
  Effect.gen(function* () {
    const journey = startJourney();
    const user = yield* journey.join({ phone: true });
    const deliver = yield* voice(user);
    const reject = vi.fn(() => Promise.resolve(new Response(null, { status: 400 })));
    vi.stubGlobal("fetch", reject);

    expect(yield* deliver).toBe(503);
    expect(reject).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", journey.outbound);
    expect(yield* deliver).toBe(503);
    expect(refusals(user)).toEqual([{ outcome: "failed" }]);
    expect(journey.messages()).toEqual([]);
    expect(yield* sendVoice(user)).toBe(200);
    expect(journey.messages()).toEqual([voiceCopy]);
  })
);
