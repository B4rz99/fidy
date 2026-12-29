import type { Miniflare } from "miniflare";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { native } from "~/test-support/user-store.test-fixture";
import type { DkimKey } from "./dkim-signing.test-fixture";

const emailProviderControl = "https://email-provider.invalid";

const noContent = 204;

const ProviderRequests = Schema.Array(
  Schema.Struct({ kind: Schema.String, detail: Schema.String })
);

const forwardBoundary = "fidy-forward";

export const manualForward = ({
  to,
  quotedSender,
  html,
}: Readonly<{ to: string; quotedSender: string; html: string }>): string =>
  [
    "From: Persona <persona@example.com>",
    "To: " + to,
    "Subject: Fwd: Aviso",
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${forwardBoundary}"`,
    "",
    "--" + forwardBoundary,
    "Content-Type: text/plain; charset=utf-8",
    "",
    "---------- Forwarded message ---------",
    `From: Banco <${quotedSender}>`,
    "Date: Thu, 15 Jan 2026 at 10:15",
    "Subject: Aviso",
    "To: <persona@example.com>",
    "",
    "Aviso reenviado",
    "--" + forwardBoundary,
    "Content-Type: text/html; charset=utf-8",
    "",
    `<div dir="ltr"><div class="gmail_quote">---------- Forwarded message ---------<br>From: Banco &lt;${quotedSender}&gt;<br>Date: Thu, 15 Jan 2026 at 10:15<br>Subject: Aviso<br>To: &lt;persona@example.com&gt;<br><br>${html}</div></div>`,
    "--" + forwardBoundary + "--",
    "",
  ].join("\r\n");

const providerState = Effect.fn(function* (runtime: Miniflare) {
  const namespace = yield* native(() =>
    runtime.getDurableObjectNamespace("PROVIDER_STATE", "wompi-fixture")
  );

  return namespace.getByName("provider");
});

export const publishKey = Effect.fn(function* (runtime: Miniflare, name: string, key: DkimKey) {
  const provider = yield* providerState(runtime);

  const response = yield* native(() =>
    provider.fetch(emailProviderControl + "/dkim", {
      method: "PUT",
      body: JSON.stringify({ name, txt: key.record }),
    })
  );

  expect(response.status).toBe(noContent);
});

export const providerRequests = Effect.fn(function* (runtime: Miniflare) {
  const provider = yield* providerState(runtime);
  const response = yield* native(() => provider.fetch(emailProviderControl + "/requests"));

  return yield* Schema.decodeUnknownEffect(ProviderRequests)(yield* native(() => response.json()));
});
