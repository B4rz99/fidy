import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { closeSharedNativeRuntimes } from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { connectedJourney, tool } from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const Created = Schema.Struct({
  structuredContent: Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }),
});

const paidAttempt = "30000000-0000-4000-8000-000000000001";

const day = 86_400_000;

const seedPaid = Effect.fn(function* ({
  exec,
  holder,
}: Effect.Success<ReturnType<typeof connectedJourney>>) {
  const now = yield* Clock.currentTimeMillis;

  yield* Effect.forEach(
    [
      `INSERT INTO subscriptions(id,user_id) VALUES('subscription','${holder.user}')`,
      "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source','subscription','card',78001,'sandbox')",
      `INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_environment,status,paid_starts_at_ms,paid_ends_at_ms) VALUES('${paidAttempt}','subscription','source','sandbox','succeeded',${now - day},${now + day})`,
      `UPDATE subscriptions SET current_paid_attempt_id='${paidAttempt}'`,
    ],
    (statement) => native(() => exec(statement)),
    { discard: true }
  );
});

const namingTheWebApp: unknown = expect.stringContaining("https://app.fidyapp.com");

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "runs a Correction but refuses a deletion with the web destination on a host without native confirmation",
    () =>
      Effect.gen(function* () {
        const { callWithoutConfirmation: call } = yield* connectedJourney(["read", "write"]);

        const created = yield* call(
          tool("transactions.createTransaction", {
            payload: {
              money: { amount: "42", currency: "COP" },
              direction: "outflow",
              occurredAt: "2023-10-01T00:00:00.000Z",
            },
          })
        );

        const { id } = (yield* Schema.decodeUnknownEffect(Created)(created)).structuredContent.data;

        const correction = {
          params: { id },
          payload: { expectedRevision: 0, changes: { notes: "corrección" } },
        };

        expect(yield* call(tool("transactions.updateTransaction", correction))).toMatchObject({
          isError: false,
        });

        const deletion = { operation: "transactions.deleteTransaction", input: { params: { id } } };

        const refusals = [
          yield* call(tool(deletion.operation, deletion.input)),
          yield* call(
            tool("operations.executeAtomicBatch", {
              payload: {
                calls: [{ callId: "10000000-0000-4000-8000-0000000000b1", ...deletion }],
              },
            })
          ),
        ];

        const refusal = {
          isError: true,
          structuredContent: {
            error: {
              code: "user_action_required",
              message: namingTheWebApp,
            },
          },
        };

        expect(refusals).toMatchObject([refusal, refusal]);
        expect(yield* call(tool("transactions.getTransaction", { params: { id } }))).toMatchObject({
          structuredContent: { data: { notes: "corrección" } },
        });
      })
  );

  test.effect("cancels a Subscription only after the User accepts its exact effect", () =>
    Effect.gen(function* () {
      const journey = yield* connectedJourney(["read", "write"]);
      const { answer, ask, call, callWithoutConfirmation, exec } = journey;
      const cancel = tool("subscription.cancelSubscription");

      const cancelled = native(() =>
        exec("SELECT paid_attempt_id FROM subscription_cancellations")
      );

      const nothingToCancel = {
        isError: true,
        structuredContent: { error: { code: "not_found" } },
      };

      expect([yield* call(cancel), yield* callWithoutConfirmation(cancel)]).toMatchObject([
        nothingToCancel,
        nothingToCancel,
      ]);

      yield* seedPaid(journey);

      expect(yield* callWithoutConfirmation(cancel)).toMatchObject({
        isError: true,
        structuredContent: {
          error: { code: "user_action_required", message: namingTheWebApp },
        },
      });

      const declined = yield* ask(cancel);
      expect(declined.message).toContain("Cancelar las próximas renovaciones de Pro.");
      expect(declined.message).toContain(
        "se desvincula tu medio de pago. No incluye un reembolso."
      );

      expect(yield* answer(cancel, declined.reference, { action: "decline" })).toMatchObject({
        isError: true,
      });
      expect(yield* cancelled).toStrictEqual([]);

      const { reference } = yield* ask(cancel);

      expect(yield* answer(cancel, reference)).toMatchObject({
        isError: false,
        structuredContent: { data: { sourceCancellation: "detached" } },
      });
      expect(yield* cancelled).toStrictEqual([{ paid_attempt_id: paidAttempt }]);
    })
  );
});
