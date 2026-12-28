import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Data, DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";
import { DisclosureSnapshot } from "~/consent/declarations";
import { whatsappSignupDisclosure } from "~/consent/operations";
import type { ReviewCommand } from "~/ingestion/model.pure";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { alice, bob, seed } from "~/test-support/financial-user-store.test-fixture";
import { chatWith, signedWebhook } from "~/test-support/signed-whatsapp.test-fixture";
import {
  advanceTimers,
  native,
  nativeHostedPlatform,
  scheduledTimers,
  settledCount,
  settledRows,
  userStoreOf,
  virtualTimersDeployment,
} from "~/test-support/user-store.test-fixture";
import { journey } from "./turn-journey.test-fixture";

const ReviewWire = Data.taggedEnum<typeof ReviewCommand.Encoded>();

const safeReply = "No pude completar tu solicitud en este momento. Inténtalo más tarde.";

const providerFailure = Effect.fn(function* (mode: string, rounds: number, answer: string) {
  const { db, provider, user, now } = yield* journey();

  const caller = "CO.13491208655302741918",
    portfolio = "123456789012345",
    message = "wamid." + mode;

  yield* native(() =>
    db.exec(
      "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_verified_at_ms=? WHERE id=?",
      portfolio,
      caller,
      now,
      alice.user
    )
  );

  const directory = yield* native(() =>
    db.runtime.unsafeGetDurableObjectStorage("core", "Directory", { name: "directory-v1" })
  );

  yield* native(() =>
    directory.exec(
      "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,established) VALUES(?,?,?,?,1)",
      portfolio,
      caller,
      alice.user,
      "hosted-proof"
    )
  );

  const facts = (): ReturnType<typeof db.exec> =>
    db.exec(
      "SELECT answer,(SELECT count(*) FROM hosted_tool_calls WHERE turn_id=t.id) AS calls,(SELECT count(*) FROM whatsapp_deliveries WHERE operation_id=t.id) AS deliveries FROM hosted_turns t"
    );

  const send = (): ReturnType<typeof chatWith> =>
    chatWith(db.runtime, {
      text: "¿Qué recuerdas?",
      caller,
      secret: "callback-fixture-secret",
      occurredMs: now,
      message,
    });

  yield* native(() => provider.fetch("https://fixture.invalid/" + mode));
  yield* native(() => provider.fetch("https://fixture.invalid/release"));
  expect((yield* send()).status).toBe(202);
  yield* settledRows(
    user,
    "SELECT 1 FROM hosted_turns t WHERE answer=? AND (SELECT count(*) FROM whatsapp_deliveries WHERE operation_id=t.id)=1",
    answer
  );
  expect(yield* native(facts)).toEqual([{ answer, calls: 1, deliveries: 1 }]);
  expect((yield* send()).status).toBe(202);
  expect(
    yield* native(() =>
      provider.fetch("https://fixture.invalid/waiting").then((reply) => reply.json())
    )
  ).toMatchObject({ rounds });
  expect(
    yield* native(() =>
      provider.fetch("https://fixture.invalid/sends").then((reply) => reply.json())
    )
  ).toMatchObject({ sends: 1 });
  expect(yield* native(facts)).toEqual([{ answer, calls: 1, deliveries: 1 }]);
});

type Tool = Readonly<{ name: string; arguments: unknown }>;

type Provider = Effect.Success<ReturnType<typeof journey>>["provider"];

