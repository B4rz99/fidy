import { expect, it } from "@effect/vitest";
import { Exit, Schema } from "effect";
import {
  MemoryCapacityExceeded,
  MemoryNotFound,
  MemoryTextInput,
  RememberInput,
  ReviseInput,
} from "./model.pure";

it.each([
  ["\t  uno\r\ndos\rtres\ncuatro \r\n", "uno\ndos\ntres\ncuatro"],
  ["a\r\r\nb\r\n\r\nc", "a\n\nb\n\nc"],
  ["Café  Café\t日本語 👩‍👩‍👧", "Café  Café\t日本語 👩‍👩‍👧"],
])("normalizes only line endings and outer whitespace of %j", (input, text) => {
  expect(Schema.decodeSync(MemoryTextInput)(input)).toBe(text);
});

it("encodes prose without changing it", () => {
  const text = Schema.decodeSync(MemoryTextInput)("uno\n\n  dos");
  expect(Schema.encodeSync(MemoryTextInput)(text)).toBe("uno\n\n  dos");
});

it.each([
  ["remember", RememberInput],
  ["revise", ReviseInput],
])("%s normalizes its text before applying the length limits", (_operation, input) => {
  const decode = Schema.decodeUnknownExit(input);
  const longest = "é".repeat(2000);
  expect(decode({ text: ` a\r\n${longest.slice(2)}\r` })).toStrictEqual(
    Exit.succeed({ text: `a\n${longest.slice(2)}` })
  );
  expect(decode({ text: longest })).toStrictEqual(Exit.succeed({ text: longest }));
  expect(Exit.isFailure(decode({ text: `${longest}é` }))).toBe(true);
  expect(Exit.isFailure(decode({ text: " \r\n\t " }))).toBe(true);
});

it("reports capacity and absence with fixed messages", () => {
  expect(new MemoryCapacityExceeded().message).toBe(
    "The User's current Memories have reached their aggregate token capacity"
  );
  expect(new MemoryNotFound().message).toBe("No current Memory belongs to the User");
});
