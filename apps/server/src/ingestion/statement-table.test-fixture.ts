import { Effect } from "effect";
import type { StatementParseFailed } from "./declarations";
import type { ParsedStatementRow, StatementSourceFormat } from "./model.pure";
import { parseStatementFile } from "./operations";

type StatementTable = Readonly<{
  sourceFormat: StatementSourceFormat;
  headers: ReadonlyArray<string>;
  rows: ReadonlyArray<ParsedStatementRow>;
}>;

export const parseStatementTable = (
  bytes: Uint8Array
): Effect.Effect<StatementTable, StatementParseFailed> =>
  parseStatementFile(bytes).pipe(
    Effect.map(({ sourceFormat, sheets }) => ({
      sourceFormat,
      headers: sheets[0].rows[0].fields,
      rows: sheets.flatMap(({ rows }) => rows.slice(1)),
    }))
  );
