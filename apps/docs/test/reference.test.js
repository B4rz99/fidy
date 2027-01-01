import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";

const generator = fileURLToPath(new URL("../scripts/generate-reference.ts", import.meta.url));

const root = mkdtempSync(resolve(tmpdir(), "fidy-reference-"));

process.once("exit", () => rmSync(root, { recursive: true, force: true }));

const ref = (name = "") => ({ $ref: `#/components/schemas/${name}` });

const json = (schema = {}) => ({ content: { "application/json": { schema } } });

const variant = (operation = "") => ({
  type: "object",
  properties: { operation: { type: "string", enum: [operation] } },
});

const browserOnly = (operationId = "", schema = "") => ({
  operationId,
  parameters: [],
  responses: { 200: { description: "Success", ...json(ref(schema)) } },
  "x-fidy-access": { type: "web-session-only" },
});

const batchBody = (variants = [variant()]) => ({
  required: true,
  ...json({ type: "array", items: { anyOf: variants } }),
});

const responses = {
  200: { description: "Success", ...json(ref("Note")) },
  404: { description: "NoteMissing", ...json(ref("Missing")) },
};

const agentOperation = (scope = {}) => ({
  operationId: "notes.changeNotes",
  description: "Change several notes.",
  parameters: [],
  responses,
  "x-fidy-access": { type: "user-owned-agent-scoped", scope },
  "x-fidy-agent-confirmation": "not-required",
  "x-fidy-operation-kind": "mutation",
  "x-fidy-required-tier": "free",
});

const writable = agentOperation({ evaluation: "operation", capability: "write" });

const publicSchemas = {
  Note: { type: "object", properties: { author: ref("Author") } },
  Missing: { type: "string", enum: ["missing"] },
  Author: { type: "string" },
};

const contract = (operation = {}) => ({
  openapi: "3.1.0",
  info: { title: "Notes", version: "1" },
  paths: {
    "/notes": {
      post: {
        ...operation,
        requestBody: batchBody([variant("notes.changeNotes"), variant("notes.eraseNotes")]),
      },
      delete: browserOnly("notes.eraseNotes", "Secret"),
    },
    "/sessions": { get: browserOnly("sessions.listSessions", "Session") },
  },
  components: {
    schemas: { ...publicSchemas, Secret: { type: "string" }, Session: ref("Secret") },
  },
});

const generate = async (name = "", document = {}, published = false) => {
  const destination = resolve(root, name);
  const source = resolve(root, `${name}.json`);
  const pages = resolve(destination, "src/content/docs/reference");
  const artifact = resolve(destination, "public/reference/openapi.json");
  writeFileSync(source, JSON.stringify(document));

  if (published) {
    mkdirSync(pages, { recursive: true });
    mkdirSync(resolve(artifact, ".."), { recursive: true });
    writeFileSync(resolve(pages, "notes.changeNotes.md"), "previous page");
    writeFileSync(resolve(pages, "notes.retired.md"), "retired page");
    writeFileSync(artifact, "previous artifact");
  }

  const child = spawn("bun", [generator, "--source", source, "--destination", destination]);
  const [stderr] = await Promise.all([text(child.stderr), once(child, "close")]);

  return {
    code: child.exitCode,
    stderr,
    artifact: readFileSync(artifact, "utf8"),
    page: readFileSync(resolve(pages, "notes.changeNotes.md"), "utf8"),
    pageNames: readdirSync(pages).sort(),
  };
};

await test("publishes only what User-owned agents can use and keeps the last reference on failure", async () => {
  const [first, again, refused] = await Promise.all([
    generate("first", contract(writable)),
    generate("again", contract(writable), true),
    generate("refused", contract(agentOperation({ evaluation: "operation" })), true),
  ]);

  assert.equal(first.stderr, "");
  assert.deepEqual(JSON.parse(first.artifact), {
    openapi: "3.1.0",
    info: { title: "Notes", version: "1" },
    servers: [{ url: "https://api.fidyapp.com" }],
    paths: {
      "/notes": {
        post: {
          ...writable,
          requestBody: batchBody([variant("notes.changeNotes")]),
          security: [{ agentBearer: [] }],
        },
      },
    },
    components: {
      schemas: publicSchemas,
      securitySchemes: { agentBearer: { type: "http", scheme: "bearer" } },
    },
  });
  assert.deepEqual(first.pageNames, ["index.md", "notes.changeNotes.md"]);

  const [, declared = ""] = first.page.split("## Respuestas y errores declarados");
  assert.ok(first.page.includes("\nPermiso: **write**.\n"));
  assert.deepEqual(JSON.parse(declared.split("```")[1].replace(/^json/u, "")), responses);

  assert.deepEqual(again, first);

  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /capability/u);
  assert.equal(refused.artifact, "previous artifact");
  assert.equal(refused.page, "previous page");
  assert.deepEqual(refused.pageNames, ["notes.changeNotes.md", "notes.retired.md"]);
});
