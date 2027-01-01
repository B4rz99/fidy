import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { signedWebhook } from "~/test-support/signed-whatsapp.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { appFixtureUsers, prepareFixtureUser } from "~/web-session/app-login.test-fixture";
import { browserSessionAs, sendAs } from "~/web-session/browser-session.test-fixture";
import coreWorker from "~/workers/core-worker";
import {
  type DeliverySend,
  type SendReply,
  claimDeliveryUrl,
  replyDeliveryUrl,
  reserveDeliveryUrl,
} from "./whatsapp-contract";

const { alice, bob } = appFixtureUsers;

const endpoint = "123456789012345";

const correlationOf = (operation: number): string =>
  `71000000-0000-4000-8000-${String(operation).padStart(12, "0")}`;

type Delivery = typeof DeliverySend.Encoded;

const sendOf = (operation: number, user: typeof alice = alice): Delivery => ({
  userId: user.userId,
  family: "insight",
  operationId: "insight-" + operation,
  correlation: correlationOf(operation),
  portfolio: "portfolio",
  bsuid: user.caller,
  endpoint,
  sandboxPhone: null,
  deadline: null,
  contentDigest: "a".repeat(64),
});

type CoreBindings = Parameters<typeof coreWorker.queue>[1];

const queueOf = (
  environment: CoreBindings,
  timestamp: Date
): CoreBindings["HOSTED_WHATSAPP_QUEUE"] => ({
  metrics: () => Promise.resolve({ backlogCount: 0, backlogBytes: 0 }),
  send: (body: unknown): Promise<QueueSendResponse> => {
    const message: Message = {
      id: "m",
      timestamp,
      body,
      attempts: 1,
      ack: () => undefined,
      retry: () => undefined,
    };

    const batch: MessageBatch = {
      queue: "hosted-whatsapp",
      messages: [message],
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      ackAll: () => undefined,
      retryAll: () => undefined,
    };

    return coreWorker.queue(batch, environment).then(
      () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
      () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } })
    );
  },
});

const DeliveryRow = Schema.Struct({
  state: Schema.String,
  message: Schema.NullOr(Schema.String),
  delivered: Schema.NullOr(Schema.Finite),
});

const signed = { recipient: alice.caller, secret: "test-kapso-secret", reported: "delivered" };

const setup = Effect.gen(function* () {
  const { runtime, objects } = yield* inProcessPlatform;
  yield* prepareFixtureUser(runtime, alice);
  yield* prepareFixtureUser(runtime, bob);
  const environment = yield* native(() => runtime.getBindings<CoreBindings>("core"));
  const timestamp = DateTime.toDateUtc(yield* DateTime.now);
  Object.assign(environment, { HOSTED_WHATSAPP_QUEUE: queueOf(environment, timestamp) });

  const store = (user: typeof alice): ReturnType<typeof objects.UserStore.getByName> =>
    objects.UserStore.getByName(user.userId);

  const directory = objects.Directory.getByName("directory-v1").storage.sql;

  const post = Effect.fn(function* (
    url: string,
    body: Delivery | typeof SendReply.Encoded,
    user: typeof alice = alice
  ) {
    const response = yield* native(() =>
      store(user).fetch(url, { method: "POST", body: JSON.stringify(body) })
    );

    yield* native(() => response.arrayBuffer());

    return response.status;
  });

  const delivery = Effect.fn(function* (operation: number) {
    return yield* Schema.decodeUnknownEffect(DeliveryRow)(
      store(alice)
        .storage.sql.exec(
          "SELECT state,provider_message_id AS message,delivered_at_ms AS delivered FROM whatsapp_deliveries WHERE operation_id=?",
          "insight-" + operation
        )
        .one()
    );
  });

  const statuses = (user: typeof alice): number =>
    Number(
      store(user).storage.sql.exec("SELECT count(*) AS n FROM whatsapp_delivery_status").one().n
    );

  const started = Effect.fn(function* (operation: number) {
    expect(yield* post(reserveDeliveryUrl, sendOf(operation))).toBe(204);
    expect(yield* post(claimDeliveryUrl, sendOf(operation))).toBe(201);

    return yield* Clock.currentTimeMillis;
  });

  const callback = Effect.fn(function* (
    operation: number,
    occurredMs: number,
    { recipient, secret, reported }: typeof signed = signed
  ) {
    const id = `wamid.out-${operation}`;

    const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      message: {
        id,
        kapso: {
          statuses: [
            {
              id,
              status: reported,
              timestamp: String(Math.floor(occurredMs / 1000)),
              biz_opaque_callback_data: correlationOf(operation),
              recipient_user_id: recipient,
            },
          ],
        },
      },
      phone_number_id: endpoint,
    });

    const response = yield* signedWebhook(runtime, new TextEncoder().encode(body), {
      secret,
      event: `whatsapp.message.${reported}`,
    });

    yield* native(() => response.arrayBuffer());

    return response.status;
  });

  return { runtime, store, directory, post, delivery, statuses, started, callback };
});

