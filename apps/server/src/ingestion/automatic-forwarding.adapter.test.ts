import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { afterEach, expect, vi } from "vitest";
import { newId } from "~/secret-material/secret-material";
import {
  type DkimKey,
  generateDkimKey,
  signDkimWithTags,
} from "~/test-support/dkim-signing.test-fixture";
import { requiredNoticeTemplatesJson } from "~/test-support/notice-templates.test-fixture";
import {
  type InProcessUser,
  type Journey,
  openWindow,
  startJourney,
} from "./in-process-user.test-fixture";

const hourMs = 3_600_000;

const dayMs = 24 * hourMs;

const bankSender = "DAVIbank <DAVIbankInforma@davibank.com>";

const googleSender = "Equipo de Gmail <forwarding-noreply@google.com>";

const googleLink = "https://mail-settings.google.com/mail/vf-%5BANGjdJ8%5D-";

const bankLookup = "bank._domainkey.davibank.com TXT";

const verifiedTemplate = "template:fidy_gmail_forwarding_verified";

const purchase =
  "<p>DAVIbank te notifica una compra con tu tarjeta Visa Oro</p><table><tr><td>Comercio</td><td>COMERCIO FICTICIO</td></tr><tr><td>Monto</td><td>12,500</td></tr><tr><td>Fecha</td><td>2026/01/15</td></tr><tr><td>Hora</td><td>10:15:30</td></tr></table>";

const keys = Effect.runSync(
  Effect.all({ trusted: generateDkimKey(), foreign: generateDkimKey() }).pipe(Effect.cached)
);

const Disclosed = Schema.Struct({
  data: Schema.Struct({ address: Schema.Struct({ address: Schema.String }) }),
});

const anyText: unknown = expect.any(String);

const anyRevision: unknown = expect.stringMatching(/^senders-[0-9a-f]{8}$/u);

const forwardingAction: unknown = expect.stringContaining("Reenviarlo a");

const Setup = Schema.Struct({
  data: Schema.Struct({
    filter: Schema.Struct({ criteria: Schema.String, revision: Schema.String }),
    steps: Schema.Array(Schema.Struct({ id: Schema.String, instruction: Schema.String })),
    setupStatus: Schema.String,
  }),
});

const setupOf = Effect.fn(function* (user: InProcessUser) {
  const response = yield* user.app("/ingestion/email-forwarding");

  return (yield* Schema.decodeUnknownEffect(Setup)(yield* Effect.tryPromise(() => response.json())))
    .data;
});

const publish = Effect.fn(function* ({ provider }: Journey, name: string, key: DkimKey) {
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    name,
    txt: key.record,
  });

  const { status } = yield* Effect.orDie(
    Effect.tryPromise(() =>
      provider.fetch("https://email-provider.invalid/dkim", { method: "PUT", body })
    )
  );

  expect(status).toBe(204);
});

type Letter = Readonly<{
  from: string;
  subject: string;
  type: string;
  body: string;
}>;

const start = Effect.fn(function* (
  sinceLastMessage = 0,
  overrides: Parameters<typeof startJourney>[0] = {}
) {
  const journey = startJourney(overrides);
  const user = yield* journey.join({ phone: true });
  openWindow({ user, instant: (yield* Clock.currentTimeMillis) - sinceLastMessage });
  const { trusted, foreign } = yield* keys;
  yield* publish(journey, "bank._domainkey.davibank.com", trusted);
  yield* publish(journey, "bank._domainkey.google.com", trusted);
  yield* publish(journey, "bank._domainkey.foreign.example", foreign);
  journey.replies("category", [{ confidence: "confident", category: "Restaurantes" }]);
  const response = yield* user.app("/ingestion/email-forwarding");
  const body = yield* Effect.tryPromise(() => response.json());
  const { address } = (yield* Schema.decodeUnknownEffect(Disclosed)(body)).data.address;

  const compose = (letter: Partial<Letter> = {}): string =>
    [
      "From: " + (letter.from ?? bankSender),
      "To: " + address,
      "Subject: " + (letter.subject ?? "Compra"),
      "MIME-Version: 1.0",
      "Content-Type: " + (letter.type ?? "text/html; charset=utf-8"),
      "",
      letter.body ?? purchase,
      "",
    ].join("\r\n");

  const sign = (
    original: string,
    signer: Partial<Parameters<typeof signDkimWithTags>[1]> = {}
  ): Effect.Effect<string> =>
    signDkimWithTags(original, {
      key: trusted,
      domain: "davibank.com",
      selector: "bank",
      headers: ["from", "to", "subject"],
      extraTags: [],
      ...signer,
    });

  const verification = (code: number, letter: Partial<Letter> = {}): Effect.Effect<string> =>
    sign(
      compose({
        from: googleSender,
        type: "text/plain; charset=utf-8",
        body: `Confirma el reenvío: ${googleLink}${code}`,
        ...letter,
      }),
      { domain: "google.com" }
    );

  return {
    journey,
    user,
    foreign,
    compose,
    sign,
    verification,
    send: (original: string): Effect.Effect<number> =>
      Effect.tap(user.sendEmail(address, original), () => journey.settle),
  };
});

