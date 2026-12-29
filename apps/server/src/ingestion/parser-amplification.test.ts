import { expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { StatementRowEvidence } from "./model.pure";
import { parseStatementFile } from "./operations";
import { parseStatementTable } from "./statement-table.test-fixture";

const fixture = (name: string): Effect.Effect<Uint8Array> =>
  Effect.tryPromise(() =>
    Bun.file(new URL(`./internal/fixtures/shared-string-${name}.xlsx`, import.meta.url)).bytes()
  ).pipe(Effect.orDie);

const encodeEvidence = Schema.encodeSync(Schema.fromJsonString(StatementRowEvidence));

it.effect.each([
  { name: "small", characters: 4_096, encodedBytes: 530_315 },
  { name: "row-limit", characters: 16_384, encodedBytes: 2_103_179 },
])(
  "keeps the shared string of $name in each of its 64 cells",
  ({ name, characters, encodedBytes }) =>
    Effect.gen(function* () {
      const bytes = yield* fixture(name);
      expect(bytes.length).toBeLessThan(3_000);
      const { headers, rows } = yield* parseStatementTable(bytes);
      const text = "x".repeat(characters);

      expect(headers).toHaveLength(64);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.fields).toStrictEqual(Array.from({ length: 64 }, () => text));
      const encoded = rows.map(({ evidence }) => encodeEvidence(evidence));
      expect(encoded.map(({ length }) => length)).toStrictEqual([encodedBytes]);
      const cell = { cellType: "string", value: text, formattedText: Option.some(text) };
      expect(rows[0]?.evidence).toMatchObject({
        cells: { 0: { address: "A2", ...cell }, 63: { address: "BL2", ...cell }, length: 64 },
      });
    })
);

it.effect("refuses a small workbook whose cells reference too much text", () =>
  Effect.gen(function* () {
    const bytes = yield* fixture("total-limit");
    expect(bytes.length).toBeLessThan(8_000);
    const { safeReason } = yield* Effect.flip(parseStatementFile(bytes));

    expect(safeReason).toBe("resource-limit");
  })
);
