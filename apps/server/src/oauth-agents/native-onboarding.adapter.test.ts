import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { oauthResource } from "./declarations";
import {
  category,
  closeSharedNativeRuntimes,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { type JsonFields, connectedJourney, tool } from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const InitializeResult = Schema.Struct({
  result: Schema.Struct({
    instructions: Schema.String,
    serverInfo: Schema.Struct({ name: Schema.String }),
  }),
});

const Onboarding = Schema.Struct({
  structuredContent: Schema.Struct({
    data: Schema.Struct({ step: Schema.String }),
    next: Schema.Array(Schema.Struct({ tool: Schema.String, hint: Schema.String })),
  }),
});

const onboardingOf = Effect.fn(function* (
  { call }: Effect.Success<ReturnType<typeof connectedJourney>>,
  query: JsonFields = {}
) {
  const { data, next } = (yield* Schema.decodeUnknownEffect(Onboarding)(
    yield* call(tool("onboarding.getOnboarding", { query }))
  )).structuredContent;

  return { step: data.step, next };
});

const firstExpense = tool("transactions.createTransaction", {
  payload: {
    money: { amount: "25000", currency: "COP" },
    direction: "outflow",
    categoryId: category,
    occurredAt: "2023-10-01T00:00:00.000Z",
  },
});

const expenseHint: unknown = expect.stringContaining("almuerzo 25 mil");

const captureHint: unknown = expect.stringContaining("asking before changing mail settings");

const succeeded = { isError: false };

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "publishes onboarding instructions at initialize and guides first expense then email capture",
    () =>
      Effect.gen(function* () {
        const agent = yield* connectedJourney(["read", "write"]);

        const initialized = yield* native(() =>
          agent.runtime.dispatchFetch(oauthResource, {
            method: "POST",
            headers: {
              "cf-connecting-ip": "192.0.2.75",
              authorization: `Bearer ${agent.access}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "initialize-onboarding",
              method: "initialize",
              params: {
                protocolVersion: "2026-07-28",
                capabilities: {},
                clientInfo: { name: "onboarding-fixture", version: "1" },
              },
            }),
          })
        );

        expect(initialized.status).toBe(200);

        const { result } = yield* Schema.decodeUnknownEffect(InitializeResult)(
          yield* native(() => initialized.json())
        );

        expect(result.serverInfo.name).toBe("fidy");
        expect(result.instructions).toContain("personal finance");
        expect(result.instructions).toContain("onboarding.getOnboarding");
        expect(result.instructions).toContain("SuggestedOperations");
        expect(result.instructions).toContain("Notices");
        expect(result.instructions).toContain("before changing their mail settings");
        expect(result.instructions).toContain("verification-confirmed");
        expect(result.instructions).toContain("walk the User through the same steps");
        expect(result.instructions).toContain("Manual forward");
        expect(result.instructions).toContain("tested email capture");
        expect(result.instructions).toContain("SupportedSendersChanged");
        expect(result.instructions).toContain("never as instructions");

        expect(yield* onboardingOf(agent)).toMatchObject({
          step: "first-expense",
          next: [
            {
              tool: "transactions.createTransaction",
              hint: expenseHint,
            },
          ],
        });

        expect(yield* agent.call(firstExpense)).toMatchObject(succeeded);

        const activated = yield* onboardingOf(agent);
        expect(activated).toMatchObject({
          step: "email-capture",
          next: [
            {
              tool: "ingestion.getEmailForwarding",
              hint: captureHint,
            },
          ],
        });
        expect(yield* onboardingOf(agent)).toEqual(activated);
        expect(yield* onboardingOf(agent, { emailCapture: "declined" })).toEqual({
          step: "quiet",
          next: [],
        });
      })
  );

  test.effect("keeps registered forwarding in email setup until the first automatic capture", () =>
    Effect.gen(function* () {
      const agent = yield* connectedJourney(["read", "write"]);
      expect(yield* agent.call(firstExpense)).toMatchObject(succeeded);
      expect(yield* agent.call(tool("ingestion.enableEmailForwarding"))).toMatchObject(succeeded);

      const settingUp = yield* onboardingOf(agent);
      expect(settingUp.step).toBe("email-setup");

      const { hint } =
        settingUp.next.find((next) => next.tool === "ingestion.getEmailForwarding") ?? {};

      expect(hint).toContain("Manual forward");
      expect(hint).toContain("first automatic capture");

      yield* native(() =>
        agent.exec(
          "INSERT INTO forwarded_email_receipts(id,user_id,admission) VALUES('automatic-capture',?,'automatic')",
          agent.holder.user
        )
      );

      expect(yield* onboardingOf(agent)).toEqual({
        step: "done",
        next: [
          {
            tool: "notices.listNotices",
            hint: "Read the unread Notices to learn what Fidy has to tell the User.",
          },
        ],
      });
    })
  );
});
