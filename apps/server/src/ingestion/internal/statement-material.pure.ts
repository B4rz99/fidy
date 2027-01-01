import { Option, Schema } from "effect";
import { StatementRowEvidence } from "~/ingestion/model.pure";

const decodeEvidence = Schema.decodeUnknownOption(
  StatementRowEvidence.pipe(Schema.toCodecJson, Schema.fromJsonString)
);

const decodeHeaders = Schema.decodeUnknownOption(
  Schema.String.pipe(Schema.Array, Schema.fromJsonString)
);

const rowValues = (evidence: StatementRowEvidence): ReadonlyArray<string> =>
  evidence.sourceFormat === "csv"
    ? evidence.fields
    : evidence.cells.map(({ formattedText, value }) =>
        Option.getOrElse(formattedText, () => value)
      );

export const statementMaterialText = ({
  evidence,
  headers,
}: Readonly<{ evidence: string; headers: Option.Option<string> }>): string => {
  const names = headers.pipe(
    Option.flatMap((json) => decodeHeaders(json)),
    Option.getOrElse((): ReadonlyArray<string> => [])
  );

  return Option.match(decodeEvidence(evidence), {
    onNone: () => evidence,
    onSome: (row) =>
      rowValues(row)
        .flatMap((value, index) => {
          const name = (names[index] ?? "").trim();

          if (value.trim() === "") return [];

          return [name === "" ? value : `${name}: ${value}`];
        })
        .join("\n"),
  });
};
