import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Data, Effect, Schema } from "effect";
import { expect } from "vitest";
import { DisclosureSnapshot } from "~/consent/declarations";
import { whatsappSignupDisclosure } from "~/consent/operations";
import { alice, seed } from "~/test-support/financial-user-store.test-fixture";
import { native, nativeBillingPlatform, settledRows } from "~/test-support/user-store.test-fixture";
import type { StatementCoordinatorActivity } from "./ingestion-contract";
import type { ReceiptReading } from "./model.pure";

const CoordinatorWire = Data.taggedEnum<typeof StatementCoordinatorActivity.Encoded>();

const storedText = Schema.decodeUnknownSync(Schema.String);

const bsuid = "CO.13491208655302741918";

const portfolio = "123456789012345";

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const receipt: ReceiptReading = {
  outcome: "single",
  amount: "45000",
  currency: null,
  direction: "outflow",
  counterparty: "Café Uno",
  date: null,
  time: null,
  category: "Restaurantes",
};

const photographing = Effect.fn(function* (
  reading: ReceiptReading,
  mediaId: string = "media_photo_receipt"
) {
  const runtime = yield* (yield* nativeBillingPlatform)(undefined, [], {
    OPENAI_API_KEY: "test-key",
    HOSTED_AI_MODEL: "gpt-6-luna",
  });

  const owner = yield* seed(runtime, alice, false);

  yield* owner.exec(
    "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_verified_at_ms=? WHERE id=?",
    portfolio,
    bsuid,
    owner.now,
    alice.user
  );
  yield* owner.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES('27480000-0000-4000-8000-000000000020',?,'processing_grant',?,?)",
    alice.user,
    owner.now,
    yield* Schema.encodeEffect(Schema.fromJsonString(DisclosureSnapshot))(
      whatsappSignupDisclosure()
    )
  );
  yield* native(() =>
    owner.directory.exec(
      "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,established) VALUES (?,?,?,?,1)",
      portfolio,
      bsuid,
      alice.user,
      "photo-fixture"
    )
  );

  const provider = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", { name: "provider" })
  );

  const reply = yield* json(reading);
  yield* native(() => provider.exec("CREATE TABLE receipt_model_replies(content TEXT NOT NULL)"));
  yield* native(() => provider.exec("INSERT INTO receipt_model_replies VALUES(?)", reply));

  const send = Effect.fn(function* (message: string) {
    const body = yield* json({
      message: {
        id: message,
        timestamp: String(Math.floor(owner.now / 1000)),
        type: "image",
        from_user_id: bsuid,
        image: { id: mediaId },
      },
      conversation: { business_scoped_user_id: bsuid },
      phone_number_id: portfolio,
    });

    const signature = new Bun.CryptoHasher("sha256", "callback-fixture-secret")
      .update(body)
      .digest("hex");

    const response = yield* native(() =>
      runtime.dispatchFetch("https://api.fidyapp.com/providers/kapso/callback", {
        method: "POST",
        headers: {
          "x-webhook-event": "whatsapp.message.received",
          "x-webhook-signature": signature,
          "x-idempotency-key": message,
        },
        body,
      })
    );

    return response.status;
  });

  yield* owner.exec("CREATE TABLE told(text TEXT NOT NULL)");
  yield* owner.exec(
    "CREATE TRIGGER tell AFTER INSERT ON whatsapp_notices WHEN NEW.kind='PhotoOutcome' BEGIN INSERT INTO told VALUES(json_extract(NEW.notice_json,'$.text')); END"
  );

  return { owner, provider, send };
});

const texts = "SELECT text FROM told ORDER BY rowid";

const units =
  "SELECT coalesce(sum(units),0) AS units FROM commercial_allowance_consumptions WHERE allowance='media_submission'";

