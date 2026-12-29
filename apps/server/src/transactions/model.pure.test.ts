import { expect, it } from "@effect/vitest";
import { Option, Result, Schema, Struct } from "effect";
import {
  NotificationEmailSourceAttestation,
  SourceAttestation,
} from "~/source-attestation/model.pure";
import {
  AccountHints,
  CreateTransactionInput,
  Direction,
  InstrumentLabel,
  LastFourDigits,
  NotificationCurrencyBasis,
  NotificationFormatId,
  RestoredTransactionPair,
  Transaction,
  TransactionExtraction,
  TransactionInspection,
  TransactionPresentation,
  TransactionQueryValues,
} from "./model.pure";

type WireSchema = Schema.ConstraintCodec<unknown, unknown>;

const roundTrip =
  (schema: WireSchema) =>
  (input: unknown): ReadonlyArray<unknown> =>
    Result.match(Schema.decodeUnknownResult(schema)(input), {
      onFailure: () => [],
      onSuccess: (value) => [Schema.encodeSync(schema)(value)],
    });

const refusedAt = (schema: WireSchema, input: unknown): string =>
  Result.match(Schema.decodeUnknownResult(schema)(input), {
    onFailure: (error) => error.message.split("\n  at ").slice(1).join(""),
    onSuccess: () => "accepted",
  });

const id = "00000000-0000-4000-8000-00000000000a";

const transaction = {
  id,
  money: { amount: "25000.75", currency: "COP" },
  counterparty: "El Corral",
  direction: "outflow",
  categoryId: "10000000-0000-4000-8000-000000000001",
  notes: "Almuerzo",
  occurredAt: "2026-03-14T14:30:00.000Z",
  createdAt: "2026-07-01T09:00:00.123Z",
  revision: 0,
};

const zero = { ...transaction, money: { amount: "0", currency: "COP" } };

const independent = { ...transaction, presentation: { kind: "independent" } };

const visible = { ...transaction, presentation: { kind: "visible-member" } };

const suppressed = {
  ...transaction,
  presentation: { kind: "suppressed-member", requestedId: id },
};

const pair = {
  firstTransaction: independent,
  secondTransaction: { ...independent, id: "00000000-0000-4000-8000-00000000000b" },
};

const inspection = { ...independent, reconciliation: { kind: "independent" } };

const linked = {
  kind: "linked",
  firstTransaction: transaction,
  secondTransaction: { ...transaction, id: "00000000-0000-4000-8000-00000000000b" },
};

const cursor = {
  occurredAt: transaction.occurredAt,
  createdAt: transaction.createdAt,
  id,
  revision: "10",
};

const position = (overrides: Partial<typeof cursor> = {}): string =>
  Object.values({ ...cursor, ...overrides }).join("|");

const digest = "0123456789abcdef".repeat(4);

const attestation = {
  id,
  transactionId: id,
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: "America/Bogota",
  interpretationRevision: "interpretation-v1",
  createdAt: transaction.createdAt,
};

const manual = { ...attestation, kind: "manual" };

const statementLine = {
  ...attestation,
  kind: "statement-line",
  statementSubmissionId: id,
  statementRecordNumber: 1,
  statementContentHash: "statement-hash",
  sourceFormat: "csv",
  extractorRevision: "extractor-v1",
};

const notificationEmail = {
  ...attestation,
  kind: "notification-email",
  receivedEmailId: "received-email-1",
  messageEvidence: {
    channel: "forwarded-email",
    provider: "cloudflare-email",
    providerMessageId: "message-1",
  },
  messageContentSha256: digest,
  sourceFormat: "notification-email",
  extractorRevision: "extractor-v1",
};

