import { describe, expect, it } from "vitest";

const enabled =
  Bun.env.FIDY_BROWSER_SMOKE === "1" && ["darwin", "linux"].includes(process.platform);

const ports = [4173, 4174, 4175];

const run = (...args: ReadonlyArray<string>): string => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...args], {
    cwd: new URL("../", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });

  return `${exitCode} ${stdout.toString()}${stderr.toString()}`;
};

const service = (command: string): string =>
  run(process.execPath, "scripts/dev-browser.ts", command);

const listeners = (): ReadonlyArray<string> =>
  ports.map((port) =>
    run("lsof", "-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN").replace(/^\d+ /u, "")
  );

const healthUrl = "https://127.0.0.1:4174/health";

const notReady = "1 Local browser service is not ready. Run bun run dev:browser.\n";

const stopped = "0 Local browser service stopped.\n";

describe.skipIf(!enabled)("the local browser service", () => {
  it("runs before it is stopped", () => {
    expect(service("start")).toMatch(/^0 (?:Ready|Already running): /u);
  });

  it("releases its ports when it stops", () => {
    expect(service("stop")).toBe(stopped);
    expect(listeners()).toEqual(["", "", ""]);
    expect(service("status")).toBe(notReady);
  });

  it("refuses an occupied port and leaves its owner running", () => {
    using owner = Bun.serve({ hostname: "127.0.0.1", port: 4173, fetch: () => new Response() });

    expect(service("start")).toBe(
      "1 Port 4173 is occupied. Stop its owner before starting Fidy; no process was killed.\n"
    );
    expect(service("stop")).toBe(stopped);
    expect(owner.port).toBe(4173);
    expect(listeners()).toEqual([`${process.pid}\n`, "", ""]);
  });

  it("starts on trusted HTTPS and reuses the running processes", () => {
    expect(service("start")).toMatch(/^0 Ready: /u);
    const started = listeners();
    expect(started).not.toContain("");
    expect(run("curl", "--fail", "--silent", "--output", "/dev/null", healthUrl)).toBe("0 ");
    expect(service("status")).toBe("0 Ready: https://127.0.0.1:4173/app/recurring\n");
    expect(service("start")).toBe("0 Already running: https://127.0.0.1:4173/app/recurring\n");
    expect(listeners()).toEqual(started);
  });
});
