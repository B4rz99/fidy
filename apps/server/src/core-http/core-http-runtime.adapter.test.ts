import { it } from "@effect/vitest";
import { type Cause, Effect } from "effect";
import { expect, vi } from "vitest";
import { registeredConnectionInstitutionIds } from "~/connections/declarations";
import { makeWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import type { CoreHttpEnvironment } from "./core-http-contract";
import { coreHttpHandler } from "./core-http-runtime";

const environment: CoreHttpEnvironment = {
  BROWSER_ORIGIN: "https://app.fidyapp.com",
  RELEASE_GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
  CONTRACT_DIGEST: "0".repeat(64),
  KAPSO_API_KEY: "fixture",
  KAPSO_WEBHOOK_SECRET: "fixture",
  WHATSAPP_SANDBOX_PHONE_NUMBER_ID: "123456789012345",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: "portfolio",
  CLOUDFLARE_ACCESS_ISSUER: "https://fixture.cloudflareaccess.com",
  CLOUDFLARE_ACCESS_AUDIENCE: "fixture",
  WOMPI_ENVIRONMENT: "sandbox",
  WOMPI_PUBLIC_KEY: "fixture",
  WOMPI_PRIVATE_KEY: "fixture",
  WOMPI_INTEGRITY_SECRET: "fixture",
};

type Answer = Readonly<{ status: number; body: string }>;

type Core = Readonly<{
  callbacks: (
    count: number,
    path: string,
    headers: Readonly<Record<string, string>>
  ) => Effect.Effect<ReadonlyArray<Answer>, Cause.UnknownError>;
  warnings: () => ReadonlyArray<ReadonlyArray<unknown>>;
}>;

const core = (): Core => {
  vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ["Date"] });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

  const handle = coreHttpHandler({
    telemetry: makeWorkerTelemetry(() => undefined),
    institutions: registeredConnectionInstitutionIds,
  });

  const callback = (path: string, headers: Readonly<Record<string, string>>): Promise<Answer> =>
    handle(
      new Request(`https://core.internal${path}?query=private-query`, {
        method: "POST",
        headers: { ...headers, "x-private": "private-header" },
        body: "private-body",
      }),
      environment
    ).then((response) => response.text().then((body) => ({ status: response.status, body })));

  return {
    callbacks: (count, path, headers) =>
      Effect.forEach(Array.from({ length: count }), () =>
        Effect.tryPromise(() => callback(path, headers))
      ),
    warnings: (): ReadonlyArray<ReadonlyArray<unknown>> => log.mock.calls,
  };
};

const kapso = "/providers/kapso/callback";

it.effect("answers a burst of forged Kapso callbacks alike and logs one private-free warning", () =>
  Effect.gen(function* () {
    const { callbacks, warnings } = core();

    const answers = yield* callbacks(101, kapso, {
      "x-webhook-event": "whatsapp.message.received",
      "x-webhook-signature": "private-signature",
      "x-idempotency-key": "private-key",
    });

    expect(answers).toEqual(Array.from({ length: 101 }, () => ({ status: 401, body: "" })));
    expect(warnings()).toEqual([
      [
        expect.stringContaining("WARN"),
        expect.objectContaining({ component: "core-rejections", operation: "coreRejectionBursts" }),
      ],
    ]);
    expect(Bun.inspect(warnings(), { depth: 9 })).not.toContain("private-");
  })
);

it.effect("counts malformed callbacks by their exact path and not by forged headers", () =>
  Effect.gen(function* () {
    const { callbacks, warnings } = core();

    const unknown = yield* callbacks(100, `${kapso}-extra`, {
      "x-boundary": "providerCallback",
      "x-core-rejection-boundary": "providerCallback",
    });

    expect(new Set(unknown.map(({ status }) => status))).toEqual(new Set([404]));
    expect(warnings()).toEqual([]);
    const malformed = yield* callbacks(100, kapso, {});
    expect(new Set(malformed.map(({ status }) => status))).toEqual(new Set([422]));
    expect(warnings()).toHaveLength(1);
  })
);
