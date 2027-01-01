import { expect, it } from "@effect/vitest";
import { readsAsMovement } from "./statement-cells.pure";

it.each([
  { fields: [" 01/12/2026 ", "Cafe", " -9.000 "], expected: true },
  { fields: ["01/12/2026", "Cafe", ""], expected: false },
  { fields: ["Fecha", "Cafe", "-9.000"], expected: false },
  { fields: ["Fecha", "Detalle", "Valor"], expected: false },
])("tells whether $fields holds a date and an amount: $expected", ({ fields, expected }) => {
  expect(readsAsMovement(fields)).toBe(expected);
});