it.each<readonly [string, WireSchema, ReadonlyArray<unknown>, ReadonlyArray<unknown>]>([
  [
    "reads a last-four hint only from exactly four ASCII digits",
    LastFourDigits,
    ["0012", "9876"],
    ["", "012", "00123", "*0012", " 0012", "0012\n", "００１２", "4111111111110012"],
  ],
  [
    "limits a visible instrument label to 64 code points",
    InstrumentLabel,
    ["n", "💳".repeat(64)],
    ["", " \t\u3000", "ne\u0007qui", "ne\u200bqui", "ne\u202equi", "💳".repeat(65)],
  ],
  [
    "reads a notification format only from hyphenated lower-case ASCII groups",
    NotificationFormatId,
    ["bancolombia-purchase-v2", "7", "a".repeat(64)],
    ["", "-a", "a-", "a--b", "Nequi", "a_b", "a.b", "a/b", "ñ", "a\n", "a".repeat(65)],
  ],
  [
    "reads a notification Currency basis only when explicit or the legacy COP default",
    NotificationCurrencyBasis,
    ["explicit", "format-cop-default-v1"],
    ["", "inferred", "format-cop-default-v2"],
  ],
  ["moves Money only in or out", Direction, ["inflow", "outflow"], ["transfer", "Inflow"]],
  [
    "keeps every fact of a Transaction in any Currency, precision and direction",
    Transaction,
    [
      transaction,
      Struct.omit(transaction, ["counterparty"]),
      { ...transaction, money: { amount: "9007199254740993", currency: "JPY" } },
      { ...transaction, money: { amount: "12.345", currency: "KWD" }, direction: "inflow" },
      { ...transaction, money: { amount: "0.0001", currency: "UYW" }, direction: "inflow" },
    ],
    [],
  ],
  [
    "presents a Transaction as independent, visible, or suppressed behind its requested ID",
    TransactionPresentation,
    [independent, visible, suppressed],
    [{ ...suppressed, presentation: { kind: "suppressed-member" } }],
  ],
  [
    "restores a pair only as two independent Transactions",
    RestoredTransactionPair,
    [pair],
    [
      { ...pair, firstTransaction: visible },
      { ...pair, secondTransaction: visible },
    ],
  ],
  [
    "inspects an independent Transaction or both members of a linked pair",
    TransactionInspection,
    [inspection, { ...visible, reconciliation: linked }],
    [
      { ...visible, reconciliation: { ...linked, kind: "merged" } },
      { ...visible, reconciliation: Struct.omit(linked, ["firstTransaction"]) },
      { ...visible, reconciliation: Struct.omit(linked, ["secondTransaction"]) },
    ],
  ],
  [
    "extracts a Transaction from Money, Counterparty, direction and occurrence alone",
    TransactionExtraction,
    [
      {
        money: { amount: "9007199254740993.75", currency: "COP" },
        counterparty: "Acme S.A.",
        direction: "inflow",
        occurredAt: transaction.occurredAt,
      },
    ],
    [],
  ],
  [
    "resumes Transaction history only from one complete position",
    TransactionQueryValues.fields.cursor,
    [position(), position({ revision: "1" })],
    [
      `x${position()}`,
      `${position()}x`,
      `${position()}\n`,
      position().replace("|10", ""),
      position({ revision: "" }),
      position({ revision: "0" }),
      position({ revision: "-1" }),
      position({ id: id.replace("a", "g") }),
      position({ id: id.slice(1) }),
      position({ id: `0${id}` }),
      position({ occurredAt: "2026-03-14T14:30:00Z" }),
      position({ occurredAt: "2026-03-14T14:30:00.000" }),
      position({ createdAt: "2026-07-01T09:00:00Z" }),
      position({ createdAt: "2026-07-01T09:00:00.123" }),
      position().replace("|", ","),
      position().replace(`|${id}`, `,${id}`),
      position().replace("|10", ",10"),
    ],
  ],
  [
    "keeps manual, statement-line and notification-email SourceAttestation evidence",
    SourceAttestation,
    [
      manual,
      { ...manual, userProvidedFields: ["money", "counterparty"] },
      statementLine,
      notificationEmail,
      {
        ...notificationEmail,
        sourceChannel: "forwarded-email",
        sourceProvider: "cloudflare-email",
        deterministicInterpretation: {
          formatId: "bancolombia-purchase-v2",
          currencyBasis: "explicit",
          accountHints: { cardLastFour: "0012", instrumentLabel: "nómina" },
        },
      },
    ],
    [],
  ],
  [
    "identifies message content only by 64 lower-case hexadecimal characters",
    NotificationEmailSourceAttestation.fields.messageContentSha256,
    [digest],
    [
      digest.slice(1),
      `${digest}0`,
      `x${digest}`,
      `${digest}x`,
      digest.replace("a", "g"),
      digest.toUpperCase(),
    ],
  ],
])("%s", (...[, schema, accepted, refused]) => {
  expect([...accepted, ...refused].flatMap(roundTrip(schema))).toStrictEqual(accepted);
});