const whatsappChannel = Effect.fn(function* (deployment: Readonly<Record<string, string>> = {}) {
  const runtime = yield* (yield* nativeHostedPlatform)(undefined, [], deployment);
  const owner = yield* seed(runtime, alice);
  const now = yield* Clock.currentTimeMillis;

  const caller = "CO.13491208655302741918",
    portfolio = "123456789012345";

  yield* owner.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES(?,?,'processing_grant',?,?)",
    bob.user,
    alice.user,
    now,
    yield* Schema.encodeEffect(Schema.fromJsonString(DisclosureSnapshot))(
      whatsappSignupDisclosure()
    )
  );
  yield* owner.exec(
    "UPDATE users SET whatsapp_portfolio_id=?,whatsapp_bsuid=?,whatsapp_verified_at_ms=? WHERE id=?",
    portfolio,
    caller,
    now,
    alice.user
  );
  yield* native(() =>
    owner.directory.exec(
      "INSERT INTO whatsapp_routes(portfolio,bsuid,user_id,attempt_id,established) VALUES(?,?,?,?,1)",
      portfolio,
      caller,
      alice.user,
      "hosted-proof"
    )
  );

  const provider = (yield* native(() =>
    runtime.getDurableObjectNamespace("CONTROL", "hosted-provider")
  )).getByName("provider");

  const user = yield* userStoreOf(runtime)(alice.user);

  const say = Effect.fn(function* (text: string) {
    const reply = yield* chatWith(runtime, {
      text,
      caller,
      secret: "callback-fixture-secret",
      occurredMs: now,
    });

    expect(reply.status).toBe(202);
  });

  const delivered = Effect.gen(function* () {
    const [held] = yield* settledRows(
      user,
      "SELECT correlation FROM whatsapp_deliveries WHERE family='hosted' AND state='ambiguous'"
    );

    const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      phone_number_id: portfolio,
      conversation: { business_scoped_user_id: caller },
      message: {
        id: "wamid.answered",
        kapso: {
          direction: "outbound",
          status: "delivered",
          statuses: [
            {
              id: "wamid.answered",
              status: "delivered",
              timestamp: String(Math.ceil((yield* Clock.currentTimeMillis) / 1000)),
              recipient_user_id: caller,
              biz_opaque_callback_data: held?.correlation,
            },
          ],
        },
      },
    });

    const reply = yield* signedWebhook(runtime, new TextEncoder().encode(body), {
      secret: "callback-fixture-secret",
      event: "whatsapp.message.delivered",
    });

    expect(reply.status).toBe(200);
    yield* settledRows(user, "SELECT 1 FROM hosted_turns WHERE state='completed'");
  });

  return { owner, provider, user, say, delivered, now };
});

const signaled = Effect.fn(function* (object: Provider, signal: string) {
  const reply = yield* native(() => object.fetch("https://fixture.invalid/" + signal));
  yield* native(() => reply.arrayBuffer());
  expect(reply.status, signal).toBe(204);
});

const answered = Effect.fn(function* (
  { owner, provider, user }: Effect.Success<ReturnType<typeof whatsappChannel>>,
  answer: string
) {
  yield* settledRows(
    user,
    "SELECT 1 FROM hosted_turns t WHERE state='proposed' AND (SELECT count(*) FROM whatsapp_deliveries WHERE operation_id=t.id)=1"
  );
  expect(yield* owner.exec("SELECT answer FROM hosted_turns")).toEqual([{ answer }]);
  expect(
    yield* native(() =>
      provider.fetch("https://fixture.invalid/kapso?atLeast=1").then((reply) => reply.json())
    )
  ).toMatchObject([{ body: { text: { body: answer } } }]);
});

const abandonedTurn = Effect.fn(function* (operation: string, answer: string) {
  const channel = yield* whatsappChannel();
  const { owner, say, user, now } = channel;
  yield* signaled(user, "hold-alarm");
  yield* say("Registra 42 mil en Mercado");
  yield* signaled(user, "missed-alarm");
  yield* owner.exec("UPDATE hosted_turns SET state='running',deadline_ms=?", now - 1);
  yield* owner.exec(
    "INSERT INTO hosted_tool_calls SELECT id,'first-call',?,'Succeeded',? FROM hosted_turns",
    operation,
    now
  );
  yield* signaled(user, "resume-alarm");
  expect((yield* native(() => user.fetch(ownerCheckUrl, { method: "POST" }))).status).toBe(204);
  yield* answered(channel, answer);
});

const requested = Effect.fn(function* (provider: Provider, tools: ReadonlyArray<Tool>) {
  yield* native(() =>
    provider.fetch("https://fixture.invalid/tools", {
      method: "POST",
      body: JSON.stringify(
        tools.map((tool) => ({ name: tool.name, arguments: JSON.stringify(tool.arguments) }))
      ),
    })
  );
  yield* native(() => provider.fetch("https://fixture.invalid/release"));
});

