import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { normalizeSearchText } from "./decisions.pure";
import { NormalizedSearchText } from "./model.pure";

it("normalizes search text to lowercase without diacritics and encodes it unchanged", () => {
  expect(normalizeSearchText("ÉXITO Bogotá")).toBe("exito bogota");
  expect(Schema.encodeSync(NormalizedSearchText)("exito bogota")).toBe("exito bogota");
});
