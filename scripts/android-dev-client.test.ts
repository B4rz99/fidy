import { expect, it } from "vitest";
import { devClientCacheKey, developmentBuild } from "./android-dev-client";

const nativeHash = "0123456789abcdef0123456789abcdef01234567";

const input = {
  recipe: developmentBuild,
  runnerOs: "Linux",
  fingerprintJson: JSON.stringify({ hash: nativeHash }),
  appConfigSource: "export default {};",
};

it("keys the build by runner, build inputs and native fingerprint", () => {
  const keys = [
    input,
    { ...input },
    { ...input, recipe: { ...developmentBuild, gradle: ["assembleDebug"] } },
    { ...input, appConfigSource: "export default { name: 'fidy' };" },
  ].map(devClientCacheKey);

  for (const key of keys) {
    expect(key).toMatch(new RegExp(`^Linux-android-dev-client-[0-9a-f]{16}-${nativeHash}$`, "u"));
  }

  expect(keys[1]).toBe(keys[0]);
  expect(new Set(keys).size).toBe(3);
});

it.each([
  ["empty fingerprint JSON", { fingerprintJson: "" }, "JSON"],
  ["a fingerprint without a hash", { fingerprintJson: "{}" }, '["hash"]'],
  ["an empty hash", { fingerprintJson: '{"hash":""}' }, '["hash"]'],
  ["39 hex digits", { fingerprintJson: `{"hash":"${"a".repeat(39)}"}` }, '["hash"]'],
  ["41 hex digits", { fingerprintJson: `{"hash":"${"a".repeat(41)}"}` }, '["hash"]'],
  ["a digit that is not hex", { fingerprintJson: `{"hash":"${"g".repeat(40)}"}` }, '["hash"]'],
  ["an empty runner name", { runnerOs: "" }, "^[A-Za-z]+$"],
])("forms no key from %s", (_, change, reason) => {
  expect(() => devClientCacheKey({ ...input, ...change })).toThrow(reason);
});