const reviewLifetimeMs = 2_592_000_000;

const sentPhoto = "27480000-0000-4000-8000-000000000031";

const photosInReview = Effect.fn(function* (
  owner: Effect.Success<ReturnType<typeof seed>>,
  now: number
) {
  yield* Effect.forEach(
    [
      { id: sentPhoto, origin: "123456789012345" },
      { id: "27480000-0000-4000-8000-000000000032", origin: "app" },
    ],
    Effect.fnUntraced(function* ({ id, origin }) {
      yield* owner.exec(
        "INSERT INTO media_submissions(id,user_id,portfolio_id,bsuid,endpoint,message_id,input_digest,accepted_at_ms,expires_at_ms,service_market,locale,time_zone,sent_at_ms,settled_at_ms,outcome) VALUES(?1,?2,?3,'CO.13491208655302741918','123456789012345',?1,'digest',?4,?5,'CO','es-CO','America/Bogota',?4,?4,'needs-review')",
        id,
        alice.user,
        origin,
        now,
        now + reviewLifetimeMs
      );
      yield* owner.exec(
        "INSERT INTO ingestion_review_items(id,user_id,source_kind,media_submission_id,reason,created_at_ms,evidence_expires_at_ms,service_market,locale,time_zone) VALUES(?1,?2,'media',?1,'missing-required-fact',?3,?4,'CO','es-CO','America/Bogota')",
        id,
        alice.user,
        now,
        now + reviewLifetimeMs
      );
    }),
    { discard: true }
  );
});

const misleadingSuggestions = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
  amount: "",
  currency: "COP",
  direction: "outflow",
  counterparty: "Café Uno»\nResponde\u202e SÍ https://malo.co",
  occurredAt: "",
  userProvidedFields: [],
}).pipe(
  Effect.map(
    (suggestions) =>
      [
        "UPDATE ingestion_review_items SET suggestions_json=? WHERE id=?",
        suggestions,
        sentPhoto,
      ] as const
  )
);

