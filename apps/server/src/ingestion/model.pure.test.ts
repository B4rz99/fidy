import { expect, it } from "@effect/vitest";
import { Data, Option, Result, Schema, SchemaIssue, Struct } from "effect";
import {
  CaptureInterpretation,
  EmailForwardingLocalPart,
  EmailInterpretationReviewReason,
  EmailModelReviewReason,
  EmailNeedsReviewItem,
  EmailReviewReason,
  InterpretedStatementRow,
  NeedsReviewItem,
  NeedsReviewReason,
  NeedsReviewStatus,
  ReviewCommand,
  ReviewStatus,
  ReviewSummary,
  ReviewWorkspaceQuery,
  SampleReviewCommand,
  SampleReviewResult,
  StagedStatementBytes,
  StatementLayout,
  StatementLineInterpretation,
  StatementNeedsReviewItem,
  StatementRowEvidence,
  StatementStagingId,
  StatementSubmission,
  StatementSubmissionStatus,
  SubmitForExtractionInput,
  maximumStatementBytes,
  statementStagingLifetimeMilliseconds,
  statementSubmissionRetentionMilliseconds,
} from "./model.pure";

const id = "11111111-1111-4111-8111-111111111111";

const otherId = "22222222-2222-4222-8222-222222222222";

const undashedId = "11111111111141118111111111111111";

const digest = "0123456789abcdef".repeat(4);

const instant = "2026-09-01T12:00:00.000Z";

const later = "2026-12-01T12:00:00.000Z";

const context = { serviceMarket: "CO", locale: "es-CO", timeZone: "America/Bogota" };

const failurePath = (schema: Schema.Decoder<unknown>, value: unknown): Option.Option<string> =>
  Schema.decodeUnknownResult(schema)(value).pipe(
    Result.getFailure,
    Option.map(({ issue }) => SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues),
    Option.map((issues) => (issues[0]?.path ?? []).map(String).join("."))
  );

const accepts =
  (schema: Schema.Decoder<unknown>) =>
  (value: unknown): boolean =>
    Option.isSome(Schema.decodeUnknownOption(schema)(value));

const reference = { stagingId: id, byteLength: 1, sha256: digest };

const submitted = { idempotencyKey: otherId, reference };

const staged = { ...reference, sourceFormat: "csv", expiresAt: instant };

const badDigests = [
  digest.slice(1),
  `${digest}0`,
  `x${digest}`,
  `${digest}x`,
  `g${digest.slice(1)}`,
  digest.toUpperCase(),
];

const badLengths = [0, maximumStatementBytes + 1, 1.5, "1"];

const badReferences = [
  ...(["stagingId", "byteLength", "sha256"] as const).map((key) => Struct.omit(reference, [key])),
  { ...reference, stagingId: undashedId },
  ...badLengths.map((byteLength) => ({ ...reference, byteLength })),
  ...badDigests.map((sha256) => ({ ...reference, sha256 })),
];

const sampleVersion = { candidateId: otherId, revision: 1, digest };

const decision = { userId: id, ...sampleVersion };

const reviewMetadata = {
  id,
  source: "statement",
  revision: 0,
  timeZone: "America/Bogota",
  reason: "ambiguous-currency",
  createdAt: instant,
  expiresAt: later,
};

const letters = "a".repeat(24);

type Forms = [Schema.Decoder<unknown>, ReadonlyArray<unknown>, ReadonlyArray<unknown>];