const Details = Schema.Array(Schema.Struct({ detail: Schema.String }));

const asked = (
  { providerRows }: Journey,
  kind: "dns" | "gmail-confirmation"
): ReadonlyArray<string> =>
  Schema.decodeUnknownSync(Details)(
    providerRows("SELECT detail FROM email_provider_requests WHERE kind=? ORDER BY id", kind)
  ).map(({ detail }) => detail);

const kept = (
  { buckets }: Journey,
  user: InProcessUser
): Readonly<Record<"objects" | "receipts" | "transactions" | "notices", number>> => ({
  objects: buckets.email.objects.size,
  receipts: user.rows("SELECT id FROM forwarded_email_receipts").length,
  transactions: user.rows("SELECT id FROM transactions").length,
  notices: user.rows("SELECT id FROM notices").length,
});

const nothing = { objects: 0, receipts: 0, transactions: 0, notices: 0 };

const captured = { objects: 1, receipts: 1, transactions: 1, notices: 0 };

const withdrawConsent = (user: InProcessUser, now: number): void => {
  user.rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES(?,?,'processing_withdrawal',?)",
    newId(),
    user.user,
    now
  );
};

afterEach(() => {
  vi.useRealTimers();
});

it.live("captures a bank email only by the bank's own published signature", () =>
  Effect.gen(function* () {
    const { journey, user, foreign, compose, sign, send } = yield* start();
    const original = compose();
    const signed = yield* sign(original);
    const byForeigner = { key: foreign, domain: "foreign.example" };

    const refusals = yield* Effect.forEach(
      [
        signed.replace("12,500", "92,500"),
        signed.replace("Subject: Compra", "Subject: Reembolso"),
        "Authentication-Results: mx.example.com; dkim=pass header.d=davibank.com\r\n" + original,
        yield* sign(original, byForeigner),
        yield* sign(original, { key: foreign }),
        yield* sign(original, { selector: "unpublished" }),
      ],
      send
    );

    expect(refusals).toEqual([422, 422, 422, 422, 422, 422]);
    expect(kept(journey, user)).toEqual(nothing);
    expect(new Set(asked(journey, "dns"))).toEqual(
      new Set([bankLookup, "unpublished._domainkey.davibank.com TXT"])
    );

    expect(yield* send(yield* sign(signed, byForeigner))).toBe(204);
    expect(kept(journey, user)).toEqual(captured);
    expect(user.rows("SELECT admission,outcome FROM forwarded_email_receipts")).toEqual([
      { admission: "automatic", outcome: "accepted" },
    ]);
    expect(user.rows("SELECT amount,counterparty FROM transactions")).toEqual([
      { amount: "12500", counterparty: "COMERCIO FICTICIO" },
    ]);
    expect(asked(journey, "dns").filter((name) => name.includes("foreign"))).toEqual([]);
    expect(journey.messages()).toEqual([]);
  })
);

