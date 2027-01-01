import { afterEach, expect, it } from "vitest";
import { flushEgressReports, takeLocalRuntimeEscapes } from "~/test-support/egress-guard";

const { fetch: fetchFromTest } = globalThis;

const escapes = (): Promise<ReadonlyArray<string>> =>
  flushEgressReports().then(takeLocalRuntimeEscapes);

const { spawnSync } = process.getBuiltinModule("node:child_process");

afterEach(escapes);

const request = (host: string): Array<string> => [
  process.execPath,
  "-e",
  `await fetch("https://${host}/path").then(() => process.exit(0), () => process.exit(7))`,
];

it("refuses a fetch from a unit test to the internet", () =>
  expect(fetchFromTest("https://provider.example:8443/path"))
    .rejects.toThrow("outside the local runtime")
    .then(escapes)
    .then((reported) => {
      expect(reported).toEqual(["The test process addressed https://provider.example:8443"]);
    }));

it("refuses a WebSocket from the test process to the internet", () => {
  expect(() => new WebSocket("wss://provider.example/path")).toThrow("outside the local runtime");
  expect(takeLocalRuntimeEscapes()).toEqual([
    "A WebSocket from the test process addressed wss://provider.example",
  ]);
});

it("keeps child processes off the internet with an inherited and an explicit environment", () =>
  Bun.spawn(request("inherited.example"))
    .exited.then((status) => {
      expect(status).toBe(7);

      const [command = "", ...args] = request("explicit.example");
      expect(spawnSync(command, args, { env: { NO_PROXY: "*", no_proxy: "*" } }).status).toBe(7);

      return escapes();
    })
    .then((reported) => {
      expect(reported).toEqual([
        "A child process addressed inherited.example:443",
        "A child process addressed explicit.example:443",
      ]);
    }));