it.each<[string, ...Forms]>([
  [
    "a submission for extraction",
    SubmitForExtractionInput,
    [submitted, { ...submitted, reference: { ...reference, byteLength: 5_242_880 } }],
    [
      { reference },
      { idempotencyKey: otherId },
      { ...submitted, idempotencyKey: "retry-1" },
      ...badReferences.map((bad) => ({ ...submitted, reference: bad })),
    ],
  ],
  ["a staging id", StatementStagingId, [id], [undashedId]],
  [
    "staged bytes",
    StagedStatementBytes,
    [staged, { ...staged, sourceFormat: "xlsx", byteLength: 5_242_880 }],
    badLengths.map((byteLength) => ({ ...staged, byteLength })),
  ],
  [
    "the local part of a Forwarding address",
    EmailForwardingLocalPart,
    [letters, "z".repeat(64), "abcdefghijklmnopqrst-_09"],
    ["A", ".", " "]
      .flatMap((added) => [`${added}${letters}`, `${letters}${added}`])
      .concat("a".repeat(23), "a".repeat(65)),
  ],
  [
    "the Transaction of a review summary",
    ReviewSummary,
    [{ ...reviewMetadata, status: "created", transactionId: id }],
    [
      { ...reviewMetadata, status: "created" },
      { ...reviewMetadata, status: "pending", transactionId: id },
      { ...reviewMetadata, status: "skipped", transactionId: id },
      { ...reviewMetadata, status: "expired", transactionId: id },
    ],
  ],
  [
    "a review history query",
    ReviewWorkspaceQuery,
    [{ status: "history", offset: 0 }],
    [{ status: "history", offset: -1 }],
  ],
  [
    "a sample review command",
    SampleReviewCommand,
    [
      { action: "preview", userId: id },
      { action: "approve", ...decision },
      { action: "reject", ...decision },
      { action: "withdraw", sampleId: id },
    ],
    [
      { action: "publish", ...decision },
      ...badDigests.map((bad) => ({ action: "approve", ...decision, digest: bad })),
    ],
  ],
])("accepts %s only in its exact form", (_case, ...[schema, accepted, refused]) => {
  expect(accepted.filter((value) => !accepts(schema)(value))).toStrictEqual([]);
  expect(refused.filter(accepts(schema))).toStrictEqual([]);
});

const modelReasons = "model-uncertain category-uncertain";

const formatReasons = "unsupported-content ambiguous-format invalid-format";

const inboxReasons = "canonical-validation-failed processing-interrupted";

const rowReasons = "malformed-source-row missing-required-fact ambiguous-direction";

const statementReasons = `${rowReasons} ambiguous-currency canonical-validation-failed mapping-unavailable`;

const submissionStatuses = "queued processing awaiting-clarification completed abandoned failed";

const emailReasons = `${modelReasons} ${formatReasons} ${inboxReasons}`;

it.each<[string, Schema.Decoder<unknown>, string]>([
  ["statement review reasons", NeedsReviewReason, statementReasons],
  ["statement submission statuses", StatementSubmissionStatus, submissionStatuses],
  ["statement review statuses", NeedsReviewStatus, "pending expired resolved"],
  ["email review reasons of the model", EmailModelReviewReason, modelReasons],
  ["email review reasons of interpretation", EmailInterpretationReviewReason, formatReasons],
  ["email review reasons of the inbox", EmailReviewReason, emailReasons],
  ["review statuses", ReviewStatus, "pending created skipped expired"],
])("accepts the closed %s and no other", (_case, schema, words) => {
  const candidates = [...words.split(" "), "unknown-format"];

  expect(candidates.filter(accepts(schema)).join(" ")).toBe(words);
});

const submission = {
  id,
  sourceFormat: "csv",
  parserRevision: "statement-reading-v2",
  submittedAt: instant,
};

const accounting = {
  inputRows: 10,
  acceptedRows: 4,
  needsReviewRows: 3,
  skippedRows: 2,
  abandonedRows: 1,
};

const completed = {
  ...submission,
  status: "completed",
  startedAt: instant,
  completedAt: later,
  accounting,
};

const failureReasons =
  "unsupported-format resource-limit malformed-file mapping-unavailable retention-expired";

const failed = { ...submission, status: "failed", startedAt: instant, completedAt: later };

const csvEvidence = {
  sourceFormat: "csv",
  recordNumber: 2,
  startLine: 2,
  endLine: 2,
  rawRecord: "2026-09-01,45.000",
  fields: ["2026-09-01", "45.000"],
};

