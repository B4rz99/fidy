import { DateTime, Effect, Option, Schema } from "effect";
import { StatementRowEvidence, type StatementSheet } from "~/ingestion/model.pure";
import { readStatement } from "~/ingestion/statement-reading.pure";
import type { ParsedStatement } from "~/ingestion/declarations";

const encoder = new TextEncoder();

const evidenceCodec = Schema.fromJsonString(StatementRowEvidence);

const byteSize = (value: string): number => encoder.encode(value).length;

const unread = (sheet: StatementSheet): Parameters<typeof readStatement>[0]["sheets"][number] => ({
  sheet,
  layout: Option.none(),
});

export const measureStatementWork = Effect.fn(function* (parsed: ParsedStatement) {
  let logicalTextBytes = 0;
  const sourceRows = parsed.sheets.flatMap(({ rows }) => rows);

  const encodedEvidence = yield* Effect.forEach(sourceRows, (row) =>
    Schema.encodeEffect(evidenceCodec)(row.evidence)
  );

  for (const row of sourceRows) {
    logicalTextBytes += row.fields.reduce((sum, field) => sum + byteSize(field), 0);

    if (row.evidence.sourceFormat === "xlsx") {
      for (const cell of row.evidence.cells) {
        logicalTextBytes += byteSize(cell.value);
        logicalTextBytes += Option.match(cell.formattedText, { onNone: () => 0, onSome: byteSize });
      }
    }
  }

  const serializedEvidenceBytes = encodedEvidence.reduce(
    (sum, encoded) => sum + byteSize(encoded),
    0
  );

  const [first, ...others] = parsed.sheets;
  const startedAt = performance.now();

  const { rows } = readStatement({
    sheets: [unread(first), ...others.map(unread)],
    timeZone: "America/Bogota",
    readAt: yield* DateTime.now,
  });

  const acceptedRows = rows.filter(({ outcome }) => outcome === "accepted").length;

  return {
    logicalTextBytes,
    serializedEvidenceBytes,
    interpretedRows: rows.length,
    acceptedRows,
    reviewRows: rows.length - acceptedRows,
    interpretationMilliseconds: performance.now() - startedAt,
  };
});
