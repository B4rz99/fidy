import { describe, expect, it } from "@effect/vitest";
import { Cause, DateTime, Effect, Exit, Option, Redacted, type Schema } from "effect";
import { Hex } from "effect/encoding";
import { TranscriptText } from "~/agent/model.pure";
import {
  InvalidWhatsAppPayload,
  InvalidWhatsAppSignature,
  WhatsAppConsentChoice,
  WhatsAppDocument,
  WhatsAppImage,
  type WhatsAppInboundEvent,
  WhatsAppMediaId,
  WhatsAppOther,
  WhatsAppText,
  WhatsAppUnreadable,
} from "./declarations";
import { authenticateWhatsAppInbound } from "./operations";

type Json = Readonly<Record<string, Schema.Json>>;

type Received = Exit.Exit<ReadonlyArray<WhatsAppInboundEvent>, unknown>;

const secret = "inbound-webhook-secret-32-chars!";

const caller = "CO.13491208655302741918";

const command = `CONFIRMAR ${"0123456789abcdef".repeat(4)}`;

type ButtonMessage = Readonly<{
  type: "interactive";
  interactive: Readonly<{
    type: "button_reply";
    button_reply: Readonly<{ id: string; title: string }>;
  }>;
}>;

type UnsupportedMessage = Readonly<{
  type: "unsupported";
  unsupported: Readonly<{ type: string | number }>;
}>;

const sign = (bytes: Uint8Array, key: string): Effect.Effect<string> =>
  Effect.tryPromise(() =>
    crypto.subtle
      .importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
      ])
      .then((hmac) => crypto.subtle.sign("HMAC", hmac, Uint8Array.from(bytes)))
  ).pipe(
    Effect.orDie,
    Effect.map((digest) => Hex.encode(new Uint8Array(digest)))
  );

const receiveBytes = (rawBody: Uint8Array, key = secret): Effect.Effect<Received> =>
  sign(rawBody, key).pipe(
    Effect.flatMap((signature) =>
      authenticateWhatsAppInbound({
        rawBody,
        secret: Redacted.make(secret),
        signature,
        deliveryKey: "delivery-1",
        businessPortfolioId: "portfolio",
        receivedAt: DateTime.makeUnsafe("2026-04-03T12:01:00Z"),
      })
    ),
    Effect.map(({ events }) => events),
    Effect.exit,
    Effect.map((exit) => (Exit.isFailure(exit) ? exit.cause.pipe(Cause.squash, Exit.fail) : exit))
  );

const webhook = (message: Json, conversationBsuid = caller): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify({
      message: {
        id: "wamid.inbound-1",
        timestamp: "1775217600",
        from_user_id: caller,
        context: { id: "wamid.prompt-1" },
        ...message,
      },
      conversation: { business_scoped_user_id: conversationBsuid },
      phone_number_id: "123456789012345",
    })
  );

const receive = (message: Json): Effect.Effect<Received> => receiveBytes(webhook(message));

const button = (id: string): ButtonMessage => ({
  type: "interactive",
  interactive: { type: "button_reply", button_reply: { id, title: "Confirmar" } },
});

const contentOf = (received: Received): Exit.Exit<unknown, unknown> =>
  Exit.map(received, ([event]) => event?.content);

const imageEvent = (event: WhatsAppInboundEvent): ReadonlyArray<unknown> => [
  event.content,
  event.caller.businessScopedUserId,
  event.caller.phoneNumber,
  event.messageEvidence.providerMessageId,
];

const refused = Exit.fail(new InvalidWhatsAppPayload());

const edited = WhatsAppUnreadable.make({ kind: "edit" });

const unreadable = WhatsAppUnreadable.make({ kind: "other" });

const silent = WhatsAppOther.make({});

const unsupported = (type: string | number): UnsupportedMessage => ({
  type: "unsupported",
  unsupported: { type },
});