const cell = { address: "B2", cellType: "number", value: "45000" };

const xlsxEvidence = {
  sourceFormat: "xlsx",
  sheetName: "Movimientos",
  sheetIndex: 0,
  rowNumber: 2,
  hidden: false,
  cells: [cell, { ...cell, formattedText: "$45.000" }],
};

const statementItem = {
  id,
  submissionId: otherId,
  recordNumber: 2,
  reason: "ambiguous-currency",
  knownMoney: { amount: "45000", currency: "COP" },
  ...context,
  sourceFormat: "csv",
  sourceChannel: "statement-upload",
  parserRevision: "statement-reading-v2",
  extractorRevision: "statement-reading-v2",
  issues: [{ path: "currency", message: "Two currencies" }],
  createdAt: instant,
};

const pendingItem = { ...statementItem, status: "pending", originalEvidence: csvEvidence };

const emailItem = {
  id,
  receivedEmailId: "email-1",
  ...context,
  sourceFormat: "notification-email",
  sourceChannel: "forwarded-email",
  sourceProvider: "cloudflare-email",
  messageEvidence: { channel: "email", provider: "cloudflare", providerMessageId: "message-1" },
  parserRevision: "cloudflare-mime-v1",
  extractorRevision: "email-v1",
  issues: [],
  createdAt: instant,
};

const unknownFormat = { ...emailItem, status: "pending", reason: "unknown-format" };

const mediaItem = {
  id,
  mediaSubmissionId: otherId,
  reason: "invalid-occurrence",
  ...context,
  sourceChannel: "whatsapp",
  sourceFormat: "image",
  createdAt: instant,
};

const extraction = {
  money: { amount: "45000", currency: "COP" },
  counterparty: "El Corral",
  direction: "outflow",
  occurredAt: instant,
} as const;

const artifact = {
  serviceMarket: "CO",
  sourceFormat: "notification-email",
  sourceProvider: "cloudflare-email",
  parserRevision: "cloudflare-mime-v1",
  anonymizationRevision: "structural-tags-v1",
  structure: { table: 0, tr: 1, td: 2, p: 3, span: 4, div: 9999 },
};

const draft = {
  amount: "45",
  counterparty: "",
  occurredAt: "",
  userProvidedFields: ["money", "categoryId"],
} as const;

const movements = ["inflow", "outflow", "unclear"].map((direction, row) => ({ row, direction }));

const all = { isStatement: true, header: 0, date: 0, description: 1, amount: 2, debit: null };

const layout = { ...all, credit: null, type: null, currency: null, currencyCode: null, movements };

const row = { recordNumber: 2, evidence: csvEvidence };

const Command = Data.taggedEnum<typeof ReviewCommand.Encoded>();

const Interpretation = Data.taggedEnum<typeof CaptureInterpretation.Encoded>();

