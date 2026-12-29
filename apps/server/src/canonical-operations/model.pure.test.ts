import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  type CanonicalCapability,
  CanonicalOperationId,
  canonicalCapabilitiesFromPATScopes,
} from "./model.pure";

it("copies PAT scopes in order and rejects an empty or repeated set", () => {
  const scopes: ReadonlyArray<CanonicalCapability> = ["write", "dashboard", "read"];
  const capabilities = canonicalCapabilitiesFromPATScopes(scopes);

  expect(capabilities).toEqual(["write", "dashboard", "read"]);
  expect(capabilities).not.toBe(scopes);
  expect(() => canonicalCapabilitiesFromPATScopes([])).toThrow();
  expect(() => canonicalCapabilitiesFromPATScopes(["read", "read"])).toThrow();
});

it("accepts only <group>.<endpoint> in lower camel case as an operation ID", () => {
  const accepted = ["a.b", "transactions.searchHistory2"];
  const malformed = [".b", "a.", "A.b", "a.B", "a..b", "a_b", "!a.b", "a.b!", "a.b\n", "1a.b"];

  expect([...accepted, ...malformed].filter(Schema.is(CanonicalOperationId))).toEqual(accepted);
});
