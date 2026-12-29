import { NodeFileSystem } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { recording } from "~/test-support/recording.test-fixture";
import { native, nativeBrowserPlatform } from "~/test-support/user-store.test-fixture";
import type { SheetProvider } from "./declarations";
import {
  directoryRows,
  identity,
  providerStep,
  signUpWith,
  verifyProvider,
} from "./web-provider-journey.test-fixture";

const clientSecret = "local-provider-fixture";

const diagnostics = Effect.fn(function* (provider: SheetProvider, refusal: string) {
  const logs = recording<string>();
  const runtime = yield* (yield* nativeBrowserPlatform)(undefined, logs);

  const refused = yield* verifyProvider(runtime, provider, {
    ...identity("refused-subject"),
    scenario: "signature",
  });

  const verified = yield* signUpWith(runtime, provider, identity("verified-subject"));

  yield* native(() =>
    logs.until(
      (lines) =>
        lines.some((line) => line.includes("worker.public.fetch")) &&
        lines.some((line) => line.includes(refusal))
    )
  );

  const exported = logs.items.join("\n");

  const proofs = [refused, verified].flatMap(({ state, proof, cookie }) => [
    state,
    proof.privateVerifier,
    cookie.slice(`__Host-fidy_${provider}=`.length),
  ]);

  expect(verified.completed.body).toMatchObject({ status: "created" });

  for (const secret of [...proofs, clientSecret, "refused-subject", "verified-subject"]) {
    expect(exported).not.toContain(secret);
  }
});

const accessRedirect = Effect.fn(function* () {
  const runtime = yield* (yield* nativeBrowserPlatform)(undefined, undefined, {
    CLOUDFLARE_ACCESS_ISSUER: "https://redirected.cloudflareaccess.com",
  });

  const { FIXTURE_PROVIDER: signer } = yield* native(() =>
    runtime.getBindings<{ FIXTURE_PROVIDER: Fetcher }>("core")
  );

  const assertion = yield* native(() =>
    signer
      .fetch("https://fixture.invalid/beta-assertion?scenario=redirected-issuer")
      .then((response) => response.text())
  );

  const response = yield* native(() =>
    runtime.dispatchFetch("https://api.fidyapp.com/internal/beta-pro", {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": assertion,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ action: "list" }),
    })
  );

  const followed = yield* native(() =>
    signer.fetch("https://fixture.invalid/followed-key-count").then((reply) => reply.json())
  );

  expect([response.status, followed]).toStrictEqual([401, 0]);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "keeps configured Google credentials and protocol proofs out of exported diagnostics",
    () => diagnostics("google", "signature_invalid")
  );

  test.effect(
    "keeps configured Microsoft credentials and protocol proofs out of exported diagnostics",
    () => diagnostics("microsoft", "worker.public.fetch")
  );

  test.effect(
    "gives two browsers establishing the same new identity one BackupRecoveryCode and one route",
    () =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBrowserPlatform)();
        const first = yield* verifyProvider(runtime, "google", identity("shared-subject"));
        const second = yield* verifyProvider(runtime, "google", identity("shared-subject"));

        const completed = yield* Effect.forEach(
          [first, second],
          ({ proof }) => providerStep(runtime, "google/complete", proof),
          { concurrency: "unbounded" }
        );

        expect(
          completed.filter(({ body }) => JSON.stringify(body).includes("backupRecoveryCode"))
        ).toHaveLength(1);
        expect(yield* directoryRows(runtime, "SELECT user_id FROM provider_routes")).toHaveLength(
          1
        );
      })
  );

  test.effect("returns a Cloudflare Access signing-key redirect as is without following it", () =>
    accessRedirect()
  );
});
