# Statement bytes are staged outside the atomic-batch contract

- **Status:** Accepted
- **Date:** 2026-09-24

`ingestion.submitForExtraction` remains the only canonical operation that creates statement
authority; the app's file entry, added in the amendment below, publishes under a live app WebSession
and records that session under the same operation name. The operation stays a derived atomic-batch child with no eligibility exemption. Its bounded input
cites staged material by `StagedStatementReference` — identity, actual byte length, and actual
SHA-256 digest — instead of carrying bytes. Raw bytes reach private R2 through a bounded,
User-authenticated staging transport that is not a canonical operation, is not an agent or MCP tool,
returns only the non-authoritative reference, and grants no scope, no readable content, and no
authority. That transport is the second narrow stable-User exception in root `ARCHITECTURE.md` §2,
recorded here rather than introduced silently; the first is the proof-bearing credential bootstrap
with no stable User.

R2 staging and D1 publication never share a transaction. R2 writes are strongly consistent per
object, and a D1 `batch()` is one SQL transaction; they are separate authorities with no distributed
unit between them. The protocol therefore orders durable state so that no authoritative submission
can refer to missing or mismatched bytes:

1. the body is buffered with an actual-byte bound and digested; direct mutable byte input is
   snapshotted before asynchronous use;
2. a non-authoritative `pending` staging row records identity, actual size, digest, and original
   expiry, atomically with an independent erasure writer reservation;
3. the object is written with R2's own SHA-256 checksum verification;
4. the row becomes `available`; only then can a caller hold a reference;
5. publication re-verifies ownership, availability, expiry, reference size/digest, and the stored
   object's size and checksum before one conditional D1 unit inserts the submission, promotes the
   staging row only when that insert committed, and records metadata-only audit success.

Failure, interruption, or abandonment may leave staging and independent writer evidence; the
canonical mutation is never reached. An unavailable result does not prove no state changed and
does not permit replaying a consumed Request. A bounded sweep moves expired unpublished rows to
`deleting` in one D1 statement, deletes their objects, and then removes unreferenced rows. Rows
referenced by submissions retain `object_deleted_at_ms` evidence. D1 serializes that transition
against publication, so publication can never commit against material the sweep has reclaimed, and
an interrupted sweep resumes from the durable `deleting` state, so no object is left unreachable and
no bucket lifecycle rule is needed for correctness. Published material is excluded until its
submission owner requests cleanup under its separate retention. Staging expiry never slides.
Cleanup does not settle an unresolved original writer: erasure independently observes that
reservation, and the placeholder/ETag fence prevents delayed payload resurrection after deletion.

## The comparison that selected this contract

| axis                          | byte-bearing canonical input                                                                                                                                                                                                   | staged reference                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| atomic-batch request bounds   | twelve maximum statements are 12 × 6,990,508 base64 characters ≈ 80 MiB of JSON, against Cloudflare's 100 MB request-body ceiling (Free/Pro) and 128 MB isolate memory, before `JSON.parse`, base64 decoding, or a 5 MiB parse | twelve references are a few hundred bytes each                                                                                          |
| buffering                     | a JSON body is decoded whole, and the schema's JSON codec for raw bytes is base64 anyway                                                                                                                                       | actual bytes are bounded and buffered before hashing and writing; no constant-memory or zero-copy streaming guarantee                   |
| canonical-operation ownership | one canonical operation owns bytes, but "batchable" is nominal: any real multi-statement batch exceeds safe request and memory bounds                                                                                          | the canonical mutation owns publication; byte transport is a named, non-authoritative ingestion transport outside the operation surface |
| retention                     | nothing is retained, so a failed or interrupted request loses the upload and no cleanup exists                                                                                                                                 | staging is bounded and expiring; publication promotes material into the submission's retention                                          |

The byte-bearing alternative cannot satisfy the aggregate batch bound, so the
staged reference is selected. Keeping bytes in the canonical input would also mean statement
submissions could only be batch children alone or beside tiny siblings, which is the exemption from
batching this decision rejects.

