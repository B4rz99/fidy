import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { closeSharedNativeRuntimes } from "~/test-support/financial-user-store.test-fixture";
import { connectedJourney, tool } from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const Created = Schema.Struct({
  structuredContent: Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }),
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
});