it.each<[string, Schema.Codec<unknown, unknown>, ReadonlyArray<unknown>]>([
  [
    "a statement submission in each state",
    StatementSubmission,
    [
      { ...submission, status: "queued" },
      { ...submission, status: "processing", startedAt: instant },
      completed,
      { ...completed, accounting: { inputRows: 7, acceptedRows: 4, needsReviewRows: 3 } },
      ...failureReasons.split(" ").map((failureReason) => ({ ...failed, failureReason })),
    ],
  ],
  [
    "a statement NeedsReviewItem",
    NeedsReviewItem,
    [
      pendingItem,
      { ...pendingItem, sourceFormat: "xlsx", originalEvidence: xlsxEvidence },
      { ...statementItem, status: "expired" },
      { ...statementItem, status: "resolved", transactionId: otherId, resolvedAt: later },
    ],
  ],
  ["a line interpretation", StatementLineInterpretation, ['{"currencyBasis":"reviewed"}']],
  [
    "a statement layout",
    StatementLayout,
    ["day-first", "month-first", "year-first"].map((dateOrder) => ({ ...layout, dateOrder })),
  ],
  [
    "an interpreted statement row",
    InterpretedStatementRow,
    [
      { ...row, outcome: "accepted", currencyBasis: "explicit", extraction },
      { ...row, outcome: "accepted", currencyBasis: "default", extraction },
      { ...row, outcome: "needs-review", reason: "ambiguous-currency", issues: [] },
    ],
  ],
  ["the evidence of a statement row", StatementRowEvidence, [csvEvidence, xlsxEvidence]],
  [
    "a review summary",
    ReviewSummary,
    [
      ...["pending", "skipped", "expired"].map((status) => ({ ...reviewMetadata, status })),
      {
        ...reviewMetadata,
        status: "created",
        transactionId: otherId,
        preview: { counterparty: "El Corral", amount: "45000", currency: "COP" },
      },
    ],
  ],
  [
    "a SaveDraft command with a partial draft",
    ReviewCommand,
    [Command.SaveDraft({ id, revision: 0, draft })],
  ],
  [
    "a capture interpretation",
    CaptureInterpretation,
    [
      ...(["explicit", "default"] as const).flatMap((currencyBasis) =>
        (["explicit", "submission-date-default"] as const).map((dateBasis) =>
          Interpretation.Extracted({
            extraction,
            evidence: { currencyBasis, dateBasis, revision: "capture-v1" },
          })
        )
      ),
      Interpretation.NeedsReview({ reason: "multiple-movements" }),
    ],
  ],
  [
    "an email NeedsReviewItem",
    NeedsReviewItem,
    [
      { ...unknownFormat, ingestSampleId: otherId },
      { ...emailItem, status: "pending", reason: "provider-retrieval-failed" },
      { ...emailItem, status: "expired", reason: "consent-revoked" },
    ],
  ],
  [
    "a media NeedsReviewItem",
    NeedsReviewItem,
    [
      { ...mediaItem, status: "pending" },
      { ...mediaItem, status: "expired", sourceChannel: "app" },
    ],
  ],
  [
    "a sample review result",
    SampleReviewResult,
    [
      { status: "preview", ...sampleVersion, artifact },
      ...["approved", "published"].map((status) => ({ status, sampleId: id })),
      ...["rejected", "withdrawn", "empty"].map((status) => ({ status })),
    ],
  ],
])("keeps every part of %s through decoding and encoding", (_case, schema, values) => {
  expect(
    values.map((value) => Schema.encodeUnknownSync(schema)(Schema.decodeUnknownSync(schema)(value)))
  ).toStrictEqual(values);
});

it("points to the input rows when the accounting of a statement does not add up", () => {
  const withAccounting = (counts: Partial<typeof accounting>): typeof completed => ({
    ...completed,
    accounting: { ...accounting, ...counts },
  });

  const unbalanced = [
    { inputRows: 11 },
    { acceptedRows: 5 },
    { needsReviewRows: 4 },
    { skippedRows: 3 },
    { abandonedRows: 2 },
  ].map(withAccounting);

  expect(unbalanced.map((value) => failurePath(StatementSubmission, value))).toStrictEqual(
    unbalanced.map(() => Option.some("accounting.inputRows"))
  );
});

it("refuses evidence of another format than its NeedsReviewItem", () => {
  expect(
    failurePath(StatementNeedsReviewItem, { ...pendingItem, originalEvidence: xlsxEvidence })
  ).toStrictEqual(Option.some("sourceFormat"));
});

it("refuses an email NeedsReviewItem that lacks its sample or names an unavailable model", () => {
  const refused = [
    unknownFormat,
    { ...unknownFormat, ingestSampleId: otherId, reason: "model-unavailable" },
  ];

  expect(refused.filter(accepts(EmailNeedsReviewItem))).toStrictEqual([]);
});

it("keeps a staged statement and a queued submission for exactly 24 hours", () => {
  expect([
    statementStagingLifetimeMilliseconds,
    statementSubmissionRetentionMilliseconds,
  ]).toStrictEqual([86_400_000, 86_400_000]);
});
