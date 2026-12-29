import { expect, it } from "vitest";
import { contractArtifactsFrom, contractDigest } from "./artifacts";

const policy = { operations: [{ id: "memory.recall", policy: { kind: "query", tier: "free" } }] };

it("digests contracts by their content and not by key order or subject", () => {
  const openapi = { info: { title: "fidy", version: "1" }, tags: [{ name: "a", order: 1 }] };

  const reordered = {
    openapi: { tags: [{ order: 1, name: "a" }], info: { version: "1", title: "fidy" } },
    policy: { operations: [{ policy: { tier: "free", kind: "query" }, id: "memory.recall" }] },
  };

  const digest = contractDigest(contractArtifactsFrom({ openapi, policy, subject: "current" }));

  expect(digest).toMatch(/^[0-9a-f]{64}$/u);
  expect(contractDigest(contractArtifactsFrom({ ...reordered, subject: "preview" }))).toBe(digest);
  expect(
    contractDigest(contractArtifactsFrom({ openapi: {}, policy, subject: "current" }))
  ).not.toBe(digest);
});

it("names the subject whose policy is not an operation-policy manifest", () => {
  expect(() =>
    contractArtifactsFrom({
      openapi: {},
      policy: { operations: [{ policy: {} }] },
      subject: "preview",
    })
  ).toThrow(/^preview /u);
});
