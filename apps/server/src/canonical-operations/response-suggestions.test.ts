import { expect, it } from "vitest";
import type { Schema } from "effect";
import { operationCatalog } from "~/api";
import type { OperationCatalog } from "~/canonical-catalog/declarations";
import {
  type SuggestedOperationCaller,
  canCallOperation,
  checkpointResponseSuggestions,
  freePatCaller,
} from "./operations";

const reader = freePatCaller(["read"]);

const listing = {
  tool: "transactions.listTransactions",
  args: { query: { direction: "outflow" } },
  hint: "See the other expenses.",
};

const removal = { tool: "transactions.deleteTransaction", hint: "Remove the duplicate." };

const checkpoint = (
  value: Schema.Json,
  caller: SuggestedOperationCaller,
  catalog: OperationCatalog = operationCatalog
): Schema.Json =>
  checkpointResponseSuggestions({
    value,
    catalog,
    available: ({ policy }) => canCallOperation(policy, caller),
  });

it.each(["data", "error"])(
  "removes only uncallable suggestions from continuations in %s and from next",
  (member) => {
    const response = (continuations: Schema.Json, next: Schema.Json): Schema.Json => ({
      [member]: {
        rows: [{ amount: "900719925474099312345", count: 0, note: null, seen: false }],
        audit: { tool: removal.tool, text: "Not a suggestion" },
        page: { continuations },
      },
      next,
    });

    expect(
      checkpoint(response([removal, listing], [listing, removal, listing]), reader)
    ).toStrictEqual(response([listing], [listing, listing]));
  }
);

it("keeps a suggested Pro query for a Pro caller and removes it for a Free caller", () => {
  const operations = operationCatalog.operations.map((operation) =>
    operation.id === listing.tool
      ? { ...operation, policy: { ...operation.policy, requiredTier: "pro" as const } }
      : operation
  );

  const catalog = { operations, byId: new Map(operations.map((entry) => [entry.id, entry])) };

  expect(checkpoint({ next: [listing] }, reader, catalog)).toStrictEqual({ next: [] });
  expect(checkpoint({ next: [listing] }, { ...reader, tier: "pro" }, catalog)).toStrictEqual({
    next: [listing],
  });
});
