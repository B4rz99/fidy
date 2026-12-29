import { expect, it } from "@effect/vitest";
import {
  readModelSafeText,
  toModelSafeText,
  toStreamSafeText,
  withoutRedactions,
} from "./model.pure";

const safe = (text: string): string => readModelSafeText(toModelSafeText(text));

const removed = "[número retirado]";

it.each([
  ["nothing, a space, a hyphen, a slash or a low line", ["", " ", "-", "/", "_"]],
  ["another hyphen or dash", ["\u2011", "\u2013", "\u2014"]],
  ["another white space", ["\u00A0", "\n", "\u200B"]],
  ["dots or a soft hyphen", [".", "...", "\u00B7", "\u00AD"]],
])("removes a number of ten digits separated by %s", (_case, separators) => {
  expect(
    separators.map((separator) => safe(`cuenta 300${separator}123${separator}4567 hoy`))
  ).toStrictEqual(separators.map(() => `cuenta ${removed} hoy`));
});

it.each([
  ["tel (300) 123-4567", `tel (${removed}`],
  ["+57 300 123 4567.", `+${removed}.`],
  ["٣٠٠١٢٣٤٥٦٧", removed],
  ["３００１２３４５６７", removed],
  ["2026-09-01, 2026-09-02", removed],
  ["$45.000 2026-09-01", removed],
  ["2026-09-01 $45.000", removed],
  ["3001234567 $5", removed],
  ["$5 3001234567", removed],
  ["1234567890 y 0987654321", `${removed} y ${removed}`],
])("removes the long number in %j", (text, expected) => {
  expect(safe(text)).toBe(expected);
});

it.each([
  ["short numbers", "123456789", "12345 y 67890"],
  ["a date", "2026-09-01", "2026-09-01 14:30", "2026-12-31 23:59:59", "1999/10/10 00:00"],
  ["a date that starts with its day", "31/12/2026 09:05:07", "01/09/2026 20:30"],
  ["an amount", "$123.456.789,00", "$ 12,345,678.90", "$123,456,789.5", "$123456789.50"],
])("keeps %s", (_case, ...texts) => {
  expect(texts.map((text) => safe(`el ${text}`))).toStrictEqual(texts.map((text) => `el ${text}`));
});

it.each([
  ["mixed date separators", "2026-09/01 14:30", "2026/09-01 14:30", "01-09-2026 14:30"],
  ["an unlikely year", "1826-09-01 14:30", "2126-09-01 14:30", "01/09/2126 14:30"],
  ["an impossible month", "2026-13-01 14:30", "2026-00-01 14:30", "31/13/2026 14:30"],
  ["an impossible day", "2026-09-32 14:30", "2026-09-00 14:30", "32/12/2026 14:30"],
  ["an impossible time", "2026-09-01 24:00", "2026-09-01 14:60", "2026-09-01 14:30:60"],
  ["more than one date", "1 2026-09-01 14:30", "2026-09-01 14:30 1", "2026-09-01, 14:30"],
  ["ten integer digits", "$1.234.567.890", "$1234567890", "$1234567890,50"],
  ["mixed amount separators", "$123.456,789.00", "$12.345.678,901"],
  ["misplaced amount separators", "$1234.567.890", "$1.23.456.789,00", "$123.456.78,001"],
  ["more than one amount", "$ 123.456.789,00 1", "1 $123.456.789,00", "123.456.789,00"],
])("removes a long number with %s", (_case, ...texts) => {
  expect(texts.map(safe)).toStrictEqual(texts.map(() => removed));
});

it("trims and collapses white space", () => {
  expect(safe(" \t pago \n\u00A0 en\u3000caja \r\n")).toBe("pago en caja");
});

it("changes nothing when it is applied to its own result", () => {
  const once = safe(`  tel (300) 123-4567 x${"\u0301".repeat(31)} el 2026-09-01 14:30 `);

  expect(once).toBe(`tel (${removed} x${"\u0301".repeat(30)}\u034F\u0301 el 2026-09-01 14:30`);
  expect(safe(once)).toBe(once);
});

const marks = (count: number): string => "\u0301".repeat(count);

it.each([
  ["exactly 30 marks", `x${marks(30)}`, `x${marks(30)}`],
  ["31 marks", `x${marks(31)}`, `x${marks(30)}\u034F${marks(1)}`],
  ["61 marks", `x${marks(61)}`, `x${marks(30)}\u034F${marks(30)}\u034F${marks(1)}`],
  ["marks split by a joiner", `x${marks(15)}\u200D${marks(16)}`, `x${marks(30)}\u034F${marks(1)}`],
  ["a run of U+034F", `x${"\u034F".repeat(40)}`, `x${"\u034F".repeat(40)}`],
  ["30 marks before U+034F", `x${marks(30)}\u034F`, `x${marks(30)}\u034F`],
])("breaks a run of combining marks only after 30: %s", (_case, text, expected) => {
  expect(safe(text)).toBe(expected);
});

it.each(["\uFF9E", "\uFF9F"])("counts the half-width sound mark %j as a mark", (mark) => {
  expect(toStreamSafeText(`x${mark.repeat(31)}`)).toBe(`x${mark.repeat(30)}\u034F${mark}`);
});

it("replaces each redaction with one space", () => {
  expect(withoutRedactions(`a${removed}b${removed}${removed}c`)).toBe("a b  c");
});
