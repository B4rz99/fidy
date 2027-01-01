import { expect, it } from "vitest";
import { cloudflareTestShards } from "./test-shards";

const history = "src/transactions/native-history-channels.adapter.test.ts";

const platform = "src/ingestion/native-platform.adapter.test.ts";

const memory = "src/memory/memory.adapter.test.ts";

const grant = "src/oauth-agents/native-grant.adapter.test.ts";

it("orders one shard from the longest file and balances two around the longest", () => {
  const files = [grant, history, memory, platform];

  expect(cloudflareTestShards({ files, count: 1 })).toEqual([[history, platform, memory, grant]]);
  expect(cloudflareTestShards({ files, count: 2 })).toEqual([[history], [platform, memory, grant]]);
});

it.each([1, 2, 3, 4, 8, 12])(
  "assigns every file once to %i shards in any order of discovery",
  (count) => {
    const files = [
      grant,
      history,
      memory,
      platform,
      ...Array.from({ length: 9 }, (_, index) => `src/new/suite-${index}.adapter.test.ts`),
    ];

    const shards = cloudflareTestShards({ files, count });

    expect(shards).toHaveLength(count);
    expect(shards.flat().toSorted()).toEqual(files.toSorted());
    expect(cloudflareTestShards({ files: files.toReversed(), count })).toEqual(shards);
  }
);
