import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

const here = fileURLToPath(new URL(".", import.meta.url));

const directory = mkdtempSync(join(tmpdir(), "fidy-inspector-"));

process.once("exit", () => rmSync(directory, { recursive: true, force: true }));

const certificate = join(directory, "cert.pem");

await execute("openssl", [
  ..."req -x509 -nodes -days 1 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1".split(" "),
  ..."-subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1".split(" "),
  "-keyout",
  join(directory, "key.pem"),
  "-out",
  certificate,
]);

const dispatcher =
  process.env.FIDY_INSPECTOR_BASELINE === "1" ? [] : ["--import", "./fetch-dispatcher.mjs"];

const confirm = (mode = "") =>
  execute(process.execPath, [...dispatcher, "transport-fixture.mjs", directory, mode], {
    cwd: here,
    env: { ...process.env, NODE_EXTRA_CA_CERTS: certificate },
    timeout: 10_000,
  });

const [alone, concurrent] = await Promise.allSettled([confirm("alone"), confirm("concurrent")]);

const delivered = (isConcurrent = false) => ({
  status: "fulfilled",
  value: {
    stdout: `${JSON.stringify({
      passed: true,
      http2: true,
      cancellationReceived: true,
      concurrent: isConcurrent,
    })}\n`,
    stderr: "",
  },
});

await test("delivers a cancelled confirmation over HTTP/2 and finishes the tool call", () => {
  assert.deepEqual(alone, delivered());
});

await test("delivers the cancellation after another call completes during the confirmation", () => {
  assert.deepEqual(concurrent, delivered(true));
});
