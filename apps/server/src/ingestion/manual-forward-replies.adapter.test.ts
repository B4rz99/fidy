import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Exit, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { manualForward } from "~/test-support/forwarding-journey.test-fixture";
import { portfolio } from "./in-process-core.test-fixture";
import { type InProcessUser, startJourney } from "./in-process-user.test-fixture";

const hourMs = 3_600_000;

const supported = "DAVIbankInforma@davibank.com";

const guide = "https://docs.fidyapp.com/correo/gmail";

const reviewReply =
  "Recibí tu correo, pero no pude registrarlo automáticamente, así que lo dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y lo completamos aquí.";

const unsupportedReply = `Recibí el correo que reenviaste, pero todavía no reconozco correos de ese remitente, así que no lo guardé. Consulta los bancos compatibles en ${guide}`;

const purchase = ({
  counterparty = "COMERCIO FICTICIO",
  date = "2026/01/15",
}: Partial<Record<"counterparty" | "date", string>> = {}): string =>
  `<p>DAVIbank te notifica una compra con tu tarjeta Visa Oro</p><table>${[
    ["Comercio", counterparty],
    ["Monto", "1,012,500"],
    ["Fecha", date],
    ["Hora", "10:15:30"],
  ]
    .map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`)
    .join("")}</table>`;

const Disclosed = Schema.Struct({
  data: Schema.Struct({
    address: Schema.Struct({ address: Schema.String }),
    filter: Schema.Struct({ criteria: Schema.String, revision: Schema.String }),
  }),
});

const openWindow = (user: InProcessUser, instant: number): void => {
  const [session, turn] = [newId(), newId()];
  user.rows("UPDATE users SET whatsapp_verified_at_ms=? WHERE id=?", instant - hourMs, user.user);
  user.rows(
    "INSERT INTO hosted_agent_sessions(id,user_id,basis_json,start_ms,active_ms) VALUES(?,?,'{}',?,?)",
    session,
    user.user,
    instant,
    instant
  );
  user.rows(
    "INSERT INTO hosted_turns(id,user_id,session_id,start_ms,deadline_ms,request_text,state) VALUES(?,?,?,?,?,'hola','completed')",
    turn,
    user.user,
    session,
    instant,
    instant
  );
  user.rows(
    "INSERT INTO hosted_whatsapp_inbound(turn_id,user_id,portfolio,bsuid,message,endpoint,occurred_ms,correlation) VALUES(?,?,?,?,?,?,?,?)",
    turn,
    user.user,
    portfolio,
    user.recipient,
    "wamid." + turn,
    portfolio,
    instant,
    turn
  );
};

const start = Effect.fn(function* (sinceLastMessage = 0) {
  const journey = startJourney();
  const user = yield* journey.join({ phone: true });
  openWindow(user, (yield* Clock.currentTimeMillis) - sinceLastMessage);
  journey.replies("category", [{ confidence: "confident", category: "Restaurantes" }]);
  const response = yield* user.app("/ingestion/email-forwarding");
  const body = yield* Effect.tryPromise(() => response.json());

  const {
    address: { address },
    filter,
  } = (yield* Schema.decodeUnknownEffect(Disclosed)(body)).data;

  return {
    journey,
    user,
    filter,
    forward: (html: string, quotedSender: string = supported): Effect.Effect<number> =>
      Effect.tap(
        user.sendEmail(address, manualForward({ to: address, quotedSender, html })),
        () => journey.settle
      ),
  };
});

const recordedOf = (user: InProcessUser): ReadonlyArray<unknown> =>
  user.rows("SELECT counterparty FROM transactions").map((row) => row["counterparty"]);

const reviewsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT source_kind,reason FROM ingestion_review_items");

const noticesOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT kind,outcome FROM notices");

const captured = (counterparty: string): string =>
  `Registré 1.012.500 pesos en ${counterparty} (Restaurantes). Para que los próximos correos de tu banco se registren solos, configura el reenvío automático en Gmail desde un computador con esta guía: ${guide}`;

afterEach(() => {
  vi.useRealTimers();
});

it.live("confirms a captured forward and recognizes the same movement sent again", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start();
    expect(yield* forward(purchase())).toBe(204);
    expect(journey.messages()).toEqual([captured("COMERCIO FICTICIO")]);
    expect(recordedOf(user)).toEqual(["COMERCIO FICTICIO"]);
    expect(noticesOf(user)).toEqual([{ kind: "ManualForwardOutcome", outcome: "accepted" }]);

    expect(yield* forward("<p>Otra vez</p>" + purchase())).toBe(204);
    expect(journey.messages().slice(1)).toEqual([
      "El gasto de 1.012.500 pesos en COMERCIO FICTICIO ya estaba registrado, así que no lo registré otra vez.",
    ]);
    expect(recordedOf(user)).toHaveLength(1);
    expect(reviewsOf(user)).toEqual([]);
    expect(journey.requests("category")).toHaveLength(1);
  })
);

it.live("echoes a Counterparty without links, numbers, breaks or formatting", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start();

    const written =
      "*TIENDA*\n_UNO_ ~DOS~ `TRES` https://estafa.example/a estafa.co 300 123 4567 FIN";

    journey.replies("email", [
      {
        confidence: "confident",
        amount: "1012500",
        currency: "COP",
        direction: "outflow",
        occurredAt: "2026-01-15T10:15:30-05:00",
        counterparty: written,
      },
    ]);
    expect(yield* forward("<p>Movimiento sin formato</p>")).toBe(204);
    expect(journey.messages()).toEqual([captured("TIENDA UNO DOS TRES FIN")]);
    expect(recordedOf(user)).toEqual([written]);
  })
);

it.live("announces a forward that needs review", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start();
    const nextYear = DateTime.getPartUtc(yield* DateTime.now, "year") + 1;
    expect(yield* forward("<p>Movimiento sin formato</p>")).toBe(204);
    expect(journey.messages()).toEqual([reviewReply]);
    expect(reviewsOf(user)).toEqual([{ source_kind: "email", reason: "model-uncertain" }]);

    expect(yield* forward(purchase({ date: `${nextYear}/02/01` }))).toBe(204);
    expect(journey.messages()).toEqual([reviewReply, reviewReply]);
    expect(reviewsOf(user)).toEqual([
      { source_kind: "email", reason: "model-uncertain" },
      { source_kind: "email", reason: "canonical-validation-failed" },
    ]);
    expect(recordedOf(user)).toEqual([]);
  })
);

it.live("explains an unsupported sender once per email and three times a day", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { journey, user, forward } = yield* start();

    const refuse = (subject: number): Effect.Effect<readonly [number, number]> =>
      Effect.map(
        forward(`<p>Aviso ${subject}</p>`, "avisos@desconocido.com"),
        (status) => [status, journey.messages().length] as const
      );

    expect(yield* Effect.forEach([1, 1, 2, 3, 4], refuse)).toEqual([
      [422, 1],
      [422, 1],
      [422, 2],
      [422, 3],
      [422, 3],
    ]);
    expect(new Set(journey.messages())).toEqual(new Set([unsupportedReply]));
    expect(journey.buckets.email.objects.size).toBe(0);
    expect(user.rows("SELECT id FROM forwarded_email_receipts")).toEqual([]);

    vi.setSystemTime(now + 24 * hourMs);
    openWindow(user, now + 24 * hourMs);
    expect(yield* refuse(5)).toEqual([422, 4]);
  })
);

it.live.each([
  { hours: 23, outcome: "accepted", messages: 1 },
  { hours: 25, outcome: "window_closed", messages: 0 },
])("ends the Notice of a forward as $outcome $hours hours after the last message", (expected) =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start(expected.hours * hourMs);
    expect(yield* forward(purchase())).toBe(204);
    expect(recordedOf(user)).toEqual(["COMERCIO FICTICIO"]);
    expect(noticesOf(user)).toEqual([{ kind: "ManualForwardOutcome", outcome: expected.outcome }]);
    expect(journey.messages()).toHaveLength(expected.messages);
  })
);

it.live("answers a forward after a WhatsApp photo, not after a photo from the app", () =>
  Effect.gen(function* () {
    const { journey, user, forward } = yield* start(25 * hourMs);
    yield* user.whatsApp({ type: "image", image: { id: "media_photo_receipt" } });
    user.rows("UPDATE media_submissions SET portfolio_id='app',bsuid='app'");
    yield* forward(purchase({ counterparty: "TIENDA UNO" }));
    expect(journey.messages()).not.toContainEqual(captured("TIENDA UNO"));

    user.rows("UPDATE media_submissions SET portfolio_id=?,bsuid=?", portfolio, user.recipient);
    journey.replies("category", [{ confidence: "confident", category: "Restaurantes" }]);
    yield* forward(purchase({ counterparty: "TIENDA DOS" }));
    expect(journey.messages()).toContainEqual(captured("TIENDA DOS"));
  })
);

const senderChanges = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows(
    "SELECT json_extract(notice_json,'$.criteria') AS criteria,json_extract(notice_json,'$.revision') AS revision FROM notices WHERE kind='SupportedSendersChanged'"
  );

it.live("announces changed supported senders once, after a failed staging is retried", () =>
  Effect.gen(function* () {
    const { journey, user, filter, forward } = yield* start();
    const alarm = Effect.tryPromise(() => journey.user(user.user).runAlarm());
    user.rows("UPDATE forwarding_addresses SET announced_filter_revision='senders-00000000'");
    user.rows(
      "CREATE TRIGGER fail_staging BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'unavailable'); END"
    );
    expect(Exit.isFailure(yield* Effect.exit(alarm))).toBe(true);
    expect(senderChanges(user)).toEqual([]);

    user.rows("DROP TRIGGER fail_staging");
    yield* alarm;
    expect(senderChanges(user)).toEqual([filter]);

    yield* alarm;
    expect(yield* forward(purchase())).toBe(204);
    expect(senderChanges(user)).toEqual([filter]);
  })
);