it.live("refuses bank signatures that leave room for a different message", () =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    vi.useFakeTimers({ toFake: ["Date"], now: now * 1000 });
    const { journey, user, compose, sign, send } = yield* start();

    const signedWith = (name: string, value: string): Effect.Effect<string> =>
      sign(compose(), { extraTags: [[name, value]] });

    const refusals = yield* Effect.forEach(
      [
        signedWith("l", "10"),
        signedWith("x", String(now)),
        signedWith("i", "@foreign.example"),
        signedWith("i", "@otherdavibank.com"),
        signedWith("s", "bank"),
        signedWith("q", "http"),
        sign(compose(), { headers: ["to", "subject"] }),
      ],
      Effect.flatMap(send)
    );

    expect(refusals).toEqual([422, 422, 422, 422, 422, 422, 422]);
    expect(kept(journey, user)).toEqual(nothing);
    expect(yield* send(yield* signedWith("x", String(now + 1)))).toBe(204);
    expect(kept(journey, user)).toEqual(captured);
    expect(yield* send(yield* signedWith("i", "@mail.davibank.com"))).toBe(204);
    expect(yield* send(yield* signedWith("q", "dns/txt"))).toBe(204);
  })
);

const encodedPurchase = purchase.replaceAll("</td><td>", "</t=\r\nd><td>");

const multipart = [
  "--mixed",
  "Content-Type: text/html; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  encodedPurchase + '<img src=3D"cid:logo">',
  "--mixed",
  "Content-Type: image/png",
  "Content-Disposition: inline; filename=logo.png",
  "Content-ID: <logo>",
  "Content-Transfer-Encoding: base64",
  "",
  "iVBORw0KGgo=",
  "--mixed",
  "Content-Type: application/pdf",
  "Content-Disposition: attachment; filename=extracto.pdf",
  "Content-Transfer-Encoding: base64",
  "",
  "JVBERi0xLjc=",
  "--mixed--",
].join("\r\n");

it.live("reads the HTML part of a multipart email and reviews one without a readable part", () =>
  Effect.gen(function* () {
    const { journey, user, compose, sign, send } = yield* start();

    expect(
      yield* send(
        yield* sign(compose({ type: 'multipart/mixed; boundary="mixed"', body: multipart }))
      )
    ).toBe(204);

    const recorded = [{ amount: "12500", counterparty: "COMERCIO FICTICIO" }];
    expect(user.rows("SELECT amount,counterparty FROM transactions")).toEqual(recorded);
    expect(user.rows("SELECT id FROM ingestion_review_items")).toEqual([]);

    expect(yield* send(yield* sign(compose({ type: "application/pdf", body: "%PDF-1.7" })))).toBe(
      204
    );

    const [review, ...others] = user.rows(
      "SELECT id,source_kind,reason FROM ingestion_review_items"
    );

    expect(review).toMatchObject({ source_kind: "email", reason: "unsupported-content" });
    expect(others).toEqual([]);
    expect(
      user.rows("SELECT kind,json_extract(notice_json,'$.item') AS item FROM notices")
    ).toEqual([{ kind: "CaptureNeedsReview", item: review?.["id"] }]);
    expect(user.rows("SELECT amount,counterparty FROM transactions")).toEqual(recorded);
    expect(journey.messages()).toEqual(["template:fidy_capture_needs_review"]);
  })
);

it.live("lists a Notice whose optional template is missing, and still sends the others", () =>
  Effect.gen(function* () {
    const { journey, user, compose, sign, verification, send } = yield* start(0, {
      NOTICE_TEMPLATES_JSON: requiredNoticeTemplatesJson,
    });

    yield* send(yield* sign(compose({ type: "application/pdf", body: "%PDF-1.7" })));
    yield* send(yield* verification(1));

    expect(journey.messages()).toEqual([verifiedTemplate]);
    expect(
      user.rows("SELECT outcome,started_ms FROM notices WHERE kind='CaptureNeedsReview'")
    ).toEqual([{ outcome: null, started_ms: null }]);

    const listed = yield* user.app("/notices");
    expect(yield* Effect.tryPromise(() => listed.text())).toContain("CaptureNeedsReview");
  })
);

it.live("confirms five Gmail verifications a day, each once and with one template", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    vi.useFakeTimers({ toFake: ["Date"], now });
    const { journey, user, verification, send } = yield* start(30 * hourMs);
    const letters = yield* Effect.forEach([1, 2, 3, 4, 5, 6], (code) => verification(code));
    const [first = "", , , , , sixth = ""] = letters;
    expect([yield* send(first), yield* send(first)]).toEqual([204, 204]);
    expect(asked(journey, "gmail-confirmation")).toEqual([googleLink + "1"]);
    expect(journey.messages()).toEqual([verifiedTemplate]);
    expect(kept(journey, user)).toEqual({ ...nothing, notices: 1 });

    expect(yield* Effect.forEach(letters.slice(1), send)).toEqual([204, 204, 204, 204, 422]);
    expect(asked(journey, "gmail-confirmation")).toEqual(
      [1, 2, 3, 4, 5].map((code) => googleLink + String(code))
    );
    expect(journey.messages()).toEqual(Array.from({ length: 5 }, () => verifiedTemplate));

    vi.setSystemTime(now + dayMs);
    expect(yield* send(sixth)).toBe(204);
    expect(asked(journey, "gmail-confirmation")).toHaveLength(6);
  })
);

