import { expect, it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { ProcessingConsentStatus } from "~/processing-consent/declarations";
import {
  webSignupDisclosure,
  whatsappConnectDisclosure,
  whatsappSignupDisclosure,
} from "./operations";

const sha256 = (content: string | ArrayBuffer): string =>
  new Bun.CryptoHasher("sha256").update(content).digest("hex");

const web = webSignupDisclosure();

const signup = whatsappSignupDisclosure();

const connect = whatsappConnectDisclosure();

it.effect("cites the policy page that the site publishes from every signup channel", () =>
  Effect.gen(function* () {
    const page = yield* Effect.tryPromise(() =>
      Bun.file(new URL("../../../site/src/assets/policy.html", import.meta.url)).arrayBuffer()
    );

    expect(web.policy.contentSha256).toBe(sha256(page));
    expect(web.policy.publicUrl).toBe("https://app.fidyapp.com/politica");
    expect(signup.policy).toEqual(web.policy);
    expect(connect.policy).toEqual(web.policy);
  })
);

it.each([
  ["web signup", web],
  ["WhatsApp signup", signup],
  ["WhatsApp connection", connect],
])("records the SHA-256 of the exact %s text", (_, disclosure) => {
  expect(disclosure.contentSha256).toBe(sha256(disclosure.text));
});

it("tells a WhatsApp caller the policy, retention and revocation inside one reply-button body", () => {
  expect(signup.text.length).toBeLessThanOrEqual(1024);
  expect(connect.text.length).toBeLessThanOrEqual(1024);
  expect(signup.text).toContain("https://app.fidyapp.com/politica");
  expect(signup.text).toContain("90 días");
  expect(signup).toMatchObject({ serviceMarket: "CO", locale: "es-CO" });
  expect(signup.revocationMethod).toContain("obarboza@fidyapp.com");
});

it("changes only the authorization request and the closing paragraph to connect a WhatsApp", () => {
  const paragraphs = connect.text.split("\n\n");
  const changed = paragraphs.filter((paragraph) => !signup.text.split("\n\n").includes(paragraph));

  expect(connect.revision).toMatch(/^whatsapp-connect-\d{4}-\d{2}-\d{2}$/u);
  expect(paragraphs).toHaveLength(signup.text.split("\n\n").length);
  expect(changed).toEqual([paragraphs[1], paragraphs.at(-1)]);
  expect(changed[0]).toContain("Para conectar este WhatsApp a tu cuenta de Fidy");
  expect(changed[0]).toContain("autorización previa, expresa e informada");
  expect(changed[1]).toContain("Toca «Acepto» para conectarlo.");
  expect(connect.text).not.toContain("crear tu cuenta");
});

it("pairs a withdrawal receipt with Revoked and with no other processing Consent status", () => {
  const withdrawal = {
    reference: "10000000-0000-4000-8000-000000000001",
    occurredAtMs: 1,
    erasesAtMs: 2,
  };

  const statuses = [
    { status: "Granted", decisionReference: "grant" },
    { status: "Missing" },
    { status: "Revoked" },
  ];

  const accepted = [null, withdrawal].map((receipt) =>
    statuses.map((status) =>
      Result.isSuccess(
        Schema.decodeUnknownResult(ProcessingConsentStatus)({ ...status, withdrawal: receipt })
      )
    )
  );

  expect(accepted).toEqual([
    [true, true, false],
    [false, false, true],
  ]);
});
