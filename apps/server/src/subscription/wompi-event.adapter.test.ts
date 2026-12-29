import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Option, Result } from "effect";
import { UserId } from "~/identity/model.pure";
import { pricingPeerAudiences } from "~/subscription/internal/publish-price";
import { validSupportConfiguration } from "~/subscription/internal/refund-support";
import { verifiedWompiEventHint } from "~/subscription/internal/wompi-event";
import { BillingAttemptId } from "./model.pure";
import { LocalBillingCollection, WompiBillingEvent } from "./subscription-contract";
import { offerNativeBillingWork, receiveWompiBillingEvent } from "./subscription-runtime";

const secret = "prod_events_OcHnIzeBl5socpwByQ4hA52Em3USQ93Z";

const checksum = "5a18ec5e8fdb7df463e9f94774cba8f583ba21bd04a09ceff2ea68a4bc0aefbe";

const forged = checksum.replace("5a", "5b");

const id = "transaction.id";

const status = "transaction.status";

const amount = "transaction.amount_in_cents";

const event = {
  event: "transaction.updated",
  environment: "prod",
  data: {
    transaction: { id: "1234-1610641025-49201", status: "APPROVED", amount_in_cents: 4_490_000 },
  },
  signature: { properties: [id, status, amount], checksum },
  timestamp: 1_530_291_411,
};

const declined = {
  ...event,
  data: { transaction: { ...event.data.transaction, status: "DECLINED" } },
};

const signed = (
  properties: ReadonlyArray<string>,
  value: string
): Pick<typeof event, "signature"> => ({
  signature: { properties: [...properties], checksum: value },
});

const callback = (body: unknown, header: Option.Option<string> = Option.none()): Request =>
  new Request("https://api.fidy.example/webhooks/wompi", {
    method: "POST",
    headers: Option.match(header, {
      onNone: () => ({}),
      onSome: (value) => ({ "x-event-checksum": value }),
    }),
    body: JSON.stringify(body),
  });

const hint = {
  transactionId: "1234-1610641025-49201",
  signedAt: 1_530_291_411,
  signedStatus: "APPROVED",
};

describe("Wompi events", () => {
  it.effect.each([
    ["a matching header", event, Option.some(checksum), Option.some(hint)],
    ["an uppercase header", event, Option.some(checksum.toUpperCase()), Option.some(hint)],
    ["the body checksum alone", event, Option.none(), Option.some(hint)],
    [
      "properties signed in another order",
      {
        ...event,
        ...signed(
          [status, id, amount],
          "27be35e52a9b4dc8f0cd63b90ee41df9fa622fb053b1acc03e40bf9efdce669b"
        ),
      },
      Option.none(),
      Option.some(hint),
    ],
    ["an empty header", event, Option.some(""), Option.none()],
    ["a forged header", event, Option.some(forged), Option.none()],
    [
      "a forged body checksum",
      { ...event, ...signed([id, status, amount], forged) },
      Option.some(checksum),
      Option.none(),
    ],
    ["a changed status", declined, Option.some(checksum), Option.none()],
    [
      "an unsigned transaction ID",
      {
        ...event,
        ...signed(
          [status, amount],
          "3a7ea5da8b93991610214c3a5197ac84eefc0834690cb1cb8912840d6cd1c102"
        ),
      },
      Option.none(),
      Option.none(),
    ],
    ["the other environment", { ...event, environment: "test" }, Option.none(), Option.none()],
  ] as const)("trusts an event only by its signature: %s", ([, body, header, expected]) =>
    Effect.gen(function* () {
      expect(
        yield* verifiedWompiEventHint({
          request: callback(body, header),
          secret,
          environment: "production",
        })
      ).toStrictEqual(expected);
    })
  );

  it.effect("answers 200 only after the Queue accepted one hint", () =>
    Effect.gen(function* () {
      const queued: Array<typeof WompiBillingEvent.Type> = [];

      const receive = (body: unknown, accepts: boolean): Effect.Effect<number> =>
        receiveWompiBillingEvent({
          request: callback(body),
          environment: {
            WOMPI_ENVIRONMENT: "production",
            WOMPI_EVENT_SECRET: secret,
            BILLING_COLLECTION_QUEUE: {
              send: (work) => {
                if (!accepts) return Promise.reject(new Error("Queue unavailable"));
                queued.push(work);

                return Promise.resolve();
              },
            },
          },
        }).pipe(Effect.map((response) => response.status));

      expect(yield* receive(event, false)).toBe(503);
      expect(queued).toStrictEqual([]);
      expect(yield* receive(event, true)).toBe(200);
      expect(queued).toStrictEqual([
        WompiBillingEvent.make({ environment: "production", ...hint }),
      ]);
    })
  );
});

