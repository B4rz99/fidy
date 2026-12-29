import { Context } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, vi } from "vitest";

const { fetch: confinedFetch } = globalThis;

const followStubs = (...request: Parameters<typeof globalThis.fetch>): Promise<Response> => {
  const { fetch: current } = globalThis;

  return current(...request);
};

globalThis.fetch = Object.assign(followStubs, { preconnect: confinedFetch.preconnect });

Context.get(Context.empty(), FetchHttpClient.Fetch);

globalThis.fetch = confinedFetch;

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