const settled = (count: number): string =>
  `SELECT 1 WHERE (SELECT count(*) FROM media_submissions WHERE outcome IS NOT NULL)=${count}`;

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("records one Transaction and tells the User, however often the photo is sent", () =>
    Effect.gen(function* () {
      const { owner, provider, send } = yield* photographing(receipt);

      expect(yield* send("wamid.photo1")).toBe(202);
      expect(yield* send("wamid.photo1")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(yield* send("wamid.photo1")).toBe(202);
      expect(yield* owner.exec("SELECT amount,currency,counterparty FROM transactions")).toEqual([
        { amount: "45000", currency: "COP", counterparty: "Café Uno" },
      ]);
      expect(yield* owner.exec("SELECT kind,source_format FROM source_attestations")).toEqual([
        { kind: "receipt-photo", source_format: "image/jpeg" },
      ]);
      expect(yield* owner.exec(texts)).toEqual([
        { text: "Registré $ 45.000 en Café Uno (Restaurantes)." },
      ]);
      expect(yield* owner.exec("SELECT media_id,capacity_held FROM media_submissions")).toEqual([
        { media_id: null, capacity_held: 0 },
      ]);
      expect(yield* owner.exec(units)).toEqual([{ units: 1 }]);

      const requests = yield* native(() =>
        provider.exec("SELECT body FROM receipt_model_requests")
      );

      expect(Array.from(requests)).toHaveLength(1);

      const [spent] = yield* owner.exec(
        "SELECT sum(units) AS units FROM provider_spend_attempts WHERE phase='model'"
      );

      expect(spent?.units).toBeGreaterThan(8_000);
    })
  );
  test.effect("prefers the User's keyword rule over the Category the model read", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing(receipt);

      yield* owner.exec(
        "INSERT INTO categories(id,label,display_order) VALUES('10000000-0000-4000-8000-000000000003','Mercado',0) ON CONFLICT DO NOTHING"
      );
      yield* owner.exec(
        "INSERT INTO keyword_rules(id,user_id,keyword,category_id,category_revision,created_at_ms,updated_at_ms) VALUES ('20000000-0000-4000-8000-000000000001',?,'cafe uno','10000000-0000-4000-8000-000000000003','co-1',1,1)",
        alice.user
      );
      expect(yield* send("wamid.rule")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(yield* owner.exec("SELECT category_id FROM transactions")).toEqual([
        { category_id: "10000000-0000-4000-8000-000000000003" },
      ]);
    })
  );
  test.effect("sends a photo with a missing fact to review with what it did show", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing({
        ...receipt,
        amount: null,
        currency: "USD",
      });

      expect(yield* send("wamid.partial")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(yield* owner.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 0 }]);
      expect(
        yield* owner.exec(
          "SELECT reason,json_extract(suggestions_json,'$.counterparty') AS counterparty,json_extract(suggestions_json,'$.currency') AS currency,json_extract(suggestions_json,'$.categoryId') AS category,evidence_expires_at_ms-created_at_ms AS lifetime FROM ingestion_review_items"
        )
      ).toEqual([
        {
          reason: "missing-required-fact",
          counterparty: "Café Uno",
          currency: "USD",
          category: "10000000-0000-4000-8000-000000000001",
          lifetime: 2_592_000_000,
        },
      ]);
      expect(yield* owner.exec(texts)).toEqual([
        {
          text: "Leí tu foto, pero no estoy seguro de todos los datos, así que la dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y la completamos aquí.",
        },
      ]);
      expect(yield* owner.exec(units)).toEqual([{ units: 1 }]);
    })
  );
  test.effect.each([
    {
      outcome: "multiple" as const,
      text: "Tu foto muestra varios movimientos y no registré ninguno. Envíame una foto de cada uno. Esta no la conté entre tus fotos gratis.",
    },
    {
      outcome: "unreadable" as const,
      text: "No pude leer un recibo en tu foto y no la conté entre tus fotos gratis. Envíame otra con buena luz y el total visible.",
    },
  ])("records nothing and spends no Free photo when it reads $outcome", ({ outcome, text }) =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing({ ...receipt, outcome });

      expect(yield* send("wamid.nothing")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(
        yield* owner.exec(
          "SELECT (SELECT count(*) FROM transactions) AS transactions,(SELECT count(*) FROM ingestion_review_items) AS reviews"
        )
      ).toEqual([{ transactions: 0, reviews: 0 }]);
      expect(yield* owner.exec(texts)).toEqual([{ text }]);
      expect(yield* owner.exec(units)).toEqual([{ units: 0 }]);
    })
  );
  test.effect(
    "apologizes without charging when the photo could not be fetched after every retry",
    () =>
      Effect.gen(function* () {
        const { owner, send } = yield* photographing(receipt, "media_missing");

        expect(yield* send("wamid.failed")).toBe(202);

        const [row] = yield* owner.exec("SELECT id FROM media_submissions");

        const abandon = yield* json(
          CoordinatorWire.StatementFailed({
            version: 1,
            userId: alice.user,
            submissionId: storedText(row?.id),
          })
        );

        yield* native(() =>
          owner.user.fetch("https://coordinator.internal/statement-work", {
            method: "POST",
            body: abandon,
          })
        );
        expect(yield* owner.exec(texts)).toEqual([
          {
            text: "No pude leer tu foto por un problema de nuestro lado y no la conté entre tus fotos gratis. Envíamela otra vez en un rato.",
          },
        ]);
        expect(yield* owner.exec(units)).toEqual([{ units: 0 }]);
        expect(yield* owner.exec("SELECT count(*) AS n FROM ingestion_review_items")).toEqual([
          { n: 0 },
        ]);
      })
  );
  test.effect("spends no Free photo on one sent before the trial ended", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing(receipt);

      yield* owner.exec(
        "UPDATE users SET trial_started_at_ms=?1-86400000,trial_ends_at_ms=?1+518400000",
        owner.now
      );
      yield* owner.exec(
        "CREATE TRIGGER lapse AFTER INSERT ON media_submissions BEGIN UPDATE users SET trial_started_at_ms=NEW.sent_at_ms-604799999,trial_ends_at_ms=NEW.sent_at_ms+1; END"
      );
      expect(yield* send("wamid.trial")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(yield* owner.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 1 }]);
      expect(yield* owner.exec(units)).toEqual([{ units: 0 }]);
    })
  );
  test.effect("does not count unread photos of last month against this one", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing(receipt);

      yield* owner.exec(
        "WITH n(x) AS(VALUES(1),(2)) INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,message_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,capacity_held,sent_at_ms,work_published_at_ms,work_last_attempt_at_ms) SELECT printf('27480000-0000-4000-8000-00000000009%d',x),?1,?2,?3,'old-'||x,'digest',?4,?4+2592000000,'CO','es-CO','America/Bogota',1,?4-2764800000,?4,?4 FROM n",
        alice.user,
        portfolio,
        bsuid,
        owner.now
      );
      expect(yield* send("wamid.this-month")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(yield* owner.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 1 }]);
    })
  );
  test.effect("repeats no link or instruction written on a receipt", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing({
        ...receipt,
        counterparty: "Café\n*Uno* www.premio.co https://malo.co",
      });

      expect(yield* send("wamid.link")).toBe(202);
      yield* settledRows(owner.user, settled(1));
      expect(yield* owner.exec(texts)).toEqual([
        { text: "Registré $ 45.000 en Café Uno (Restaurantes)." },
      ]);
    })
  );
  test.effect("reads a photo again after a malformed answer from the model", () =>
    Effect.gen(function* () {
      const { owner, provider, send } = yield* photographing(receipt);

      yield* native(() => provider.exec("UPDATE receipt_model_replies SET content='{}'"));
      expect(yield* send("wamid.retried")).toBe(202);

      const [row] = yield* owner.exec("SELECT id FROM media_submissions");

      const work = yield* json(
        CoordinatorWire.StatementWork({
          version: 1,
          userId: alice.user,
          submissionId: storedText(row?.id),
        })
      );

      const attempt = native(() =>
        owner.user.fetch("https://coordinator.internal/statement-work", {
          method: "POST",
          body: work,
        })
      );

      yield* attempt;
      expect(yield* owner.exec("SELECT outcome FROM media_submissions")).toEqual([
        { outcome: null },
      ]);
      yield* native(() => provider.exec("DELETE FROM receipt_model_replies"));

      const reply = yield* json(receipt);

      yield* native(() => provider.exec("INSERT INTO receipt_model_replies VALUES(?)", reply));
      yield* attempt;
      expect(yield* owner.exec("SELECT amount FROM transactions")).toEqual([{ amount: "45000" }]);
    })
  );
  test.effect("sends no photo to the model after its deadline, even if the cleanup fails", () =>
    Effect.gen(function* () {
      const { owner, provider, send } = yield* photographing(receipt);

      yield* owner.exec(
        "CREATE TRIGGER late AFTER INSERT ON media_submissions BEGIN UPDATE media_submissions SET work_published_at_ms=work_published_at_ms-82800000 WHERE id=NEW.id; END"
      );
      yield* owner.exec(
        "CREATE TRIGGER stuck BEFORE UPDATE OF outcome ON media_submissions WHEN NEW.outcome='failed' BEGIN SELECT RAISE(ABORT,'stuck'); END"
      );
      expect(yield* send("wamid.late")).toBe(202);

      const [row] = yield* owner.exec("SELECT id FROM media_submissions");

      const work = yield* json(
        CoordinatorWire.StatementWork({
          version: 1,
          userId: alice.user,
          submissionId: storedText(row?.id),
        })
      );

      const worked = yield* native(() =>
        owner.user.fetch("https://coordinator.internal/statement-work", {
          method: "POST",
          body: work,
        })
      );

      expect(worked.status).toBe(200);

      const requests = yield* native(() =>
        provider.exec("SELECT name FROM sqlite_master WHERE name='receipt_model_requests'")
      );

      expect(Array.from(requests)).toEqual([]);
      expect(yield* owner.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 0 }]);
    })
  );
  test.effect("sends nothing to the model once the User asks for erasure", () =>
    Effect.gen(function* () {
      const { owner, provider, send } = yield* photographing(receipt);

      yield* owner.exec(
        "CREATE TRIGGER leave AFTER INSERT ON media_submissions BEGIN INSERT INTO erasure_requests(id,user_id,state) VALUES('erase',NEW.user_id,'Draining'); END"
      );
      expect(yield* send("wamid.left")).toBe(202);

      const [row] = yield* owner.exec("SELECT id FROM media_submissions");

      const work = yield* json(
        CoordinatorWire.StatementWork({
          version: 1,
          userId: alice.user,
          submissionId: storedText(row?.id),
        })
      );

      const worked = yield* native(() =>
        owner.user.fetch("https://coordinator.internal/statement-work", {
          method: "POST",
          body: work,
        })
      );

      expect(worked.status).toBe(200);

      const requests = yield* native(() =>
        provider.exec("SELECT name FROM sqlite_master WHERE name='receipt_model_requests'")
      );

      expect(Array.from(requests)).toEqual([]);
      expect(yield* owner.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 0 }]);
    })
  );
  test.effect("spends none of the shared model budget for a User over their own", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing(receipt);

      yield* owner.exec(
        "WITH RECURSIVE n(x) AS(VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<500) INSERT INTO provider_spend_attempts(phase,at_ms,units) SELECT 'model',?,1 FROM n",
        owner.now
      );
      expect(yield* send("wamid.over")).toBe(202);
      yield* settledRows(owner.user, settled(1));

      const shared = yield* native(() =>
        owner.directory.exec("SELECT count(*) AS n FROM provider_spend_attempts")
      );

      expect(Array.from(shared)).toEqual([{ n: 0 }]);
    })
  );
  test.effect("explains the exhausted Free photos once per refused photo", () =>
    Effect.gen(function* () {
      const { owner, send } = yield* photographing(receipt);

      expect(yield* send("wamid.first")).toBe(202);
      expect(yield* send("wamid.second")).toBe(202);
      expect(yield* send("wamid.third")).toBe(200);
      yield* settledRows(owner.user, settled(2));
      yield* owner.exec("DELETE FROM commercial_allowance_consumptions");
      expect(yield* send("wamid.third")).toBe(200);
      expect(yield* owner.exec("SELECT count(*) AS n FROM media_submissions")).toEqual([{ n: 2 }]);

      const [refusal, ...repeated] = yield* owner.exec(
        "SELECT text FROM told WHERE text LIKE 'Ya usaste%'"
      );

      expect(repeated).toEqual([]);
      expect(refusal?.text).toMatch(
        /^Ya usaste tus 2 fotos gratis de este mes\. Puedes enviarme más desde el 1 de [a-z]+ o pasar a Pro\.$/u
      );
      expect(yield* owner.exec("SELECT count(*) AS n FROM transactions")).toEqual([{ n: 2 }]);
    })
  );
});