describe("offering billing work whose Workflow already exists", () => {
  const work = LocalBillingCollection.make({
    userId: UserId.make("4f1c2a7e-9d3b-4c58-8a16-000000000007"),
    attemptId: BillingAttemptId.make("4f1c2a7e-9d3b-4c58-8a16-000000000005"),
  });

  const workflowId = `collect-${work.userId}-${work.attemptId}`;

  const restartFailure = new Error("restart refused");

  const unavailable = Result.fail("billing-workflow-unavailable");

  it.effect.each([
    ...(["queued", "running", "waiting", "complete"] as const).map(
      (state) => [state, true, Result.void, 0] as const
    ),
    ...(["unknown", "paused", "terminated"] as const).map(
      (state) => [state, true, unavailable, 0] as const
    ),
    ["errored", true, Result.void, 1],
    [
      "errored",
      false,
      Result.fail(new Cause.UnknownError(restartFailure, "An error occurred in Effect.tryPromise")),
      1,
    ],
  ] as const)(
    "handles a %s Workflow when a restart works: %s",
    ([state, restarts, expected, restartCount]) =>
      Effect.gen(function* () {
        const calls: Array<string> = [];

        const workflow: Parameters<typeof offerNativeBillingWork>[0] = {
          create: (options) => {
            calls.push(`create ${options.id}`);

            return Promise.reject(new Error("instance already exists"));
          },
          get: (requested) => {
            calls.push(`get ${requested}`);

            return Promise.resolve({
              status: () => Promise.resolve({ status: state }),
              restart: () => {
                calls.push("restart");

                return restarts ? Promise.resolve() : Promise.reject(restartFailure);
              },
            });
          },
        };

        expect(yield* Effect.result(offerNativeBillingWork(workflow, work))).toStrictEqual(
          expected
        );
        expect(calls).toStrictEqual([
          `create ${workflowId}`,
          `get ${workflowId}`,
          ...Array.from({ length: restartCount }, () => "restart"),
        ]);
      })
  );
});

describe("operator audiences", () => {
  const audiences = {
    WOMPI_ENVIRONMENT: "sandbox",
    CLOUDFLARE_ACCESS_ISSUER: "https://fidy.cloudflareaccess.com",
    BILLING_SUPPORT_AUDIENCE: "support",
    BETA_PRO_AUDIENCE: "beta",
    CLOUDFLARE_ACCESS_AUDIENCE: "access",
    ERASURE_SUPPORT_AUDIENCE: "erasure",
    PRICING_PUBLISH_AUDIENCE: "pricing",
    SAMPLE_REVIEW_AUDIENCE: "sample-review",
  };

  it("keeps the billing support audience apart from every other one", () => {
    expect(validSupportConfiguration(audiences)).toBe(true);
    expect(
      ["beta", "access", "erasure", "pricing", "sample-review"].filter((shared) =>
        validSupportConfiguration({ ...audiences, BILLING_SUPPORT_AUDIENCE: shared })
      )
    ).toStrictEqual([]);
  });

  it("counts the sample-review audience as a pricing peer", () => {
    expect(pricingPeerAudiences(audiences)).toContain("sample-review");
  });
});