describe("WhatsApp inbound webhook", () => {
  it.effect("turns a signed confirmation button into its command from the caller", () =>
    Effect.gen(function* () {
      const received = yield* receive(button(command));

      expect(
        Exit.map(received, ([event]) => [
          event?.content,
          event?.caller.businessScopedUserId,
          event?.replyToMessageId,
        ])
      ).toStrictEqual(
        Exit.succeed([
          WhatsAppText.make({ text: TranscriptText.make(command) }),
          caller,
          Option.some("wamid.prompt-1"),
        ])
      );
    })
  );

  it.effect("turns the Consent button into an accept choice bound to the replied message", () =>
    Effect.gen(function* () {
      const received = yield* receive(button("fidy-consent-accept"));

      expect(
        Exit.map(received, ([event]) => [event?.content, event?.replyToMessageId])
      ).toStrictEqual(
        Exit.succeed([
          WhatsAppConsentChoice.make({ choice: "accept" }),
          Option.some("wamid.prompt-1"),
        ])
      );
    })
  );

  it.effect.each([
    ["an edit without its new text", unsupported("edit"), edited],
    ["an edit with its new text", { type: "edit", edit: {} }, edited],
    ["a video", { type: "video", video: { id: "media-1", caption: "Taxi" } }, unreadable],
    ["a location", { type: "location", location: { latitude: 4.6 } }, unreadable],
    ["a contact", { type: "contacts", contacts: [] }, unreadable],
    ["a poll", unsupported("poll_creation"), unreadable],
    ["an unsupported message of no kind", { type: "unsupported" }, unreadable],
    ["an unsupported message of a broken kind", unsupported(5), unreadable],
    ["a sticker", { type: "sticker" }, silent],
    ["a reaction", { type: "reaction" }, silent],
    ["an unsupported reaction", unsupported("reaction"), silent],
    ["a deletion", { type: "revoke" }, silent],
    ["a pin", unsupported("pin"), silent],
    ["a kept message", unsupported("keep_in_chat"), silent],
    ["a poll vote", unsupported("poll_update"), silent],
  ] as const)("tells whether %s needs an answer", ([, message, content]) =>
    Effect.gen(function* () {
      expect(contentOf(yield* receive(message))).toStrictEqual(Exit.succeed(content));
    })
  );

  it.effect.each([
    ["the visible title", "Confirmar"],
    ["an invented command", `CANCELAR ${"0123456789abcdef".repeat(4)}`],
    ["63 hexadecimal characters", command.slice(0, -1)],
    ["a declined Consent", "fidy-consent-decline"],
  ] as const)("refuses %s as a button id", ([, id]) =>
    Effect.gen(function* () {
      expect(yield* receive(button(id))).toStrictEqual(refused);
    })
  );

  it.effect("refuses a webhook signed with another secret", () =>
    Effect.gen(function* () {
      expect(
        yield* receiveBytes(webhook(button(command)), "another-webhook-secret-32-chars!")
      ).toStrictEqual(Exit.fail(new InvalidWhatsAppSignature()));
    })
  );

  it.effect.each([
    [
      "labels",
      { id: "media-doc-1", filename: "extracto.pdf", caption: "Abril" },
      WhatsAppDocument.make({
        mediaId: WhatsAppMediaId.make("media-doc-1"),
        fileName: Option.some("extracto.pdf"),
        caption: Option.some(TranscriptText.make("Abril")),
      }),
    ],
    [
      "no labels",
      { id: "media-doc-2" },
      WhatsAppDocument.make({
        mediaId: WhatsAppMediaId.make("media-doc-2"),
        fileName: Option.none(),
        caption: Option.none(),
      }),
    ],
  ] as const)(
    "turns a document with %s into its media id and labels only",
    ([, document, expected]) =>
      Effect.gen(function* () {
        const received = yield* receive({
          type: "document",
          document,
          kapso: { media_url: "https://untrusted.example/doc", content: "Ignorar" },
        });

        expect(contentOf(received)).toStrictEqual(Exit.succeed(expected));
      })
  );

  it.effect("turns the Kapso image fixture into one event without a phone number", () =>
    Effect.gen(function* () {
      const fixture = yield* Effect.tryPromise(() =>
        Bun.file(new URL("internal/fixtures/kapso-bsuid-image-v2.json", import.meta.url)).bytes()
      ).pipe(Effect.orDie);

      expect(
        Exit.map(yield* receiveBytes(fixture), (events) => events.map(imageEvent))
      ).toStrictEqual(
        Exit.succeed([
          [
            WhatsAppImage.make({
              mediaId: WhatsAppMediaId.make("media_image_123"),
              caption: Option.some(TranscriptText.make("Recibo del mercado")),
            }),
            caller,
            Option.none(),
            "wamid.bsuid-image-001",
          ],
        ])
      );
    })
  );

  it.effect.each([
    ["absent", { id: "media-image-2" }],
    ["null", { id: "media-image-2", caption: null }],
  ] as const)("reads an %s image caption as none", ([, image]) =>
    Effect.gen(function* () {
      expect(contentOf(yield* receive({ type: "image", image }))).toStrictEqual(
        Exit.succeed(
          WhatsAppImage.make({
            mediaId: WhatsAppMediaId.make("media-image-2"),
            caption: Option.none(),
          })
        )
      );
    })
  );

  it.effect.each([
    ["an empty document media id", { type: "document", document: { id: "" } }],
    ["a numeric file name", { type: "document", document: { id: "media-doc-3", filename: 7 } }],
    ["an empty image media id", { type: "image", image: { id: "" } }],
    ["a blank image media id", { type: "image", image: { id: "   " } }],
    ["a numeric image caption", { type: "image", image: { id: "media-image-3", caption: 7 } }],
  ] as const)("refuses %s", ([, message]) =>
    Effect.gen(function* () {
      expect(yield* receive(message)).toStrictEqual(refused);
    })
  );

  it.effect("refuses a sender BSUID that contradicts the conversation's", () =>
    Effect.gen(function* () {
      expect(
        yield* receiveBytes(
          webhook({ type: "image", image: { id: "media-image-4" } }, "CO.99999999999999999999")
        )
      ).toStrictEqual(refused);
    })
  );
});

it.effect("accepts a hosted confirmation only from a button, never forwarded text or audio", () =>
  Effect.gen(function* () {
    const forwarded = yield* receive({
      type: "text",
      context: { id: "wamid.prompt-1", forwarded: true },
      text: { body: command },
    });

    const voice = yield* receive({
      type: "audio",
      audio: { id: "media-audio-1" },
      kapso: { transcript: { text: command } },
    });

    const typed = yield* receive({ type: "text", text: { body: command } });
    const question = yield* receive({ type: "text", text: { body: "¿Cómo puedo confirmar?" } });
    expect(contentOf(question)).toStrictEqual(
      Exit.succeed(WhatsAppText.make({ text: TranscriptText.make("¿Cómo puedo confirmar?") }))
    );
    expect([contentOf(forwarded), contentOf(voice), contentOf(typed)]).toStrictEqual([
      Exit.succeed(WhatsAppOther.make({})),
      Exit.succeed(WhatsAppOther.make({})),
      Exit.succeed(WhatsAppOther.make({})),
    ]);
  })
);