Canonical mutations must be transaction-composable, and the derived batch child union is built from
each mutation's JSON-encoded input. A streamed raw body cannot be a JSON batch child, and making byte
transport a standalone canonical mutation is the one-time account-security exemption ADR 0027
reserves and explicitly refuses to widen. Byte transport therefore cannot be a canonical mutation at
all; ownership of authority stays with `ingestion.submitForExtraction`.

## Consequences

- #698 lands the staged-reference input, the authenticated staging transport with its admission and
  limits, the private Core Worker R2 binding and scheduled sweep, and D1 retention context and outbox
  identity for the published submission. It must keep passwords, statement content, filenames, and
  digests out of Audit, errors, and telemetry. The staging adapter installs no telemetry sink and its
  refusals carry only a closed reason, so content can reach neither Audit nor telemetry by
  construction.
- #790 composes publication with other canonical mutations under one User coordination turn. R2
  staging remains non-authoritative until that D1 publication; a cross-User staged reference is
  refused without revealing whether it exists; a batch cannot stage or publish several files to
  multiply admission.
- The private Core Worker gains one private R2 bucket in the Alchemy stack. No bucket lifecycle rule
  is needed for correctness: the sweep's durable `deleting` state is the cleanup authority. The
  ingress never receives an R2 binding, and no staging object is served back as active content.
- `apps/server/cloudflare/ingestion/statement-staging.ts` and its local D1/R2 proof are the
  executable evidence: actual-byte and digest bounds, interruption and replay, opaque User-owned
  identity, cross-User refusal, missing or substituted object refusal, metadata-only audit, bounded
  expiry/cleanup, and a losing reference that shares an idempotency key with a committed winner.

## Rejected alternatives

- **Byte-bearing canonical input.** Fails aggregate batch bounds, loses interrupted
  uploads, and has no retention or cleanup path.
- **A standalone canonical staging mutation.** ADR 0027 permits that exception only for one-time
  account-security mutations; implementation convenience is not a reason.
- **An unrecorded stable-User upload route, or one that returns uploaded content to the caller or
  grants scope.** The exception exists only because it is named, bounded, non-authoritative, and
  expires.
- **Publishing first and verifying later, or assuming R2 and D1 commit together.** Either can leave
  an authoritative submission pointing at missing or mismatched material.

## Ownership of retained material and row outcomes

The staging handle names an unpredictable server-created object and the exact staged-byte digest.
A receipt alone grants no authority. Publication verifies the supplied handle against the retained
owner record, including the byte count and content digest. The caller's submission key identifies
one logical publication. Unpublished bytes have a hard staging expiry. Published material has a
separate extraction deadline and cannot be revived when that deadline passes.

A failed run with partial progress counts only finalized input rows. Preserve original row
evidence while a review can still act on it, without evaluating spreadsheet formulas. A safe
review summary can remain available independently of its raw evidence. Capture
reads each sheet by one layout, known or observed by the model. An uncertain
layout, an ambiguous amount or date, or a Currency Fidy does not recognize requires review. Only a
statement that names no Currency is in COP.
Use zero-based column indexes, one Currency source, and a closed refusal projection that leaves
the original bytes and parser internals private.

Before requesting field evidence, admit CSV dimensions with the same grammar and no raw field
context. This prevents repeated copies of a long raw prefix. Keep raw evidence and the per-row
retention charge at the review boundary, so already accepted captures do not count as pending
review material. Tests cover CRLF evidence and bounded decoding work.

Inspect and canonicalize expanded ZIP members before handing them to SheetJS. Admit one
unambiguous representation without encryption, ZIP64 or binary financial parts. Scan XML
parts independently of standard names. Reconcile raw XML attributes, entity and Office escapes,
text fragments and format ids using conservative bounds aligned with SheetJS decoding. Charge
shared text, future metadata and custom format work before workbook construction. Exclude shared
formula translation and comment insertion. Accept inert ordinary formula evidence without
executing it. The content-type part is mandatory because SheetJS otherwise has fallback
container behavior outside this scan.