it("normalizes an instrument label once and keeps that spelling when encoding", () => {
  const spellings = [
    ["ＮＥＱＵＩ", "nequi"],
    ["\u0085\tTarjeta\u3000\u2028\u00a0Débito \n", "tarjeta débito"],
    ["NO\u0301MINA Visa™", "nómina visatm"],
    [`A${" ".repeat(64)}B`, "a b"],
  ] as const;

  const decoded = spellings.map(([raw]) => Schema.decodeSync(InstrumentLabel)(raw));

  expect(decoded).toStrictEqual(spellings.map(([, normalized]) => normalized));
  expect(decoded.map((label) => Schema.encodeSync(InstrumentLabel)(label))).toStrictEqual(decoded);
});

it("keeps leading zeros in an account hint and reads omitted hints as none", () => {
  expect(Schema.decodeSync(AccountHints)({ cardLastFour: "0012" })).toStrictEqual({
    cardLastFour: Option.some("0012"),
    accountLastFour: Option.none(),
    instrumentLabel: Option.none(),
  });
});

it("tells agents when the Money moved apart from when fidy learned of it", () => {
  const { definitions } = Schema.toJsonSchemaDocument(Transaction);

  expect(definitions).toMatchObject({
    Transaction: {
      properties: {
        occurredAt: { $ref: "#/$defs/TransactionOccurredAt" },
        createdAt: { $ref: "#/$defs/TransactionCreatedAt" },
      },
    },
  });
  expect(definitions).toHaveProperty(
    "TransactionOccurredAt.description",
    expect.stringMatching(/^When the money actually moved\./u)
  );
  expect(definitions).toHaveProperty(
    "TransactionCreatedAt.description",
    expect.stringMatching(/^When fidy learned of it/u)
  );
});

it("limits a Counterparty to 120 characters in a Transaction and in the history filter", () => {
  const longest = "ñ".repeat(120);
  const tooLong = "ñ".repeat(121);
  const recorded = [longest, tooLong].map((counterparty) => ({ ...transaction, counterparty }));

  expect(recorded.flatMap(roundTrip(Transaction))).toStrictEqual([recorded[0]]);
  expect(
    [longest, tooLong].flatMap(roundTrip(TransactionQueryValues.fields.counterparty))
  ).toStrictEqual([longest]);
});

it("refuses zero Money wherever a Transaction appears and points at the amount", () => {
  const { money } = zero;
  const amount = '["money"]["amount"]';

  const refusals: ReadonlyArray<readonly [string, WireSchema, unknown, string]> = [
    ["Transaction", Transaction, zero, amount],
    ["capture", CreateTransactionInput, zero, amount],
    ["extraction", TransactionExtraction, zero, amount],
    ["inspection", TransactionInspection, { ...inspection, money }, amount],
    ["independent", TransactionPresentation, { ...independent, money }, amount],
    ["visible member", TransactionPresentation, { ...visible, money }, amount],
    ["suppressed member", TransactionPresentation, { ...suppressed, money }, amount],
    [
      "first restored",
      RestoredTransactionPair,
      { ...pair, firstTransaction: { ...pair.firstTransaction, money } },
      `["firstTransaction"]${amount}`,
    ],
    [
      "second restored",
      RestoredTransactionPair,
      { ...pair, secondTransaction: { ...pair.secondTransaction, money } },
      `["secondTransaction"]${amount}`,
    ],
  ];

  expect(refusals.map(([name, schema, input]) => [name, refusedAt(schema, input)])).toStrictEqual(
    refusals.map(([name, , , path]) => [name, path])
  );
});

it("lets only a capture omit the Category", () => {
  const capture = Struct.omit(transaction, ["id", "createdAt", "revision", "categoryId"]);

  expect(roundTrip(CreateTransactionInput)(capture)).toStrictEqual([capture]);
  expect(refusedAt(Transaction, Struct.omit(transaction, ["categoryId"]))).toBe('["categoryId"]');
});

it("lets a client describe a capture but never whose Transaction it creates", () => {
  expect(Object.keys(CreateTransactionInput.fields).toSorted()).toStrictEqual([
    "categoryId",
    "counterparty",
    "direction",
    "money",
    "notes",
    "occurredAt",
  ]);
});
