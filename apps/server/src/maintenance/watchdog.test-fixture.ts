import { Effect } from "effect";
import { type Recording, recording } from "~/test-support/recording.test-fixture";
import { idleRecoveryResponse, ownerCheckResponse } from "./maintenance-contract";
import { Maintenance } from "./maintenance-runtime";

export type OwnerReply = "healthy" | "idle" | "failed" | "lost" | "held" | "slow";

type Ledger = { checked: string[]; active: number; peak: number; aborted: number };

type Owner = Readonly<{ getByName: (name: string) => Pick<Fetcher, "fetch"> }>;

type WatchdogOwners = Readonly<{ ledger: Ledger; stalled: Recording<string>; owner: Owner }>;

const slowReplyMs = 990;

const heldResponse = (cancelled: () => void): Response =>
  new Response(
    new ReadableStream({
      cancel: (): Promise<void> => {
        cancelled();

        return Promise.withResolvers<void>().promise;
      },
    }),
    { status: 503 }
  );

export const watchdogOwners = (replyOf: (name: string) => OwnerReply): WatchdogOwners => {
  const ledger: Ledger = { checked: [], active: 0, peak: 0, aborted: 0 };
  const stalled = recording<string>();

  const unanswered = (name: string, signal: AbortSignal): Promise<Response> => {
    const lost = Promise.withResolvers<Response>();
    const slow = replyOf(name) === "slow";
    const lose = (): void => lost.reject(new Error("reply lost"));

    if (slow) Effect.runPromise(Effect.sleep(slowReplyMs)).then(lose, lose);

    signal.addEventListener("abort", () => {
      ledger.aborted += 1;

      if (!slow) lose();
    });
    stalled.push(name);

    return lost.promise;
  };

  const answer = (name: string, signal: AbortSignal): Promise<Response> => {
    switch (replyOf(name)) {
      case "healthy":
        return Promise.resolve(ownerCheckResponse());
      case "idle":
        return Promise.resolve(idleRecoveryResponse());
      case "failed":
        return Promise.resolve(new Response(null, { status: 503 }));
      case "held":
        return Promise.resolve(heldResponse(() => stalled.push(name)));
      case "lost":
      case "slow":
        return unanswered(name, signal);
    }
  };

  const owner: Owner = {
    getByName: (name) => ({
      fetch: (input, init): Promise<Response> => {
        ledger.checked.push(name);
        ledger.active += 1;
        ledger.peak = Math.max(ledger.peak, ledger.active);

        return answer(name, new Request(input, init).signal).finally(() => {
          ledger.active -= 1;
        });
      },
    }),
  };

  return { ledger, stalled, owner };
};

export const watchdogLedgerUrl = "https://fixture.invalid/ledger";

const scenario = { name: "healthy", rowsRead: 0 };

const { ledger, owner } = watchdogOwners((name) => {
  if (scenario.name === "slow") return "slow";

  if (scenario.name === "held" && name.endsWith("000000000001")) return "held";

  return name.endsWith("000000000002") ? "failed" : "healthy";
});

const probeLimitMs = 1_000;

const expireHeldProbesImmediately = (): void => {
  const runtimeSetTimeout = globalThis.setTimeout.bind(globalThis);

  Object.assign(globalThis, {
    setTimeout: (
      handler: (...args: ReadonlyArray<unknown>) => void,
      delay = 0,
      ...args: ReadonlyArray<unknown>
    ) =>
      runtimeSetTimeout(
        handler,
        scenario.name === "held" && delay <= probeLimitMs ? 0 : delay,
        ...args
      ),
  });
};

export class WatchdogFixture extends Maintenance {
  private readonly cursors: Array<Readonly<{ rowsRead: number }>> = [];
  constructor(state: DurableObjectState, env: ConstructorParameters<typeof Maintenance>[1]) {
    super(state, { ...env, DIRECTORY: owner, PRICING: owner, ERASURE: owner, USER_STORE: owner });

    const { sql } = state.storage;
    const exec = sql.exec.bind(sql);

    Object.assign(sql, {
      exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
        const cursor = exec(query, ...bindings);
        this.cursors.push(cursor);

        return cursor;
      },
    });
  }
  override fetch(request: Request): Promise<Response> {
    if (request.url !== watchdogLedgerUrl) return super.fetch(request);

    const next = request.headers.get("fixture-scenario");

    if (next !== null) {
      expireHeldProbesImmediately();
      scenario.name = next;
      Object.assign(ledger, { checked: [], peak: 0, aborted: 0 });
      this.cursors.length = 0;
    }

    return Promise.resolve(
      Response.json({
        ...ledger,
        rowsRead: this.cursors.reduce((total, cursor) => total + cursor.rowsRead, 0),
      })
    );
  }
}