The statement parser and staging gate select by content signatures before interpreting claimed
types. Treat the OLE signature as an unsupported protected Office container. Keep parser engines
out of ordinary API initialization. Media retrieval accepts only a validated token at the fixed
Kapso download operation, without project credentials or provider-supplied transport coordinates.

Keep raw originals behind the live browser review boundary. Materialize the bounded page
before fetching excerpts, and bound raw row fragments inside the query. Recheck locator,
eligibility, caller authority and accounting after an external read. Preserve the original
deadline for reversible workspace decisions. Conversation settlement can discard resolved
material. Canonical metadata, Queue and Workflow history never carry originals or passwords.

Queue publication is an offer of the exact versioned identity. Lost acknowledgments can
repeat that identity but cannot create new authority. Workflow existence does not prove
completion. An ambiguous create must resolve the same instance before Queue acknowledgment.
The owner alarm and scheduled reconciliation recover admitted work when a wake is lost.

The verified conversation binds document admission and publication to the same Turn, Hosted
Agent Session and message. An exact retry cannot extend a deadline or restore expired media.
One native unit composes publication, capacity, accountability and visible review. Original
media and unpublished work expire after thirty days; metadata-only accountability may be
retained for one year.

### Publication, derived material and durable accounting

Recheck actual object size and checksum before buffering or publishing. A published reference
may be readable after the staging expiry, subject to the submission's own deadline. Failed
upload cleanup persists its deleting row before touching R2 and removes the row only after
the object is gone. Keep the outcome of an interrupted D1 write attached to its durable
settlement.

Canonical publication creates the submission, promotes its stage, reserves any Free backfill,
records the exact credential's accountability and publishes the extraction identity atomically.
Recheck all mutable premises in the insert. The same material and request identity recover a
stored result with live replay accountability. Different material conflicts. Post-rollback
classification must use proven retained state and cannot depend on reading R2. A missing or
foreign staging reference has the same validation failure.

Reserve source work before expensive reads. Ambiguous reservation acknowledgment consumes a
slot. Reuse only complete derived material admitted under current parser policy and its
original source deadline. Advance the durable row cursor through sequential bounded commits.
Each row's result and evidence commit together. Terminal failure keeps prior row accounting,
releases its pending entitlement and cannot regress a completed submission.

Size review material before serialization against the complete D1/SQLite record overhead,
including headers, repeated references and escaped text. Request-local byte counts can be
reused while each occurrence is charged. Metadata reads never load the raw row, and filtering
precedes pagination. A verified origin session is required to continue the hosted clarification.
The inbox can retain its independently expiring review material after that session closes.

## Amendment, 2026-12-28: one intake for statements and receipt photos

WhatsApp and an app WebSession submit CSV, XLSX, JPEG and PNG files to one server intake. The app
names each file with its own id, so sending it again returns the first submission, and a different file
under that id conflicts. Fidy forgets the id of a photo after one year. The Free statement or photo is held when the upload is
reserved, before its bytes are stored. PATs, OAuth agents, browser sessions and hosted Turns cannot use the
app's entry. Callers read every submission, photo or statement, through the same operation.

The model observes the layout of each sheet: its header, its columns, and which of the first twenty
rows are money in or out. Core reads the whole sheet once and stores one reading per row, so writing the
rows in chunks decides nothing. The table settles what one cell leaves open: its own amounts decide the
decimal mark, its dates decide the order of day and month, and the rows the model recognized decide what
a sign or a marker means. An unsigned amount or a marker means something only when every label agrees,
including the labels of rows whose amount cannot be read, and when no dated movement was left unclear.
A file whose negative amounts are money out may leave some unclear, because its signs already separate the
directions. A negative amount and separate debit and credit columns carry their own meaning, so they
tolerate one contrary label for more than five that agree, and that row alone goes to review.

Each row starts from one Currency: the one its Currency column names or, in a file without values in that
column, the one the model read for the sheet, or COP. The rest of the file can only object, and a row with
an objection goes to review. The amount as the spreadsheet shows it always objects when it names another
Currency, and so does the heading of the amount when it is understood. In a file without a Currency column
the undated rows of the table object too. So do the sheet name, the titles, the other headings and the
short cells of the row other than its description, unless the heading of the amount says pesos. COP is not
assumed when another amount is headed in pesos, or when the Currency column is empty and the row holds
another amount.