it.live("moves the setup from not started to verified to its first automatic capture", () =>
  Effect.gen(function* () {
    const { user, compose, sign, verification, send } = yield* start();
    const initial = yield* setupOf(user);

    expect(initial).toEqual({
      filter: {
        criteria:
          "from:(BBVA@bbvanet.com.co OR DAVIbankInforma@davibank.com OR noreply@rappicard.co)",
        revision: anyRevision,
      },
      steps: [
        { id: "add-forwarding-address", instruction: anyText },
        { id: "await-verification", instruction: anyText },
        { id: "create-filter", instruction: forwardingAction },
      ],
      setupStatus: "not-started",
    });

    expect(yield* send(yield* verification(1))).toBe(204);
    expect(yield* setupOf(user)).toEqual({ ...initial, setupStatus: "verification-confirmed" });

    expect(yield* send(yield* sign(compose()))).toBe(204);
    expect(yield* setupOf(user)).toEqual({ ...initial, setupStatus: "first-automatic-capture" });
  })
);

it.live("refuses a Gmail verification once the shared confirmation window is spent", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { journey, verification, send } = yield* start();
    journey.directoryRows(
      "INSERT INTO provider_spend_attempts(phase,at_ms,units) VALUES('gmailConfirmation',?,99999)",
      now
    );
    expect(yield* send(yield* verification(1))).toBe(204);
    expect(yield* send(yield* verification(2))).toBe(422);
    expect(asked(journey, "gmail-confirmation")).toEqual([googleLink + "1"]);
    expect(journey.messages()).toEqual([verifiedTemplate]);
  })
);

it.live("refuses a Gmail verification that Google did not sign as it stands", () =>
  Effect.gen(function* () {
    const { journey, user, foreign, compose, sign, verification, send } = yield* start();
    const genuine = yield* verification(1);
    const type = "text/plain; charset=utf-8";

    const impostor = compose({
      from: '"forwarding-noreply@google.com" <aviso@foreign.example>',
      type,
      body: googleLink + "1",
    });

    const refusals = yield* Effect.forEach(
      [
        genuine.slice(genuine.indexOf("From: ")),
        genuine.replace(googleLink + "1", googleLink + "2"),
        yield* verification(1, { body: "https://foreign.example/mail/vf-1" }),
        yield* verification(1, {
          body: "https://mail-settings.google.com.foreign.example/mail/vf-1",
        }),
        yield* sign(impostor, { key: foreign, domain: "foreign.example" }),
      ],
      send
    );

    expect(refusals).toEqual([422, 422, 422, 422, 422]);
    expect(asked(journey, "gmail-confirmation")).toEqual([]);
    expect(journey.messages()).toEqual([]);
    expect(kept(journey, user)).toEqual(nothing);
    expect(yield* send(genuine)).toBe(204);
  })
);

it.live("asks nobody about an email that arrives after Consent is withdrawn", () =>
  Effect.gen(function* () {
    const { journey, user, compose, sign, verification, send } = yield* start();
    const bank = yield* sign(compose());
    expect([yield* send(bank), yield* send(yield* verification(1))]).toEqual([204, 204]);
    const lookups = asked(journey, "dns");
    expect(lookups).toEqual([bankLookup, "bank._domainkey.google.com TXT"]);
    const before = kept(journey, user);

    withdrawConsent(user, yield* Clock.currentTimeMillis);
    const later = yield* sign(compose({ subject: "Otra compra" }));
    expect([yield* send(later), yield* send(yield* verification(2))]).toEqual([422, 422]);
    expect(asked(journey, "dns")).toEqual(lookups);
    expect(asked(journey, "gmail-confirmation")).toEqual([googleLink + "1"]);
    expect(kept(journey, user)).toEqual(before);
  })
);
