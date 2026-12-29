import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { makeTurnSettlement } from "./turn-settlement";

it.effect("reads again at once when the Turn settles while its progress is being read", () =>
  Effect.gen(function* () {
    const settlement = makeTurnSettlement();
    const processing = new Response("processing");
    const proposal = new Response("proposal");
    let settled = false;

    const read = Effect.gen(function* () {
      const reply = settled ? proposal : processing;
      const observed = { reply, settled };
      settled = true;
      yield* settlement.announce;

      return observed;
    });

    expect(yield* settlement.hold(read)).toBe(proposal);
  })
);