const deliveredAt = (occurredMs: number): typeof DeliveryRow.Type => ({
  state: "delivered",
  message: "wamid.out-1",
  delivered: Math.floor(occurredMs / 1000) * 1000,
});

it.live("claims a delivery only for its own User, after its reservation and once", () =>
  Effect.gen(function* () {
    const { post } = yield* setup;
    expect(yield* post(claimDeliveryUrl, sendOf(1))).toBe(409);
    expect(yield* post(reserveDeliveryUrl, sendOf(1))).toBe(204);
    expect(yield* post(claimDeliveryUrl, sendOf(1), bob)).toBe(409);
    expect(yield* post(claimDeliveryUrl, sendOf(1))).toBe(201);
    expect(yield* post(claimDeliveryUrl, sendOf(1))).toBe(409);
  })
);

it.live(
  "marks a claimed delivery delivered once from signed evidence and ignores a late ambiguous reply",
  () =>
    Effect.gen(function* () {
      const { post, delivery, statuses, started, callback } = yield* setup;
      yield* started(1);
      const occurredMs = yield* Clock.currentTimeMillis;
      expect(yield* callback(1, occurredMs)).toBe(200);
      expect(yield* delivery(1)).toEqual(deliveredAt(occurredMs));
      expect([statuses(alice), statuses(bob)]).toEqual([1, 0]);
      expect(yield* callback(1, occurredMs)).toBe(200);

      const reply = {
        ...sendOf(1),
        state: "ambiguous",
        message: "wamid.out-1",
      };

      expect(yield* post(replyDeliveryUrl, reply)).toBe(204);
      expect(yield* delivery(1)).toEqual(deliveredAt(occurredMs));
      expect(statuses(alice)).toBe(1);
    })
);

it.live(
  "ignores callbacks that are unroutable, wrongly signed, for another recipient or older than the claim",
  () =>
    Effect.gen(function* () {
      const { directory, delivery, started, callback } = yield* setup;
      const claimedAt = yield* started(1);
      const sending = { state: "sending", message: null, delivered: null };
      directory.exec("ALTER TABLE external_event_routes RENAME TO hidden_event_routes");
      expect(yield* callback(1, claimedAt + 1000)).toBe(200);
      expect(yield* delivery(1)).toEqual(sending);
      directory.exec("ALTER TABLE hidden_event_routes RENAME TO external_event_routes");
      expect(yield* callback(1, claimedAt + 1000, { ...signed, secret: "wrong-secret" })).toBe(401);
      expect(yield* callback(1, claimedAt + 1000, { ...signed, recipient: bob.caller })).toBe(200);
      expect(yield* callback(1, claimedAt - 5000)).toBe(200);
      expect(yield* delivery(1)).toEqual(sending);
      const occurredMs = yield* Clock.currentTimeMillis;
      expect(yield* callback(1, occurredMs)).toBe(200);
      expect(yield* delivery(1)).toEqual(deliveredAt(occurredMs));
    })
);

it.live(
  "records the reply of a lost send and its signed delivery after an ErasureRequest but refuses new claims",
  () =>
    Effect.gen(function* () {
      const { runtime, post, delivery, started, callback } = yield* setup;
      const session = yield* browserSessionAs(runtime, alice);
      yield* started(1);
      expect(yield* post(reserveDeliveryUrl, sendOf(2))).toBe(204);

      const erasure = yield* sendAs(runtime, "/web/privacy/erasure", {
        method: "POST",
        headers: session.headers,
        body: { confirm: true },
      });

      expect(erasure.status).toBe(202);
      expect(
        yield* post(replyDeliveryUrl, { ...sendOf(1), state: "ambiguous", message: null })
      ).toBe(204);
      expect(yield* delivery(1)).toEqual({ state: "ambiguous", message: null, delivered: null });
      expect(yield* post(claimDeliveryUrl, sendOf(2))).toBe(409);
      const occurredMs = yield* Clock.currentTimeMillis;
      expect(yield* callback(1, occurredMs)).toBe(200);
      expect(yield* delivery(1)).toEqual(deliveredAt(occurredMs));
    })
);

it.live("marks a delivery delivered when WhatsApp reports only that it was read", () =>
  Effect.gen(function* () {
    const { delivery, started, callback } = yield* setup;
    yield* started(1);
    const occurredMs = yield* Clock.currentTimeMillis;
    expect(yield* callback(1, occurredMs, { ...signed, reported: "read" })).toBe(200);
    expect(yield* delivery(1)).toEqual(deliveredAt(occurredMs));
  })
);

it.live("refuses a claim for a BSUID the User no longer has", () =>
  Effect.gen(function* () {
    const { store, post } = yield* setup;
    expect(yield* post(reserveDeliveryUrl, sendOf(1))).toBe(204);
    store(alice).storage.sql.exec("UPDATE users SET whatsapp_bsuid='CO.Replacement'");
    expect(yield* post(claimDeliveryUrl, sendOf(1))).toBe(409);
  })
);