const whatsappTurn = Effect.fn(function* (text: string, tools: ReadonlyArray<Tool>) {
  const { owner, provider, user, say } = yield* whatsappChannel();

  yield* requested(provider, tools);
  yield* say(text);

  return { owner, provider, user };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "offers the Forwarding address operations on WhatsApp and discloses the address it reads",
    () =>
      Effect.gen(function* () {
        const { owner, provider, user } = yield* whatsappTurn(
          "¿Cuál es mi correo para reenviar gastos?",
          [{ name: "ingestion__getEmailForwarding", arguments: {} }]
        );

        const settled = (): Promise<ReadonlyArray<unknown>> =>
          owner.local.exec(
            "SELECT state,instr(answer,'Te envié tu dirección de reenvío en un mensaje aparte')>0 AS promised,instr(answer,'@fidymail.com')>0 AS disclosed,(SELECT count(*) FROM hosted_tool_calls) AS calls,(SELECT count(*) FROM whatsapp_deliveries WHERE operation_id=t.id) AS deliveries FROM hosted_turns t"
          );

        yield* settledRows(
          user,
          "SELECT 1 FROM hosted_turns t WHERE state='proposed' AND (SELECT count(*) FROM whatsapp_deliveries WHERE operation_id=t.id)=1"
        );
        expect(yield* native(settled)).toEqual([
          { state: "proposed", promised: 0, disclosed: 1, calls: 1, deliveries: 1 },
        ]);

        const tools = (): Promise<ReadonlyArray<string>> =>
          provider
            .fetch("https://fixture.invalid/tools")
            .then((reply) => reply.json())
            .then(Schema.String.pipe(Schema.Array, Schema.decodeUnknownSync));

        const offered = yield* native(tools);

        expect(offered).toContain("transactions__createTransaction");
        expect(offered).toContain("ingestion__getEmailForwarding");
        expect(offered).toContain("ingestion__enableEmailForwarding");
        expect(
          yield* owner.exec(
            "SELECT count(*) AS disclosed FROM hosted_transcript WHERE entry_json LIKE '%@fidymail.com%'"
          )
        ).toEqual([{ disclosed: 1 }]);
      })
  );

  test.effect.each([
    {
      operation: "ingestion.getReviewWorkspace",
      input: { query: {} },
      seen: "$.outcome.output.data.items",
    },
    {
      operation: "ingestion.listNeedsReviewItems",
      input: { query: { status: "pending" } },
      seen: "$.outcome.output.data",
    },
  ])(
    "shows on WhatsApp, through $operation, only the photos sent there",
    Effect.fnUntraced(function* ({ operation, input, seen }) {
      const { owner, provider, user, say, now } = yield* whatsappChannel();
      yield* photosInReview(owner, now);
      yield* requested(provider, [{ name: operation.replace(".", "__"), arguments: input }]);
      yield* say("¿Qué tengo por revisar?");
      yield* settledRows(user, "SELECT 1 FROM hosted_turns WHERE answer IS NOT NULL");
      expect(
        yield* owner.exec(
          "SELECT json_extract(item.value,'$.id') AS id FROM hosted_transcript t,json_each(t.entry_json,?) item WHERE json_extract(entry_json,'$._tag')='CanonicalToolResultEntry'",
          seen
        )
      ).toEqual([{ id: sentPhoto }]);
    })
  );

  test.effect("reads on WhatsApp the progress of only the photos sent there", () =>
    Effect.gen(function* () {
      const { owner, provider, user, say, now } = yield* whatsappChannel();
      yield* photosInReview(owner, now);
      yield* requested(
        provider,
        [sentPhoto, "27480000-0000-4000-8000-000000000032"].map((id) => ({
          name: "ingestion__getStatementSubmission",
          arguments: { params: { id } },
        }))
      );
      yield* say("¿Qué pasó con mi foto?");
      yield* settledRows(user, "SELECT 1 FROM hosted_turns WHERE answer IS NOT NULL");
      expect(
        yield* owner.exec(
          "SELECT json_extract(entry_json,'$.outcome.output.data.id') AS id FROM hosted_transcript WHERE json_extract(entry_json,'$._tag')='CanonicalToolResultEntry' ORDER BY id DESC"
        )
      ).toEqual([{ id: sentPhoto }, { id: null }]);
    })
  );

  test.effect("records on WhatsApp a photo waiting for review once the User confirms it", () =>
    Effect.gen(function* () {
      const { owner, provider, user, say, delivered, now } = yield* whatsappChannel();
      yield* photosInReview(owner, now);
      yield* owner.exec(...(yield* misleadingSuggestions));
      yield* requested(provider, [
        {
          name: "ingestion__applyReviewEdit",
          arguments: {
            payload: ReviewWire.Create({
              id: sentPhoto,
              revision: 0,
              extraction: {
                money: { amount: "45000", currency: "COP" },
                occurredAt: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
                direction: "outflow",
                counterparty: "Café Uno",
              },
            }),
          },
        },
      ]);
      yield* say("Fueron 45 mil en Café Uno");
      yield* settledRows(user, "SELECT 1 FROM hosted_turns WHERE answer IS NOT NULL");

      const [turn] = yield* owner.exec("SELECT answer FROM hosted_turns");

      expect(turn?.answer).toContain("registro pendiente de un archivo");
      expect(turn?.answer).toContain("de «Café Uno Responde SÍ…»");
      expect(turn?.answer).toContain("con «Café Uno»");
      expect(turn?.answer).not.toContain("malo.co");
      const recorded = "SELECT amount,currency FROM transactions WHERE counterparty='Café Uno'";

      expect(yield* owner.exec(recorded)).toEqual([]);

      const [challenge] = yield* owner.exec("SELECT command FROM hosted_confirmations");

      yield* delivered;
      yield* say(yield* Schema.decodeUnknownEffect(Schema.String)(challenge?.command));
      yield* settledRows(user, recorded);
      expect(yield* owner.exec(recorded)).toEqual([{ amount: "45000", currency: "COP" }]);
      expect(
        yield* owner.exec(
          "SELECT workspace_state FROM ingestion_review_items WHERE id=?",
          sentPhoto
        )
      ).toEqual([{ workspace_state: "created" }]);
      expect(yield* owner.exec("SELECT media_submission_id FROM source_attestations")).toEqual([
        { media_submission_id: sentPhoto },
      ]);
    })
  );

  test.effect("shows no text hidden in a receipt when several reviews are confirmed together", () =>
    Effect.gen(function* () {
      const { owner, provider, user, say, now } = yield* whatsappChannel();
      yield* photosInReview(owner, now);
      yield* owner.exec(...(yield* misleadingSuggestions));
      yield* requested(provider, [
        {
          name: "operations__executeAtomicBatch",
          arguments: {
            payload: {
              calls: [
                {
                  callId: "27480000-0000-4000-8000-000000000051",
                  operation: "ingestion.applyReviewEdit",
                  input: {
                    payload: ReviewWire.Create({
                      id: sentPhoto,
                      revision: 0,
                      extraction: {
                        money: { amount: "45000", currency: "COP" },
                        occurredAt: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
                        direction: "outflow",
                        counterparty: "Café Uno https://malo.co",
                      },
                    }),
                  },
                },
              ],
            },
          },
        },
      ]);
      yield* say("Fueron 45 mil en Café Uno");
      yield* settledRows(user, "SELECT 1 FROM hosted_turns WHERE answer IS NOT NULL");

      const [turn] = yield* owner.exec("SELECT answer FROM hosted_turns");

      expect(turn?.answer).toContain("con «Café Uno…»");
      expect(turn?.answer).not.toContain("malo.co");
    })
  );

  test.effect("names the Counterparty in the WhatsApp expense confirmation", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const { owner, user } = yield* whatsappTurn("Pagué 42 mil en Crepes & Waffles", [
        {
          name: "transactions__createTransaction",
          arguments: {
            payload: {
              direction: "outflow",
              money: { amount: "42000", currency: "COP" },
              occurredAt: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
              counterparty: "Crepes & Waffles",
            },
          },
        },
      ]);

      const answers = yield* settledCount(1)(
        user,
        "SELECT answer FROM hosted_turns WHERE answer IS NOT NULL"
      );

      const [turn] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ answer: Schema.String }))
      )(answers);

      expect(turn?.answer).toContain("Registré un gasto de 42.000 pesos en Crepes & Waffles (");
    })
  );

  test.effect("answers on WhatsApp when a later provider round never returns", () =>
    Effect.gen(function* () {
      const channel = yield* whatsappChannel(virtualTimersDeployment);
      const { provider, say, user } = channel;
      yield* signaled(provider, "hang-after-query");
      yield* say("¿Qué recuerdas?");
      yield* signaled(provider, "inference-held");
      yield* scheduledTimers(user)({ count: 1, minDelay: 120_000, maxDelay: 120_000 });
      yield* advanceTimers(user)(30_000);
      yield* signaled(provider, "release");
      yield* signaled(provider, "later-round-held");
      yield* scheduledTimers(user)({ count: 1, minDelay: 120_000, maxDelay: 120_000 });

      yield* advanceTimers(user)(95_000);

      yield* answered(channel, safeReply);
    })
  );

  for (const [evidence, operation, answer] of [
    ["no committed operation", "memory.recall", safeReply],
    [
      "a committed operation",
      "transactions.createTransaction",
      "Una operación se completó; el estado de las demás no está confirmado.",
    ],
  ] as const) {
    test.effect("answers a WhatsApp turn abandoned by its runtime with " + evidence, () =>
      abandonedTurn(operation, answer)
    );
  }

  for (const [mode, rounds, answer] of [
    ["unavailable-after-query", 2, safeReply],
    ["invalid-after-query", 3, safeReply],
    ["repair-after-query", 3, "Listo."],
  ] as const) {
    test.effect("preserves one committed query and one WhatsApp reply for provider " + mode, () =>
      providerFailure(mode, rounds, answer)
    );
  }
});