How a text is read depends on where it stands. In a Currency column every word must be understood, so an
unknown, blank or numeric cell objects. In the heading of the amount an unknown abbreviation, or an unknown
word after "en", objects. Anywhere else a name counts only where a Currency is expected, such as after "en",
"moneda" or "cuenta", because titles and cells hold merchants and people named like Currencies. In a text
of seven words or more a symbol or "moneda extranjera" says nothing, because it is a note. A Currency
named elsewhere in a title, slang, and a converted amount that no heading announces are not noticed.

No amount is read under a heading or a title that states thousands or millions.

The names of the Currencies come from ISO 4217 and the platform's Spanish and English display names. A
runtime update can change a name, which is accepted: the code itself always counts, and an unknown name in a
Currency column goes to review.

A foreign Currency from the column is believed only when its heading describes the amount that was read, no
other heading announces an original amount, and the row holds no other amount, except balances and
identifiers. Otherwise the column may describe the purchase and not the charge. The attestation of each row
recorded automatically says "default" when nothing in the sheet named a Currency, and "explicit" otherwise.

An unread row of the sample still speaks for the direction, through the sign in the cell where its amount
stands, shifted by the extra cells of its row. An amount of zero says nothing. A labelled row without
digits may carry either sign, so it blocks a meaning and never gives one, except in separate debit and
credit columns, where it says nothing. In a single signed column, a sign has no meaning when at least half
of the labels contradict it, once those of the opposite sign are counted in reverse.

A row whose cells do not line up with the header, a CSV record that spans several lines, a balance, a
row above the header with a date and another number, and a sampled row the model did not recognize go to
review. Other rows above the header are titles and are left out, and so are those that start with a label
such as "Fecha de corte" and hold no date in the date column.
Beside a sheet that is a statement, a sheet the model calls something else keeps only the rows with a date
and another number, even when that date cannot be read.

A submission remembers whether it used the Free statement. Restoring its rows takes that allowance back only
then, and one request cannot restore two statements that both need it.

A statement or photo that names no Currency is in COP. Uncertain rows and photos wait thirty days in
review.

Some files still read wrong because nothing in them shows the mistake: an unquoted decimal comma in a
row that also omits its last cell; dates that never pass day twelve when the model names the wrong
order; a balance after row twenty written in unusual words; and an unsigned deposit after row twenty in a
file that had shown only purchases.

A receipt photo makes at most one Transaction. The model reports only what it sees; Core applies the
rules. Fidy does not tell pending, rejected or cancelled payments apart, because the User decides
what to send. A photo that shows several movements, cannot be read, or meets a failing provider
records nothing, creates no review item and spends no Free submission. An unread photo holds one
Free submission of the month it was sent in, so concurrent photos cannot exceed the allowance. A photo
refused in WhatsApp for a spent allowance stays refused.

Each User may submit twenty statements an hour, with five unfinished, counting WhatsApp and the app
together. A statement that WhatsApp sends during a Turn waits for its own Turn. Until then Fidy keeps the
message and its media id but not the file, and it does not count as unfinished. A statement refused in WhatsApp, for the Free
allowance or for these limits, is answered in its Turn; refused statements that waited one after another
share one answer. Photos from the app have the same limits, counted apart. The shared media pool bounds only WhatsApp photos, because those are downloaded from Kapso.

A timeout, malformed output or unavailable admission is tried again, and only the last attempt sends a
statement to review or apologizes for a photo. A lasting refusal, such as a spent budget, ends at once.

Fidy never stores a WhatsApp photo: the extraction activity downloads it, reads it and keeps its
facts. An app photo stays in the User's private staging prefix until it is read, and twenty-four
hours at most. File bytes, not the declared type, decide the format, and a photo beyond 10,000
pixels a side or 40 million pixels is refused before egress.
